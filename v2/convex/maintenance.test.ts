// Pre-launch test-record cleanup (maintenance.removePrelaunchTestRecords) and the R-TZ-02 time zone change it enables.
// Synthetic data only.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { C } from "../domain/constants";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { sameShift } from "./engine";
import { REMOVE_PRELAUNCH_CONFIRM } from "./maintenance";
import { addKiosk, addMember, addWorker, codeOf, expectCode, kioskFetch, punchRow, setup, type T } from "./test.helpers";

const D = "2026-12-16"; // Wednesday
const NOW = Date.parse("2026-12-16T20:00:00Z"); // 14:00 in America/Chicago
const HEALTH = {
  cameraOk: true, modelOk: true, livenessAvailable: false, rosterSize: 3, queuedPunches: 0, queuedAttempts: 0, quarantinedPunches: 0,
  lastScanAt: null, degraded: [], softwareVersion: "2.0.0", modelVersion: C.face.modelVersion,
};
const ARGS = { confirm: REMOVE_PRELAUNCH_CONFIRM, maxPunches: 5, reason: "Owner confirmed every punch and scan is a pre-launch test" };
const run = (t: T, a: Partial<typeof ARGS> = {}) => t.mutation(internal.maintenance.removePrelaunchTestRecords, { ...ARGS, ...a });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const KEPT = ["workers", "members", "kiosks", "schedules", "settings", "auditLog", "pendingEnrollments", "rosterCounter", "recomputeMarks"] as const;
const EVIDENCE = ["punches", "recognitionAttempts", "exceptions", "shifts", "corrections", "closeouts", "closeoutHistory"] as const;

/** Every table's rows, for "nothing changed" checks. */
const snapshot = (t: T) => t.run(async (ctx) => {
  const out: Record<string, unknown[]> = {};
  for (const table of [...KEPT, ...EVIDENCE]) out[table] = await ctx.db.query(table).collect();
  return out;
});

/**
 * A site after pre-launch testing: three active workers (two on a Line schedule, one Office worker without one), a kiosk,
 * face punches, recognition attempts (one near miss opens a recognition review), and the engine cron's rows.
 */
async function world(t: T) {
  vi.setSystemTime(NOW);
  const admin = await addMember(t, "admin");
  const sup = await addMember(t, "supervisor");
  await admin.as.mutation(api.settings.update, { factoryName: "Test plant" });
  const kiosk = await addKiosk(t);
  const post = kioskFetch(t, kiosk.token);
  await post("/heartbeat", { ntpSynced: true, health: HEALTH });
  const punched = await addWorker(t, { name: "Punched", department: "Line" });
  const absent = await addWorker(t, { name: "Absent", department: "Line" });
  const office = await addWorker(t, { name: "Office", department: "Office" });
  await admin.as.mutation(api.schedules.create, { name: "Day", days: [0, 1, 2, 3, 4, 5, 6], start: "07:00", end: "15:30", department: "Line" });
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  const inRow = punchRow(punched, "in", Date.parse("2026-12-16T13:02:00Z"));
  const rows = [inRow, punchRow(office, "in", Date.parse("2026-12-16T14:00:00Z")), punchRow(office, "out", Date.parse("2026-12-16T18:00:00Z"))];
  const res = await post("/punches", { punches: rows });
  expect(res.body.results.map((r: { status: string }) => r.status)).toEqual(["created", "created", "created"]);
  const base = {
    occurredAt: Date.parse("2026-12-16T13:02:00Z"), candidateWorkerId: punched, bestScore: 0.7, secondScore: 0.3, margin: 0.4,
    threshold: 0.45, minMargin: 0.08, modelVersion: C.face.modelVersion, liveness: "not_checked", punchKey: null,
  };
  const attempts = await post("/attempts", { attempts: [
    { ...base, key: "a1", decision: "accepted", punchKey: inRow.key },
    { ...base, key: "a2", decision: "near_miss", bestScore: 0.4 },
    { ...base, key: "a3", decision: "rejected_unknown", candidateWorkerId: null },
  ] });
  expect(attempts.body.results.map((r: { status: string }) => r.status)).toEqual(["created", "created", "created"]);
  await t.mutation(internal.engine.tick, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);

  const counts = await t.run(async (ctx) => ({
    punches: (await ctx.db.query("punches").collect()).length,
    attempts: (await ctx.db.query("recognitionAttempts").collect()).length,
    exceptions: (await ctx.db.query("exceptions").collect()).map((e) => e.type).sort(),
    shifts: (await ctx.db.query("shifts").collect()).length,
  }));
  expect(counts).toEqual({ punches: 3, attempts: 3, // Punched's missing arrival was opened before its (late) punch arrived, then cleared by the engine.
    exceptions: ["late_arrival", "missing_arrival", "missing_arrival", "recognition_review", "unassigned_schedule"], shifts: 3,
  });
  return { admin, sup, punched, absent, office, kioskId: kiosk.kioskId };
}

