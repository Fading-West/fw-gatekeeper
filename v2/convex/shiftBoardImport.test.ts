import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { deviceFreeDigest, directoryDigest, type ReviewedDirectory } from "../domain/shiftBoardImport";
import { api, internal } from "./_generated/api";
import * as lib from "./lib";
import { approval as approvalFor, date, fixture, NO_SCHEDULES, readinessArgs, schedulesNow, target } from "./shiftBoardImport.fixture";
import { addKiosk, kioskFetch, manualRow, addMember, addSchedule, expectCode, setPin, setup, useSealingKey, type T } from "./test.helpers";

const ops = api.shiftBoardImport;
const clock = (time: string) => vi.setSystemTime(new Date(date + "T" + time + ":00-06:00"));
const approval = (batch = fixture(), schedules = NO_SCHEDULES) => approvalFor(batch, schedules);
const pin = (digest?: string) => {
  vi.stubEnv("FWG_SHIFTBOARD_APPROVED_SHA256", digest);
  if (digest) vi.stubEnv("FWG_SHIFTBOARD_DEVICE_FREE_SHA256", deviceFreeDigest(digest, date));
};
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock("06:00");
  vi.stubEnv("CONVEX_CLOUD_URL", target.deployment);
  pin(approval().digest);
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); useSealingKey(false); });

async function prepare(batch = fixture(), configure?: (t: T) => Promise<unknown>) {
  const t = setup({ transactionLimits: true });
  const { as, memberId, sessionId } = await addMember(t, "admin");
  if (configure) await configure(t);
  const schedules = await schedulesNow(t);
  const a = approval(batch, schedules);
  pin(a.digest);
  const approvalId = await as.mutation(ops.approve, a);
  const key = { approvalId, digest: a.digest };
  const apply = () => as.mutation(ops.apply, { ...key, batch, expectedScheduleDigest: schedules });
  const receipt = () => as.query(ops.receipt, key);
  const retire = () => as.mutation(ops.retire, { ...key, expectedState: "applied", reason: "Synthetic rollback drill" });
  return { t, as, memberId, sessionId, key, batch, schedules, apply, receipt, retire };
}
const state = (t: T) => t.run(async ctx => ({
  workers: await ctx.db.query("workers").take(85),
  counter: (await lib.rosterCounter(ctx)).value,
  ledger: await ctx.db.query("shiftBoardImports").take(3),
  audit: await ctx.db.query("auditLog").take(6),
}));
const unrelated = (t: T) => t.run(async ctx => {
  const result = [];
  for (const table of ["members", "users", "authAccounts", "authSessions", "pendingEnrollments", "punches",
    "corrections", "shifts", "exceptions", "recognitionAttempts", "closeouts", "closeoutHistory"] as const) {
    result.push(await ctx.db.query(table).take(2));
  }
  return result;
});

test("lost acknowledgement recovers every stable mapping and exact status without side effects", async () => {
  const b = fixture();
  delete b.rows[0].department;
  b.rows[1].department = null;
  b.rows[2].department = "  ";
  b.rows[0].employeeId = "  ";
  delete b.rows[1].employeeId;
  b.rows[2].employeeId = " ab-003 ";
  const { t, as, memberId, apply, receipt } = await prepare(b, t => addSchedule(t, { start: "07:00", end: "15:00", days: [4] })); // off-day schedule
  const before = await unrelated(t);
  await apply(); // discard response
  const r = await receipt();
  expect(r).toMatchObject({ state: "applied", intact: true });
  const saved = await state(t);
  expect(saved.workers).toHaveLength(84);
  expect(saved.counter).toBe(84);
  expect(r.bindings).toHaveLength(84);
  expect(new Set(r.bindings.map(x => x.workerId)).size).toBe(84);
  for (const [i, binding] of r.bindings.entries()) {
    const row = b.rows[i];
    const worker = saved.workers.find(w => w._id === binding.workerId)!;
    expect(binding).toMatchObject({ sourceId: row.sourceId, approvedActive: row.active });
    expect(worker).toMatchObject({
      name: row.name, department: row.department?.trim() ?? "", active: row.active, rosterSequence: i + 1,
      employeeId: row.employeeId?.trim().toUpperCase() || null, template: null, legacyId: null,
      deactivatedAt: row.active ? null : worker.joinedAt,
    });
  }
  expect(saved.workers[0].name).toBe(saved.workers[1].name);
  expect(saved.audit.map(a => a.action)).toEqual(["shiftBoardImport.approve", "shiftBoardImport.apply"]);
  expect(saved.audit.every(a => a.actorMemberId === memberId && !a.details?.includes("sim-"))).toBe(true);
  expect(await as.query(api.workers.list, {})).toHaveLength(72);
  expect(await as.query(api.workers.list, { includeInactive: true })).toHaveLength(84);
  expect(await unrelated(t)).toEqual(before);
  expect(await apply()).toEqual({ created: 0, active: 72, inactive: 12 });
  expect(await state(t)).toEqual(saved);
});

test("concurrent approval and apply retries each commit once", async () => {
  const t = setup({ transactionLimits: true });
  const { as } = await addMember(t, "admin");
  const a = approval();
  const ids = await Promise.all([1, 2, 3].map(() => as.mutation(ops.approve, a)));
  expect(new Set(ids).size).toBe(1);
  const results = await Promise.all(ids.map(approvalId =>
    as.mutation(ops.apply, { approvalId, digest: a.digest, batch: a.batch, expectedScheduleDigest: NO_SCHEDULES })));
  expect(results.map(r => r.created).sort()).toEqual([0, 0, 84]);
  const s = await state(t);
  expect(s.workers).toHaveLength(84);
  expect(s.ledger).toHaveLength(1);
  expect(s.audit).toHaveLength(2);
  expect(s.counter).toBe(84);
});

