import { expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { addDays, wallTimeToInstant } from "../domain/time";
import { recomputeWorker } from "./engine";
import * as lib from "./lib";
import { addMember, addSchedule, addWorker, expectCode, setup, unit, type T } from "./test.helpers";

const snapshot = (t: T) => t.run(async ctx => ({
  workers: await ctx.db.query("workers").take(12),
  audit: await ctx.db.query("auditLog").take(12),
  counter: await lib.rosterCounter(ctx),
  punches: await ctx.db.query("punches").take(12),
  shifts: await ctx.db.query("shifts").take(12),
  corrections: await ctx.db.query("corrections").take(12),
}));

async function prepare() {
  const t = setup({ transactionLimits: true });
  const { as, memberId } = await addMember(t, "admin");
  const workerId = await addWorker(t, { name: "Synthetic A", template: unit(0), joinedAt: 0 });
  const other = await addWorker(t, { name: "Synthetic A" });
  const review = async () => {
    const rows = await as.query(api.workers.list, { includeInactive: true });
    return { workerId, expectedRosterSequence: rows.find(w => w.workerId === workerId)!.rosterSequence! };
  };
  const args = await review();
  const send = () => as.mutation(api.workers.deactivateReviewed, args);
  return { as, memberId, t, workerId, other, args, send, review };
}

test("only the reviewed ID changes, with the existing audit, counter, recompute, history and template semantics", async () => {
  const { as, t, memberId, workerId, other, send } = await prepare();
  await as.mutation(api.corrections.create, {
    workerId, date: "2026-01-10", action: "add_in", occurredAt: Date.parse("2026-01-10T15:00:00Z"), reason: "Synthetic history",
  });
  await t.run(ctx => ctx.db.insert("punches", {
    workerId, factoryDate: "2026-01-10", occurredAt: Date.parse("2026-01-10T22:00:00Z"), receivedAt: 0,
    type: "out", source: "import", idempotencyKey: "synthetic-history", kioskId: null,
    score: null, margin: null, liveness: "not_checked", supervisorId: null, clockTrust: "ok", modelVersion: null, legacyId: null,
  }));
  const before = await snapshot(t);
  expect(before.punches).toHaveLength(1);
  expect(before.corrections).toHaveLength(1);
  expect(before.shifts.length).toBeGreaterThan(0);
  expect(await send()).toBe("deactivated");
  const after = await snapshot(t);
  expect(after.workers.find(w => w._id === workerId)).toEqual({
    ...before.workers.find(w => w._id === workerId),
    active: false, deactivatedAt: expect.any(Number), rosterSequence: before.counter.value + 1,
  });
  expect(after.workers.find(w => w._id === other)).toEqual(before.workers.find(w => w._id === other));
  expect(after.counter.value).toBe(before.counter.value + 1);
  expect(after.corrections).toEqual(before.corrections);
  expect(after.punches).toEqual(before.punches);
  expect(after.shifts).toEqual(before.shifts);
  expect(after.audit.slice(before.audit.length)).toEqual([expect.objectContaining({
    actorKind: "member", actorMemberId: memberId, targetTable: "workers", targetId: workerId, action: "workers.deactivate",
  })]);
  expect((await as.query(api.workers.list, {})).map(w => w.workerId)).toEqual([other]);
  expect(await as.query(api.workers.list, { includeInactive: true })).toContainEqual(
    expect.objectContaining({ workerId, active: false, enrolled: true }));
  await as.mutation(api.workers.setActive, { workerId, active: true });
  expect(await t.run(ctx => ctx.db.get(workerId))).toMatchObject({
    active: true, deactivatedAt: null, template: before.workers.find(w => w._id === workerId)!.template,
  });
});

test("concurrent submissions, a lost response and retries cause just one audit and one roster bump", async () => {
  const { t, send } = await prepare();
  const before = await snapshot(t);
  expect((await Promise.all([send(), send()])).sort()).toEqual(["deactivated", "inactive"]);
  const after = await snapshot(t);
  expect(after.audit).toHaveLength(1);
  expect(after.counter.value).toBe(before.counter.value + 1);
  expect(await send()).toBe("inactive");
  expect(await snapshot(t)).toEqual(after);
});

test.each(["edit", "reactivate", "inactive", "missing"] as const)("guarded worker changed after review (%s)", async mode => {
  const { as, t, workerId, send, review, args } = await prepare();
  if (mode === "edit") await as.mutation(api.workers.update, { workerId, expectedSequence: args.expectedRosterSequence, name: "Revised" });
  if (mode === "missing") await t.run(ctx => ctx.db.delete(workerId));
  if (mode === "inactive" || mode === "reactivate") await as.mutation(api.workers.setActive, { workerId, active: false });
  if (mode === "reactivate") await as.mutation(api.workers.setActive, { workerId, active: true });
  const before = await snapshot(t);
  expect(await send()).toBe(mode === "edit" || mode === "reactivate" ? "changed" : mode);
  expect(await snapshot(t)).toEqual(before);
  if (mode === "edit" || mode === "reactivate") {
    expect(await as.mutation(api.workers.deactivateReviewed, await review())).toBe("deactivated");
  }
});

test("authorization is checked on every call, including after an admin loses access", async () => {
  const { t, args, memberId, send } = await prepare();
  const viewer = await addMember(t, "viewer");
  const supervisor = await addMember(t, "supervisor");
  const gated = await addMember(t, "admin", { mustChangePassword: true });
  for (const [caller, code] of [[t, "UNAUTHENTICATED"], [viewer.as, "FORBIDDEN"],
    [supervisor.as, "FORBIDDEN"], [gated.as, "PASSWORD_CHANGE_REQUIRED"]] as const) {
    await expectCode(caller.mutation(api.workers.deactivateReviewed, args), code);
    await expectCode(caller.query(api.workers.list, { includeInactive: true }), code);
  }
  expect((await supervisor.as.query(api.workers.list, {}))[0]).not.toHaveProperty("rosterSequence");
  await t.run(ctx => ctx.db.patch(memberId, { role: "supervisor" }));
  await expectCode(send(), "FORBIDDEN");
  expect((await snapshot(t)).audit).toEqual([]);
});

test("a later failed transaction cannot undo an earlier one and can be retried independently", async () => {
  const { as, t, other, send } = await prepare();
  const second = { workerId: other, expectedRosterSequence: 2 };
  expect(await send()).toBe("deactivated");
  const before = await snapshot(t);
  const fault = vi.spyOn(lib, "audit").mockRejectedValueOnce(new Error("synthetic audit fault"));
  try {
    await expect(as.mutation(api.workers.deactivateReviewed, second)).rejects.toThrow("synthetic audit fault");
  } finally { fault.mockRestore(); }
  expect(await snapshot(t)).toEqual(before);
  expect(await as.mutation(api.workers.deactivateReviewed, second)).toBe("deactivated");
  expect((await snapshot(t)).audit).toHaveLength(2);
});

test("reviewed and individual deactivation recompute today's scheduled shift identically", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(Date.parse("2026-12-09T15:00:00Z"));
    const { as, t, other, send } = await prepare();
    await addSchedule(t, { start: "07:00", end: "15:30" });
    await t.mutation(internal.engine.recomputeBatch, { dates: ["2026-12-09"], cursor: null });
    expect((await snapshot(t)).shifts.map(s => s.arrival)).toEqual(["missing", "missing"]);
    await as.mutation(api.workers.setActive, { workerId: other, active: false });
    await send();
    expect((await snapshot(t)).shifts).toEqual([]);
  } finally { vi.useRealTimers(); }
});

