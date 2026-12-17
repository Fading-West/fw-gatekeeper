// Backend reliability: self-healing recompute tracking (R-CLOSE-04, R-SYS-01), kiosk write coalescing (R-KIOSK-04),
// no-op recompute writes (R-EXC-02), bounded reads (R-HOURS-04, CONTRACT 5.5), attempt retention (R-RETAIN-01),
// and in-progress shifts in the hours export (R-HOURS-05).
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { C } from "../domain/constants";
import { IN_PROGRESS_NOTE, hoursNote } from "../domain/csv";
import { addDays } from "../domain/time";
import { joinPages, nextCursors, type Cursor } from "../web/src/lib/hours";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { addKiosk, addMember, addSchedule, addWorker, expectCode, kioskFetch, punchRow, setup, type T } from "./test.helpers";

const D = "2026-12-09";
const at = (iso: string) => Date.parse(iso);
const HEALTH = {
  cameraOk: true, modelOk: true, livenessAvailable: false, rosterSize: 1, queuedPunches: 0, queuedAttempts: 0, quarantinedPunches: 0,
  lastScanAt: null, degraded: [], softwareVersion: "2.0.0", modelVersion: C.face.modelVersion,
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function world(t: T, now: string) {
  vi.setSystemTime(at(now));
  const admin = await addMember(t, "admin");
  const sup = await addMember(t, "supervisor");
  const k = await addKiosk(t);
  await kioskFetch(t, k.token)("/heartbeat", { ntpSynced: true, health: HEALTH });
  const punch = async (workerId: Id<"workers">, type: "in" | "out", iso: string) => {
    const r = await kioskFetch(t, k.token, Date.now())("/punches", { punches: [punchRow(workerId, type, at(iso))] });
    return r.body.results[0].punchId as Id<"punches">;
  };
  /** The engine cron: tick plus the batch pages it schedules. */
  const tick = async () => {
    await t.mutation(internal.engine.tick, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  };
  const complete = async (date = D) => {
    const view = await sup.as.query(api.closeouts.get, { date });
    return sup.as.mutation(api.closeouts.save, {
      date, expectedRevision: view.revision, action: "complete", notes: "checked", acknowledge: true, blockerDigest: view.blockerDigest,
      expectedReviewDigest: view.reviewDigest,
    });
  };
  return { admin, sup, punch, tick, complete, kiosk: k };
}

/** A second row for (worker, date): the engine's `.unique()` read then throws, like any bug in a scheduled step. */
const duplicateRow = (t: T, workerId: Id<"workers">, date: string) => t.run(async (ctx) => {
  const row = await ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", date)).first();
  const fields: Partial<Doc<"shifts">> = { ...row! };
  delete fields._id;
  delete fields._creationTime;
  return ctx.db.insert("shifts", fields as Omit<Doc<"shifts">, "_id" | "_creationTime">);
});

describe("recompute chains never lock closeout (R-CLOSE-04, R-SYS-01)", () => {
  test("a failed schedule-change recompute stops blocking closeout, is shown, and an admin can restart it", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T14:00:00Z"); // D 08:00, no schedules yet
    const broken = await addWorker(t, { name: "Broken" });
    const fine = await addWorker(t, { name: "Fine" });
    await w.punch(broken, "in", "2026-12-09T13:00:00Z");
    const dup = await duplicateRow(t, broken, D);
    await w.admin.as.mutation(api.schedules.create, { name: "Day", days: [0, 1, 2, 3, 4, 5, 6], start: "07:00", end: "15:30" });
    expect(await w.sup.as.query(api.jobs.status, {})).toEqual({ running: 1, stopped: 0, stoppedSince: null });
    await expectCode(w.complete(), "INVALID_ARGUMENT"); // still running: the new schedule's arrivals are not stored yet
    await t.finishAllScheduledFunctions(vi.runAllTimers); // the batch page throws

    expect(await w.complete()).toEqual({ revision: 1, status: "completed" });
    expect(await w.sup.as.query(api.jobs.status, {})).toMatchObject({ running: 0, stopped: 1 });
    const today = await w.sup.as.query(api.today.get, { date: D });
    expect(today.attention[0]).toMatchObject({ kind: "system", severity: "critical", href: "/settings" });

    await t.run((ctx) => ctx.db.delete(dup)); // the cause is fixed
    await expectCode(w.sup.as.mutation(api.jobs.retry, {}), "FORBIDDEN");
    expect(await w.admin.as.mutation(api.jobs.retry, {})).toEqual({ restarted: 1 });
    expect(await w.sup.as.query(api.jobs.status, {})).toMatchObject({ running: 1, stopped: 0 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await w.sup.as.query(api.jobs.status, {})).toEqual({ running: 0, stopped: 0, stoppedSince: null });
    expect(await t.run((ctx) => ctx.db.query("recomputeJobs").collect())).toEqual([]);
    const rows = await t.run((ctx) => ctx.db.query("shifts").withIndex("by_date", (q) => q.eq("factoryDate", D)).collect());
    expect(rows.find((r) => r.workerId === fine)).toMatchObject({ arrival: "missing" });
    expect(rows.find((r) => r.workerId === broken)).toMatchObject({ arrival: "on_time" });
    expect((await w.sup.as.query(api.today.get, { date: D })).attention.some((a) => a.kind === "system")).toBe(false);
    const audit = await t.run((ctx) => ctx.db.query("auditLog").withIndex("by_table_action", (q) => q.eq("targetTable", "recomputeJobs")).collect());
    expect(audit.map((a) => a.action)).toEqual(["recompute.retry"]);
  });

  test("a failed per-worker later-dates chain stops blocking closeout too", async () => {
    const t = setup();
    const w = await world(t, "2026-12-10T14:00:00Z");
    const workerId = await addWorker(t);
    await w.punch(workerId, "in", "2026-12-10T14:00:00Z"); // a row on D+1
    vi.setSystemTime(at("2026-12-09T14:00:00Z")); // back on D
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null });
    await duplicateRow(t, workerId, "2026-12-10");
    await w.admin.as.mutation(api.schedules.create, { name: "Day", days: [0, 1, 2, 3, 4, 5, 6], start: "07:00", end: "15:30" });
    vi.runOnlyPendingTimers();
    await t.finishInProgressScheduledFunctions(); // the worker page ran and started the worker's chain
    expect(await w.sup.as.query(api.jobs.status, {})).toMatchObject({ running: 1, stopped: 0 });
    await expectCode(w.complete(), "INVALID_ARGUMENT");
    await t.finishAllScheduledFunctions(vi.runAllTimers); // the worker's chain throws on D+1
    expect(await w.sup.as.query(api.jobs.status, {})).toMatchObject({ running: 0, stopped: 1 });
    expect((await w.complete()).status).toBe("completed");
  });

  test("forward recomputes do not write the settings singleton every punch upload reads", async () => {
    const t = setup();
    const w = await world(t, "2026-12-10T14:00:00Z");
    await w.admin.as.mutation(api.settings.update, { factoryName: "Main plant" });
    const workerId = await addWorker(t);
    await w.punch(workerId, "in", "2026-12-10T14:00:00Z");
    vi.setSystemTime(at("2026-12-09T14:00:00Z"));
    const before = await t.run((ctx) => ctx.db.query("settings").unique());
    await w.admin.as.mutation(api.schedules.create, { name: "Day", days: [0, 1, 2, 3, 4, 5, 6], start: "07:00", end: "15:30" });
    expect(await t.run((ctx) => ctx.db.query("settings").unique())).toEqual(before);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run((ctx) => ctx.db.query("settings").unique())).toEqual(before);
  });
});