test("exception after the last audit write aborts all workers, counter, receipt and audit, then retry works", async () => {
  const { t, apply, retire } = await prepare();
  for (const operation of [apply, retire]) {
    const before = await state(t);
    const audit = lib.audit;
    const fault = vi.spyOn(lib, "audit").mockImplementationOnce(async (ctx, event) => {
      await audit(ctx, event);
      throw new Error("simulated precommit failure");
    });
    try { await expect(operation()).rejects.toThrow("simulated precommit failure"); }
    finally { fault.mockRestore(); }
    expect(await state(t)).toEqual(before);
    await operation();
  }
  expect((await state(t)).workers.every(w => !w.active)).toBe(true);
});

test("approval binds every input, review, source, field and decision before and after commit", async () => {
  const { t, as, batch, key, apply } = await prepare();
  for (const committed of [false, true]) {
    if (committed) await apply();
    const before = await state(t);
    for (const change of [
      (b: ReviewedDirectory) => { b.reviewer += "2"; },
      (b: ReviewedDirectory) => { b.rows.reverse(); },
      (b: ReviewedDirectory) => { b.rows[0].department = "Other dept"; },
      (b: ReviewedDirectory) => { b.rows[0].employeeId = "099-A"; },
      (b: ReviewedDirectory) => {
        const row = b.rows.find(r => r.sourceActive === null)!;
        row.sourceActive = row.active;
      },
      (b: ReviewedDirectory) => { b.reviewHash = "a".repeat(64); },
      (b: ReviewedDirectory) => { b.inputHash = "b".repeat(64); },
      (b: ReviewedDirectory) => { b.asOf = "2026-12-15"; },
      (b: ReviewedDirectory) => { b.rows[0].active = !b.rows[0].active; },
      (b: ReviewedDirectory) => { b.rows[0].sourceId += "x"; },
      (b: ReviewedDirectory) => { b.rows[0].name += " edited"; },
      (b: ReviewedDirectory) => { b.rows[0].sourceRow = 1; },
      (b: ReviewedDirectory) => { b.rows[83].sourceRow += 1; },
      (b: ReviewedDirectory) => { b.source.sheet = "Synthetic2"; },
      (b: ReviewedDirectory) => { b.source.workbookSha256 = "c".repeat(64); },
      (b: ReviewedDirectory) => { b.count = 83; b.rows.pop(); },
    ]) {
      const changed = structuredClone(batch);
      change(changed);
      const x = { expectedScheduleDigest: NO_SCHEDULES };
      await expectCode(as.mutation(ops.apply, { ...key, ...x, batch: changed }), "INVALID_ARGUMENT");
      await expectCode(as.mutation(ops.apply, { ...key, ...x, digest: directoryDigest(changed, target), batch: changed }), "INVALID_ARGUMENT");
      pin(directoryDigest(changed, target));
      await expectCode(as.mutation(ops.approve, approval(changed)), "INVALID_ARGUMENT");
      pin(key.digest);
    }
    expect(await state(t)).toEqual(before);
  }
});

test("missing decisions, extra fields and conflicting identifiers fail before any approval", async () => {
  const t = setup();
  const { as } = await addMember(t, "admin");
  await expect(as.mutation(ops.approve, { ...approval(), ownerApproved: false as true })).rejects.toThrow();
  await expectCode(as.mutation(ops.approve, { ...approval(), digest: "c".repeat(64) }), "INVALID_ARGUMENT");
  for (const change of [
    (b: ReviewedDirectory) => { b.rows.pop(); },
    (b: ReviewedDirectory) => { b.rows[83].sourceId = b.rows[0].sourceId; },
    (b: ReviewedDirectory) => { b.rows[0].sourceId = " "; },
    (b: ReviewedDirectory) => { b.rows[0].name = ""; },
    (b: ReviewedDirectory) => { b.rows[0].sourceActive = !b.rows[0].active; },
    (b: ReviewedDirectory) => { b.reviewer = ""; },
    (b: ReviewedDirectory) => { Reflect.deleteProperty(b.rows[0], "active"); },
    (b: ReviewedDirectory) => { Reflect.deleteProperty(b.rows[0], "sourceActive"); },
    (b: ReviewedDirectory) => { b.rows[0].employeeId = " ".repeat(201); },
    (b: ReviewedDirectory) => { Object.assign(b.rows[0], { legacyId: "unreviewed" }); },
    (b: ReviewedDirectory) => { b.rows[1].sourceRow = b.rows[0].sourceRow; },
    (b: ReviewedDirectory) => { b.rows[1].sourceRow = 1.5; },
    (b: ReviewedDirectory) => { b.rows[0].sourceId = "Sheet 1!2"; b.rows[1].sourceId = "sheet 1!2"; },
    (b: ReviewedDirectory) => { b.rows[0].sourceId = "Sheet 1!2"; b.rows[1].sourceId = "Sheet  1!2"; },
    (b: ReviewedDirectory) => { b.count = 85; },
    (b: ReviewedDirectory) => { b.source.sheet = "Bad:sheet"; },
    (b: ReviewedDirectory) => { Reflect.deleteProperty(b, "source"); },
    (b: ReviewedDirectory) => { Reflect.deleteProperty(b.rows[0], "sourceRow"); },
    (b: ReviewedDirectory) => { Object.assign(b, { version: 2 }); },
  ]) {
    const b = fixture();
    change(b);
    pin(directoryDigest(b, target));
    await expect(as.mutation(ops.approve, approval(b))).rejects.toThrow();
  }
  for (const duplicate of [" ab-01 ", "AB01"]) {
    const b = fixture();
    b.rows[0].employeeId = "AB-01";
    b.rows[83].employeeId = duplicate;
    pin(directoryDigest(b, target));
    await expectCode(as.mutation(ops.approve, approval(b)), "EMPLOYEE_ID_TAKEN");
  }
  expect(await state(t)).toEqual({ workers: [], ledger: [], audit: [], counter: 0 });
});

