// v1 importer on synthetic exports (CONTRACT 10/11, docs/CUTOVER.md): counts, idempotent re-run, DST-gap row reported,
// re-import reconciliation (v1 authoritative, v2-only rows kept), rolled-back dry run, preflight, and target selection.
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { compareHours, loadV2, readV1Csv } from "../scripts/compare-hours";
import { C } from "../domain/constants";
import { addDays, factoryDateOf } from "../domain/time";
import { IMPORT_PROTOCOL, parseV1Timestamp } from "../domain/v1";
import { localDeployment, parseFlags, preflight, readTable, resolveTarget, runImport, summarize, type Call } from "../scripts/import-v1";
import type { FunctionReference } from "convex/server";
import { api, internal } from "./_generated/api";
import { addMember, setup, type T } from "./test.helpers";

const DIR = fileURLToPath(new URL("../spec/fixtures/v1-export/", import.meta.url));
const ADMIN = "admin@example.com";

const callFor = (t: T): Call => (fn, args) => {
  const name = fn.split(":")[1] as keyof typeof internal.importV1;
  if (name === "dryRun") return t.action(internal.importV1.dryRun, args as never);
  if (name === "status" || name === "v2Only" || name === "hours" || name === "employeeIds") return t.query(internal.importV1[name] as FunctionReference<"query", "internal">, args);
  return t.mutation(internal.importV1[name] as FunctionReference<"mutation", "internal">, args);
};

async function fresh() {
  const t = setup();
  const admin = await addMember(t, "admin", { email: ADMIN });
  return { t, admin, call: callFor(t) };
}

/** Every stored table the importer can touch, for "nothing changed" comparisons. */
const snapshot = (t: T) => t.run(async (ctx) => {
  const out: Record<string, unknown[]> = {};
  for (const table of ["workers", "schedules", "kiosks", "punches", "corrections", "shifts", "exceptions", "auditLog", "rosterCounter", "settings"] as const) {
    out[table] = await ctx.db.query(table).collect();
  }
  return out;
});

/** A copy of the synthetic export with some tables edited, as v1 would look later in the parallel run. */
function editedExport(edit: (tables: Record<string, Array<Record<string, unknown>>>) => void) {
  const dir = mkdtempSync(join(tmpdir(), "fwg-v1-export-"));
  cpSync(DIR, dir, { recursive: true });
  const names = ["workers", "schedules", "kiosks", "attendance", "attendanceCorrections", "attendanceCorrectionReversals"];
  const tables = Object.fromEntries(names.map((n) => [n, readTable(dir, n)]));
  edit(tables);
  for (const n of names) writeFileSync(join(dir, n, "documents.jsonl"), tables[n].map((r) => JSON.stringify(r)).join("\n") + "\n");
  return dir;
}

const LATER = (tables: Record<string, Array<Record<string, any>>>) => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const w = (id: string) => tables.workers.find((r) => r._id === id)!;
  Object.assign(w("w_ana"), { name: "Ana Testa-Renamed", department: "Paint" });
  Object.assign(w("w_ben"), { employeeId: "e200" });
  Object.assign(w("w_cy"), { active: true });
  tables.workers.push({ _id: "w_new", _creationTime: 1796900000000, name: "Neu Starter", employeeId: "E300", department: "Framing", active: true });
  Object.assign(tables.schedules.find((s) => s._id === "s_day")!, { endTime: "16:00", days: "[1,2,3,4]" });
  tables.attendance.push(
    { _id: "a10", _creationTime: 1796900000000, workerId: "w_ben", eventType: "clock_in", kioskId: "k_main", timestamp: "2026-12-10T22:00:00", confidence: 0.7 },
    { _id: "a11", _creationTime: 1796930000000, workerId: "w_ben", eventType: "clock_out", kioskId: "Side Gate", timestamp: "2026-12-11T06:00:00", confidence: 0.7 },
    { _id: "a12", _creationTime: 1796930000000, workerId: "w_ben", eventType: "break_start", kioskId: "k_main", timestamp: "2026-12-11T03:00:00", confidence: 0.7 },
  );
  tables.attendanceCorrections.push({ _id: "c4", _creationTime: 1796900000000, date: "2026-12-10", workerId: "w_new", action: "add_clock_in", correctedTimestamp: "2026-12-10T07:00:00", reason: "new badge", actorUserId: "u_old" });
  tables.attendanceCorrectionReversals.push({ _id: "r2", _creationTime: 1796900000000, correctionId: "c2", reason: "was a mistake", actorUserId: "u_old3", createdAt: "2026-12-10T15:00:00.000Z" });
};

afterEach(() => vi.useRealTimers());

type Tables = Record<string, Array<Record<string, any>>>; // eslint-disable-line @typescript-eslint/no-explicit-any
const punch = (_id: string, workerId: string, eventType: string, timestamp: string) =>
  ({ _id, _creationTime: 1796000000000, workerId, eventType, kioskId: "k_main", timestamp, confidence: 0.7 });
const shiftOf = (t: T, legacyId: string, date: string) => t.run(async (ctx) => {
  const w = (await ctx.db.query("workers").withIndex("by_legacy_id", (q) => q.eq("legacyId", legacyId)).first())!;
  return ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", w._id).eq("factoryDate", date)).unique();
});

