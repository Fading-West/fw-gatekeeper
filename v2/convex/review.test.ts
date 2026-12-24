// Stored exceptions, corrections and closeout through the real functions (R-EXC-01..05, R-CORR-*, R-CLOSE-*, R-SCHED-04).
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { C } from "../domain/constants";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { addKiosk, addMember, addSchedule, addWorker, expectCode, kioskFetch, manualRow, punchRow, setPin, setup, useSealingKey, type T } from "./test.helpers";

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
  const post = kioskFetch(t, k.token);
  await post("/heartbeat", { ntpSynced: true, health: HEALTH });
  const punch = async (workerId: Id<"workers">, type: "in" | "out", iso: string) => {
    const r = await kioskFetch(t, k.token, Date.now())("/punches", { punches: [punchRow(workerId, type, at(iso))] });
    return r.body.results[0].punchId as Id<"punches">;
  };
  return { admin, sup, post, punch, kioskId: k.kioskId };
}

const listFor = (t: T, as: Awaited<ReturnType<typeof addMember>>["as"], date = D) => as.query(api.exceptions.list, { date, status: "all" });

describe("stable exception ids (R-EXC-01/04)", () => {
  test("a review survives an unrelated punch and reopens on a relevant one", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T14:00:00Z"); // 08:00 factory time
    await addSchedule(t, { start: "07:00", end: "15:30" });
    const workerId = await addWorker(t, { name: "Ana" });
    await w.punch(workerId, "in", "2026-12-09T13:10:00Z"); // 07:10, 10 min late
    const [late] = await listFor(t, w.sup.as);
    expect(late).toMatchObject({ type: "late_arrival", severity: "warning", status: "open", workerName: "Ana", facts: { minutesLate: 10 } });
    await w.sup.as.mutation(api.exceptions.setStatus, { exceptionId: late.exceptionId, evidenceKey: late.evidenceKey, status: "reviewed", note: "bus was late" });

    vi.setSystemTime(at("2026-12-09T14:30:00Z"));
    await w.punch(workerId, "out", "2026-12-09T14:20:00Z"); // unrelated to arrival
    const after = await listFor(t, w.sup.as);
    expect(after).toEqual([expect.objectContaining({ exceptionId: late.exceptionId, status: "reviewed", reviewNote: "bus was late", evidenceKey: late.evidenceKey })]);
    expect(after[0].reviewedByName).toBeTruthy();

    await w.punch(workerId, "in", "2026-12-09T14:25:00Z"); // another clock-in: arrival evidence changed
    const reopened = (await listFor(t, w.sup.as)).find((e) => e.type === "late_arrival")!;
    expect(reopened).toMatchObject({ exceptionId: late.exceptionId, status: "open", reviewNote: null });
    await expectCode(w.sup.as.mutation(api.exceptions.setStatus, { exceptionId: late.exceptionId, evidenceKey: late.evidenceKey, status: "ignored" }), "EXCEPTION_CHANGED");
    await expectCode(w.sup.as.mutation(api.exceptions.setStatus, { exceptionId: late.exceptionId, evidenceKey: reopened.evidenceKey, status: "ignored" }), "ok");
    const detail = await w.sup.as.query(api.exceptions.get, { exceptionId: late.exceptionId });
    expect(detail.punches.map((p) => p.type)).toEqual(["in", "out", "in"]);
    expect(detail.shift).toMatchObject({ arrival: "late", minutesLate: 10 });
    expect((await w.sup.as.query(api.exceptions.counts, { date: D })).open).toBe(0);
  });

  test("correction from an exception, then reversal restores the ignored status (R-EXC-03, R-CORR-04/05/06)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T15:00:00Z"); // 09:00
    await addSchedule(t, { start: "07:00", end: "15:30" });
    const workerId = await addWorker(t, { name: "Ben" });
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null });
    const [missing] = await listFor(t, w.sup.as);
    expect(missing).toMatchObject({ type: "missing_arrival", severity: "critical", suggestion: { action: "add_in", at: at("2026-12-09T13:00:00Z") } });
    await w.sup.as.mutation(api.exceptions.setStatus, { exceptionId: missing.exceptionId, evidenceKey: missing.evidenceKey, status: "ignored" });
    const base = { workerId, date: D, reason: "Badge reader down", exceptionId: missing.exceptionId, exceptionEvidenceKey: missing.evidenceKey };
    await expectCode(w.sup.as.mutation(api.corrections.create, { ...base, action: "add_out", occurredAt: at("2026-12-09T13:00:00Z") }), "INVALID_ARGUMENT");
    await expectCode(w.sup.as.mutation(api.corrections.create, { ...base, exceptionEvidenceKey: "stale", action: "add_in", occurredAt: at("2026-12-09T13:00:00Z") }), "EXCEPTION_CHANGED");
    const { correctionId } = await w.sup.as.mutation(api.corrections.create, { ...base, action: "add_in", occurredAt: at("2026-12-09T13:00:00Z") });
    expect((await listFor(t, w.sup.as)).find((e) => e.exceptionId === missing.exceptionId)!.status).toBe("cleared");
    const viewer = await addMember(t, "viewer");
    expect((await viewer.as.query(api.corrections.list, { date: D }))[0]).toMatchObject({ correctionId, actorName: null, reversed: false });
    expect((await w.sup.as.query(api.corrections.list, { date: D }))[0].actorName).toBeTruthy();
    const records = await viewer.as.query(api.records.punches, { date: D });
    expect(records).toEqual([expect.objectContaining({ ref: `c:${correctionId}`, source: "correction", type: "in" })]);

    await w.sup.as.mutation(api.corrections.reverse, { correctionId, reason: "Wrong worker" });
    await expectCode(w.sup.as.mutation(api.corrections.reverse, { correctionId, reason: "again" }), "CORRECTION_CONFLICT");
    const restored = (await listFor(t, w.sup.as)).find((e) => e.exceptionId === missing.exceptionId)!;
    expect(restored.status).toBe("ignored");
    const audit = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(audit.filter((a) => a.action.startsWith("corrections.")).map((a) => [a.action, a.reason])).toEqual([
      ["corrections.create", "Badge reader down"], ["corrections.reverse", "Wrong worker"],
    ]);
  });

  test("viewers do not see who supervised a manual punch, added a correction, or reviewed an exception (S12)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T15:00:00Z");
    await addSchedule(t, { start: "07:00", end: "15:30" });
    const workerId = await addWorker(t);
    useSealingKey();
    await setPin(w.sup);
    const k = await addKiosk(t);
    await kioskFetch(t, k.token)("/punches", { punches: [await manualRow(k.kioskId, workerId, "in", at("2026-12-09T13:10:00Z"), w.sup.memberId)] });
    await w.sup.as.mutation(api.corrections.create, { workerId, date: D, action: "add_out", occurredAt: at("2026-12-09T14:00:00Z"), reason: "left early" });
    const [late] = await listFor(t, w.sup.as);
    await w.sup.as.mutation(api.exceptions.setStatus, { exceptionId: late.exceptionId, evidenceKey: late.evidenceKey, status: "reviewed" });
    const viewer = await addMember(t, "viewer");
    expect((await viewer.as.query(api.records.punches, { date: D })).map((p) => p.supervisorName)).toEqual([null, null]);
    expect((await w.sup.as.query(api.records.punches, { date: D })).every((p) => p.supervisorName)).toBe(true);
    expect((await listFor(t, viewer.as))[0]).toMatchObject({ status: "reviewed", reviewedByName: null });
    expect((await viewer.as.query(api.exceptions.get, { exceptionId: late.exceptionId })).exception.reviewedByName).toBeNull();
    expect((await listFor(t, w.sup.as))[0].reviewedByName).toBeTruthy();
  });

  test("void: once while active (R-CORR-03)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T15:00:00Z");
    const workerId = await addWorker(t);
    const punchId = await w.punch(workerId, "in", "2026-12-09T13:00:00Z");
    await w.sup.as.mutation(api.corrections.create, { workerId, date: D, action: "void", punchId, reason: "double scan" });
    await expectCode(w.sup.as.mutation(api.corrections.create, { workerId, date: D, action: "void", punchId, reason: "again" }), "CORRECTION_CONFLICT");
    await expectCode(w.sup.as.mutation(api.corrections.create, { workerId, date: "2026-12-08", action: "void", punchId, reason: "x" }), "INVALID_ARGUMENT");
    expect((await w.sup.as.query(api.records.punches, { date: D }))[0]).toMatchObject({ punchId, voided: true });
  });
});