test("only signed-in eligible admins can approve, inspect or retire, and only the approver can apply", async () => {
  const { t, key, batch, memberId, apply } = await prepare();
  const viewer = await addMember(t, "viewer");
  const supervisor = await addMember(t, "supervisor");
  const gated = await addMember(t, "admin", { mustChangePassword: true });
  const second = await addMember(t, "admin");
  for (const [caller, code] of [[t, "UNAUTHENTICATED"], [viewer.as, "FORBIDDEN"], [supervisor.as, "FORBIDDEN"],
    [gated.as, "PASSWORD_CHANGE_REQUIRED"]] as const) {
    await expectCode(caller.query(ops.readiness, readinessArgs(batch)), code);
    await expectCode(caller.mutation(ops.approve, approval(batch)), code);
    await expectCode(caller.mutation(ops.apply, { ...key, batch, expectedScheduleDigest: NO_SCHEDULES }), code);
    await expectCode(caller.query(ops.receipt, key), code);
    await expectCode(caller.query(ops.recover, { digest: key.digest }), code);
    await expectCode(caller.mutation(ops.retire, { ...key, expectedState: "applied", reason: "test" }), code);
  }
  await expectCode(second.as.mutation(ops.apply, { ...key, batch, expectedScheduleDigest: NO_SCHEDULES }), "FORBIDDEN");
  await t.run(ctx => ctx.db.patch(memberId, { active: false }));
  await expectCode(apply(), "UNAUTHENTICATED");
  expect((await state(t)).workers).toHaveLength(0);
  expect(await second.as.query(ops.receipt, key)).toMatchObject({ state: "approved", bindings: [] });
});

test("cancelling an unused approval blocks stale retries and allows a separately reviewed replacement", async () => {
  const { t, as, key, batch, apply, receipt } = await prepare();
  await expectCode(as.mutation(ops.retire, { ...key, expectedState: "applied", reason: " " }), "INVALID_ARGUMENT");
  await expectCode(as.mutation(ops.retire, { ...key, expectedState: "applied", reason: "wrong state" }), "INVALID_ARGUMENT");
  expect(await as.mutation(ops.retire, { ...key, expectedState: "approved", reason: "cancel" })).toEqual({ deactivated: 0 });
  expect(await receipt()).toMatchObject({ state: "cancelled", bindings: [] });
  const after = await state(t);
  expect(await as.mutation(ops.retire, { ...key, expectedState: "approved", reason: "cancel" })).toEqual({ deactivated: 0 });
  await expectCode(as.mutation(ops.retire, { ...key, expectedState: "approved", reason: "different" }), "INVALID_ARGUMENT");
  expect(await state(t)).toEqual(after);
  await expectCode(apply(), "INVALID_ARGUMENT");
  await expectCode(as.mutation(ops.approve, approval(batch)), "INVALID_ARGUMENT");
  const replacement = approval({ ...batch, reviewHash: "a".repeat(64) });
  pin(replacement.digest);
  expect(await as.mutation(ops.approve, replacement)).not.toBe(key.approvalId);
  await expectCode(apply(), "INVALID_ARGUMENT");
});

test("a new unbound worker between approval and commit stops the entire batch, even for namesakes", async () => {
  const { t, as, batch, apply } = await prepare();
  await as.mutation(api.workers.create, { name: batch.rows[0].name, department: "Sample" });
  const before = await state(t);
  await expectCode(apply(), "INVALID_ARGUMENT");
  expect(await state(t)).toEqual(before);
});

test.each(["edit", "status", "review metadata", "missing worker", "missing binding", "swapped namesakes", "extra worker"])(
  "drift blocks both replay and automatic retirement without repairs (%s)", async mode => {
    const { t, as, apply, retire, receipt, key } = await prepare();
    await apply();
    const { bindings } = await receipt();
    const workerId = bindings[0].workerId;
    if (mode === "edit") await as.mutation(api.workers.update, { expectedSequence: 1, workerId, name: "Changed" });
    if (mode === "review metadata") await t.run(ctx => ctx.db.patch(key.approvalId, { asOf: "2026-12-01" }));
    if (mode === "status") await t.run(ctx => ctx.db.patch(workerId, { active: !bindings[0].approvedActive }));
    if (mode === "missing worker") await t.run(ctx => ctx.db.delete(workerId));
    if (mode === "extra worker") await as.mutation(api.workers.create, { name: "New", department: "Sample" });
    if (mode === "missing binding" || mode === "swapped namesakes") {
      if (mode === "missing binding") bindings.pop();
      else [bindings[0].workerId, bindings[1].workerId] = [bindings[1].workerId, bindings[0].workerId];
      await t.run(ctx => ctx.db.patch(key.approvalId, { bindings }));
    }
    const before = await state(t);
    expect((await receipt()).intact).toBe(false);
    await expectCode(apply(), "INVALID_ARGUMENT");
    await expectCode(retire(), "INVALID_ARGUMENT");
    expect(await state(t)).toEqual(before);
  });