describe("v1 importer", () => {
  test("imports the synthetic export, reports skipped rows, and a second identical run changes nothing", async () => {
    const { t, call } = await fresh();
    const report = await runImport({ dir: DIR, actorEmail: ADMIN, call });
    expect(report.counts).toEqual({
      workers: { rows: 4, created: 4, updated: 0, unchanged: 0, skipped: 0, warnings: 2 },
      schedules: { rows: 2, created: 2, updated: 0, unchanged: 0, skipped: 0, warnings: 1 },
      kiosks: { rows: 3, created: 2, updated: 0, unchanged: 0, skipped: 1, warnings: 0 },
      attendance: { rows: 9, created: 7, updated: 0, unchanged: 0, skipped: 2, warnings: 0 },
      corrections: { rows: 3, created: 3, updated: 0, unchanged: 0, skipped: 0, warnings: 0 },
    });
    // The cutover reconciliation (docs/CUTOVER.md gate 7): warnings are rows already counted as imported.
    for (const c of Object.values(report.counts)) expect(c.created + c.updated + c.unchanged + c.skipped).toBe(c.rows);
    expect(report.skipped).toEqual([
      { table: "kiosks", id: "k_odd", reason: "unknown kiosk type turnstile" },
      { table: "attendance", id: "a4", reason: expect.stringContaining("daylight saving gap") },
      { table: "attendance", id: "a6", reason: "unknown worker w_ghost" },
    ]);
    expect(report.warnings).toEqual([
      { table: "workers", id: "w_ana", reason: "employee ID E100 already used by worker w_dee in v1; imported without an employee ID" },
      { table: "workers", id: "w_dee", reason: "employee ID E100 already used by worker w_ana in v1; imported without an employee ID" },
      { table: "schedules", id: "s_night", reason: expect.stringContaining("not a same-day schedule") },
    ]);
    expect(report.changes.filter((c) => c.action === "created")).toHaveLength(18);
    expect(report.recomputed).toBeGreaterThan(0);

    const db = await t.run(async (ctx) => ({
      workers: await ctx.db.query("workers").collect(),
      schedules: await ctx.db.query("schedules").collect(),
      kiosks: await ctx.db.query("kiosks").collect(),
      punches: await ctx.db.query("punches").collect(),
      corrections: await ctx.db.query("corrections").collect(),
      shifts: await ctx.db.query("shifts").collect(),
      audit: await ctx.db.query("auditLog").collect(),
    }));
    const byLegacy = <R extends { legacyId: string | null }>(rows: R[], id: string) => rows.find((r) => r.legacyId === id)!;
    expect(byLegacy(db.workers, "w_ben")).toMatchObject({ employeeId: "E101", template: null, active: true });
    expect(byLegacy(db.workers, "w_ana").employeeId).toBeNull(); // E100 is claimed by w_dee too
    expect(byLegacy(db.workers, "w_cy")).toMatchObject({ active: false, deactivatedAt: Date.parse("2026-11-15T15:00:00.000Z") });
    expect(byLegacy(db.workers, "w_ana").joinedAt).toBe(Date.parse("2026-10-01T12:00:00Z"));
    expect(byLegacy(db.schedules, "s_day")).toMatchObject({ days: [1, 2, 3, 4, 5], department: "Framing", supported: true });
    expect(byLegacy(db.schedules, "s_night").supported).toBe(false);
    expect(byLegacy(db.kiosks, "k_main")).toMatchObject({ direction: "in", credentialHash: null });
    const mainId = byLegacy(db.kiosks, "k_main")._id;
    expect(byLegacy(db.punches, "a1")).toMatchObject({ kioskId: mainId, source: "import", idempotencyKey: "v1:a1", score: 0.71, factoryDate: "2026-12-08" });
    expect(byLegacy(db.punches, "a2")).toMatchObject({ kioskId: byLegacy(db.kiosks, "k_back")._id, occurredAt: Date.parse("2026-12-08T21:30:00Z") });
    expect(byLegacy(db.punches, "a3")).toMatchObject({ score: null });
    expect(byLegacy(db.punches, "a5").occurredAt).toBe(Date.parse("2026-11-01T06:30:00Z")); // first 01:30 of the fall-back night
    expect(byLegacy(db.corrections, "c3").reversal).toMatchObject({ reason: "wrong worker [v1 actor u_old2]" });
    expect(byLegacy(db.corrections, "c1").reason).toBe("double scan [v1 actor u_old]");
    const ana = byLegacy(db.workers, "w_ana")._id;
    expect(db.shifts.find((s) => s.workerId === ana && s.factoryDate === "2026-12-09")).toMatchObject({ hoursMs: 8.5 * 3_600_000, withheld: [] });
    expect(db.audit.map((a) => a.action)).toEqual(expect.arrayContaining(["importV1.workers", "importV1.attendance", "importV1.corrections"]));

    const before = await snapshot(t);
    const again = await runImport({ dir: DIR, actorEmail: ADMIN, call });
    expect(Object.values(again.counts).map((c) => [c.created, c.updated])).toEqual([[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]]);
    expect(again.counts.attendance).toEqual({ rows: 9, created: 0, updated: 0, unchanged: 7, skipped: 2, warnings: 0 });
    expect(again.changes).toEqual([]);
    expect(await snapshot(t)).toEqual(before);
  });

  test.each(["attendance", "corrections"] as const)("validates timestamps before saving imported %s", async (table) => {
    const { t } = await fresh();
    await t.mutation(internal.importV1.workers, {
      protocol: IMPORT_PROTOCOL, expectedSequence: 0, actorEmail: ADMIN,
      rows: [{ _id: "w", name: "Ana", active: true, _creationTime: Date.parse("2024-01-01T00:00:00Z") }],
    });
    const rows = [
      { _id: "bad-wall-date", timestamp: "2026-02-30T08:00:00" },
      { _id: "bad-offset-date", timestamp: "2026-02-30T08:00:00-06:00" },
      { _id: "bad-seconds", timestamp: "2026-12-08 08:00:60" },
      { _id: "bad-wall-hour", timestamp: "2026-12-08 24:00" },
      { _id: "bad-offset-minutes", timestamp: "2026-09-01 12:00:00+0560" },
      { _id: "bad-offset-hours", timestamp: "2026-09-01 12:00:00+24:00" },
      { _id: "good-local", timestamp: "2024-02-29 08:00:30.123456" },
      { _id: "good-offset", timestamp: "2024-02-29t08:00:30.123456-0600" },
    ].map((r) => ({
      ...r, workerId: "w", eventType: "clock_in", action: "add_clock_in", correctedTimestamp: r.timestamp,
      _creationTime: Date.parse("2026-12-09T00:00:00Z"),
    }));

    const report = await t.mutation(internal.importV1[table], { protocol: IMPORT_PROTOCOL, expectedSequence: 1, actorEmail: ADMIN, rows });
    expect(report.created).toBe(2);
    expect(report.skipped.map((row) => row.id)).toEqual([
      "bad-wall-date", "bad-offset-date", "bad-seconds", "bad-wall-hour", "bad-offset-minutes", "bad-offset-hours",
    ]);
    const saved = await t.run(async (ctx) => ctx.db.query(table === "attendance" ? "punches" : "corrections").take(rows.length));
    expect(saved.map(({ legacyId, occurredAt, factoryDate }) => ({ legacyId, occurredAt, factoryDate }))).toEqual([
      { legacyId: "good-local", occurredAt: Date.parse("2024-02-29T14:00:30.123Z"), factoryDate: "2024-02-29" },
      { legacyId: "good-offset", occurredAt: Date.parse("2024-02-29T14:00:30.123Z"), factoryDate: "2024-02-29" },
    ]);
  });

  test("rejects a wall timestamp on a skipped civil date", () => {
    expect(parseV1Timestamp("2011-12-30T00:00:00", "Pacific/Apia")).toMatchObject({ ok: false });
  });

  test("an import interrupted after new evidence commits leaves no stale totals, and the retry needs none (S13)", async () => {
    const { t, call } = await fresh();
    await runImport({ dir: DIR, actorEmail: ADMIN, call });
    const anaDay = async () => t.run(async (ctx) => {
      const ana = (await ctx.db.query("workers").withIndex("by_legacy_id", (q) => q.eq("legacyId", "w_ana")).first())!;
      return ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", ana._id).eq("factoryDate", "2026-12-08")).unique();
    });
    expect(await anaDay()).toMatchObject({ hoursMs: 8.5 * 3_600_000 }); // the outdated shift that stays stored
    // Later in v1: Ana came back for 16:00-18:00. The importer stops after the attendance batch commits.
    const dir = editedExport((tables) => tables.attendance.push(
      { _id: "a20", _creationTime: 1796800000000, workerId: "w_ana", eventType: "clock_in", kioskId: "k_main", timestamp: "2026-12-08T16:00:00", confidence: 0.7 },
      { _id: "a21", _creationTime: 1796800000001, workerId: "w_ana", eventType: "clock_out", kioskId: "k_back", timestamp: "2026-12-08T18:00:00", confidence: 0.7 },
    ));
    const stopping: Call = (fn, args) => (fn === "importV1:corrections" ? Promise.reject(new Error("interrupted")) : call(fn, args));
    await expect(runImport({ dir, actorEmail: ADMIN, call: stopping })).rejects.toThrow("interrupted");
    expect(await anaDay()).toMatchObject({ hoursMs: 10.5 * 3_600_000 });
    const retry = await runImport({ dir, actorEmail: ADMIN, call });
    expect(retry.counts.attendance).toMatchObject({ created: 0, unchanged: 9 });
    expect(await anaDay()).toMatchObject({ hoursMs: 10.5 * 3_600_000 });
  });

  test("a re-import applies v1 changes, reports each one, keeps v2-only rows, and is then idempotent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const { t, admin, call } = await fresh();
    await runImport({ dir: DIR, actorEmail: ADMIN, call });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    // Parallel run: rows created in v2 only.
    const v2 = await t.run(async (ctx) => {
      const ana = (await ctx.db.query("workers").withIndex("by_legacy_id", (q) => q.eq("legacyId", "w_ana")).first())!;
      const workerId = await ctx.db.insert("workers", { ...ana, _id: undefined, _creationTime: undefined, name: "Vee Only", employeeId: "V1", legacyId: null } as never);
      const punchId = await ctx.db.insert("punches", {
        workerId: ana._id, kioskId: null, type: "in", source: "face", occurredAt: Date.parse("2026-12-10T13:00:00Z"), receivedAt: 0, factoryDate: "2026-12-10",
        idempotencyKey: "v2-key", score: 0.8, margin: 0.2, liveness: "not_checked", supervisorId: null, clockTrust: "ok", modelVersion: null, legacyId: null,
      });
      const correctionId = await ctx.db.insert("corrections", {
        workerId: ana._id, factoryDate: "2026-12-10", action: "add_out", occurredAt: Date.parse("2026-12-10T21:00:00Z"), punchId: null, reason: "v2 fix",
        exceptionId: null, actorId: admin.memberId, createdAt: 0, reversal: null, legacyId: null,
      });
      return { workerId, punchId, correctionId };
    });
    const v2Rows = await t.run(async (ctx) => [await ctx.db.get(v2.workerId), await ctx.db.get(v2.punchId), await ctx.db.get(v2.correctionId)]);

    const dir = editedExport(LATER);
    const report = await runImport({ dir, actorEmail: ADMIN, call });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(report.counts).toEqual({
      workers: { rows: 5, created: 1, updated: 3, unchanged: 1, skipped: 0, warnings: 2 },
      schedules: { rows: 2, created: 0, updated: 1, unchanged: 1, skipped: 0, warnings: 1 },
      kiosks: { rows: 3, created: 0, updated: 0, unchanged: 2, skipped: 1, warnings: 0 },
      attendance: { rows: 12, created: 2, updated: 0, unchanged: 7, skipped: 3, warnings: 0 },
      corrections: { rows: 4, created: 1, updated: 1, unchanged: 2, skipped: 0, warnings: 0 },
    });
    for (const c of Object.values(report.counts)) expect(c.created + c.updated + c.unchanged + c.skipped).toBe(c.rows);
    const updated = Object.fromEntries(report.changes.filter((c) => c.action === "updated").map((c) => [`${c.table}:${c.id}`, c.fields]));
    expect(updated).toEqual({
      "workers:w_ana": { name: { from: "Ana Testa", to: "Ana Testa-Renamed" }, department: { from: "Framing", to: "Paint" } },
      "workers:w_ben": { employeeId: { from: "E101", to: "E200" } },
      "workers:w_cy": { active: { from: false, to: true } },
      "schedules:s_day": { days: { from: [1, 2, 3, 4, 5], to: [1, 2, 3, 4] }, end: { from: "15:30", to: "16:00" } },
      "attendanceCorrections:c2": { reversal: { from: null, to: expect.objectContaining({ reason: "was a mistake [v1 actor u_old3]" }) } },
    });
    expect(report.changes.filter((c) => c.action === "created").map((c) => c.id).sort()).toEqual(["a10", "a11", "c4", "w_new"]);
    expect(report.skipped).toEqual(expect.arrayContaining([{ table: "attendance", id: "a12", reason: "unknown event type break_start" }]));

    // v2-only rows are listed and untouched.
    expect(report.v2Only.workers).toEqual([expect.objectContaining({ id: v2.workerId, name: "Vee Only" })]);
    expect(report.v2Only.attendance).toEqual([expect.objectContaining({ id: v2.punchId, worker: "Ana Testa-Renamed", source: "face" })]);
    expect(report.v2Only.corrections).toEqual([expect.objectContaining({ id: v2.correctionId, action: "add_out" })]);
    expect(await t.run(async (ctx) => [await ctx.db.get(v2.workerId), await ctx.db.get(v2.punchId), await ctx.db.get(v2.correctionId)])).toEqual(v2Rows);

    const db = await t.run(async (ctx) => {
      const w = async (id: string) => (await ctx.db.query("workers").withIndex("by_legacy_id", (q) => q.eq("legacyId", id)).first())!;
      const ana = await w("w_ana");
      return {
        ana, ben: await w("w_ben"), cy: await w("w_cy"), neu: await w("w_new"),
        anaDay: await ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", ana._id).eq("factoryDate", "2026-12-09")).first(),
      };
    });
    expect(db.ana).toMatchObject({ name: "Ana Testa-Renamed", department: "Paint" });
    expect(db.ben.employeeId).toBe("E200");
    expect(db.cy).toMatchObject({ active: true, deactivatedAt: null });
    expect(db.neu).toMatchObject({ employeeId: "E300", active: true });
    // c2 (the 15:30 clock-out) was reversed in v1: Ana's 2026-12-09 is recomputed and no longer has paired hours.
    expect(db.anaDay).toMatchObject({ hoursMs: null });

    // Same export again: nothing changes.
    const before = await snapshot(t);
    const again = await runImport({ dir, actorEmail: ADMIN, call });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(again.changes).toEqual([]);
    expect(again.recomputed).toBe(0);
    expect(await snapshot(t)).toEqual(before);
  });

  test("an overnight pair split across imports recomputes the clock-in date, also when a later import voids or reverses", async () => {
    const { t, call } = await fresh();
    const steps: Array<(tables: Tables) => void> = [
      (x) => x.attendance.push(punch("a30", "w_ben", "clock_in", "2026-12-01T22:00:00")),
      (x) => x.attendance.push(punch("a31", "w_ben", "clock_out", "2026-12-02T06:00:00")),
      (x) => x.attendanceCorrections.push({ _id: "c30", _creationTime: 1796000000000, date: "2026-12-02", workerId: "w_ben", action: "void_event", originalAttendanceId: "a31", reason: "wrong worker", actorUserId: "u1", createdAt: "2026-12-03T15:00:00.000Z" }),
      (x) => x.attendanceCorrectionReversals.push({ _id: "r30", _creationTime: 1796000000000, correctionId: "c30", reason: "right worker after all", actorUserId: "u1", createdAt: "2026-12-04T15:00:00.000Z" }),
    ];
    const expected = [
      { hoursMs: null, withheld: ["unclosed_in"] }, // 22:00 clock-in, no clock-out yet
      { hoursMs: 8 * 3_600_000, withheld: [] }, // the 06:00 clock-out arrives in a later import, dated 2026-12-02
      { hoursMs: null, withheld: ["unclosed_in"] }, // v1 voids that clock-out
      { hoursMs: 8 * 3_600_000, withheld: [] }, // and later reverses the void
    ];
    for (let i = 0; i < steps.length; i++) {
      await runImport({ dir: editedExport((x) => steps.slice(0, i + 1).forEach((step) => step(x))), actorEmail: ADMIN, call });
      expect(await shiftOf(t, "w_ben", "2026-12-01")).toMatchObject(expected[i]);
    }
  });

  test("employee ID transfers and swaps are planned across the export: order-independent, collisions kept and reported", async () => {
    const run = async (reverse: boolean) => {
      const { t, call } = await fresh();
      const imp = (map: Record<string, string | undefined>) => runImport({
        dir: editedExport((x) => {
          for (const w of x.workers) w.employeeId = map[w._id as string];
          if (reverse) x.workers.reverse();
        }),
        actorEmail: ADMIN, call,
      });
      await imp({ w_ana: "1", w_ben: "2", w_cy: undefined, w_dee: "7" });
      await t.run(async (ctx) => {
        const ana = (await ctx.db.query("workers").withIndex("by_legacy_id", (q) => q.eq("legacyId", "w_ana")).first())!;
        await ctx.db.insert("workers", { ...ana, _id: undefined, _creationTime: undefined, name: "Vee Only", employeeId: "9", legacyId: null } as never);
      });
      const current = () => t.run(async (ctx) => Object.fromEntries((await ctx.db.query("workers").collect()).map((w) => [w.legacyId ?? w.name, w.employeeId])));
      const out = [];
      for (const map of [
        { w_ana: "2", w_ben: "3", w_cy: "9", w_dee: "7" }, // transfer: Ben 2 -> 3, Ana 1 -> 2; Cy asks for the v2-only worker's 9
        { w_ana: "3", w_ben: "2", w_cy: undefined, w_dee: "7" }, // swap
        { w_ana: "3", w_ben: "2", w_cy: undefined, w_dee: "7" }, // the same export again
        { w_ana: "3", w_ben: "2", w_cy: undefined, w_dee: "2" }, // Dee asks for Ben's 2, which Ben keeps
      ]) out.push({ report: await imp(map), ids: await current() });
      return out;
    };
    const forward = await run(false);
    const backward = await run(true);
    for (const [transfer, swap, again, taken] of [forward, backward]) {
      expect(transfer.ids).toEqual({ w_ana: "2", w_ben: "3", w_cy: null, w_dee: "7", "Vee Only": "9" });
      expect(transfer.report.changes.filter((c) => c.table === "workers")).toEqual(expect.arrayContaining([
        { table: "workers", id: "w_ana", action: "updated", fields: { employeeId: { from: "1", to: "2" } } },
        { table: "workers", id: "w_ben", action: "updated", fields: { employeeId: { from: "2", to: "3" } } },
      ]));
      expect(transfer.report.counts.workers).toMatchObject({ updated: 2, unchanged: 2, skipped: 0, warnings: 1 });
      expect(transfer.report.warnings.filter((s) => s.table === "workers"))
        .toEqual([{ table: "workers", id: "w_cy", reason: "employee ID 9 already used by a v2-only worker; imported without an employee ID" }]);
      expect(swap.ids).toEqual({ w_ana: "3", w_ben: "2", w_cy: null, w_dee: "7", "Vee Only": "9" });
      expect(swap.report.changes.filter((c) => c.table === "workers")).toEqual(expect.arrayContaining([
        { table: "workers", id: "w_ana", action: "updated", fields: { employeeId: { from: "2", to: "3" } } },
        { table: "workers", id: "w_ben", action: "updated", fields: { employeeId: { from: "3", to: "2" } } },
      ]));
      expect(swap.report.counts.workers).toMatchObject({ updated: 2, skipped: 0, warnings: 0 });
      expect(again.ids).toEqual(swap.ids);
      expect(again.report.changes).toEqual([]);
      expect(taken.ids).toEqual(swap.ids);
      expect(taken.report.changes).toEqual([]);
      expect(taken.report.warnings.filter((s) => s.table === "workers"))
        .toEqual([{ table: "workers", id: "w_dee", reason: "employee ID 2 already used by worker w_ben; kept 7" }]);
    }
    const sorted = (steps: typeof forward) => steps.map((s) => [...s.report.changes].sort((a, b) => a.id.localeCompare(b.id)));
    expect(sorted(backward)).toEqual(sorted(forward));
  });

  test("the v2-only report carries what a rollback needs to rebuild attendance in v1", async () => {
    const { t, admin, call } = await fresh();
    await runImport({ dir: DIR, actorEmail: ADMIN, call });
    const ids = await t.run(async (ctx) => {
      const ben = (await ctx.db.query("workers").withIndex("by_legacy_id", (q) => q.eq("legacyId", "w_ben")).first())!;
      const a9 = (await ctx.db.query("punches").withIndex("by_legacy_id", (q) => q.eq("legacyId", "a9")).first())!;
      const base = { workerId: ben._id, factoryDate: "2026-12-10", exceptionId: null, actorId: admin.memberId, legacyId: null };
      const punchId = await ctx.db.insert("punches", {
        workerId: ben._id, kioskId: null, type: "in", source: "face", occurredAt: Date.parse("2026-12-10T13:00:00Z"), receivedAt: 0, factoryDate: "2026-12-10",
        idempotencyKey: "v2-key", score: 0.8, margin: 0.2, liveness: "not_checked", supervisorId: null, clockTrust: "ok", modelVersion: null, legacyId: null,
      });
      const voidId = await ctx.db.insert("corrections", {
        ...base, factoryDate: "2026-12-08", action: "void", occurredAt: null, punchId: a9._id, reason: "v2 void", createdAt: 100, reversal: null,
      });
      const reversedId = await ctx.db.insert("corrections", {
        ...base, action: "add_out", occurredAt: Date.parse("2026-12-10T21:00:00Z"), punchId: null, reason: "v2 add", createdAt: 200,
        reversal: { reason: "typo", actorId: admin.memberId, at: 300 },
      });
      return { ben: ben._id, a9: a9._id, punchId, voidId, reversedId };
    });
    const report = await runImport({ dir: DIR, actorEmail: ADMIN, dryRun: true, call });
    const worker = { workerId: ids.ben, worker: "Ben Sample", workerLegacyId: "w_ben", employeeId: "E101" };
    expect(report.v2Only.attendance).toEqual([{ id: ids.punchId, ...worker, factoryDate: "2026-12-10", type: "in", source: "face", occurredAt: Date.parse("2026-12-10T13:00:00Z") }]);
    expect(report.v2Only.corrections).toEqual(expect.arrayContaining([
      {
        id: ids.voidId, ...worker, factoryDate: "2026-12-08", action: "void", occurredAt: null, createdAt: 100, reason: "v2 void",
        targetPunch: { id: ids.a9, legacyId: "a9", type: "out", occurredAt: Date.parse("2026-12-08T15:31:00Z"), factoryDate: "2026-12-08" },
        reversed: false, reversedAt: null,
      },
      {
        id: ids.reversedId, ...worker, factoryDate: "2026-12-10", action: "add_out", occurredAt: Date.parse("2026-12-10T21:00:00Z"), createdAt: 200,
        reason: "v2 add", targetPunch: null, reversed: true, reversedAt: 300,
      },
    ]));
    expect(report.v2Only.corrections).toHaveLength(2);
  });

  test("each batch stays well under Convex's 4,096 index ranges per transaction, dry run and real run alike", async () => {
    // convex-test enforces the limit itself; half of it leaves margin. Worst shapes: a void for each of N workers
    // (a dry run replays each worker and punch first), and new punches right after every worker changed department
    // (a dry run replays each worker's department change, which recomputes that worker forward).
    const N = 150;
    const workers = (department: string) => Array.from({ length: N }, (_, i) =>
      ({ _id: `wx${i}`, _creationTime: 1790000000000, name: `Worker ${i}`, employeeId: `X${i}`, department, active: true }));
    const punches = Array.from({ length: N }, (_, i) => punch(`ax${i}`, `wx${i}`, "clock_in", "2026-12-01T07:00:00"));
    const voids = Array.from({ length: N }, (_, i) => ({
      _id: `cx${i}`, _creationTime: 1796000000000, date: "2026-12-01", workerId: `wx${i}`, action: "void_event", originalAttendanceId: `ax${i}`,
      reason: "double scan", actorUserId: "u1", createdAt: "2026-12-02T15:00:00.000Z",
    }));
    const exportOf = (department: string, attendance: Tables[string], corrections: Tables[string]) => editedExport((x) => {
      x.workers = workers(department);
      x.attendance = attendance;
      x.attendanceCorrections = corrections;
      x.attendanceCorrectionReversals = [];
    });
    const limited = async () => {
      const t = setup({ transactionLimits: { databaseQueries: 2048 } });
      await addMember(t, "admin", { email: ADMIN });
      return callFor(t);
    };
    const shapes = [
      { before: null, after: exportOf("Framing", punches, voids) },
      { before: exportOf("Framing", [], []), after: exportOf("Paint", punches, []) },
    ];
    for (const { before, after } of shapes) {
      const reports = [];
      for (const dryRun of [true, false]) {
        const call = await limited();
        if (before) await runImport({ dir: before, actorEmail: ADMIN, call });
        reports.push(await runImport({ dir: after, actorEmail: ADMIN, dryRun, call }));
      }
      const [dry, real] = reports;
      expect(real.counts.attendance.created).toBe(N);
      expect(dry.counts).toEqual(real.counts);
      expect(dry.recomputed).toBe(real.recomputed);
    }
  }, 120_000);

  const limited = async () => {
    const t = setup({ transactionLimits: { databaseQueries: 2048 } });
    await addMember(t, "admin", { email: ADMIN });
    return { t, call: callFor(t) };
  };

  test("a department change for workers with future-dated punches stays bounded, recomputes those dates, and keeps past ones frozen", async () => {
    // v1 accepts future timestamps. Recomputing a worker forward used to read every date up to its last future row.
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const N = 25;
    const today = factoryDateOf(Date.now(), C.factory.defaultTimezone);
    const ahead = addDays(today, 90);
    const past = addDays(today, -10);
    const exportOf = (department: string) => editedExport((x) => {
      x.workers = Array.from({ length: N }, (_, i) => ({ _id: `wf${i}`, _creationTime: 1790000000000, name: `Worker ${i}`, employeeId: `F${i}`, department, active: true }));
      x.schedules = [{ _id: "s_paint", _creationTime: 1790000000000, name: "Paint day", days: "[0,1,2,3,4,5,6]", startTime: "07:00", endTime: "15:00", department: "Paint", active: true }];
      x.attendance = [
        ...Array.from({ length: N }, (_, i) => punch(`af${i}`, `wf${i}`, "clock_in", `${ahead}T07:00:00`)),
        punch("af_out", "wf0", "clock_out", `${ahead}T15:00:00`),
        punch("af_p1", "wf0", "clock_in", `${past}T07:00:00`),
        punch("af_p2", "wf0", "clock_out", `${past}T15:00:00`),
      ];
      x.attendanceCorrections = [];
      x.attendanceCorrectionReversals = [];
    });
    const [before, after] = [exportOf("Framing"), exportOf("Paint")];
    const reports = [];
    for (const dryRun of [true, false]) {
      const { t, call } = await limited();
      await runImport({ dir: before, actorEmail: ADMIN, call });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await shiftOf(t, "wf0", ahead)).toMatchObject({ hoursMs: 8 * 3_600_000, scheduleCandidates: [] });
      reports.push(await runImport({ dir: after, actorEmail: ADMIN, dryRun, call }));
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      if (dryRun) continue;
      for (let i = 0; i < N; i++) expect((await shiftOf(t, `wf${i}`, ahead))?.scheduleCandidates?.map((s) => s.name)).toEqual(["Paint day"]);
      expect(await shiftOf(t, "wf0", ahead)).toMatchObject({ hoursMs: 8 * 3_600_000 });
      expect(await shiftOf(t, "wf0", past)).toMatchObject({ hoursMs: 8 * 3_600_000, scheduleCandidates: [] }); // R-SCHED-04
    }
    const [dry, real] = reports;
    expect(real.counts.workers).toMatchObject({ updated: N, skipped: 0 });
    expect(dry.counts).toEqual(real.counts);
    expect(dry.recomputed).toBe(real.recomputed);
  }, 120_000);

  test("a schedule change for workers with future-dated punches stays bounded (recompute reads only each date's window)", async () => {
    // The paged schedule recompute handles many workers per transaction; each used to read every date up to its last future row.
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const N = 25;
    const today = factoryDateOf(Date.now(), C.factory.defaultTimezone);
    const ahead = addDays(today, 90);
    const exportOf = (endTime: string) => editedExport((x) => {
      x.workers = Array.from({ length: N }, (_, i) => ({ _id: `wg${i}`, _creationTime: 1790000000000, name: `Worker ${i}`, employeeId: `G${i}`, department: "Paint", active: true }));
      x.schedules = [{ _id: "s_paint", _creationTime: 1790000000000, name: "Paint day", days: "[0,1,2,3,4,5,6]", startTime: "07:00", endTime, department: "Paint", active: true }];
      x.attendance = Array.from({ length: N }, (_, i) => punch(`ag${i}`, `wg${i}`, "clock_in", `${ahead}T07:00:00`));
      x.attendanceCorrections = [];
      x.attendanceCorrectionReversals = [];
    });
    const { t, call } = await limited();
    await runImport({ dir: exportOf("15:00"), actorEmail: ADMIN, call });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await runImport({ dir: exportOf("16:00"), actorEmail: ADMIN, call });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    for (let i = 0; i < N; i++) expect((await shiftOf(t, `wg${i}`, ahead))?.scheduleCandidates?.map((s) => s.end)).toEqual(["16:00"]);
  }, 120_000);

  test("a schedule change with many workers on many distinct future dates stays bounded and clears the closeout block", async () => {
    // Round 4: the forward recompute used to recompute every future date any worker had, for each of 50 workers.
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const N = 50;
    const today = factoryDateOf(Date.now(), C.factory.defaultTimezone);
    const weeks = Array.from({ length: 10 }, (_, k) => addDays(today, 7 * (k + 1)));
    const exportOf = (endTime: string) => editedExport((x) => {
      x.workers = Array.from({ length: N }, (_, i) => ({ _id: `wm${i}`, _creationTime: 1790000000000, name: `Worker ${i}`, employeeId: `M${i}`, department: "Paint", active: true }));
      x.schedules = [{ _id: "s_paint", _creationTime: 1790000000000, name: "Paint day", days: "[0,1,2,3,4,5,6]", startTime: "07:00", endTime, department: "Paint", active: true }];
      x.attendance = Array.from({ length: N }, (_, i) => weeks.map((d, k) => punch(`am${i}_${k}`, `wm${i}`, "clock_in", `${d}T07:00:00`))).flat();
      x.attendanceCorrections = [];
      x.attendanceCorrectionReversals = [];
    });
    const { t, call } = await limited();
    await runImport({ dir: exportOf("15:00"), actorEmail: ADMIN, call });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await runImport({ dir: exportOf("16:00"), actorEmail: ADMIN, call });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    for (const i of [0, N - 1]) for (const d of weeks) expect((await shiftOf(t, `wm${i}`, d))?.scheduleCandidates?.map((s) => s.end)).toEqual(["16:00"]);
    expect(await t.run(async (ctx) => (await ctx.db.query("settings").first())?.scheduleRecompute ?? null)).toBeNull();
  }, 300_000);

  test("legacy CLI, release-only requests and an old server fail before any write", async () => {
    const { t, call } = await fresh();
    await runImport({ dir: DIR, actorEmail: ADMIN, call });
    const before = await snapshot(t);
    const args = { rows: [], actorEmail: ADMIN, release: { w_ben: "E101" } };
    await expect(call("importV1:workers", args)).rejects.toThrow();
    const { sequence } = await call("importV1:employeeIds", { protocol: IMPORT_PROTOCOL });
    await expect(call("importV1:workers", { ...args, protocol: IMPORT_PROTOCOL, expectedSequence: sequence }))
      .rejects.toThrow(/Incomplete/);
    const old = vi.fn(async () => ({ timezone: "UTC", timezoneLocked: true }));
    await expect(runImport({ dir: DIR, actorEmail: ADMIN, call: old })).rejects.toThrow(/protocol/);
    expect(old).toHaveBeenCalledTimes(1);
    expect(await snapshot(t)).toEqual(before);
  });

  test("2,000 pairwise swaps commit in bounded atomic groups, dry run and real run alike", async () => {
    const N = 2000;
    const exportOf = (swap: boolean) => editedExport((x) => {
      x.workers = Array.from({ length: N }, (_, i) => ({
        _id: `ws${i}`, _creationTime: 1790000000000, name: `Worker ${i}`, employeeId: `S${swap ? i ^ 1 : i}`, department: swap ? "Paint" : "Framing", active: true,
      }));
      x.schedules = [];
      x.attendance = [];
      x.attendanceCorrections = [];
      x.attendanceCorrectionReversals = [];
    });
    const [before, after] = [exportOf(false), exportOf(true)];
    const reports = [];
    for (const dryRun of [true, false]) {
      const { t, call } = await limited();
      await runImport({ dir: before, actorEmail: ADMIN, call });
      reports.push(await runImport({ dir: after, actorEmail: ADMIN, dryRun, call }));
      const ids = await t.run(async (ctx) => Object.fromEntries((await ctx.db.query("workers").collect()).map((w) => [w.legacyId, w.employeeId])));
      for (let i = 0; i < N; i++) expect(ids[`ws${i}`]).toBe(`S${dryRun ? i : i ^ 1}`);
    }
    const [dry, real] = reports;
    expect(real.counts.workers).toMatchObject({ rows: N, updated: N, skipped: 0, warnings: 0 });
    expect(real.changes.find((c) => c.id === "ws24")).toEqual({
      table: "workers", id: "ws24", action: "updated", fields: { employeeId: { from: "S24", to: "S25" }, department: { from: "Framing", to: "Paint" } },
    });
    expect(dry.counts).toEqual(real.counts);
    expect(dry.warnings).toEqual(real.warnings);
    expect([...dry.changes].sort((a, b) => a.id.localeCompare(b.id))).toEqual([...real.changes].sort((a, b) => a.id.localeCompare(b.id)));
  }, 300_000);

  test("preflight overnight pairs use the engine's pairing: first clock-in of a group, 16-hour maximum", () => {
    const dir = editedExport((x) => x.attendance.push(
      punch("a40", "w_ben", "clock_in", "2026-12-02T20:00:00"),
      punch("a41", "w_ben", "clock_in", "2026-12-02T22:00:00"), // repeated clock-in: the group keeps a40
      punch("a42", "w_ben", "clock_out", "2026-12-03T06:00:00"),
      punch("a43", "w_ana", "clock_in", "2026-12-04T08:00:00"),
      punch("a44", "w_ana", "clock_out", "2026-12-05T06:00:00"), // 22 hours: over the maximum, not a pair
    ));
    expect(preflight(dir, "America/Chicago").overnightPairs).toEqual([{
      workerId: "w_ben", name: "Ben Sample", inId: "a40", outId: "a42", inAt: "2026-12-02 20:00", outAt: "2026-12-03 06:00",
      inDate: "2026-12-02", outDate: "2026-12-03", hours: 10,
    }]);
  });

  test("preflight reports punches at the same instant as an ambiguous tie, never as a confident overnight pair", () => {
    // By v1 ids the 06:00 out sorts first and closes the 22:00 in (8 hours). v2 orders the same instant by its own
    // generated ids, so it may put the 06:00 in first, which leaves the 22:00 in unclosed (R-PAIR-03) and withholds.
    const dir = editedExport((x) => x.attendance.push(
      punch("a50", "w_ben", "clock_in", "2026-12-02T22:00:00"),
      punch("a51", "w_ben", "clock_out", "2026-12-03T06:00:00"),
      punch("a52", "w_ben", "clock_in", "2026-12-03T06:00:00"),
    ));
    const p = preflight(dir, "America/Chicago");
    expect(p.overnightPairs).toEqual([]);
    expect(p.timestampTies).toEqual([{
      workerId: "w_ben", name: "Ben Sample", at: "2026-12-03 06:00", date: "2026-12-03",
      punches: [{ id: "a51", type: "out" }, { id: "a52", type: "in" }],
    }]);
  });

  test("preflight reports no overnight pair that depends on how an earlier tie is ordered", () => {
    // Ben: in and out tied at 13:00, then 22:00 in, 06:00 out. Tied in first: the 22:00-06:00 pair (8 hours). Tied
    // out first: the 13:00 in stays open, the 22:00 in joins it, and 13:00-06:00 is too long (R-PAIR-05). Both id
    // orders are tried, since v2 orders the tie by its own ids. Ana's 14:00 out closes the day either way, so her
    // overnight pair is confident.
    for (const [inId, outId] of [["a60", "a61"], ["a61", "a60"]]) {
      const dir = editedExport((x) => x.attendance.push(
        punch(inId, "w_ben", "clock_in", "2026-12-02T13:00:00"),
        punch(outId, "w_ben", "clock_out", "2026-12-02T13:00:00"),
        punch("a62", "w_ben", "clock_in", "2026-12-02T22:00:00"),
        punch("a63", "w_ben", "clock_out", "2026-12-03T06:00:00"),
        punch("a64", "w_ana", "clock_in", "2026-12-02T13:00:00"),
        punch("a65", "w_ana", "clock_out", "2026-12-02T13:00:00"),
        punch("a66", "w_ana", "clock_out", "2026-12-02T14:00:00"),
        punch("a67", "w_ana", "clock_in", "2026-12-02T22:00:00"),
        punch("a68", "w_ana", "clock_out", "2026-12-03T06:00:00"),
      ));
      const p = preflight(dir, "America/Chicago");
      expect(p.overnightPairs).toEqual([{
        workerId: "w_ana", name: "Ana Testa", inId: "a67", outId: "a68", inAt: "2026-12-02 22:00", outAt: "2026-12-03 06:00",
        inDate: "2026-12-02", outDate: "2026-12-03", hours: 8,
      }]);
      expect(p.timestampTies.map((x) => [x.workerId, x.at])).toEqual([["w_ana", "2026-12-02 13:00"], ["w_ben", "2026-12-02 13:00"]]);
    }
  });

  test("a dry run runs the backend checks, reports what a real run would do, and writes nothing", async () => {
    const { t, call } = await fresh();
    const empty = await snapshot(t);
    const dry = await runImport({ dir: DIR, actorEmail: ADMIN, dryRun: true, call });
    expect(await snapshot(t)).toEqual(empty);
    expect(dry.dryRun).toBe(true);
    const real = await runImport({ dir: DIR, actorEmail: ADMIN, call });
    expect(dry.counts).toEqual(real.counts); // attendance and corrections found their workers and punches via context
    expect(dry.skipped).toEqual(real.skipped);
    expect(dry.warnings).toEqual(real.warnings);
    expect(dry.changes).toEqual(real.changes);
    expect(dry.recomputed).toBe(real.recomputed);

    // On an imported backend, a dry run of a later export shows the updates without applying them.
    const imported = await snapshot(t);
    const later = await runImport({ dir: editedExport(LATER), actorEmail: ADMIN, dryRun: true, call });
    expect(later.counts.workers).toMatchObject({ created: 1, updated: 3 });
    expect(later.counts.corrections).toMatchObject({ created: 1, updated: 1 });
    expect(await snapshot(t)).toEqual(imported);

    await expect(runImport({ dir: DIR, actorEmail: "nobody@example.com", dryRun: true, call })).rejects.toThrow(/No active admin account/);
    await expect(runImport({ dir: DIR, actorEmail: "nobody@example.com", call })).rejects.toThrow(/No active admin account/);
  });

  test("the preflight report covers schedules, overnight pairs, employee IDs, kiosks, event types and the time zone", async () => {
    const { call } = await fresh();
    const report = await runImport({ dir: editedExport(LATER), actorEmail: ADMIN, dryRun: true, call });
    expect(report.timezone).toBe("America/Chicago");
    expect(report.timezoneLocked).toBe(false);
    const p = report.preflight;
    // Night (Sun, Sat, no department) applies to every active worker: no department has its own weekend schedule.
    expect(p.unsupportedSchedules).toEqual([expect.objectContaining({ id: "s_night", start: "22:00", end: "06:00", days: "Sun,Sat", active: true })]);
    expect(p.unsupportedSchedules[0].activeWorkers.map((w) => w.id).sort()).toEqual(["w_ana", "w_ben", "w_cy", "w_dee", "w_new"]);
    expect(p.overnightPairs).toEqual([expect.objectContaining({ workerId: "w_ben", inId: "a10", outId: "a11", inDate: "2026-12-10", outDate: "2026-12-11", hours: 8 })]);
    expect(p.duplicateEmployeeIds).toEqual([{ employeeId: "E100", workers: [{ id: "w_ana", name: "Ana Testa-Renamed", active: true }, { id: "w_dee", name: "Dee Duplicate", active: true }] }]);
    expect(p.unknownKioskRefs).toEqual([{ ref: "Side Gate", problem: "unknown", rows: 1, examples: ["a11"] }]);
    expect(p.unknownKioskTypes).toEqual([{ id: "k_odd", name: "Turnstile", type: "turnstile" }]);
    expect(p.unknownEventTypes).toEqual([{ eventType: "break_start", rows: 1, examples: ["a12"] }]);

    const text = summarize(report, "report.json");
    for (const line of ["DRY RUN", "America/Chicago (not locked yet", "Night 22:00-06:00 Sun,Sat: 5 active workers", "Punch pairs that cross midnight (1)", "E100: Ana Testa-Renamed (w_ana), Dee Duplicate (w_dee)", "Side Gate: unknown, 1 punches", "break_start: 1 rows", "Full report: report.json"]) {
      expect(text).toContain(line);
    }
  });
});