describe("closeout (R-CLOSE-*)", () => {
  test("blockers, acknowledgement tied to the digest, stale acknowledgement, revision conflict", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T15:00:00Z");
    await addSchedule(t, { start: "07:00", end: "15:30" });
    await addWorker(t);
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null });
    const view = await w.sup.as.query(api.closeouts.get, { date: D });
    expect(view).toMatchObject({ status: "none", revision: null, canComplete: false, blockers: [expect.objectContaining({ id: "critical_exceptions", count: 1 })] });
    expect(view.blockers[0].href).toMatch(/^\/review\?date=2026-12-09&exception=/);
    await expectCode(w.sup.as.mutation(api.closeouts.save, { date: D, expectedRevision: null, action: "complete", notes: "n" }), "CLOSEOUT_ACK_REQUIRED");
    await expectCode(w.sup.as.mutation(api.closeouts.save, { date: D, expectedRevision: null, action: "complete", notes: "n", acknowledge: true, blockerDigest: "old" }), "CLOSEOUT_BLOCKERS_CHANGED");
    expect(await w.sup.as.mutation(api.closeouts.save, { date: D, expectedRevision: null, action: "save", notes: "Ana is sick", acknowledge: true, blockerDigest: view.blockerDigest }))
      .toEqual({ revision: 1, status: "open" });
    expect(await w.sup.as.query(api.closeouts.get, { date: D })).toMatchObject({ acknowledged: true, acknowledgementStale: false, canComplete: true });
    await expectCode(w.sup.as.mutation(api.closeouts.save, { date: D, expectedRevision: null, action: "save" }), "CLOSEOUT_REVISION_CONFLICT");

    await addWorker(t); // a second missing worker changes the blockers
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null });
    const stale = await w.sup.as.query(api.closeouts.get, { date: D });
    expect(stale).toMatchObject({ acknowledgementStale: true, canComplete: false, blockers: [expect.objectContaining({ id: "critical_exceptions", count: 2, acknowledged: false })] });
    await expectCode(w.sup.as.mutation(api.closeouts.save, { date: D, expectedRevision: 1, action: "complete", blockerDigest: view.blockerDigest }), "CLOSEOUT_BLOCKERS_CHANGED");
    expect(await w.sup.as.mutation(api.closeouts.save, { date: D, expectedRevision: 1, action: "complete", expectedReviewDigest: stale.reviewDigest, acknowledge: true, blockerDigest: stale.blockerDigest }))
      .toEqual({ revision: 2, status: "completed" });
    const done = await w.admin.as.query(api.closeouts.get, { date: D });
    expect(done).toMatchObject({ status: "completed", signed: { missing: 2 }, evidence: { status: "unchanged" }, history: [expect.objectContaining({ action: "complete", notes: "Ana is sick" })] });
    expect((await w.admin.as.query(api.closeouts.list, { from: "2026-12-08", to: D })).map((r) => r.status)).toEqual(["none", "completed"]);
  });

  test("completing is refused while rows predate a scheduled start that has passed, until the cron catches up (S4)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T12:50:00Z"); // 06:50, before the 07:00 start
    await addSchedule(t, { start: "07:00", end: "15:30" });
    await addWorker(t);
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null }); // not yet due
    vi.setSystemTime(at("2026-12-09T13:02:00Z")); // 07:02: the worker is missing, but the stored row still says not yet due
    const complete = async () => {
      const view = await w.sup.as.query(api.closeouts.get, { date: D });
      return w.sup.as.mutation(api.closeouts.save, {
        date: D, expectedRevision: view.revision, action: "complete", expectedReviewDigest: view.reviewDigest, notes: "signed early", acknowledge: true, blockerDigest: view.blockerDigest,
      });
    };
    await expectCode(complete(), "INVALID_ARGUMENT");
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null }); // the next cron
    expect(await complete()).toEqual({ revision: 1, status: "completed" });
    expect((await w.sup.as.query(api.closeouts.get, { date: D })).signed).toMatchObject({ missing: 1, notYetDue: 0 });
  });

  test("completing waits for the recompute after a schedule change (PR review)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T14:00:00Z"); // 08:00, no schedules yet
    await addWorker(t);
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null });
    await w.admin.as.mutation(api.schedules.create, { name: "Day", days: [0, 1, 2, 3, 4, 5, 6], start: "07:00", end: "15:30" });
    const complete = async () => {
      const view = await w.sup.as.query(api.closeouts.get, { date: D });
      return w.sup.as.mutation(api.closeouts.save, {
        date: D, expectedRevision: view.revision, action: "complete", expectedReviewDigest: view.reviewDigest, notes: "", acknowledge: true, blockerDigest: view.blockerDigest,
      });
    };
    await expectCode(complete(), "INVALID_ARGUMENT"); // the new schedule's missing arrivals are not stored yet
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const open = (await listFor(t, w.sup.as, D)).filter((e) => e.status === "open").map((e) => e.type);
    expect(open).toContain("missing_arrival");
  });

  test("completing waits for per-worker future recomputes after a schedule change, and a future day cannot be completed (round 5)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T14:00:00Z"); // D 08:00, no schedules yet
    const workerId = await addWorker(t);
    vi.setSystemTime(at("2026-12-10T14:00:00Z")); // record a punch on D+1, so the worker has a future row back on D
    await w.punch(workerId, "in", "2026-12-10T14:00:00Z");
    vi.setSystemTime(at("2026-12-09T14:00:00Z"));
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null });
    await w.admin.as.mutation(api.schedules.create, { name: "Day", days: [0, 1, 2, 3, 4, 5, 6], start: "07:00", end: "15:30" });
    const complete = async (date: string) => {
      const view = await w.sup.as.query(api.closeouts.get, { date });
      return w.sup.as.mutation(api.closeouts.save, {
        date, expectedRevision: view.revision, action: "complete", expectedReviewDigest: view.reviewDigest, notes: "late start reviewed", acknowledge: true, blockerDigest: view.blockerDigest,
      });
    };
    vi.runOnlyPendingTimers();
    await t.finishInProgressScheduledFunctions(); // the worker page ran (its chain finished); the worker's future job has not
    expect((await t.run((ctx) => ctx.db.query("recomputeJobs").collect())).map((j) => j.step.kind)).toEqual(["worker"]);
    await expectCode(complete(D), "INVALID_ARGUMENT");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await expectCode(complete("2026-12-10"), "INVALID_ARGUMENT"); // D+1 has not started
    await complete(D);
  });

  test("a schedule edit just before midnight whose worker page runs after midnight still blocks the new day (round 6)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-10T14:00:00Z"); // D+1 08:00: record the worker's D+1 punch
    const workerId = await addWorker(t);
    await w.punch(workerId, "in", "2026-12-10T14:00:00Z");
    vi.setSystemTime(at("2026-12-10T05:59:59Z")); // D 23:59:59
    await w.admin.as.mutation(api.schedules.create, { name: "Day", days: [0, 1, 2, 3, 4, 5, 6], start: "07:00", end: "15:30" });
    vi.setSystemTime(at("2026-12-10T06:00:30Z")); // D+1 00:00:30: the worker page runs after midnight
    vi.runOnlyPendingTimers();
    await t.finishInProgressScheduledFunctions();
    const view = await w.sup.as.query(api.closeouts.get, { date: "2026-12-10" });
    await expectCode(w.sup.as.mutation(api.closeouts.save, {
      date: "2026-12-10", expectedRevision: view.revision, action: "complete", expectedReviewDigest: view.reviewDigest, notes: "reviewed", acknowledge: true, blockerDigest: view.blockerDigest,
    }), "INVALID_ARGUMENT");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const shift = await t.run(async (ctx) => ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", "2026-12-10")).unique());
    expect(shift?.scheduleCandidates?.map((c) => c.name)).toEqual(["Day"]);
  });

  test("completing an already completed day stays a no-op while a schedule recompute runs (R-CLOSE-04)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T14:00:00Z");
    await addWorker(t);
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null });
    const view = await w.sup.as.query(api.closeouts.get, { date: D });
    const first = await w.sup.as.mutation(api.closeouts.save, {
      date: D, expectedRevision: view.revision, action: "complete", expectedReviewDigest: view.reviewDigest, notes: "ok", acknowledge: true, blockerDigest: view.blockerDigest,
    });
    await w.admin.as.mutation(api.schedules.create, { name: "Day", days: [0, 1, 2, 3, 4, 5, 6], start: "07:00", end: "15:30" });
    const again = await w.sup.as.mutation(api.closeouts.save, {
      date: D, expectedRevision: first.revision, action: "complete", notes: "ok", acknowledge: true, blockerDigest: view.blockerDigest,
    });
    expect(again).toEqual(first);
  });

  test("a worker created just before the scheduled start is not missed by a closeout before the next cron (S4)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T12:58:00Z"); // 06:58, before the 07:00 start
    await addSchedule(t, { start: "07:00", end: "15:30" });
    await w.sup.as.mutation(api.workers.create, { name: "New Hire", department: "" });
    vi.setSystemTime(at("2026-12-09T13:02:00Z")); // 07:02, no cron tick since the worker was created
    const view = await w.sup.as.query(api.closeouts.get, { date: D });
    await expectCode(w.sup.as.mutation(api.closeouts.save, {
      date: D, expectedRevision: view.revision, action: "complete", expectedReviewDigest: view.reviewDigest, notes: "signed early", acknowledge: true, blockerDigest: view.blockerDigest,
    }), "INVALID_ARGUMENT");
  });

  test("a worker deactivated while clocked in gets missing_clock_out after the end and blocks closeout until then (S9)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T13:00:00Z"); // 07:00
    await addSchedule(t, { start: "07:00", end: "15:30" });
    const workerId = await addWorker(t);
    await w.punch(workerId, "in", "2026-12-09T13:00:00Z");
    vi.setSystemTime(at("2026-12-09T16:00:00Z")); // 10:00
    await w.admin.as.mutation(api.workers.setActive, { workerId, active: false });
    vi.setSystemTime(at("2026-12-09T22:00:00Z")); // 16:00, after the 15:30 end; no cron tick yet
    const complete = async () => {
      const view = await w.sup.as.query(api.closeouts.get, { date: D });
      return w.sup.as.mutation(api.closeouts.save, { date: D, expectedRevision: view.revision, action: "complete", expectedReviewDigest: view.reviewDigest });
    };
    await expectCode(complete(), "INVALID_ARGUMENT");
    await t.mutation(internal.engine.tick, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await listFor(t, w.sup.as)).filter((e) => e.workerId === workerId).map((e) => e.type)).toEqual(["missing_clock_out"]);
    await expectCode(complete(), "CLOSEOUT_ACK_REQUIRED");
  });

  test("an overnight next-day clock-out correction changes the signed evidence (R-CLOSE-06/07, R-CORR-07)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-10T14:00:00Z"); // Dec 10, 08:00 factory time
    await addSchedule(t, { start: "22:00", end: "23:00" });
    const workerId = await addWorker(t, { name: "Night Owl" });
    vi.setSystemTime(at("2026-12-10T03:00:00Z")); // the cron computes Dec 9 while it is today (21:00)
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null });
    vi.setSystemTime(at("2026-12-10T14:00:00Z"));
    await w.punch(workerId, "in", "2026-12-10T04:00:00Z"); // Dec 9 22:00
    const outId = await w.punch(workerId, "out", "2026-12-10T12:00:00Z"); // Dec 10 06:00
    const before = await w.sup.as.query(api.closeouts.get, { date: D });
    expect(before).toMatchObject({ blockers: [], canComplete: true });
    await w.sup.as.mutation(api.closeouts.save, { date: D, expectedRevision: null, action: "complete", expectedReviewDigest: before.reviewDigest });
    const signed = await w.sup.as.query(api.closeouts.get, { date: D });
    expect(signed.evidence).toMatchObject({ status: "unchanged", signed: { punches: 1, corrections: 0, crossDay: 1 } });
    const hours = await w.sup.as.query(api.records.hours, { from: D, to: "2026-12-10" });
    expect(hours.rows.map((h) => [h.factoryDate, h.hoursMs, h.overnightFrom])).toEqual([[D, 8 * 3_600_000, null], ["2026-12-10", 0, D]]);

    // Corrections land on Dec 10 only; Dec 9's own punches and corrections are untouched.
    await w.sup.as.mutation(api.corrections.create, { workerId, date: "2026-12-10", action: "void", punchId: outId, reason: "scanned the wrong door" });
    await w.sup.as.mutation(api.corrections.create, { workerId, date: "2026-12-10", action: "add_out", occurredAt: at("2026-12-10T13:00:00Z"), reason: "left at 7" });
    const changed = await w.sup.as.query(api.closeouts.get, { date: D });
    expect(changed.evidence).toMatchObject({ status: "changed", current: { punches: 1, corrections: 0, crossDay: 1 } });
    expect((await w.sup.as.query(api.workers.shifts, { workerId, from: D, to: D }))[0].hoursMs).toBe(9 * 3_600_000);

    expect(await w.sup.as.mutation(api.closeouts.save, { date: D, expectedRevision: 1, action: "complete" })).toEqual({ revision: 1, status: "completed" });
    await expectCode(w.sup.as.mutation(api.closeouts.save, { date: D, expectedRevision: 1, action: "save", notes: "x" }), "INVALID_ARGUMENT");
    expect(await w.sup.as.mutation(api.closeouts.save, { date: D, expectedRevision: 1, action: "reopen" })).toEqual({ revision: 2, status: "reopened" });
    expect((await w.sup.as.query(api.closeouts.get, { date: D })).history.map((h) => h.action)).toEqual(["complete", "reopen"]);
  });
});