test("later shift evidence prevents automatic retirement even when worker state is intact", async () => {
  const { t, apply, retire, receipt } = await prepare();
  await apply();
  const { bindings } = await receipt();
  // Simulate a subsequent engine tick, with no punches.
  await t.run(ctx => ctx.db.insert("shifts", {
    workerId: bindings[0].workerId, factoryDate: "2026-12-16", intervals: [], openInRef: null, openInAt: null,
    hoursMs: null, withheld: [], overnightFrom: null, firstInAt: null, lastOutAt: null, punchCount: 0,
    scheduleId: null, assignment: "none", arrival: "unscheduled", minutesLate: null, presence: "none", computedAt: 0,
  }));
  const before = await state(t);
  expect((await receipt()).intact).toBe(true);
  await expectCode(retire(), "INVALID_ARGUMENT");
  expect(await state(t)).toEqual(before);
});

test("retirement retains IDs, original choices and audit, never reactivates, and is idempotent", async () => {
  const { t, as, batch, apply, retire, receipt } = await prepare();
  await apply();
  const prior = await state(t);
  const { bindings } = await receipt();
  expect(await retire()).toEqual({ deactivated: 72 });
  const after = await state(t);
  expect(after.counter).toBe(156);
  expect(after.workers).toHaveLength(84);
  expect(after.workers.every(w => !w.active)).toBe(true);
  expect(after.workers.filter(w => w.rosterSequence <= 84)).toEqual(prior.workers.filter(w => !w.active));
  expect(await receipt()).toEqual({ state: "retired", intact: true, bindings });
  expect(after.audit[after.audit.length - 1]).toMatchObject({ action: "shiftBoardImport.retire", reason: "Synthetic rollback drill" });
  expect(await retire()).toEqual({ deactivated: 0 });
  await expectCode(apply(), "INVALID_ARGUMENT");
  await expectCode(as.mutation(ops.approve, approval(batch)), "INVALID_ARGUMENT");
  expect(await state(t)).toEqual(after);
});

test("deployment pin must authorize the exact review at both approval and commit", async () => {
  const t = setup();
  const { as } = await addMember(t, "admin");
  const a = approval();
  pin();
  await expectCode(as.mutation(ops.approve, a), "FORBIDDEN");
  pin(a.digest);
  const approvalId = await as.mutation(ops.approve, a);
  const key = { approvalId, digest: a.digest };
  pin("f".repeat(64));
  await expectCode(as.mutation(ops.apply, { ...key, batch: a.batch, expectedScheduleDigest: NO_SCHEDULES }), "FORBIDDEN");
  expect((await state(t)).workers).toHaveLength(0);
  expect(await as.query(ops.receipt, key)).toMatchObject({ state: "approved", bindings: [] });
  pin(a.digest);
  await as.mutation(ops.apply, { ...key, batch: a.batch, expectedScheduleDigest: NO_SCHEDULES });
  pin();
  await expectCode(as.mutation(ops.retire, { ...key, expectedState: "approved", reason: "stale cancellation" }), "INVALID_ARGUMENT");
  expect(await as.query(ops.receipt, key)).toMatchObject({ state: "applied", intact: true });
  expect(await as.mutation(ops.retire, { ...key, expectedState: "applied", reason: "drill" })).toEqual({ deactivated: 72 });
});

test("simultaneous cancellation and apply never partially commit or retire a newly applied batch", async () => {
  const { as, t, key, apply, receipt } = await prepare();
  const calls = await Promise.allSettled([
    apply(),
    as.mutation(ops.retire, { ...key, expectedState: "approved", reason: "cancel pending only" }),
  ]);
  expect(calls.filter(c => c.status === "fulfilled")).toHaveLength(1);
  const result = await receipt();
  expect(["applied", "cancelled"]).toContain(result.state);
  const count = result.state === "applied" ? 84 : 0;
  const s = await state(t);
  expect(s.workers).toHaveLength(count);
  expect(s.counter).toBe(count);
  expect(result.bindings).toHaveLength(count);
  expect(s.audit).toHaveLength(2);
});

// Independent review regressions. No external clients, live data or physical devices.
const schedule = (t: T) => addSchedule(t, { start: "07:00", end: "15:00", days: [3] });
const close = (d: Awaited<ReturnType<typeof prepare>>, expectedReviewDigest: string | undefined) =>
  d.as.mutation(api.closeouts.save, { date, action: "complete", expectedRevision: null, expectedReviewDigest });

test.each(["06:00", "07:00"])("the whole scheduled roster is visible at commit at %s", async time => {
  const d = await prepare(fixture(), schedule);
  clock(time);
  await d.apply();
  const v = await d.as.query(api.closeouts.get, { date });
  expect(v).toMatchObject({ canComplete: false, current: { expected: 72, notYetDue: 72 } });
  await expectCode(close(d, v.reviewDigest), "CLOSEOUT_ACK_REQUIRED");
  expect((await d.apply()).created).toBe(0);
  await expectCode(d.retire(), "INVALID_ARGUMENT");
  expect(await d.t.run(ctx => ctx.db.query("shifts").collect())).toHaveLength(72);
});

test("no backdating or silent omission at 07:01", async () => {
  const d = await prepare(fixture(), schedule);
  clock("07:01");
  const before = await state(d.t);
  await expectCode(d.apply(), "INVALID_ARGUMENT");
  expect(await state(d.t)).toEqual(before);
});

test.each(["ambiguous", "overnight"])("unresolved scheduling (%s) is refused at approval with nothing written", async kind => {
  const t = setup({ transactionLimits: true });
  const { as } = await addMember(t, "admin");
  if (kind === "ambiguous") {
    await schedule(t);
    await schedule(t);
  } else await addSchedule(t, { start: "23:00", end: "07:00" });
  const a = approval(fixture(), await schedulesNow(t));
  expect((await as.query(ops.readiness, readinessArgs(a.batch))).phase).toBe("ready");
  await expectCode(as.mutation(ops.approve, a), "INVALID_ARGUMENT");
  expect(await state(t)).toEqual({ workers: [], ledger: [], audit: [], counter: 0 });
});