describe("hours reconciliation (scripts/compare-hours.ts)", () => {
  test("v2 hours carry the v1 worker id, so an imported period matches v1's own hours CSV", async () => {
    const { t, call } = await fresh();
    await runImport({ dir: DIR, actorEmail: ADMIN, call });
    const v2 = await loadV2(call, "2026-12-08", "2026-12-09");
    expect(v2).toEqual(expect.arrayContaining([expect.objectContaining({ factoryDate: "2026-12-09", legacyId: "w_ana", hoursMs: 8.5 * 3_600_000 })]));
    const v1 = readV1Csv("Worker,Department,First In,Last Out,Hours,Note,Worker ID,Employee ID\nAna Testa,Framing,,,8.50,,w_ana,E100\n", "2026-12-09");
    const ana = compareHours(v1, v2.filter((r) => r.factoryDate === "2026-12-09" && r.legacyId === "w_ana"));
    expect(ana).toEqual([expect.objectContaining({ status: "match", v1: 8.5, v2: 8.5 })]);
    await expect(t.query(internal.importV1.hours, { from: "2026-11-01", to: "2026-12-09" })).rejects.toThrow(/31 days/);
  });
});

describe("import targets", () => {
  test("local by default; refused when a cloud key or URL would redirect npx convex run", () => {
    expect(localDeployment({ CONVEX_DEPLOYMENT: "anonymous:anonymous-agent" }, "/nonexistent")).toBe("anonymous:anonymous-agent");
    expect(localDeployment({ CONVEX_DEPLOYMENT: "local:local-me" }, "/nonexistent")).toBe("local:local-me");
    expect(localDeployment({ CONVEX_DEPLOYMENT: "dev:happy-otter-123" }, "/nonexistent")).toBeNull();
    expect(localDeployment({ CONVEX_DEPLOYMENT: "anonymous:x", CONVEX_DEPLOY_KEY: "prod:abc" }, "/nonexistent")).toBeNull();
    expect(resolveTarget({}, { CONVEX_DEPLOYMENT: "anonymous:anonymous-agent" }, "/nonexistent")).toEqual({ kind: "local", label: "local backend anonymous:anonymous-agent" });
    expect(resolveTarget({}, { CONVEX_DEPLOYMENT: "anonymous:x", CONVEX_DEPLOY_KEY: "prod:abc|k" }, "/nonexistent")).toHaveProperty("error");
    expect(resolveTarget({ confirmTarget: "x" }, { CONVEX_DEPLOYMENT: "anonymous:x" }, "/nonexistent")).toHaveProperty("error");
  });

  test("a URL target reads its key from the environment and needs confirmation unless it is localhost", () => {
    const url = "https://happy-otter-123.convex.cloud";
    const key = { CONVEX_DEPLOY_KEY: "prod:happy-otter-123|secret" };
    expect(resolveTarget({ url }, {}, "/")).toEqual({ error: expect.stringContaining("CONVEX_DEPLOY_KEY") });
    expect(resolveTarget({ url }, key, "/")).toEqual({ error: expect.stringContaining("--confirm-target happy-otter-123.convex.cloud") });
    expect(resolveTarget({ url, confirmTarget: "other.convex.cloud" }, key, "/")).toHaveProperty("error");
    expect(resolveTarget({ url, confirmTarget: "happy-otter-123.convex.cloud" }, { CONVEX_DEPLOY_KEY: "prod:sad-cat-9|secret" }, "/"))
      .toEqual({ error: expect.stringContaining("not happy-otter-123.convex.cloud") });
    expect(resolveTarget({ url: "http://happy-otter-123.convex.cloud", confirmTarget: "happy-otter-123.convex.cloud" }, key, "/")).toEqual({ error: expect.stringContaining("https") });
    expect(resolveTarget({ url: `${url}/`, confirmTarget: "happy-otter-123.convex.cloud" }, key, "/"))
      .toEqual({ kind: "url", url, key: "prod:happy-otter-123|secret", label: `prod deployment happy-otter-123 ${url}` });
    expect(resolveTarget({ url: "http://127.0.0.1:3610" }, { CONVEX_DEPLOY_KEY: "local-admin-key" }, "/"))
      .toEqual({ kind: "url", url: "http://127.0.0.1:3610", key: "local-admin-key", label: "local backend http://127.0.0.1:3610" });
  });

  test("flags: a key can never be passed on the command line", () => {
    const valued = ["--export", "--actor-email", "--url", "--confirm-target"];
    expect(parseFlags(["--export", "d", "--actor-email", "a@b.c", "--dry-run"], valued, ["--dry-run"])).toEqual({ export: "d", "actor-email": "a@b.c", "dry-run": true });
    expect(parseFlags(["--export", "d", "--admin-key", "secret"], valued, [])).toEqual({ error: expect.stringContaining("--admin-key") });
    expect(parseFlags(["--url"], valued, [])).toHaveProperty("error");
  });
});

