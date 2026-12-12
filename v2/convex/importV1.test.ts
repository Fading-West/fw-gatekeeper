// v1 importer on synthetic exports (CONTRACT 10/11, docs/CUTOVER.md): counts, idempotent re-run, DST-gap row reported,
// re-import reconciliation (v1 authoritative, v2-only rows kept), rolled-back dry run, preflight, and target selection.
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { compareHours, loadV2, readV1Csv } from "../scripts/compare-hours";
import { localDeployment, parseFlags, readTable, resolveTarget, runImport, summarize, type Call } from "../scripts/import-v1";
import type { FunctionReference } from "convex/server";
import { internal } from "./_generated/api";
import { addMember, setup, type T } from "./test.helpers";

const DIR = fileURLToPath(new URL("../spec/fixtures/v1-export/", import.meta.url));
const ADMIN = "admin@example.com";

const callFor = (t: T): Call => (fn, args) => {
  const name = fn.split(":")[1] as keyof typeof internal.importV1;
  if (name === "dryRun") return t.action(internal.importV1.dryRun, args as never);
  if (name === "status" || name === "v2Only" || name === "hours") return t.query(internal.importV1[name] as FunctionReference<"query", "internal">, args);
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

describe("v1 importer", () => {
  test("imports the synthetic export, reports skipped rows, and a second identical run changes nothing", async () => {
    const { t, call } = await fresh();
    const report = await runImport({ dir: DIR, actorEmail: ADMIN, call });
    expect(report.counts).toEqual({
      workers: { rows: 4, created: 4, updated: 0, unchanged: 0, skipped: 1 },
      schedules: { rows: 2, created: 2, updated: 0, unchanged: 0, skipped: 1 },
      kiosks: { rows: 3, created: 2, updated: 0, unchanged: 0, skipped: 1 },
      attendance: { rows: 9, created: 7, updated: 0, unchanged: 0, skipped: 2 },
      corrections: { rows: 3, created: 3, updated: 0, unchanged: 0, skipped: 0 },
    });
    expect(report.skipped).toEqual(expect.arrayContaining([
      { table: "attendance", id: "a4", reason: expect.stringContaining("daylight saving gap") },
      { table: "attendance", id: "a6", reason: "unknown worker w_ghost" },
      { table: "kiosks", id: "k_odd", reason: "unknown kiosk type turnstile" },
      { table: "workers", id: "w_dee", reason: expect.stringContaining("E100 already used") },
      { table: "schedules", id: "s_night", reason: expect.stringContaining("not a same-day schedule") },
    ]));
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
    expect(again.counts.attendance).toEqual({ rows: 9, created: 0, updated: 0, unchanged: 7, skipped: 2 });
    expect(again.changes).toEqual([]);
    expect(await snapshot(t)).toEqual(before);
  });

  test("a rerun after an import stopped before its final recompute still recomputes the existing rows' dates (S13)", async () => {
    const { t, call } = await fresh();
    await runImport({ dir: DIR, actorEmail: ADMIN, call });
    await t.run(async (ctx) => { for (const s of await ctx.db.query("shifts").collect()) await ctx.db.delete(s._id); }); // as if interrupted
    const again = await runImport({ dir: DIR, actorEmail: ADMIN, call });
    expect(again.counts.attendance.created).toBe(0);
    expect(again.recomputed).toBeGreaterThan(0);
    const ana = (await t.run((ctx) => ctx.db.query("workers").withIndex("by_legacy_id", (q) => q.eq("legacyId", "w_ana")).first()))!._id;
    const shifts = await t.run((ctx) => ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", ana).eq("factoryDate", "2026-12-09")).collect());
    expect(shifts).toEqual([expect.objectContaining({ hoursMs: 8.5 * 3_600_000 })]);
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
      workers: { rows: 5, created: 1, updated: 3, unchanged: 1, skipped: 1 },
      schedules: { rows: 2, created: 0, updated: 1, unchanged: 1, skipped: 1 },
      kiosks: { rows: 3, created: 0, updated: 0, unchanged: 2, skipped: 1 },
      attendance: { rows: 12, created: 2, updated: 0, unchanged: 7, skipped: 3 },
      corrections: { rows: 4, created: 1, updated: 1, unchanged: 2, skipped: 0 },
    });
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
    // Days with imported evidence but no stored shift (Ben's reversed add_in) are recomputed again, and stay identical.
    expect(again.recomputed).toBeLessThanOrEqual(1);
    expect(await snapshot(t)).toEqual(before);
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
