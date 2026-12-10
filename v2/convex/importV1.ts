// One-time v1 import (CONTRACT 10). Internal mutations called in batches of <= 100 by scripts/import-v1.ts.
// Idempotent via legacyId. Each returns counts and skipped rows with reasons. Owner: builder A.
import { v } from "convex/values";
import { isSupportedSchedule } from "../domain/engine";
import { factoryDateOf, isFactoryDate } from "../domain/time";
import { parseV1Days, parseV1Timestamp, V1_KIOSK_DIRECTION } from "../domain/v1";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { recomputeWorker } from "./engine";
import { insertKiosk } from "./kiosks";
import { audit, bumpRoster, getSettings, normalizeEmployeeId } from "./lib";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Skipped = { table: string; id: string; reason: string };
type Result = { created: number; existing: number; skipped: Skipped[]; touched: Array<{ workerId: string; date: string }> };
const batchArgs = { rows: v.array(v.any()), actorEmail: v.string() };

async function actor(ctx: MutationCtx, email: string) {
  const m = await ctx.db.query("members").withIndex("by_email", (q) => q.eq("email", email.trim().toLowerCase())).first();
  if (!m || m.role !== "admin") throw new Error(`No admin account with email ${email}. Create it first (devtools:bootstrapAdmin).`);
  return m;
}

async function byLegacy<T extends "workers" | "schedules" | "kiosks" | "punches" | "corrections">(ctx: MutationCtx, table: T, legacyId: unknown) {
  if (typeof legacyId !== "string" || !legacyId) return null;
  return (await ctx.db.query(table as any).withIndex("by_legacy_id", (q: any) => q.eq("legacyId", legacyId)).first()) as Doc<T> | null;
}

function run(table: string, each: (ctx: MutationCtx, row: any, r: Result, tz: string) => Promise<void>) {
  return internalMutation({
    args: batchArgs,
    handler: async (ctx, { rows, actorEmail }): Promise<Result> => {
      const me = await actor(ctx, actorEmail);
      const { timezone } = await getSettings(ctx);
      const r: Result = { created: 0, existing: 0, skipped: [], touched: [] };
      for (const row of rows) await each(ctx, row, r, timezone);
      if (r.created) await audit(ctx, { actor: { kind: "member", id: me._id }, action: `importV1.${table}`, targetTable: table, targetId: "batch", details: { created: r.created, existing: r.existing, skipped: r.skipped.length } });
      return r;
    },
  });
}

export const workers = run("workers", async (ctx, w, r) => {
  if (await byLegacy(ctx, "workers", w._id)) { r.existing++; return; }
  let employeeId = normalizeEmployeeId(w.employeeId);
  if (employeeId && (await ctx.db.query("workers").withIndex("by_employee_id", (q) => q.eq("employeeId", employeeId)).first())) {
    r.skipped.push({ table: "workers", id: w._id, reason: `employee ID ${employeeId} already used; imported without it` });
    employeeId = null;
  }
  const joinedAt = Number(w._creationTime);
  const updatedAt = Date.parse(w.updatedAt ?? "");
  const purgedAt = Date.parse(w.biometricsPurgedAt ?? "");
  await ctx.db.insert("workers", {
    name: String(w.name ?? "").trim() || "Unnamed worker", employeeId, department: String(w.department ?? "").trim(),
    active: w.active === true, joinedAt, deactivatedAt: w.active === true ? null : Number.isFinite(updatedAt) ? updatedAt : joinedAt,
    rosterSequence: await bumpRoster(ctx), template: null, biometricsPurgedAt: Number.isFinite(purgedAt) ? purgedAt : null,
    enrollRequestKey: null, legacyId: w._id,
  });
  r.created++;
});

export const schedules = run("schedules", async (ctx, s, r) => {
  if (await byLegacy(ctx, "schedules", s._id)) { r.existing++; return; }
  const days = parseV1Days(s.days);
  const row = { start: String(s.startTime ?? ""), end: String(s.endTime ?? "") };
  if (!days.length) r.skipped.push({ table: "schedules", id: s._id, reason: "no valid days; imported without days" });
  const supported = isSupportedSchedule(row);
  if (!supported) r.skipped.push({ table: "schedules", id: s._id, reason: `${row.start}-${row.end} is not a same-day schedule; imported with a warning` });
  await ctx.db.insert("schedules", {
    name: String(s.name ?? "").trim() || "Schedule", days, ...row, department: String(s.department ?? "").trim() || null,
    active: s.active === true, supported, legacyId: s._id,
  });
  r.created++;
});

export const kiosks = run("kiosks", async (ctx, k, r) => {
  if (await byLegacy(ctx, "kiosks", k._id)) { r.existing++; return; }
  const direction = V1_KIOSK_DIRECTION[String(k.type)];
  if (!direction) { r.skipped.push({ table: "kiosks", id: k._id, reason: `unknown kiosk type ${k.type}` }); return; }
  const id = await insertKiosk(ctx, { name: String(k.name ?? "") || "Kiosk", location: String(k.location ?? ""), direction });
  await ctx.db.patch(id, { active: k.active === true, legacyId: k._id });
  r.created++;
});