test.each([undefined, null, "  "])("sparse V1 metadata (%s) cannot release an existing ID or change status", async value => {
  const { t, call } = await fresh();
  await runImport({ dir: DIR, actorEmail: ADMIN, call });
  const read = () => t.run(ctx => ctx.db.query("workers").withIndex("by_legacy_id", q => q.eq("legacyId", "w_ben")).unique());
  const before = await read();
  const dir = editedExport(x => {
    const ben = x.workers.find(w => w._id === "w_ben")!;
    ben.department = ben.employeeId = value;
    x.workers.push({ _id: "another", name: ben.name, employeeId: "e101", department: value, active: false, _creationTime: 1790000000000 });
  });
  for (const dryRun of [true, false, false]) {
    const report = await runImport({ dir, actorEmail: ADMIN, call, dryRun });
    expect(report.warnings.some(w => w.id === "another")).toBe(true);
    expect(await read()).toEqual(before);
  }
  const other = await t.run(ctx => ctx.db.query("workers").withIndex("by_legacy_id", q => q.eq("legacyId", "another")).unique());
  expect(other).toMatchObject({ active: false, department: "", employeeId: null });
  expect(other?._id).not.toBe(before?._id);
});

test("invalid status and non-text metadata block V1 import before any write", async () => {
  const { t, call } = await fresh();
  const before = await snapshot(t);
  for (const change of [{ active: null }, { employeeId: 7 }, { department: false }]) {
    const dir = editedExport(x => Object.assign(x.workers[0], change));
    await expect(runImport({ dir, actorEmail: ADMIN, call })).rejects.toThrow(/status|text/);
    expect(await snapshot(t)).toEqual(before);
  }
});