/** `n` tracked chains whose current step was canceled, i.e. stopped (R-SYS-01). */
const stoppedJobs = (t: T, workerId: Id<"workers">, n: number) => t.run(async (ctx) => {
  const scheduledId = await ctx.scheduler.runAfter(60_000, internal.engine.recomputeWorkerLater, { workerId, after: D });
  await ctx.scheduler.cancel(scheduledId);
  for (let i = 0; i < n; i++) {
    await ctx.db.insert("recomputeJobs", { step: { kind: "worker", workerId, after: D }, scheduledId, startedAt: Date.now(), updatedAt: Date.now() });
  }
});
const pendingSteps = (t: T) => t.run(async (ctx) =>
  (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.state.kind === "pending"));
const retryAudits = (t: T) => t.run((ctx) => ctx.db.query("auditLog").withIndex("by_table_action", (q) => q.eq("targetTable", "recomputeJobs")).collect());

describe("restarting stopped recomputes (R-SYS-01)", () => {
  test("a multi-page schedule-change recompute resumes at the page that failed, from its stored cursor", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T14:00:00Z"); // D 08:00, no schedules yet
    const workers: Id<"workers">[] = [];
    for (let i = 0; i < C.engine.recomputeBatchWorkers + 5; i++) workers.push(await addWorker(t, { name: `W${String(i).padStart(2, "0")}` }));
    const [firstPage, lastPage] = [workers[0], workers[workers.length - 1]];
    await w.punch(lastPage, "in", "2026-12-09T13:00:00Z");
    const dup = await duplicateRow(t, lastPage, D);
    await w.admin.as.mutation(api.schedules.create, { name: "Day", days: [0, 1, 2, 3, 4, 5, 6], start: "07:00", end: "15:30" });
    vi.runOnlyPendingTimers();
    await t.finishInProgressScheduledFunctions(); // page 1 ran
    // A punch stored without a recompute: page 1's worker shows whether page 1 runs again.
    await t.run((ctx) => ctx.db.insert("punches", {
      workerId: firstPage, kioskId: w.kiosk.kioskId, type: "in", source: "face", occurredAt: at("2026-12-09T13:00:00Z"), receivedAt: 0, factoryDate: D,
      idempotencyKey: "sentinel", score: 0.7, margin: 0.2, liveness: "not_checked", supervisorId: null, clockTrust: "ok", modelVersion: null, legacyId: null,
    }));
    await t.finishAllScheduledFunctions(vi.runAllTimers); // page 2 throws
    const [job] = await t.run((ctx) => ctx.db.query("recomputeJobs").collect());
    expect(job.step).toMatchObject({ kind: "batch", dates: [D], forward: true });
    const cursor = job.step.kind === "batch" ? job.step.cursor : null;
    expect(cursor).not.toBeNull();

    await t.run((ctx) => ctx.db.delete(dup));
    expect(await w.admin.as.mutation(api.jobs.retry, {})).toEqual({ restarted: 1 });
    expect((await pendingSteps(t)).map((f) => [f.name, (f.args[0] as { cursor: string | null }).cursor])).toEqual([["engine:recomputeBatch", cursor]]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run((ctx) => ctx.db.query("recomputeJobs").collect())).toEqual([]);
    const rows = new Map((await t.run((ctx) => ctx.db.query("shifts").withIndex("by_date", (q) => q.eq("factoryDate", D)).collect())).map((r) => [r.workerId, r]));
    expect(rows.get(lastPage)).toMatchObject({ arrival: "on_time" });
    expect(workers.slice(C.engine.recomputeBatchWorkers, -1).map((id) => rows.get(id)?.arrival)).toEqual(Array(4).fill("missing"));
    expect(rows.get(firstPage)).toMatchObject({ arrival: "missing", punchCount: 0 }); // page 1 did not run again
  });

  test("a retry schedules at most engine.retryBatchJobs restarts per transaction and audits only when something stopped", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T14:00:00Z");
    const workerId = await addWorker(t);
    expect(await w.admin.as.mutation(api.jobs.retry, {})).toEqual({ restarted: 0 });
    expect(await retryAudits(t)).toEqual([]);

    const n = 2 * C.engine.retryBatchJobs + 5;
    await stoppedJobs(t, workerId, n);
    expect(await w.sup.as.query(api.jobs.status, {})).toMatchObject({ running: 0, stopped: n });
    expect(await w.admin.as.mutation(api.jobs.retry, {})).toEqual({ restarted: n });
    const scheduled = await pendingSteps(t);
    expect(scheduled.length).toBe(C.engine.retryBatchJobs + 1);
    expect(scheduled.filter((f) => f.name === "jobs:retryRest")).toHaveLength(1);
    // The chains still queued for the continuation hold up closeout like the restarted ones (R-CLOSE-04).
    expect(await w.sup.as.query(api.jobs.status, {})).toEqual({ running: n, stopped: 0, stoppedSince: null });
    await expectCode(w.complete(), "INVALID_ARGUMENT");
    vi.runOnlyPendingTimers();
    await t.finishInProgressScheduledFunctions(); // the first restarts and the next chunk
    expect((await pendingSteps(t)).length).toBe(C.engine.retryBatchJobs + 1);
    expect(await w.sup.as.query(api.jobs.status, {})).toMatchObject({ running: n - C.engine.retryBatchJobs, stopped: 0 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await w.sup.as.query(api.jobs.status, {})).toEqual({ running: 0, stopped: 0, stoppedSince: null });
    expect(await t.run((ctx) => ctx.db.query("recomputeJobs").collect())).toEqual([]);
    expect((await retryAudits(t)).map((a) => [a.action, JSON.parse(a.details as string).restarted])).toEqual([["recompute.retry", n]]);
    expect((await w.complete()).status).toBe("completed");
  });

  test("chains queued for a retry continuation that fails show as stopped again", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T14:00:00Z");
    const n = C.engine.retryBatchJobs + 3;
    await stoppedJobs(t, await addWorker(t), n);
    await w.admin.as.mutation(api.jobs.retry, {});
    const rest = (await pendingSteps(t)).find((f) => f.name === "jobs:retryRest")!;
    await t.run((ctx) => ctx.scheduler.cancel(rest._id));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await w.sup.as.query(api.jobs.status, {})).toMatchObject({ running: 0, stopped: 3 });
    expect(await w.admin.as.mutation(api.jobs.retry, {})).toEqual({ restarted: 3 });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await w.sup.as.query(api.jobs.status, {})).toEqual({ running: 0, stopped: 0, stoppedSince: null });
  });

  test("a stopped recompute is the first of Today's attention items, however many others there are", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T14:00:00Z");
    for (let i = 0; i < 9; i++) await addKiosk(t); // never connected: critical
    await stoppedJobs(t, await addWorker(t), 1);
    const { attention } = await w.sup.as.query(api.today.get, { date: D });
    expect(attention).toHaveLength(8);
    expect(attention[0]).toMatchObject({ kind: "system", severity: "critical", href: "/settings" });
  });
});