/** Rows carry kioskId already resolved to a v1 kiosk _id by the script (v1 accepted names and device ids too). */
export const attendance = run("attendance", async (ctx, a, r, tz) => {
  const existing = await byLegacy(ctx, "punches", a._id);
  // Existing rows are still reported, so a rerun after an interrupted import recomputes their dates.
  if (existing) { r.existing++; r.touched.push({ workerId: existing.workerId, date: existing.factoryDate }); return; }
  const worker = await byLegacy(ctx, "workers", a.workerId);
  if (!worker) { r.skipped.push({ table: "attendance", id: a._id, reason: `unknown worker ${a.workerId}` }); return; }
  const type = a.eventType === "clock_in" ? "in" : a.eventType === "clock_out" ? "out" : null;
  if (!type) { r.skipped.push({ table: "attendance", id: a._id, reason: `unknown event type ${a.eventType}` }); return; }
  const t = parseV1Timestamp(a.timestamp, tz);
  if (!t.ok) { r.skipped.push({ table: "attendance", id: a._id, reason: t.reason }); return; }
  const factoryDate = factoryDateOf(t.ms, tz);
  await ctx.db.insert("punches", {
    workerId: worker._id, kioskId: (await byLegacy(ctx, "kiosks", a.kioskId))?._id ?? null, type, source: "import", occurredAt: t.ms,
    receivedAt: Number(a._creationTime), factoryDate, idempotencyKey: `v1:${a._id}`,
    score: a.note === "manual_clock" || typeof a.confidence !== "number" ? null : a.confidence, margin: null,
    liveness: a.livenessConfirmed === true ? "passed" : "not_checked", supervisorId: null, clockTrust: "ok", modelVersion: null, legacyId: a._id,
  });
  r.touched.push({ workerId: worker._id, date: factoryDate });
  r.created++;
});

const ACTIONS: Record<string, "add_in" | "add_out" | "void" | undefined> = { add_clock_in: "add_in", add_clock_out: "add_out", void_event: "void" };

/** Rows are v1 attendanceCorrections, each with an optional inline `reversal` (from attendanceCorrectionReversals). */
export const corrections = internalMutation({
  args: batchArgs,
  handler: async (ctx, { rows, actorEmail }): Promise<Result> => {
    const me = await actor(ctx, actorEmail);
    const { timezone: tz } = await getSettings(ctx);
    const r: Result = { created: 0, existing: 0, skipped: [], touched: [] };
    const skip = (id: string, reason: string) => r.skipped.push({ table: "attendanceCorrections", id, reason });
    for (const c of rows) {
      const existing = await byLegacy(ctx, "corrections", c._id);
      if (existing) { r.existing++; r.touched.push({ workerId: existing.workerId, date: existing.factoryDate }); continue; }
      const worker = await byLegacy(ctx, "workers", c.workerId);
      if (!worker) { skip(c._id, `unknown worker ${c.workerId}`); continue; }
      const action = ACTIONS[String(c.action)];
      if (!action) { skip(c._id, `unknown action ${c.action}`); continue; }
      let occurredAt: number | null = null;
      let punchId: Id<"punches"> | null = null;
      let factoryDate: string;
      if (action === "void") {
        const punch = await byLegacy(ctx, "punches", c.originalAttendanceId);
        if (!punch) { skip(c._id, `voided punch ${c.originalAttendanceId} was not imported`); continue; }
        if (punch.workerId !== worker._id) { skip(c._id, "voided punch belongs to another worker"); continue; }
        const voids = await ctx.db.query("corrections").withIndex("by_punch", (q) => q.eq("punchId", punch._id)).collect();
        if (!c.reversal && voids.some((x) => x.action === "void" && x.reversal === null)) { skip(c._id, "punch already voided"); continue; }
        punchId = punch._id;
        factoryDate = punch.factoryDate;
      } else {
        const t = parseV1Timestamp(c.correctedTimestamp, tz);
        if (!t.ok) { skip(c._id, t.reason); continue; }
        occurredAt = t.ms;
        factoryDate = factoryDateOf(t.ms, tz);
        if (isFactoryDate(String(c.date)) && c.date !== factoryDate) skip(c._id, `time falls on ${factoryDate}, not ${c.date}; imported on ${factoryDate}`);
      }
      const suffix = ` [v1 actor ${c.actorUserId ?? "unknown"}]`;
      const createdAt = Date.parse(c.createdAt ?? "");
      const revAt = Date.parse(c.reversal?.createdAt ?? "");
      await ctx.db.insert("corrections", {
        workerId: worker._id, factoryDate, action, occurredAt, punchId,
        reason: `${String(c.reason ?? "").trim() || "Imported from v1"}${suffix}`, exceptionId: null, actorId: me._id,
        createdAt: Number.isFinite(createdAt) ? createdAt : Number(c._creationTime),
        reversal: c.reversal ? {
          reason: `${String(c.reversal.reason ?? "").trim() || "Reversed in v1"} [v1 actor ${c.reversal.actorUserId ?? "unknown"}]`,
          actorId: me._id, at: Number.isFinite(revAt) ? revAt : Number(c.reversal._creationTime),
        } : null,
        legacyId: c._id,
      });
      r.touched.push({ workerId: worker._id, date: factoryDate });
      r.created++;
    }
    if (r.created) await audit(ctx, { actor: { kind: "member", id: me._id }, action: "importV1.corrections", targetTable: "corrections", targetId: "batch", details: { created: r.created, existing: r.existing, skipped: r.skipped.length } });
    return r;
  },
});

/** Final step: recompute every imported (worker, date). */
export const recompute = internalMutation({
  args: { items: v.array(v.object({ workerId: v.id("workers"), date: v.string() })) },
  handler: async (ctx, { items }): Promise<number> => {
    const byWorker = new Map<Id<"workers">, string[]>();
    for (const { workerId, date } of items) byWorker.set(workerId, [...(byWorker.get(workerId) ?? []), date]);
    const now = Date.now();
    for (const [workerId, dates] of byWorker) await recomputeWorker(ctx, workerId, dates, now, { resolvePast: true });
    return items.length;
  },
});