test("a sparse rerun reports retained fields and the effective unsupported schedule", async () => {
  const { call, admin } = await fresh();
  const partial = (omit: boolean) => editedExport(x => {
    x.workers = x.workers.filter(w => w._id === "w_ben");
    if (omit) delete x.workers[0].department;
    x.schedules = x.schedules.filter(s => s._id === "s_night");
    x.schedules[0].department = "Paint";
    x.attendance = x.attendanceCorrections = x.attendanceCorrectionReversals = [];
  });
  await runImport({ dir: partial(false), actorEmail: ADMIN, call });
  for (const dryRun of [true, false]) {
    const report = await runImport({ dir: partial(true), actorEmail: ADMIN, call, dryRun });
    expect(report.preflight.retainedMetadata).toEqual([{ id: "w_ben", fields: ["department"] }]);
    expect(report.preflight.unsupportedSchedules[0].activeWorkers.map(w => w.id)).toEqual(["w_ben"]);
    expect((await admin.as.query(api.schedules.list, {}))[0]).toMatchObject({ assignedWorkers: 1, supported: false });
  }
});

test("an intervening edit invalidates the entire worker batch before a transfer", async () => {
  const { t, call, admin } = await fresh();
  await runImport({ dir: DIR, actorEmail: ADMIN, call });
  const dir = editedExport(x => {
    const ben = x.workers.find(w => w._id === "w_ben")!;
    delete ben.employeeId;
    delete ben.department;
  });
  const ben = (await t.run(ctx => ctx.db.query("workers").withIndex("by_legacy_id", q => q.eq("legacyId", "w_ben")).unique()))!;
  await expect(runImport({ dir, actorEmail: ADMIN, call: async (fn, args) => {
    if (fn === "importV1:workers") {
      await admin.as.mutation(api.workers.update, {
        workerId: ben._id, expectedSequence: ben.rosterSequence, employeeId: "0007", department: "Finishing",
      });
    }
    return call(fn, args);
  } })).rejects.toThrow(/Roster changed/);
  expect(await t.run(ctx => ctx.db.get(ben._id))).toMatchObject({ employeeId: "0007", department: "Finishing" });
  await runImport({ dir, actorEmail: ADMIN, call });
  expect(await t.run(ctx => ctx.db.get(ben._id))).toMatchObject({ employeeId: "0007", department: "Finishing" });
});