describe("kiosk requests write the kiosk row only on visible change (R-KIOSK-04)", () => {
  test("timestamps refresh at most once per contactWriteMs; status, sync, clock moves and health changes write at once", async () => {
    const t = setup();
    const t0 = at("2026-12-09T14:00:00Z");
    vi.setSystemTime(t0);
    const admin = await addMember(t, "admin");
    const { kioskId, token } = await addKiosk(t);
    const send = (path: string, body: unknown, clockDelta = 0) => kioskFetch(t, token, Date.now() + clockDelta)(path, body);
    const row = () => t.run((ctx) => ctx.db.get(kioskId)) as Promise<Doc<"kiosks">>;
    await send("/heartbeat", { ntpSynced: true, health: HEALTH });
    const first = await row();
    expect(first).toMatchObject({ status: "online", lastSeenAt: t0, clock: { observedAt: t0, ntpSynced: true } });

    vi.setSystemTime(t0 + 30_000); // the next heartbeat, a punch upload and a roster check: nothing visible changed
    await send("/heartbeat", { ntpSynced: true, health: { ...HEALTH, lastScanAt: t0 + 20_000, queuedAttempts: 2 } }, 300);
    await send("/punches", { punches: [] }, 200);
    await send("/attempts", { attempts: [] });
    expect(await row()).toEqual(first);

    vi.setSystemTime(t0 + C.kioskHealth.contactWriteMs);
    await send("/heartbeat", { ntpSynced: true, health: { ...HEALTH, lastScanAt: t0 + 50_000 } });
    const refreshed = await row();
    expect(refreshed).toMatchObject({ lastSeenAt: t0 + C.kioskHealth.contactWriteMs, health: { lastScanAt: t0 + 50_000 } });

    vi.setSystemTime(t0 + C.kioskHealth.contactWriteMs + 5_000);
    await send("/punches", { punches: [] }, C.kioskHealth.clockWriteDeltaMs + 500); // the clock moved
    expect((await row()).clock).toMatchObject({ offsetMs: C.kioskHealth.clockWriteDeltaMs + 500 });
    await send("/heartbeat", { ntpSynced: false, health: HEALTH }, C.kioskHealth.clockWriteDeltaMs + 500); // sync lost
    expect((await row()).clock).toMatchObject({ ntpSynced: false });
    await send("/heartbeat", { ntpSynced: false, health: { ...HEALTH, queuedPunches: 3 } }, C.kioskHealth.clockWriteDeltaMs + 500);
    expect(await row()).toMatchObject({ warnings: ["queued_punches"], health: { queuedPunches: 3 } });
    await send("/heartbeat", { ntpSynced: false, health: { ...HEALTH, queuedPunches: 3 } }, C.clock.maxSkewMs + 1000);
    expect((await row()).warnings).toEqual(["queued_punches", "clock_skew"]);

    // Last contact on the Kiosks page is at most one write interval behind; silence still turns stale then offline.
    const seen = (await admin.as.query(api.kiosks.list, {}))[0].lastSeenAt!;
    expect(Date.now() - seen).toBeLessThanOrEqual(C.kioskHealth.contactWriteMs);
    vi.setSystemTime(seen + C.kioskHealth.onlineMs + 1000);
    await t.mutation(internal.kiosks.refreshStatus, {});
    expect((await row()).status).toBe("stale");
    await send("/heartbeat", { ntpSynced: true, health: HEALTH });
    expect(await row()).toMatchObject({ status: "online", lastSeenAt: Date.now() });
  });
});