test("a pending schedule rebuild after approval leaves the directory untouched", async () => {
  const d = await prepare();
  await d.t.run(ctx => ctx.db.insert("settings", { key: "factory", timezone: target.timezone, factoryName: "", scheduleRecompute: "pending" }));
  const before = await state(d.t);
  expect(await d.as.query(ops.readiness, readinessArgs(d.batch))).toMatchObject({ phase: "blocked", reason: "not-quiet" });
  await expectCode(d.apply(), "INVALID_ARGUMENT");
  expect(await state(d.t)).toEqual(before);
  expect(await d.t.run(ctx => ctx.db.query("shifts").first())).toBeNull();
});

test("a competing closeout cannot sign an empty roster then admit the import", async () => {
  const d = await prepare(fixture(), schedule);
  const preview = await d.as.query(api.closeouts.get, { date });
  expect(preview.reviewDigest).toBeDefined();
  const [sign, load] = await Promise.allSettled([close(d, preview.reviewDigest), d.apply()]);
  expect([sign, load].filter(r => r.status === "fulfilled")).toHaveLength(1);
  const s = await state(d.t);
  const v = await d.as.query(api.closeouts.get, { date });
  if (sign.status === "fulfilled") {
    expect(s.workers).toHaveLength(0);
    expect(v.status).toBe("completed");
  } else {
    expect(v.current.expected).toBe(72);
    expect(v.status).not.toBe("completed");
  }
});

test("actual scheduled tick preserves coverage and still blocks compensation", async () => {
  vi.useRealTimers();
  vi.useFakeTimers();
  clock("06:00");
  const d = await prepare(fixture(), schedule);
  await d.apply();
  clock("07:07");
  await d.t.mutation(internal.engine.tick, {});
  await d.t.finishAllScheduledFunctions(vi.runAllTimers);
  const day = await d.as.query(api.closeouts.get, { date });
  expect(day.current).toMatchObject({ expected: 72, missing: 72 });
  expect((await d.receipt()).intact).toBe(true);
  await expectCode(d.retire(), "INVALID_ARGUMENT");
});

test("approval and first apply require target, fresh review, clock and separate device verification", async () => {
  const d = await prepare();
  const wrong = "https://synthetic-b.convex.cloud";
  const second = setup();
  const u = await addMember(second, "admin");
  vi.stubEnv("CONVEX_CLOUD_URL", wrong);
  await expectCode(u.as.mutation(ops.approve, approval()), "INVALID_ARGUMENT");
  await expectCode(d.apply(), "INVALID_ARGUMENT");
  await expectCode(d.receipt(), "INVALID_ARGUMENT");
  expect(directoryDigest(d.batch, { ...target, deployment: wrong })).not.toBe(d.key.digest);
  vi.stubEnv("CONVEX_CLOUD_URL", undefined);
  await expectCode(u.as.mutation(ops.approve, approval()), "FORBIDDEN");
  await expectCode(d.apply(), "FORBIDDEN");
  vi.stubEnv("CONVEX_CLOUD_URL", target.deployment);
  vi.stubEnv("FWG_SHIFTBOARD_DEVICE_FREE_SHA256", undefined);
  await expectCode(d.apply(), "FORBIDDEN");
  await expectCode(u.as.mutation(ops.approve, approval()), "FORBIDDEN");
  for (const asOf of ["2001-01-01", "2026-12-17"]) {
    const a = approval({ ...fixture(), asOf });
    pin(a.digest);
    await expectCode(u.as.mutation(ops.approve, a), "INVALID_ARGUMENT");
  }
  pin(d.key.digest);
  vi.setSystemTime(new Date("2026-12-17T06:00:00Z"));
  await expectCode(d.apply(), "INVALID_ARGUMENT");
  expect((await state(d.t)).workers).toHaveLength(0);
});

test("the original approving actor can recover a lost ID without re-enabling writes", async () => {
  const d = await prepare();
  const q = { digest: d.key.digest };
  const other = await addMember(d.t, "admin");
  const before = await state(d.t);
  pin();
  expect(await d.as.query(ops.recover, q)).toBe(d.key.approvalId);
  await expectCode(other.as.query(ops.recover, q), "INVALID_ARGUMENT");
  await expectCode(d.apply(), "FORBIDDEN");
  expect(await state(d.t)).toEqual(before);
  pin(d.key.digest);
  await d.apply();
  pin();
  expect(await d.apply()).toEqual({ created: 0, active: 72, inactive: 12 });
  expect(await d.as.query(ops.recover, q)).toBe(d.key.approvalId);
});

test("revocation prevents ID recovery and all other operations even with time left on the session", async () => {
  const d = await prepare();
  await d.t.run(ctx => ctx.db.patch(d.memberId, { sessionRevokedAt: Date.now() + 1000 }));
  const before = await state(d.t);
  for (const call of [
    () => d.as.mutation(ops.approve, approval()), d.apply, d.receipt, d.retire,
    () => d.as.query(ops.recover, { digest: d.key.digest }),
  ]) await expectCode(call(), "UNAUTHENTICATED");
  expect(await state(d.t)).toEqual(before);
});

test("session expiration is enforced on all import operations before cleanup", async () => {
  const d = await prepare();
  await d.t.run(ctx => ctx.db.patch(d.sessionId, { expirationTime: Date.now() }));
  const before = await state(d.t);
  for (const call of [
    () => d.as.mutation(ops.approve, approval()), d.apply, d.receipt, d.retire,
    () => d.as.query(ops.recover, { digest: d.key.digest }),
  ]) await expectCode(call(), "UNAUTHENTICATED");
  expect(await state(d.t)).toEqual(before);
  await d.t.mutation(internal.access.expireSessions, {});
  await expectCode(d.apply(), "UNAUTHENTICATED");
});