test("clearing department recomputes all 101 future punched dates", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const { t, call, admin } = await fresh();
  const today = factoryDateOf(Date.now(), C.factory.defaultTimezone);
  const dir = editedExport(x => {
    x.workers = x.workers.filter(w => w._id === "w_ben");
    x.schedules = [{ _id: "s_team", name: "Team", days: "[0,1,2,3,4,5,6]", startTime: "07:00", endTime: "15:00", active: true, department: "Paint" }];
    x.attendance = Array.from({ length: 101 }, (_, i) => punch("future" + i, "w_ben", "clock_in", addDays(today, i + 1) + "T08:00:00"));
    x.attendanceCorrections = x.attendanceCorrectionReversals = [];
  });
  await runImport({ dir, actorEmail: ADMIN, call });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const last = (await shiftOf(t, "w_ben", addDays(today, 101)))!;
  expect(last.assignment).toBe("unique");
  await admin.as.mutation(api.workers.update, { workerId: last.workerId, expectedSequence: 1, department: "" });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  for (const day of [100, 101]) {
    const date = addDays(today, day);
    expect((await admin.as.query(api.workers.get, { workerId: last.workerId, date })).assignmentToday).toBe("none");
    expect(await shiftOf(t, "w_ben", date)).toMatchObject({ assignment: "none", punchCount: 1 });
  }
}, 30_000);