async function refusedUnchanged(t: T, p: Promise<unknown>, code: string, message: RegExp) {
  const before = await snapshot(t);
  let error: unknown = null;
  try { await p; } catch (e) { error = e; }
  expect(error).not.toBeNull();
  expect(await codeOf(Promise.reject(error))).toBe(code);
  expect(String((error as Error).message ?? error)).toMatch(message);
  expect(await snapshot(t)).toEqual(before);
}

describe("maintenance.removePrelaunchTestRecords refusals (change nothing)", () => {
  test("refuses the wrong confirm string, a bad maxPunches and a blank reason", async () => {
    const t = setup();
    await world(t);
    await refusedUnchanged(t, run(t, { confirm: "yes" }), "INVALID_ARGUMENT", /remove-prelaunch-test-records/);
    await refusedUnchanged(t, run(t, { maxPunches: -1 }), "INVALID_ARGUMENT", /maxPunches/);
    await refusedUnchanged(t, run(t, { maxPunches: 2.5 }), "INVALID_ARGUMENT", /maxPunches/);
    await refusedUnchanged(t, run(t, { reason: "  " }), "INVALID_ARGUMENT", /Reason is required/);
  });

  test("refuses when a correction exists", async () => {
    const t = setup();
    const w = await world(t);
    await w.admin.as.mutation(api.corrections.create, {
      workerId: w.absent, date: D, action: "add_in", occurredAt: Date.parse("2026-12-16T13:00:00Z"), reason: "paper sheet",
    });
    await refusedUnchanged(t, run(t), "FORBIDDEN", /a correction exists/);
  });

  test("refuses when a closeout or closeout history exists", async () => {
    const t = setup();
    const w = await world(t);
    const closeoutId = await t.run((ctx) => ctx.db.insert("closeouts", {
      factoryDate: D, status: "open", revision: 0, notes: null, acknowledged: false, blockerDigest: null, evidence: null, snapshot: null,
      completedAt: null, completedBy: null, reopenedAt: null, updatedAt: NOW,
    }));
    await refusedUnchanged(t, run(t), "FORBIDDEN", /a closeout exists/);
    await t.run(async (ctx) => {
      await ctx.db.insert("closeoutHistory", { closeoutId, action: "complete", actorId: w.sup.memberId, at: NOW, notes: null, snapshot: null, evidence: null });
      await ctx.db.delete(closeoutId);
    });
    await refusedUnchanged(t, run(t), "FORBIDDEN", /closeout history exists/);
  });

  test("refuses when punches exceed maxPunches", async () => {
    const t = setup();
    await world(t);
    await refusedUnchanged(t, run(t, { maxPunches: 2 }), "FORBIDDEN", /more than 2 punches/);
    await refusedUnchanged(t, run(t, { maxPunches: 0 }), "FORBIDDEN", /more than 0 punches/);
  });

  test("refuses when a person reviewed or ignored an exception, even after the engine cleared it", async () => {
    const t = setup();
    const w = await world(t);
    const review = await t.run(async (ctx) => (await ctx.db.query("exceptions").collect()).find((e) => e.type === "recognition_review")!);
    await w.sup.as.mutation(api.exceptions.setStatus, { exceptionId: review._id, evidenceKey: review.evidenceKey, status: "reviewed", note: "test scan" });
    await refusedUnchanged(t, run(t), "FORBIDDEN", /reviewed by a person/);

    // Reopened by a person (back to open, review cleared) is the initial state again; the engine clearing a reviewed one is not.
    await w.sup.as.mutation(api.exceptions.setStatus, { exceptionId: review._id, evidenceKey: review.evidenceKey, status: "open" });
    await t.run((ctx) => ctx.db.patch(review._id, { status: "cleared", statusBeforeClear: "ignored", clearedAt: NOW }));
    await refusedUnchanged(t, run(t), "FORBIDDEN", /reviewed by a person/);
  });
});