test.each(["inactive", "receipt", "ahead", "no heartbeat", "purge", "history", "schedule job", "recompute job", "kiosk PIN failure", "worker", "counter"])(
  "non-virgin target blocks a pending commit (%s)", async kind => {
    const d = await prepare();
    if (kind === "purge" || kind === "counter") {
      await d.t.run(ctx => ctx.db.insert("rosterCounter", {
        key: "roster", value: kind === "purge" ? 0 : 1, lastPurgeSequence: kind === "purge" ? 99 : null,
      }));
    } else if (kind === "schedule job") {
      await d.t.run(ctx => ctx.db.insert("settings", { key: "factory", timezone: target.timezone, factoryName: "", forwardJobs: 1 }));
    } else if (kind === "recompute job") {
      // A failed chain keeps its row (scheduledId null) and is still unfinished work.
      await d.t.run(ctx => ctx.db.insert("recomputeJobs", {
        step: { kind: "batch", dates: ["2026-01-01"], cursor: null, forward: true }, scheduledId: null, startedAt: 1, updatedAt: 1,
      }));
    } else if (kind === "kiosk PIN failure") {
      // A partial restore can keep the per-kiosk lockout row after the kiosk itself is gone.
      const k = await addKiosk(d.t);
      await d.t.run(async ctx => {
        await ctx.db.insert("kioskPinFailures", { kioskId: k.kioskId, memberId: d.memberId, count: 1, lockedUntil: null, lockouts: 0, updatedAt: 1 });
        await ctx.db.delete(k.kioskId);
      });
    } else if (kind === "worker") {
      await d.t.run(ctx => ctx.db.insert("workers", {
        name: "Synthetic inactive", employeeId: null, department: "", active: false, joinedAt: 1, deactivatedAt: 1,
        rosterSequence: 0, template: null, enrollRequestKey: null, biometricsPurgedAt: null, legacyId: null,
      }));
    } else if (kind === "history") {
      await d.t.run(ctx => lib.audit(ctx, { actor: { kind: "system" }, action: "kiosks.create", targetTable: "kiosks", targetId: "fixture" }));
    } else {
      const k = await addKiosk(d.t);
      if (kind === "inactive") await d.t.run(ctx => ctx.db.patch(k.kioskId, { active: false }));
      if (kind === "receipt") await kioskFetch(d.t, k.token)("/roster", { cursor: null });
      if (kind === "ahead") await d.t.run(ctx => ctx.db.patch(k.kioskId, { rosterAppliedSequence: 99 }));
    }
    const before = await state(d.t);
    await expectCode(d.as.mutation(ops.approve, approval()), "INVALID_ARGUMENT");
    await expectCode(d.apply(), "INVALID_ARGUMENT");
    expect(await state(d.t)).toEqual(before);
  },
);

const health = { cameraOk: true, modelOk: true, livenessAvailable: false, rosterSize: 84, queuedPunches: 1,
  queuedAttempts: 0, quarantinedPunches: 0, lastScanAt: null, degraded: [], softwareVersion: "test", modelVersion: "test" };

test("a stale cursor cannot certify a restored target or be silently lowered", async () => {
  const t = setup();
  const { as } = await addMember(t, "admin");
  const k = await addKiosk(t);
  const post = kioskFetch(t, k.token);
  const receipt = (await post("/roster", { cursor: null })).body.receipt;
  await t.run(ctx => ctx.db.patch(k.kioskId, { rosterAppliedSequence: 99 }));
  await expectCode(as.mutation(ops.approve, approval()), "INVALID_ARGUMENT");
  for (const full of [false, true]) expect((await post("/roster", { cursor: null, full })).status).toBe(409);
  expect((await post("/roster/ack", { receiptId: receipt.id })).status).toBe(409);
  expect((await post("/heartbeat", { health, ntpSynced: true })).body.rosterAppliedSequence).toBeNull();
  expect((await t.run(ctx => ctx.db.get(k.kioskId)))?.rosterAppliedSequence).toBe(99);
  await t.run(ctx => ctx.db.patch(k.kioskId, { rosterAppliedSequence: null, pendingReceipt: { ...receipt, sequence: 1, sinceSequence: null, issuedAt: Date.now() } }));
  expect((await post("/roster/ack", { receiptId: receipt.id })).status).toBe(409);
});

test.each([99, -1, 1.5])("an invalid stored acknowledgment %s cannot confirm a purge", async sequence => {
  const t = setup();
  const { as } = await addMember(t, "admin");
  const k = await addKiosk(t);
  await t.run(async ctx => {
    await ctx.db.insert("rosterCounter", { key: "roster", value: 2, lastPurgeSequence: 1 });
    await ctx.db.patch(k.kioskId, { rosterAppliedSequence: sequence });
  });
  expect((await as.query(api.kiosks.list, {}))[0]).toMatchObject({ rosterAppliedSequence: null, purgePending: true });
  expect((await as.query(api.today.get, { date })).attention).toContainEqual(expect.objectContaining({ kind: "purge", count: 1 }));
  expect((await t.run(ctx => ctx.db.get(k.kioskId)))?.rosterAppliedSequence).toBe(sequence);
});