test.each([1, 100, 101, 125])("all %i future shifts recalculate with closeout protection", async size => {
  vi.useFakeTimers();
  try {
    const today = "2026-01-01";
    vi.setSystemTime(Date.parse(today + "T15:00:00Z"));
    const { t, workerId, as, send } = await prepare();
    await addSchedule(t, { start: "07:00", end: "15:00" });
    const dates = Array.from({ length: size }, (_, i) => addDays(today, i + 1));
    for (let start = 0; start < size; start += 20) {
      const chunk = dates.slice(start, start + 20);
      await t.run(async ctx => {
        for (const factoryDate of chunk) {
          await ctx.db.insert("punches", {
            workerId, factoryDate, occurredAt: wallTimeToInstant(factoryDate, "07:00", "America/Chicago"),
            receivedAt: 0, type: "in", source: "import", idempotencyKey: factoryDate, kioskId: null,
            score: null, margin: null, liveness: "not_checked", supervisorId: null,
            clockTrust: "ok", modelVersion: null, legacyId: null,
          });
        }
        await recomputeWorker(ctx, workerId, chunk);
      });
    }
    const jobs = () => t.run(async ctx => (await ctx.db.query("recomputeJobs").collect()).length);
    const future = () => t.run(ctx => ctx.db.query("shifts")
      .withIndex("by_worker_date", q => q.eq("workerId", workerId).gt("factoryDate", today)).take(size + 1));
    expect(await send()).toBe("deactivated");
    expect(await jobs()).toBe(1);
    expect(await send()).toBe("inactive");
    expect(await jobs()).toBe(1);
    await expectCode(as.mutation(api.closeouts.save, {
      date: today, action: "complete", expectedRevision: null, notes: "Synthetic closeout",
      expectedReviewDigest: (await as.query(api.closeouts.get, { date: today })).reviewDigest,
    }), "INVALID_ARGUMENT");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await jobs()).toBe(0);
    const deactivated = await future();
    expect(deactivated.map(s => s.factoryDate)).toEqual(dates);
    expect(deactivated.every(s => s.arrival === "no_arrival_checks")).toBe(true);
    await as.mutation(api.workers.setActive, { workerId, active: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await jobs()).toBe(0);
    expect((await future()).map(s => s.arrival)).toEqual(dates.map(() => "on_time"));
  } finally { vi.useRealTimers(); }
}, 15000);