describe("the cron does not rewrite unchanged rows (R-EXC-02)", () => {
  test("a tick that changes nothing writes no shift or exception row", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T15:00:00Z"); // 09:00
    await addSchedule(t, { start: "07:00", end: "15:30" });
    await addWorker(t, { name: "Missing" });
    const late = await addWorker(t, { name: "Late" });
    await w.punch(late, "in", "2026-12-09T13:20:00Z");
    await w.tick();
    const snapshot = () => t.run(async (ctx) => ({ shifts: await ctx.db.query("shifts").collect(), exceptions: await ctx.db.query("exceptions").collect() }));
    const before = await snapshot();
    expect(before.exceptions.map((e) => e.type).sort()).toEqual(["late_arrival", "missing_arrival"]);
    vi.setSystemTime(at("2026-12-09T15:05:00Z"));
    await w.tick();
    expect(await snapshot()).toEqual(before);
    // Today still reports when the rows were last evaluated.
    expect((await w.sup.as.query(api.today.get, { date: D })).computedAt).toBe(at("2026-12-09T15:05:00Z"));
  });

  test("an unchanged row still counts as caught up after a scheduled start once the cron has run (S4)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T12:50:00Z"); // 06:50
    await addSchedule(t, { start: "07:00", end: "15:30" });
    const early = await addWorker(t);
    await w.punch(early, "in", "2026-12-09T12:50:00Z");
    await w.tick();
    const row = () => t.run((ctx) => ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", early).eq("factoryDate", D)).unique());
    const computedAt = (await row())!.computedAt;
    vi.setSystemTime(at("2026-12-09T13:02:00Z")); // 07:02: the start passed after the row was evaluated
    await expectCode(w.complete(), "INVALID_ARGUMENT");
    await w.tick();
    expect((await row())!.computedAt).toBe(computedAt); // on time either way: not rewritten
    expect(await w.complete()).toEqual({ revision: 1, status: "completed" });
  });
});