test("unconfirmed delivery or an offline queue blocks retirement and preserves the delayed event", async () => {
  const d = await prepare();
  await d.apply();
  // Manual punches carry the supervisor's PIN sealed to the server (R-PUNCH-04). Set before the snapshot below.
  useSealingKey();
  await setPin({ as: d.as } as Parameters<typeof setPin>[0]);
  const k = await addKiosk(d.t);
  const post = kioskFetch(d.t, k.token);
  const page = (await post("/roster", { cursor: null })).body;
  await expectCode(d.retire(), "INVALID_ARGUMENT");
  expect((await post("/roster/ack", { receiptId: page.receipt.id })).body.appliedSequence).toBe(84);
  const worker = (await d.receipt()).bindings.find(b => b.approvedActive)!;
  expect((await post("/heartbeat", { health, ntpSynced: true })).status).toBe(200);
  const second = await addMember(d.t, "admin");
  const before = await state(d.t);
  await expectCode(second.as.mutation(ops.retire, { ...d.key, expectedState: "applied", reason: "fixture" }), "INVALID_ARGUMENT");
  const row = await manualRow(k.kioskId, worker.workerId, "in", Date.now(), d.memberId);
  for (const status of ["created", "duplicate"]) expect((await post("/punches", { punches: [row] })).body.results[0].status).toBe(status);
  const saved = await d.t.run(ctx => ctx.db.query("punches").collect());
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ workerId: worker.workerId, occurredAt: row.occurredAt, kioskId: k.kioskId, idempotencyKey: row.key });
  await expectCode(d.retire(), "INVALID_ARGUMENT");
  expect(await state(d.t)).toEqual(before);
  expect(await d.t.run(ctx => ctx.db.query("punches").collect())).toEqual(saved);
});

test("retirement replay requires the same actor, reason, roster, deployment and quiet target", async () => {
  const d = await prepare();
  await d.apply();
  vi.stubEnv("FWG_SHIFTBOARD_DEVICE_FREE_SHA256", undefined);
  await expectCode(d.retire(), "FORBIDDEN");
  pin(d.key.digest);
  vi.stubEnv("CONVEX_CLOUD_URL", "https://synthetic-b.convex.cloud");
  await expectCode(d.retire(), "INVALID_ARGUMENT");
  vi.stubEnv("CONVEX_CLOUD_URL", target.deployment);
  const results = await Promise.all([d.retire(), d.retire(), d.retire()]);
  expect(results.map(r => r.deactivated).sort()).toEqual([0, 0, 72]);
  const saved = await state(d.t);
  expect(saved.audit).toHaveLength(3);
  const other = await addMember(d.t, "admin");
  await expectCode(other.as.mutation(ops.retire, { ...d.key, expectedState: "applied", reason: "Synthetic rollback drill" }), "INVALID_ARGUMENT");
  await expectCode(d.as.mutation(ops.retire, { ...d.key, expectedState: "applied", reason: "changed" }), "INVALID_ARGUMENT");
  expect(await state(d.t)).toEqual(saved);
  const workerId = (await d.receipt()).bindings.find(b => b.approvedActive)!.workerId;
  await d.as.mutation(api.workers.setActive, { workerId, active: true });
  const changed = await state(d.t);
  await expectCode(d.retire(), "INVALID_ARGUMENT");
  expect((await d.receipt()).intact).toBe(false);
  expect(await state(d.t)).toEqual(changed);
});

test.each(["relabel", "applied time", "closed time", "purge", "current", "target missing"])(
  "partial restore is never accepted as a valid retry (%s)", async variant => {
    const d = await prepare();
    await d.apply();
    if (variant === "relabel") await d.retire();
    await d.t.run(async ctx => {
      const id = d.key.approvalId;
      if (variant === "relabel") await ctx.db.patch(id, { state: "applied" });
      if (variant === "applied time") await ctx.db.patch(id, { appliedAt: 1 });
      if (variant === "closed time") await ctx.db.patch(id, { closedAt: 1 });
      if (variant === "current") await ctx.db.patch(id, { current: false });
      if (variant === "target missing") await ctx.db.patch(id, { target: undefined });
      if (variant === "purge") await ctx.db.patch((await lib.rosterCounter(ctx)).doc!._id, { lastPurgeSequence: 1 });
    });
    const before = await state(d.t);
    if (variant === "target missing") await expectCode(d.receipt(), "INVALID_ARGUMENT");
    else expect((await d.receipt()).intact).toBe(false);
    await expectCode(d.apply(), "INVALID_ARGUMENT");
    await expectCode(d.retire(), "INVALID_ARGUMENT");
    expect(await state(d.t)).toEqual(before);
  },
);

test("failure at increment 42 aborts derived shifts, worker rows, counter and approval changes together", async () => {
  const d = await prepare(fixture(), schedule);
  const before = await state(d.t);
  let n = 0;
  const original = lib.bumpRoster;
  const fault = vi.spyOn(lib, "bumpRoster").mockImplementation(async ctx => {
    const next = await original(ctx);
    if (++n === 42) throw new Error("simulated fault");
    return next;
  });
  try { await expect(d.apply()).rejects.toThrow("simulated fault"); }
  finally { fault.mockRestore(); }
  expect(await state(d.t)).toEqual(before);
  expect(await d.t.run(ctx => ctx.db.query("shifts").first())).toBeNull();
  expect(await d.apply()).toMatchObject({ created: 84 });
  expect((await d.as.query(api.closeouts.get, { date })).current.expected).toBe(72);
});