test("rollback holds unbound namesakes, keeps status and never maps by a reused employee ID", async () => {
  const { t, admin, call } = await fresh();
  const { workerId } = await admin.as.mutation(api.workers.create, { name: "Ben  Sample", department: "Other", employeeId: "E101" });
  await admin.as.mutation(api.workers.setActive, { workerId, active: false });
  const before = await snapshot(t);
  const r = await runImport({ dir: DIR, dryRun: true, call, actorEmail: ADMIN });
  expect(r.rollbackBlockers).toEqual([{ workerId, reasons: ["no verified V1 binding", "namesake", "V1 employee ID already held", "must remain inactive"] }]);
  expect(r.v2Only.workers).toContainEqual(expect.objectContaining({ id: workerId, department: "Other", active: false }));
  expect(await snapshot(t)).toEqual(before);
});

test("rollback checks existing bindings for missing identities and status drift without reactivating", async () => {
  const { t, call, admin } = await fresh();
  await runImport({ dir: DIR, call, actorEmail: ADMIN });
  const ben = (await t.run(ctx => ctx.db.query("workers").withIndex("by_legacy_id", q => q.eq("legacyId", "w_ben")).unique()))!;
  await admin.as.mutation(api.workers.setActive, { workerId: ben._id, active: false });
  const before = await snapshot(t);
  const check = (dir: string) => runImport({ dir, call, actorEmail: ADMIN, dryRun: true });
  expect((await check(DIR)).rollbackBlockers).toContainEqual({ workerId: ben._id, reasons: ["V1 and V2 active status differ"] });
  const dir = editedExport(x => { x.workers = x.workers.filter(w => w._id !== "w_ben"); });
  expect((await check(dir)).rollbackBlockers).toContainEqual({ workerId: ben._id, reasons: ["bound worker missing from V1 export"] });
  expect(await snapshot(t)).toEqual(before);
});