describe("recompute rules (R-SCHED-04, R-EXC-02)", () => {
  test("schedule edits recompute today but not past days; crons batch 50 workers per transaction", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T15:00:00Z");
    const scheduleId = await addSchedule(t, { start: "07:00", end: "15:30" });
    const workers: Id<"workers">[] = [];
    for (let i = 0; i < C.engine.recomputeBatchWorkers + 10; i++) workers.push(await addWorker(t));
    vi.setSystemTime(at("2026-12-08T22:00:00Z")); // Dec 8 rows are computed while Dec 8 is today
    await t.mutation(internal.engine.recomputeBatch, { dates: ["2026-12-08"], cursor: null });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.setSystemTime(at("2026-12-09T15:00:00Z"));
    await t.mutation(internal.engine.recomputeBatch, { dates: ["2026-12-08", D], cursor: null });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const rows = await t.run((ctx) => ctx.db.query("shifts").collect());
    expect(rows.filter((s) => s.factoryDate === D && s.arrival === "missing")).toHaveLength(workers.length);

    await w.admin.as.mutation(api.schedules.update, { scheduleId, start: "10:00", end: "18:00" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const after = await t.run((ctx) => ctx.db.query("shifts").collect());
    expect(after.filter((s) => s.factoryDate === D).every((s) => s.arrival === "not_yet_due")).toBe(true);
    const dec8 = after.filter((s) => s.factoryDate === "2026-12-08");
    expect(dec8).toHaveLength(workers.length);
    expect(dec8.every((s) => s.arrival === "missing")).toBe(true);
    const ex = await t.run((ctx) => ctx.db.query("exceptions").collect());
    expect(ex.filter((e) => e.factoryDate === D).every((e) => e.status === "cleared")).toBe(true);
    const today = await w.admin.as.query(api.today.get, { date: D });
    expect(today.counts).toMatchObject({ expected: workers.length, notYetDue: workers.length, missing: 0 });
    expect(today.departments).toEqual([expect.objectContaining({ status: "not_yet_due", expected: workers.length })]);
  });

  test("the 5-minute cron and late punches keep a past day's schedule after it is removed (R-SCHED-04)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T15:00:00Z"); // Dec 9, 09:00
    const scheduleId = await addSchedule(t, { start: "07:00", end: "15:30" });
    const idle = await addWorker(t);
    const late = await addWorker(t);
    vi.setSystemTime(at("2026-12-08T22:00:00Z")); // Dec 8 rows are computed while Dec 8 is today
    await t.mutation(internal.engine.recomputeBatch, { dates: ["2026-12-08"], cursor: null });
    vi.setSystemTime(at("2026-12-09T15:00:00Z"));
    await w.admin.as.mutation(api.schedules.remove, { scheduleId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await t.mutation(internal.engine.recomputeBatch, { dates: ["2026-12-08", D], cursor: null }); // the cron
    await w.punch(late, "in", "2026-12-08T13:20:00Z"); // late upload for Dec 8, 07:20
    const rows = await t.run((ctx) => ctx.db.query("shifts").withIndex("by_date", (q) => q.eq("factoryDate", "2026-12-08")).collect());
    expect(rows.find((s) => s.workerId === idle)).toMatchObject({ arrival: "missing", scheduleId });
    expect(rows.find((s) => s.workerId === late)).toMatchObject({ arrival: "late", minutesLate: 20, scheduleId });
    expect(await t.run((ctx) => ctx.db.query("shifts").withIndex("by_date", (q) => q.eq("factoryDate", D)).collect())).toEqual([]);

    // A past day without a row was unscheduled: adding a schedule later (go-live) does not judge it, and neither
    // does reversing a void that had deleted the day's only row.
    const fresh = await addWorker(t);
    const voided = await addWorker(t);
    const punchId = await w.punch(voided, "in", "2026-12-08T13:20:00Z");
    const { correctionId } = await w.sup.as.mutation(api.corrections.create, { workerId: voided, date: "2026-12-08", action: "void", punchId, reason: "Wrong person" });
    await w.admin.as.mutation(api.schedules.create, { name: "Day", days: [0, 1, 2, 3, 4, 5, 6], start: "07:00", end: "15:30" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await t.mutation(internal.engine.recomputeBatch, { dates: ["2026-12-08", D], cursor: null }); // the cron
    await w.sup.as.mutation(api.corrections.reverse, { correctionId, reason: "It was them" });
    const dec8 = await t.run((ctx) => ctx.db.query("shifts").withIndex("by_date", (q) => q.eq("factoryDate", "2026-12-08")).collect());
    expect(dec8.find((s) => s.workerId === fresh)).toBeUndefined();
    expect(dec8.find((s) => s.workerId === voided)).toMatchObject({ arrival: "unscheduled", scheduleId: null, punchCount: 1 });
    const dec8Ex = await t.run((ctx) => ctx.db.query("exceptions").withIndex("by_date_status", (q) => q.eq("factoryDate", "2026-12-08")).collect());
    expect(dec8Ex.filter((e) => e.workerId === fresh)).toEqual([]);
    expect(dec8Ex.filter((e) => e.workerId === voided && e.status === "open").map((e) => e.type)).toEqual(["unassigned_schedule"]);
  });

  test("a next-day manual punch for a new starter's first day is judged against the schedule (R-SCHED-04, R-ROSTER-01)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T15:00:00Z");
    await addSchedule(t, { start: "07:00", end: "15:30" });
    vi.setSystemTime(at("2026-12-08T16:00:00Z")); // Dec 8, 10:00: joins after the 07:00 start
    const workerId = await addWorker(t, { joinedAt: Date.now() });
    await t.mutation(internal.engine.recomputeBatch, { dates: ["2026-12-08"], cursor: null });
    expect(await t.run((ctx) => ctx.db.query("shifts").collect())).toEqual([]); // omitted from Dec 8's roster
    vi.setSystemTime(at("2026-12-09T15:00:00Z"));
    await w.sup.as.mutation(api.corrections.create, { workerId, date: "2026-12-08", action: "add_in", occurredAt: at("2026-12-08T16:05:00Z"), reason: "No face yet" });
    const [row] = await w.sup.as.query(api.workers.shifts, { workerId, from: "2026-12-08", to: "2026-12-08" });
    expect(row).toMatchObject({ arrival: "no_arrival_checks" });
    const open = (await listFor(t, w.sup.as, "2026-12-08")).filter((e) => e.status === "open").map((e) => e.type);
    expect(open).toEqual(["missing_clock_out"]);
  });

  test("a day with no schedule, no scan and no review item can still be filled in, and undone", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T23:00:00Z"); // 17:00
    const workerId = await addWorker(t, { name: "Not Enrolled", joinedAt: at("2026-12-01T14:00:00Z") });
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null });
    expect(await listFor(t, w.sup.as)).toEqual([]); // nothing to open in Review
    const add = { workerId, date: D, reason: "The kiosk didn't record it." };
    await w.sup.as.mutation(api.corrections.create, { ...add, action: "add_in", occurredAt: at("2026-12-09T13:00:00Z") });
    const { correctionId } = await w.sup.as.mutation(api.corrections.create, { ...add, action: "add_out", occurredAt: at("2026-12-09T21:30:00Z") });
    const hours = async () => (await w.sup.as.query(api.records.hours, { from: D, to: D })).rows;
    expect(await hours()).toEqual([expect.objectContaining({ workerId, hoursMs: 8.5 * 3_600_000, withheld: [] })]);
    expect((await listFor(t, w.sup.as)).filter((e) => e.status === "open").map((e) => e.type)).toEqual(["unassigned_schedule"]);
    await w.sup.as.mutation(api.corrections.reverse, { correctionId, reason: "Typo" });
    expect(await hours()).toEqual([expect.objectContaining({ workerId, hoursMs: null, withheld: ["unclosed_in"] })]);
  });

  test("a schedule added the day after a worker joins does not rewrite their unpunched join day (R-SCHED-04)", async () => {
    const t = setup();
    await world(t, "2026-12-08T15:00:00Z");
    const workerId = await addWorker(t, { joinedAt: at("2026-12-08T14:00:00Z") }); // Dec 8, 08:00, no schedules yet
    await t.mutation(internal.engine.recomputeBatch, { dates: ["2026-12-08"], cursor: null });
    vi.setSystemTime(at("2026-12-09T15:00:00Z")); // go-live: schedules are set up the next day
    await addSchedule(t, { start: "09:00", end: "17:00" });
    await t.mutation(internal.engine.recomputeBatch, { dates: ["2026-12-08", "2026-12-09"], cursor: null });
    const rows = await t.run((ctx) => ctx.db.query("shifts").collect());
    expect(rows.filter((r) => r.workerId === workerId && r.factoryDate === "2026-12-08")).toEqual([]);
    const past = await t.run((ctx) => ctx.db.query("exceptions").collect());
    expect(past.filter((e) => e.factoryDate === "2026-12-08")).toEqual([]);
  });

  test("kiosk status cron marks silent kiosks stale then offline (R-KIOSK-01)", async () => {
    const t = setup();
    const w = await world(t, "2026-12-09T15:00:00Z");
    vi.setSystemTime(at("2026-12-09T15:00:00Z") + C.kioskHealth.onlineMs + 1000);
    await t.mutation(internal.kiosks.refreshStatus, {});
    expect((await w.admin.as.query(api.kiosks.list, {}))[0]).toMatchObject({ status: "stale", warnings: ["stale"] });
    vi.setSystemTime(at("2026-12-09T15:00:00Z") + C.kioskHealth.staleMs + 1000);
    await t.mutation(internal.kiosks.refreshStatus, {});
    expect((await w.admin.as.query(api.kiosks.list, {}))[0]).toMatchObject({ status: "offline" });
    await t.mutation(internal.alerts.check, {});
    const episodes = await t.run((ctx) => ctx.db.query("alertEpisodes").collect());
    expect(episodes.map((e) => e.condition)).toEqual(["offline"]);
    await w.post("/heartbeat", { ntpSynced: true, health: HEALTH });
    await t.mutation(internal.alerts.check, {});
    expect((await t.run((ctx) => ctx.db.query("alertEpisodes").collect()))[0].resolvedAt).not.toBeNull();
  });
});