test("failed approval audit and enforced low query budget leave no partial import", async () => {
  const t = setup({ transactionLimits: { databaseQueries: 50 } });
  const { as } = await addMember(t, "admin");
  const original = lib.audit;
  const fault = vi.spyOn(lib, "audit").mockImplementationOnce(async (ctx, row) => {
    await original(ctx, row);
    throw new Error("approval audit fault");
  });
  try { await expect(as.mutation(ops.approve, approval())).rejects.toThrow("approval audit fault"); }
  finally { fault.mockRestore(); }
  expect(await state(t)).toEqual({ workers: [], ledger: [], audit: [], counter: 0 });
  const a = approval();
  const approvalId = await as.mutation(ops.approve, a);
  const before = await state(t);
  await expect(as.mutation(ops.apply, { approvalId, batch: a.batch, digest: a.digest, expectedScheduleDigest: NO_SCHEDULES }))
    .rejects.toThrow(/index ranges/);
  expect(await state(t)).toEqual(before);
});

test("84 scheduled active rows with maximum multibyte text stay within emulator transaction limits", async () => {
  const b = fixture();
  for (const [i, row] of b.rows.entries()) {
    const text = "工".repeat(197) + String(i).padStart(3, "0");
    Object.assign(row, { name: text, sourceId: text, department: text, employeeId: text, active: true, sourceActive: true });
  }
  const d = await prepare(b, schedule);
  expect(await d.apply()).toEqual({ created: 84, active: 84, inactive: 0 });
  expect((await d.receipt()).intact).toBe(true);
  expect((await d.as.query(api.closeouts.get, { date })).current.expected).toBe(84);
});

test("bulk deactivation or individual reactivation never permits replay, retirement or receipt repair", async () => {
  const { as, t, receipt, apply, retire } = await prepare();
  await apply();
  const original = await receipt();
  expect(original.intact).toBe(true);
  const target = (await as.query(api.workers.list, { includeInactive: true })).find(w => w.active)!;
  const workerId = target.workerId;
  const request = { workerId, expectedRosterSequence: target.rosterSequence! };
  expect(await as.mutation(api.workers.deactivateReviewed, request)).toBe("deactivated");
  for (const restored of [false, true]) {
    if (restored) await as.mutation(api.workers.setActive, { workerId, active: true });
    const before = await state(t);
    expect(await receipt()).toMatchObject({ state: "applied", intact: false, bindings: original.bindings });
    await expectCode(apply(), "INVALID_ARGUMENT");
    await expectCode(retire(), "INVALID_ARGUMENT");
    expect(await as.mutation(api.workers.deactivateReviewed, request)).toBe(restored ? "changed" : "inactive");
    expect(await state(t)).toEqual(before);
  }
});

test("header-only readiness requires the same admin and a current session, and never creates an approval", async () => {
  const t = setup();
  const admin = await addMember(t, "admin");
  const other = await addMember(t, "admin");
  const a = approval();
  const args = readinessArgs(a.batch);
  const check = () => admin.as.query(ops.readiness, args);
  expect(await check()).toEqual({
    phase: "ready", reason: null, approvalId: null, digest: a.digest, target, scheduleDigest: NO_SCHEDULES, coverage: null,
  });
  expect(await admin.as.query(ops.readiness, { ...args, rowsHash: "a".repeat(64) })).toMatchObject({ phase: "blocked", reason: "not-enabled" });
  expect(await admin.as.query(ops.readiness, { ...args, rowsHash: "x" })).toMatchObject({ phase: "blocked", reason: "invalid", digest: null });
  expect((await state(t)).ledger).toHaveLength(0);
  const id = await admin.as.mutation(ops.approve, a);
  expect(await check()).toEqual({
    phase: "approved", reason: null, approvalId: id, digest: a.digest, target, scheduleDigest: NO_SCHEDULES,
    coverage: { scheduled: 0, unscheduled: 72, inactive: 12 },
  });
  expect(await other.as.query(ops.readiness, args)).toMatchObject({ phase: "blocked", reason: "occupied", approvalId: null });
  pin(undefined);
  expect(await check()).toMatchObject({ phase: "blocked", reason: "not-enabled", approvalId: id });
  await t.run(ctx => ctx.db.patch(admin.sessionId, { expirationTime: Date.now() }));
  await expectCode(check(), "UNAUTHENTICATED");
});

test("schedule removal cannot turn an approved projected shift into zero coverage after rebuild", async () => {
  vi.useRealTimers();
  vi.useFakeTimers();
  clock("06:00");
  const t = setup({ transactionLimits: true });
  const { as } = await addMember(t, "admin");
  const review = approval();
  const check = () => as.query(ops.readiness, readinessArgs(review.batch));
  const before = await check();
  const scheduleId = await schedule(t);
  await expectCode(as.mutation(ops.approve, { ...review, expectedScheduleDigest: before.scheduleDigest! }), "INVALID_ARGUMENT");
  const confirmed = (await check()).scheduleDigest!;
  const approvalId = await as.mutation(ops.approve, { ...review, expectedScheduleDigest: confirmed });
  expect((await check()).coverage).toEqual({ scheduled: 72, unscheduled: 0, inactive: 12 });
  const key = { approvalId, digest: review.digest };
  await as.mutation(api.schedules.remove, { scheduleId });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(await check()).toMatchObject({ phase: "reconcile", reason: "schedule-changed", approvalId, scheduleDigest: null });
  const after = await schedulesNow(t);
  for (const expectedScheduleDigest of [confirmed, after]) {
    await expectCode(as.mutation(ops.apply, { ...key, batch: review.batch, expectedScheduleDigest }), "INVALID_ARGUMENT");
    await expectCode(as.mutation(ops.approve, { ...review, expectedScheduleDigest }), "INVALID_ARGUMENT");
  }
  expect((await state(t)).workers).toHaveLength(0);
  expect(await as.mutation(ops.retire, { ...key, expectedState: "approved", reason: "Schedule changed" })).toEqual({ deactivated: 0 });
  expect(await check()).toMatchObject({ phase: "blocked", reason: "consumed" });
});