describe("the cron's per-date mark only vouches for rows it evaluated (R-EXC-02, R-CLOSE-04)", () => {
  const Y = addDays(D, -1);
  const exceptionTypes = (t: T, workerId: Id<"workers">, date: string) => t.run(async (ctx) =>
    (await ctx.db.query("exceptions").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", date)).collect())
      .filter((e) => e.status === "open").map((e) => e.type).sort());

  test("a worker deactivated after the tick started, before their batch page, still gets yesterday's missing clock-out", async () => {
    const t = setup();
    const w = await world(t, "2026-12-08T14:55:00Z"); // Y 08:55
    await addSchedule(t, { start: "09:00", end: "17:00" });
    const open = await addWorker(t, { name: "Open" });
    await w.punch(open, "in", "2026-12-08T14:55:00Z");
    vi.setSystemTime(at("2026-12-09T06:05:00Z")); // D 00:05: Y's 17:00 end has passed since the row was evaluated
    await t.mutation(internal.engine.tick, {}); // the worker is active: left to the batch page
    await w.admin.as.mutation(api.workers.setActive, { workerId: open, active: false }); // before that page runs
    await t.finishAllScheduledFunctions(vi.runAllTimers); // the batch skips them and marks Y as evaluated

    expect(await exceptionTypes(t, open, Y)).toEqual(["missing_clock_out"]);
    expect((await w.complete(Y)).status).toBe("completed");
    const closeout = await w.sup.as.query(api.closeouts.get, { date: Y });
    expect(closeout.signed).toMatchObject({ openExceptions: 1 });
  });

  test("a worker reactivated after their batch page passed is still judged on yesterday's shift", async () => {
    const t = setup();
    const w = await world(t, "2026-12-08T12:00:00Z"); // Y 06:00
    await addSchedule(t, { start: "07:00", end: "15:30" });
    const back = await addWorker(t, { name: "Back" }); // first in the batch's order
    for (let i = 0; i < C.engine.recomputeBatchWorkers; i++) await addWorker(t, { name: `Other ${i}` });
    await w.admin.as.mutation(api.workers.setActive, { workerId: back, active: false }); // by mistake, before Y's shift
    vi.setSystemTime(at("2026-12-08T13:20:00Z"));
    await w.punch(back, "in", "2026-12-08T13:20:00Z"); // 07:20: late, but not judged while inactive
    vi.setSystemTime(at("2026-12-08T21:00:00Z"));
    await w.punch(back, "out", "2026-12-08T21:00:00Z"); // 15:00, evaluated before the 15:30 end
    vi.setSystemTime(at("2026-12-09T06:05:00Z")); // D 00:05
    await t.mutation(internal.engine.tick, {});
    vi.runOnlyPendingTimers();
    await t.finishInProgressScheduledFunctions(); // the first batch page ran without them
    await w.admin.as.mutation(api.workers.setActive, { workerId: back, active: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers); // the last page marks Y as evaluated

    // What the next cron pass stores for the active worker, already before closeout can rely on the mark.
    const row = await t.run((ctx) => ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", back).eq("factoryDate", Y)).unique());
    expect(row).toMatchObject({ arrival: "late", minutesLate: 20 });
    expect(await exceptionTypes(t, back, Y)).toContain("late_arrival");
  });

  test("deactivating leaves yesterday's closed rows as the cron does; reactivating recomputes them like the cron", async () => {
    const t = setup();
    const w = await world(t, "2026-12-08T12:00:00Z"); // Y 06:00
    await addSchedule(t, { start: "07:00", end: "15:30" });
    const absent = await addWorker(t, { name: "Absent" });
    vi.setSystemTime(at("2026-12-08T14:00:00Z")); // Y 08:00
    await w.tick();
    vi.setSystemTime(at("2026-12-09T06:05:00Z")); // D 00:05
    await w.tick();
    expect(await exceptionTypes(t, absent, Y)).toEqual(["missing_arrival"]);
    await w.admin.as.mutation(api.workers.setActive, { workerId: absent, active: false });
    await w.tick();
    expect(await exceptionTypes(t, absent, Y)).toEqual(["missing_arrival"]);
    await w.admin.as.mutation(api.workers.setActive, { workerId: absent, active: true });
    expect(await exceptionTypes(t, absent, Y)).toEqual(["missing_arrival"]);
  });
});

/** Shift rows inserted directly (no engine): `punched` workers have a punch every day, the others are only scheduled. */
async function seedRows(t: T, from: string, days: number, punched: number, scheduled: number) {
  const make = (name: string) => t.run((ctx) => ctx.db.insert("workers", {
    name, employeeId: null, department: "", active: true, joinedAt: 0, deactivatedAt: null, rosterSequence: 0, template: null,
    biometricsPurgedAt: null, enrollRequestKey: null, legacyId: null,
  }));
  const withPunch: Id<"workers">[] = [];
  const without: Id<"workers">[] = [];
  for (let i = 0; i < punched; i++) withPunch.push(await make(`P${String(i).padStart(3, "0")}`));
  for (let i = 0; i < scheduled; i++) without.push(await make(`S${String(i).padStart(3, "0")}`));
  for (let d = 0; d < days; d++) {
    const factoryDate = addDays(from, d);
    await t.run(async (ctx) => {
      const base = {
        factoryDate, intervals: [], openInRef: null, openInAt: null, withheld: [], overnightFrom: null, lastOutAt: null, scheduleId: null,
        assignment: "none" as const, minutesLate: null, computedAt: 0,
      };
      for (const workerId of withPunch) {
        await ctx.db.insert("shifts", { ...base, workerId, hoursMs: 8 * 3_600_000, firstInAt: 1, punchCount: 2, arrival: "unscheduled", presence: "out" });
      }
      for (const workerId of without) {
        await ctx.db.insert("shifts", { ...base, workerId, hoursMs: 0, firstInAt: null, punchCount: 0, arrival: "missing", presence: "none" });
      }
    });
  }
  return withPunch;
}

describe("bounded reads (CONTRACT 5.5)", () => {
  test("the hours export reads only rows with a punch, a bounded page at a time, and the pages make the whole export", async () => {
    const t = setup({ transactionLimits: { documentsRead: 4000 } });
    vi.setSystemTime(at("2027-01-01T18:00:00Z"));
    const viewer = await addMember(t, "viewer");
    const from = "2026-12-01";
    const to = addDays(from, 30); // 31 days
    const punched = await seedRows(t, from, 31, 40, 150); // 1240 punched rows among 5890 scheduled-only rows
    const rows = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: { rows: unknown[]; cursor: string | null } = await viewer.as.query(api.records.hours, { from, to, cursor });
      expect(page.rows.length).toBeLessThanOrEqual(C.records.hoursPageRows);
      rows.push(...(page.rows as { factoryDate: string; workerId: string; name: string }[]));
      cursor = page.cursor;
      pages++;
    } while (cursor !== null && pages < 20);
    expect(cursor).toBeNull();
    expect(pages).toBeGreaterThan(1);
    expect(rows).toHaveLength(punched.length * 31);
    expect(new Set(rows.map((r) => `${r.factoryDate}|${r.workerId}`)).size).toBe(rows.length);
    expect(rows.every((r) => r.name.startsWith("P"))).toBe(true);
    const order = rows.map((r) => `${r.factoryDate}|${r.name}`);
    expect(order).toEqual([...order].sort());
    await expectCode(viewer.as.query(api.records.hours, { from, to, cursor: "not a cursor" }), "INVALID_ARGUMENT");
  });

  test("the dashboard's page chain covers a day with more punched rows than a page, and re-follows a page that moved", async () => {
    const t = setup({ transactionLimits: { documentsRead: 4000 } });
    vi.setSystemTime(at("2027-01-01T18:00:00Z"));
    const viewer = await addMember(t, "viewer");
    const from = "2026-12-01";
    const to = "2026-12-02";
    const big = 2 * C.records.hoursPageRows + 50;
    await seedRows(t, from, 1, big, 20);
    await seedRows(t, to, 1, 30, 0);
    /** What useHoursRows does: request every page of the chain, follow the cursors until they settle, then join. */
    const follow = async (start: Cursor[]) => {
      let cursors = start;
      for (let round = 0; round < 10; round++) {
        const pages = await Promise.all(cursors.map((cursor) => viewer.as.query(api.records.hours, { from, to, cursor })));
        const next = nextCursors(cursors, pages);
        if (next === cursors) return { cursors, pages, rows: joinPages(cursors, pages) };
        cursors = next;
      }
      throw new Error("the chain did not settle");
    };
    const first = await follow([null]);
    const inDay = first.cursors.filter((c) => c !== null && (JSON.parse(c) as { d: string; c: string | null }).d === from && JSON.parse(c).c !== null);
    expect(inDay.length).toBe(2); // continued twice within the first day
    expect(first.rows).toHaveLength(big + 30);
    expect(new Set(first.rows!.map((r) => `${r.factoryDate}|${r.workerId}`)).size).toBe(big + 30);
    expect(first.pages.every((p) => p.rows.length <= C.records.hoursPageRows)).toBe(true);

    // A row that sorts before the first page's end moves that page's cursor: the old chain must not be joined.
    const extra = await t.run(async (ctx) => {
      const workerId = await ctx.db.insert("workers", {
        name: "Added", employeeId: null, department: "", active: true, joinedAt: 0, deactivatedAt: null, rosterSequence: 0, template: null,
        biometricsPurgedAt: null, enrollRequestKey: null, legacyId: null,
      });
      await ctx.db.insert("shifts", {
        workerId, factoryDate: from, intervals: [], openInRef: null, openInAt: null, withheld: [], overnightFrom: null, lastOutAt: null, scheduleId: null,
        assignment: "none", minutesLate: null, computedAt: 0, hoursMs: 0, firstInAt: 1, punchCount: 1, arrival: "unscheduled", presence: "out",
      });
      return workerId;
    });
    const moved = await Promise.all(first.cursors.map((cursor) => viewer.as.query(api.records.hours, { from, to, cursor })));
    expect(moved[0].cursor).not.toBe(first.cursors[1]);
    expect(joinPages(first.cursors, moved)).toBeUndefined();
    const again = await follow(first.cursors);
    expect(again.rows).toHaveLength(big + 31);
    expect(new Set(again.rows!.map((r) => `${r.factoryDate}|${r.workerId}`)).size).toBe(big + 31);
    expect(again.rows!.some((r) => r.workerId === extra)).toBe(true);
  });

  test("a day's recognition attempts and scan log are capped at records.maxDayRows, newest first", async () => {
    const t = setup();
    vi.setSystemTime(at("2026-12-09T22:00:00Z"));
    const sup = await addMember(t, "supervisor");
    const { kioskId } = await addKiosk(t);
    const workerId = await addWorker(t);
    const n = C.records.maxDayRows + 5;
    const base = at("2026-12-09T13:00:00Z");
    await t.run(async (ctx) => {
      for (let i = 0; i < n; i++) {
        await ctx.db.insert("recognitionAttempts", {
          kioskId, idempotencyKey: `a${i}`, occurredAt: base + i * 1000, factoryDate: D, decision: "rejected_unknown", candidateWorkerId: null,
          bestScore: null, secondScore: null, margin: null, threshold: 0.45, minMargin: 0.08, modelVersion: C.face.modelVersion, liveness: "not_checked",
          punchKey: null, punchId: null,
        });
        await ctx.db.insert("punches", {
          workerId, kioskId, type: i % 2 ? "out" : "in", source: "face", occurredAt: base + i * 1000, receivedAt: base + i * 1000, factoryDate: D,
          idempotencyKey: `p${i}`, score: 0.7, margin: 0.2, liveness: "not_checked", supervisorId: null, clockTrust: "ok", modelVersion: null, legacyId: null,
        });
      }
    });
    const view = await sup.as.query(api.kiosks.attempts, { date: D });
    expect(view.truncated).toBe(true);
    expect(view.attempts).toHaveLength(C.records.maxDayRows);
    expect(view.attempts[0].occurredAt).toBe(base + (n - 1) * 1000);
    expect(view.stats.total).toBe(C.records.maxDayRows);
    expect((await sup.as.query(api.kiosks.attempts, { date: D, kioskId })).truncated).toBe(true);
    const log = await sup.as.query(api.records.punches, { date: D });
    expect(log).toHaveLength(C.records.maxDayRows);
    expect(log[0].occurredAt).toBe(base + (n - 1) * 1000);
  });
});

describe("recognition attempt retention (R-RETAIN-01)", () => {
  test("the daily prune deletes attempts older than the retention in batches and keeps every other record", async () => {
    const t = setup();
    vi.setSystemTime(at("2026-12-09T15:00:00Z"));
    const { kioskId } = await addKiosk(t);
    const workerId = await addWorker(t);
    const keepFrom = addDays(D, -C.retention.recognitionAttemptDays);
    const dates = [
      ...Array.from({ length: C.retention.pruneBatch + 7 }, () => addDays(keepFrom, -40)), addDays(keepFrom, -1), keepFrom, addDays(D, -1), D,
    ];
    await t.run(async (ctx) => {
      for (const [i, factoryDate] of dates.entries()) {
        await ctx.db.insert("recognitionAttempts", {
          kioskId, idempotencyKey: `a${i}`, occurredAt: Date.parse(`${factoryDate}T15:00:00Z`), factoryDate, decision: "near_miss", candidateWorkerId: workerId,
          bestScore: 0.4, secondScore: null, margin: null, threshold: 0.45, minMargin: 0.08, modelVersion: C.face.modelVersion, liveness: "not_checked",
          punchKey: null, punchId: null,
        });
      }
      await ctx.db.insert("punches", {
        workerId, kioskId, type: "in", source: "face", occurredAt: Date.parse(`${addDays(keepFrom, -40)}T15:00:00Z`), receivedAt: 0,
        factoryDate: addDays(keepFrom, -40), idempotencyKey: "old", score: 0.7, margin: 0.2, liveness: "not_checked", supervisorId: null, clockTrust: "ok",
        modelVersion: null, legacyId: null,
      });
      await ctx.db.insert("auditLog", {
        actorKind: "system", actorMemberId: null, actorKioskId: null, action: "x", targetTable: "x", targetId: "x", reason: null, details: null, at: 0,
      });
    });
    expect(await t.mutation(internal.retention.pruneAttempts, {})).toBe(C.retention.pruneBatch);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const left = await t.run((ctx) => ctx.db.query("recognitionAttempts").collect());
    expect(left.map((a) => a.factoryDate)).toEqual([keepFrom, addDays(D, -1), D]);
    expect(await t.run((ctx) => ctx.db.query("punches").collect())).toHaveLength(1);
    expect(await t.run((ctx) => ctx.db.query("auditLog").collect())).toHaveLength(1);
    const crons = (await import("./crons")).default as unknown as { crons: Record<string, { name: string }> };
    expect(crons.crons["recognition attempt retention"]?.name).toBe("retention:pruneAttempts");
  });
});

describe("a shift still in progress is not a payroll problem yet (R-HOURS-05)", () => {
  test("still clocked in until the scheduled end passes; without a schedule until the maximum shift length", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T13:00:00Z"); // 07:00
    await addSchedule(t, { start: "07:00", end: "15:30", department: "Day" });
    const scheduled = await addWorker(t, { name: "Scheduled", department: "Day" });
    const loose = await addWorker(t, { name: "Unscheduled", department: "Night" });
    await w.punch(scheduled, "in", "2026-12-09T13:00:00Z");
    await w.punch(loose, "in", "2026-12-09T13:00:00Z");
    const hours = async () => Object.fromEntries((await w.sup.as.query(api.records.hours, { from: D, to: D })).rows.map((r) => [r.name, r]));

    vi.setSystemTime(at("2026-12-09T16:00:00Z")); // 10:00
    await w.tick();
    let rows = await hours();
    expect(rows.Scheduled).toMatchObject({ hoursMs: null, withheld: ["unclosed_in"], inProgress: true });
    expect(hoursNote(rows.Scheduled)).toBe(IN_PROGRESS_NOTE);
    expect(rows.Unscheduled).toMatchObject({ inProgress: true });

    vi.setSystemTime(at("2026-12-09T22:00:00Z")); // 16:00: past the scheduled end, still clocked in
    await w.tick();
    rows = await hours();
    expect(rows.Scheduled.inProgress).toBe(false);
    expect(hoursNote(rows.Scheduled)).toBe("needs review: clock-in without clock-out; hours withheld");
    expect(rows.Unscheduled.inProgress).toBe(true);

    vi.setSystemTime(at("2026-12-09T13:00:00Z") + C.shift.maxShiftHours * 3_600_000 + 60_000); // the shift cannot close any more
    await w.tick();
    rows = await hours();
    expect(rows.Unscheduled.inProgress).toBe(false);
  });

  test("an open clock-in followed by the next day's clock-in is not in progress", async () => {
    const t = setup();
    const w = await world(t, "2026-12-10T14:00:00Z");
    const workerId = await addWorker(t);
    await w.punch(workerId, "in", "2026-12-10T02:00:00Z"); // D 20:00
    await w.punch(workerId, "in", "2026-12-10T13:00:00Z"); // D+1 07:00
    const page = await w.sup.as.query(api.records.hours, { from: D, to: "2026-12-10" });
    // D's clock-in can no longer close (R-PAIR-03); D+1's is a repeated clock-in (R-PAIR-07). Both need review.
    expect(page.rows.map((r) => [r.factoryDate, r.withheld, r.inProgress])).toEqual([[D, ["unclosed_in"], false], ["2026-12-10", ["repeated_in", "unclosed_in"], false]]);
  });
});
