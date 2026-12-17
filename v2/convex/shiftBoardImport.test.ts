import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { directoryDigest, type ReviewedDirectory } from "../domain/shiftBoardImport";
import { reviewedBatch } from "../scripts/rehearse-import";
import { api } from "./_generated/api";
import * as lib from "./lib";
import { addMember, addSchedule, expectCode, setup, type T } from "./test.helpers";

const ops = api.shiftBoardImport;
const read = (file: string) => readFileSync(new URL("../spec/fixtures/restartable/" + file, import.meta.url), "utf8");
const fixture = (): ReviewedDirectory => reviewedBatch(read("input.json"), read("review.json"), "2026-12-16");
function approval(batch = fixture()) {
  return { batch, digest: directoryDigest(batch), ownerApproved: true as const };
}
const pin = (digest?: string) => vi.stubEnv("FWG_SHIFTBOARD_APPROVED_SHA256", digest);
beforeEach(() => { pin(approval().digest); });
afterEach(() => { vi.unstubAllEnvs(); });

async function prepare(batch = fixture()) {
  const t = setup({ transactionLimits: true });
  const { as, memberId } = await addMember(t, "admin");
  const a = approval(batch);
  pin(a.digest);
  const approvalId = await as.mutation(ops.approve, a);
  const key = { approvalId, digest: a.digest };
  const apply = () => as.mutation(ops.apply, { ...key, batch });
  const receipt = () => as.query(ops.receipt, key);
  const retire = () => as.mutation(ops.retire, { ...key, expectedState: "applied", reason: "Synthetic rollback drill" });
  return { t, as, memberId, key, batch, apply, receipt, retire };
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
  const { t, as, memberId, apply, receipt } = await prepare(b);
  await addSchedule(t, { start: "07:00", end: "15:00" });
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
  const results = await Promise.all(ids.map(approvalId => as.mutation(ops.apply, { approvalId, digest: a.digest, batch: a.batch })));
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
      (b: ReviewedDirectory) => { b.reviewHash = "a".repeat(64); },
      (b: ReviewedDirectory) => { b.inputHash = "b".repeat(64); },
      (b: ReviewedDirectory) => { b.asOf = "2026-12-15"; },
      (b: ReviewedDirectory) => { b.rows[0].active = !b.rows[0].active; },
      (b: ReviewedDirectory) => { b.rows[0].sourceId += "x"; },
      (b: ReviewedDirectory) => { b.rows[0].name += " edited"; },
    ]) {
      const changed = structuredClone(batch);
      change(changed);
      await expectCode(as.mutation(ops.apply, { ...key, batch: changed }), "INVALID_ARGUMENT");
      await expectCode(as.mutation(ops.apply, { ...key, digest: directoryDigest(changed), batch: changed }), "INVALID_ARGUMENT");
      pin(directoryDigest(changed));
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
    (b: ReviewedDirectory) => { Object.assign(b.rows[0], { legacyId: "unreviewed" }); },
  ]) {
    const b = fixture();
    change(b);
    await expect(as.mutation(ops.approve, approval(b))).rejects.toThrow();
  }
  for (const duplicate of [" ab-01 ", "AB01"]) {
    const b = fixture();
    b.rows[0].employeeId = "AB-01";
    b.rows[83].employeeId = duplicate;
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
    await expectCode(caller.mutation(ops.approve, approval(batch)), code);
    await expectCode(caller.mutation(ops.apply, { ...key, batch }), code);
    await expectCode(caller.query(ops.receipt, key), code);
    await expectCode(caller.mutation(ops.retire, { ...key, expectedState: "applied", reason: "test" }), code);
  }
  await expectCode(second.as.mutation(ops.apply, { ...key, batch }), "FORBIDDEN");
  await t.run(ctx => ctx.db.patch(memberId, { active: false }));
  await expectCode(apply(), "UNAUTHENTICATED");
  expect((await state(t)).workers).toHaveLength(0);
  expect(await second.as.query(ops.receipt, key)).toMatchObject({ state: "approved", bindings: [] });
});

test("cancelling an unused approval blocks stale retries and allows a separately reviewed replacement", async () => {
  const { as, key, batch, apply, receipt } = await prepare();
  await expectCode(as.mutation(ops.retire, { ...key, expectedState: "applied", reason: " " }), "INVALID_ARGUMENT");
  await expectCode(as.mutation(ops.retire, { ...key, expectedState: "applied", reason: "wrong state" }), "INVALID_ARGUMENT");
  expect(await as.mutation(ops.retire, { ...key, expectedState: "approved", reason: "cancel" })).toEqual({ deactivated: 0 });
  expect(await receipt()).toMatchObject({ state: "cancelled", bindings: [] });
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
  await expectCode(as.mutation(ops.apply, { ...key, batch: a.batch }), "FORBIDDEN");
  expect((await state(t)).workers).toHaveLength(0);
  expect(await as.query(ops.receipt, key)).toMatchObject({ state: "approved", bindings: [] });
  pin(a.digest);
  await as.mutation(ops.apply, { ...key, batch: a.batch });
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