describe("maintenance.removePrelaunchTestRecords success", () => {
  test("removes punches, attempts and exceptions; keeps everything else; one audit row; engine rows; time zone can change", async () => {
    const t = setup();
    const w = await world(t);
    await expectCode(w.admin.as.mutation(api.settings.update, { timezone: "America/Denver" }), "TIMEZONE_LOCKED");
    // A kiosk enrollment awaiting approval is not a punch: it is kept.
    await t.run((ctx) => ctx.db.insert("pendingEnrollments", {
      kioskId: w.kioskId, requestKey: "enroll-1", supervisorId: w.sup.memberId, workerId: null, targetSequence: null,
      newWorker: { name: "New", employeeId: null, department: "Line" }, template: null, status: "pending",
      submittedAt: NOW, expiresAt: NOW + 86_400_000, decidedAt: null, decidedBy: null,
    }));
    const before = await snapshot(t);

    const counts = await run(t);
    expect(counts).toEqual({
      punches: 3, recognitionAttempts: 3, exceptions: 5,
      // Punched and Office: D-1..D+1 each. Absent: only D (its missing arrival).
      recomputed: { workers: 3, workerDates: 7 }, shiftsBefore: 3, shiftsAfter: 2, exceptionsRegenerated: 2,
    });

    const after = await snapshot(t);
    expect(after.punches).toEqual([]);
    expect(after.recognitionAttempts).toEqual([]);
    for (const table of KEPT) if (table !== "auditLog") expect(after[table]).toEqual(before[table]);
    const audits = after.auditLog as Doc<"auditLog">[];
    expect(audits.slice(0, before.auditLog.length)).toEqual(before.auditLog);
    const added = audits.slice(before.auditLog.length);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      actorKind: "system", actorMemberId: null, actorKioskId: null, action: "maintenance.removePrelaunchTestRecords",
      targetTable: "punches", targetId: "all", reason: ARGS.reason,
    });
    expect(JSON.parse(added[0].details!)).toEqual({ counts, reason: ARGS.reason });

    // The engine's result for no punches: the scheduled Line workers keep a row with a missing arrival (and its
    // exception, raised afresh), the unscheduled Office worker's row is gone, and no old exception survives.
    const shifts = after.shifts as Doc<"shifts">[];
    const row = (id: Id<"workers">) => shifts.find((s) => s.workerId === id && s.factoryDate === D);
    for (const id of [w.punched, w.absent]) {
      expect(row(id)).toMatchObject({ punchCount: 0, intervals: [], openInRef: null, presence: "none", arrival: "missing", firstInAt: null });
    }
    expect(row(w.office)).toBeUndefined();
    expect(shifts).toHaveLength(2);
    const exceptions = after.exceptions as Doc<"exceptions">[];
    const oldIds = new Set((before.exceptions as Doc<"exceptions">[]).map((e) => e._id));
    expect(exceptions.every((e) => !oldIds.has(e._id) && e.status === "open" && e.type === "missing_arrival")).toBe(true);
    expect(exceptions.map((e) => e.workerId).sort()).toEqual([w.punched, w.absent].sort());

    // Consistent with the engine: its cron, run now, finds nothing to change.
    await t.mutation(internal.engine.tick, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const recron = await snapshot(t);
    const fresh = recron.shifts as Doc<"shifts">[];
    expect(fresh).toHaveLength(shifts.length);
    for (const s of shifts) {
      const f = fresh.find((x) => x._id === s._id)!;
      const rest: Record<string, unknown> = { ...f };
      for (const k of ["_id", "_creationTime", "computedAt"]) delete rest[k];
      expect(sameShift(s, rest as Omit<Doc<"shifts">, "_id" | "_creationTime" | "computedAt">)).toBe(true);
      expect(f.computedAt).toBe(s.computedAt);
    }
    expect(recron.exceptions).toEqual(after.exceptions);

    // R-TZ-02: no punch or correction remains, so the time zone can change.
    expect(await w.admin.as.query(api.settings.get, {})).toMatchObject({ timezone: "America/Chicago", timezoneEditable: true });
    await w.admin.as.mutation(api.settings.update, { timezone: "America/Denver" });
    expect(await w.admin.as.query(api.settings.get, {})).toMatchObject({ timezone: "America/Denver", timezoneEditable: true });

    // A second run finds nothing left to remove beyond the engine's own exceptions.
    const second = await run(t, { maxPunches: 0 });
    expect(second).toMatchObject({ punches: 0, recognitionAttempts: 0, exceptions: 2, exceptionsRegenerated: 2 });
  });

  test("an engine-cleared exception that nobody reviewed does not block the cleanup", async () => {
    const t = setup();
    await world(t);
    await t.run(async (ctx) => {
      const e = (await ctx.db.query("exceptions").collect())[0];
      await ctx.db.patch(e._id, { status: "cleared", statusBeforeClear: "open", clearedAt: NOW });
    });
    expect(await run(t)).toMatchObject({ punches: 3, recognitionAttempts: 3, exceptions: 5 });
  });
});