describe("signing the reviewed state", () => {
  test.each(["cleared", "same"] as const)("refuses stale hours when blockers are %s, then signs only a fresh review", async (kind) => {
    const t = setup();
    const w = await world(t, "2026-12-10T01:00:00Z");
    await addSchedule(t, { start: "09:00", end: "17:00" });
    const worker = await addWorker(t);
    const get = () => w.sup.as.query(api.closeouts.get, { date: D });
    const hours = async () => (await w.sup.as.query(api.records.hours, { from: D, to: D })).rows[0].hoursMs;
    const stored = () => t.run(async ctx => ({
      days: await ctx.db.query("closeouts").collect(), history: await ctx.db.query("closeoutHistory").collect(),
      audit: await ctx.db.query("auditLog").collect(),
    }));
    if (kind === "cleared") await w.punch(worker, "out", "2026-12-09T11:00:00Z");
    await w.punch(worker, "in", "2026-12-09T15:00:00Z");
    await w.punch(worker, "out", "2026-12-09T23:00:00Z");
    const seen = await get();
    expect(seen.reviewDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(await hours()).toBe(kind === "cleared" ? null : 28_800_000);
    if (kind === "cleared") {
      expect(seen.blockers).toHaveLength(1);
      await w.punch(worker, "in", "2026-12-09T04:00:00Z"); // Previous factory date.
    } else {
      await w.punch(worker, "out", "2026-12-09T14:00:00Z");
      await w.punch(worker, "in", "2026-12-09T13:00:00Z");
    }
    const fresh = await get();
    expect(fresh.blockers).toEqual([]);
    expect(fresh.blockerDigest === seen.blockerDigest).toBe(kind === "same");
    expect(fresh.reviewDigest).not.toBe(seen.reviewDigest);
    expect(await hours()).toBe(kind === "cleared" ? 28_800_000 : 32_400_000);
    const submit = (review: typeof seen) => w.sup.as.mutation(api.closeouts.save, {
      date: D, action: "complete", expectedRevision: review.revision, acknowledge: true, notes: "Reviewed",
      blockerDigest: review.blockerDigest, expectedReviewDigest: review.reviewDigest,
    });
    const before = await stored();
    for (const form of [seen, { ...fresh, reviewDigest: undefined }, { ...fresh, reviewDigest: "wrong" }]) {
      await expectCode(submit(form), "CLOSEOUT_REVIEW_CHANGED");
    }
    expect(await stored()).toEqual(before);
    const attempts = await Promise.allSettled([submit(fresh), submit(fresh)]);
    expect(attempts.filter(a => a.status === "fulfilled")).toHaveLength(1);
    const signed = await stored();
    expect(signed.history).toHaveLength(1);
    expect(signed.history[0].evidence?.version).toBe(3);
    expect(signed.days[0].evidence).toEqual(signed.history[0].evidence);
    expect((await get()).reviewDigest).toBeUndefined();
    await submit({ ...seen, revision: 1 });
    expect(await stored()).toEqual(signed);
  });
});