test("an oversized transfer cycle is refused before writing any row", async () => {
  const { t, call } = await fresh();
  const cycle = (offset: number) => editedExport(x => {
    x.workers = Array.from({ length: 26 }, (_, i) => ({
      _id: "worker" + i, name: "Sample", employeeId: "EMP" + ((i + offset) % 26), active: true, _creationTime: 1790000000000,
    }));
    x.attendance = x.attendanceCorrections = x.attendanceCorrectionReversals = x.schedules = [];
  });
  await runImport({ dir: cycle(0), actorEmail: ADMIN, call });
  const before = await snapshot(t);
  await expect(runImport({ dir: cycle(1), actorEmail: ADMIN, call })).rejects.toThrow(/atomic batch/);
  expect(await snapshot(t)).toEqual(before);
});

test("internal batches reject partial transfers, duplicate claimants, invalid identities and excess rows without writes", async () => {
  const { call, t } = await fresh();
  const worker = (_id: string, employeeId: string) => ({ _id, employeeId, _creationTime: 1, active: true, name: "Twin" });
  const batch = { actorEmail: ADMIN, protocol: IMPORT_PROTOCOL, expectedSequence: 0 };
  const result = await call("importV1:workers", { ...batch, rows: [worker("A", "E0"), worker("B", "E1")] });
  const before = await snapshot(t);
  const send = (rows: unknown[], release = {}) => call("importV1:workers", { ...batch, expectedSequence: result.sequence, rows, release });
  await expect(send([worker("A", "X"), worker("B", "E0"), worker("B", "Y")], { A: "E0" })).rejects.toThrow();
  await expect(send([worker("A", "X")], { A: "E0" })).rejects.toThrow();
  await expect(send([worker("A", "X"), worker("B", " x ")])).rejects.toThrow();
  await expect(send([worker(" ", "X")])).rejects.toThrow();
  await expect(send([{ ...worker("A", "Y"), department: 77 }])).rejects.toThrow();
  await expect(send([worker("A", "Z".repeat(90000))])).rejects.toThrow();
  await expect(send(Array.from({ length: 26 }, (_, i) => worker("w" + i, "X" + i)))).rejects.toThrow();
  await expect(call("importV1:workers", { ...batch, expectedSequence: result.sequence, protocol: "sparse-workers-v1",
    rows: [worker("A", "X")] })).rejects.toThrow();
  expect(await snapshot(t)).toEqual(before);
  await send([worker("B", "E0"), worker("A", "X")], { A: "E0" });
  const roster = await call("importV1:employeeIds", { protocol: IMPORT_PROTOCOL });
  expect(roster.workers.map((w: { employeeId: string }) => w.employeeId)).toEqual(["X", "E0"]);
});
