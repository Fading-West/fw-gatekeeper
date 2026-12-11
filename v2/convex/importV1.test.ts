// v1 importer on the synthetic export (CONTRACT 10/11): counts, idempotent re-run, DST-gap row reported.
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { localDeployment, runImport, type Call } from "../scripts/import-v1";
import { parseV1Timestamp } from "../domain/v1";
import type { FunctionReference } from "convex/server";
import { internal } from "./_generated/api";
import { addMember, setup, type T } from "./test.helpers";

const DIR = fileURLToPath(new URL("../spec/fixtures/v1-export/", import.meta.url));
const callFor = (t: T): Call => (fn, args) => {
  const name = fn.split(":")[1] as keyof typeof internal.importV1;
  return t.mutation(internal.importV1[name] as FunctionReference<"mutation", "internal">, args);
};

describe("v1 importer", () => {
  test("imports the synthetic export, reports skipped rows, and is idempotent", async () => {
    const t = setup();
    await addMember(t, "admin", { email: "admin@example.com" });
    const report = await runImport({ dir: DIR, actorEmail: "admin@example.com", call: callFor(t) });
    expect(report.counts).toEqual({
      workers: { rows: 4, created: 4, existing: 0, skipped: 1 },
      schedules: { rows: 2, created: 2, existing: 0, skipped: 1 },
      kiosks: { rows: 3, created: 2, existing: 0, skipped: 1 },
      attendance: { rows: 9, created: 7, existing: 0, skipped: 2 },
      corrections: { rows: 3, created: 3, existing: 0, skipped: 0 },
    });
    expect(report.skipped).toEqual(expect.arrayContaining([
      { table: "attendance", id: "a4", reason: expect.stringContaining("daylight saving gap") },
      { table: "attendance", id: "a6", reason: "unknown worker w_ghost" },
      { table: "kiosks", id: "k_odd", reason: "unknown kiosk type turnstile" },
      { table: "workers", id: "w_dee", reason: expect.stringContaining("E100 already used") },
      { table: "schedules", id: "s_night", reason: expect.stringContaining("not a same-day schedule") },
    ]));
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

    const again = await runImport({ dir: DIR, actorEmail: "admin@example.com", call: callFor(t) });
    expect(Object.values(again.counts).map((c) => c.created)).toEqual([0, 0, 0, 0, 0]);
    expect(again.counts.attendance).toEqual({ rows: 9, created: 0, existing: 7, skipped: 2 });
    expect(await t.run((ctx) => ctx.db.query("punches").collect())).toHaveLength(7);
  });

  test.each(["attendance", "corrections"] as const)("validates timestamps before saving imported %s", async (table) => {
    const t = setup();
    const actorEmail = "admin@example.com";
    await addMember(t, "admin", { email: actorEmail });
    await t.mutation(internal.importV1.workers, {
      actorEmail,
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

    const report = await t.mutation(internal.importV1[table], { actorEmail, rows });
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

  test("a rerun after an import stopped before its final recompute still recomputes the existing rows' dates (S13)", async () => {
    const t = setup();
    await addMember(t, "admin", { email: "admin@example.com" });
    await runImport({ dir: DIR, actorEmail: "admin@example.com", call: callFor(t) });
    await t.run(async (ctx) => { for (const s of await ctx.db.query("shifts").collect()) await ctx.db.delete(s._id); }); // as if interrupted
    const again = await runImport({ dir: DIR, actorEmail: "admin@example.com", call: callFor(t) });
    expect(again.counts.attendance.created).toBe(0);
    expect(again.recomputed).toBeGreaterThan(0);
    const ana = (await t.run((ctx) => ctx.db.query("workers").withIndex("by_legacy_id", (q) => q.eq("legacyId", "w_ana")).first()))!._id;
    const shifts = await t.run((ctx) => ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", ana).eq("factoryDate", "2026-12-09")).collect());
    expect(shifts).toEqual([expect.objectContaining({ hoursMs: 8.5 * 3_600_000 })]);
  });

  test("dry run reads only; the importer needs an admin actor and a local target", async () => {
    const t = setup();
    const dry = await runImport({ dir: DIR, actorEmail: "nobody@example.com", dryRun: true, call: callFor(t) });
    expect(dry.counts.attendance).toEqual({ rows: 9, created: 0, existing: 0, skipped: 0 });
    await expect(runImport({ dir: DIR, actorEmail: "nobody@example.com", call: callFor(t) })).rejects.toThrow(/No admin account/);
    expect(localDeployment({ CONVEX_DEPLOYMENT: "anonymous:anonymous-agent" }, "/nonexistent")).toBe("anonymous:anonymous-agent");
    expect(localDeployment({ CONVEX_DEPLOYMENT: "local:local-me" }, "/nonexistent")).toBe("local:local-me");
    expect(localDeployment({ CONVEX_DEPLOYMENT: "dev:happy-otter-123" }, "/nonexistent")).toBeNull();
    expect(localDeployment({ CONVEX_DEPLOYMENT: "anonymous:x", CONVEX_DEPLOY_KEY: "prod:abc" }, "/nonexistent")).toBeNull();
  });
});
