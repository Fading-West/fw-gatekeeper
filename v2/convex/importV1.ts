// v1 import and re-import (CONTRACT 10, docs/CUTOVER.md). Internal functions called in batches of <= 100 by
// scripts/import-v1.ts. Matched to earlier imports via legacyId; v1 is authoritative for the fields it owns, so a
// rerun updates changed workers and schedules, adds new punches and corrections, and never deletes v2-only data.
// Each batch returns counts, every change, and skipped rows with reasons. Owner: builder A.
import { ConvexError, v } from "convex/values";
import { canonicalJson } from "../domain/digest";
import { isSupportedSchedule } from "../domain/engine";
import { addDays, factoryDateOf, isFactoryDate } from "../domain/time";
import { parseV1Days, parseV1Timestamp, V1_KIOSK_DIRECTION } from "../domain/v1";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { recomputeWorker, scheduleForwardRecompute } from "./engine";
import { insertKiosk } from "./kiosks";
import { audit, bumpRoster, fail, getSettings, normalizeEmployeeId } from "./lib";
import { recomputeWorkerForward } from "./workers";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Skipped = { table: string; id: string; reason: string };
type Change = { table: string; id: string; action: "created" | "updated"; fields?: Record<string, { from: any; to: any }> };
type Result = {
  created: number; updated: number; unchanged: number; skipped: Skipped[]; changes: Change[];
  touched: Array<{ workerId: Id<"workers">; date: string }>;
};
type Env = { tz: string; me: Doc<"members"> };
type Each = (ctx: MutationCtx, row: any, r: Result, env: Env) => Promise<void>;

type Table = "workers" | "schedules" | "kiosks" | "attendance" | "corrections";
const DRY_RUN = "DRY_RUN";
const table = v.union(v.literal("workers"), v.literal("schedules"), v.literal("kiosks"), v.literal("attendance"), v.literal("corrections"));

const batchArgs = {
  rows: v.array(v.any()),
  actorEmail: v.string(),
  /** Run every check and write, then roll the transaction back and return the result (see `dryRun`). */
  dryRun: v.optional(v.boolean()),
  /** Dry run only: rows this batch depends on (earlier tables are not stored in a dry run). Replayed silently first. */
  context: v.optional(v.object({ workers: v.optional(v.array(v.any())), kiosks: v.optional(v.array(v.any())), attendance: v.optional(v.array(v.any())) })),
};

const emptyResult = (): Result => ({ created: 0, updated: 0, unchanged: 0, skipped: [], changes: [], touched: [] });

async function actor(ctx: MutationCtx, email: string) {
  const m = await ctx.db.query("members").withIndex("by_email", (q) => q.eq("email", email.trim().toLowerCase())).first();
  if (!m || m.role !== "admin" || !m.active) throw new Error(`No active admin account with email ${email}. Create it first (members:createFirstAdmin).`);
  return m;
}

async function byLegacy<T extends "workers" | "schedules" | "kiosks" | "punches" | "corrections">(ctx: MutationCtx, table: T, legacyId: unknown) {
  if (typeof legacyId !== "string" || !legacyId) return null;
  return (await ctx.db.query(table as any).withIndex("by_legacy_id", (q: any) => q.eq("legacyId", legacyId)).first()) as Doc<T> | null;
}

/** Fields whose value differs, as { field: { from, to } }; null when nothing differs. */
function diff(before: Record<string, unknown>, after: Record<string, unknown>) {
  const fields: Record<string, { from: any; to: any }> = {};
  for (const [k, to] of Object.entries(after)) if (canonicalJson(before[k] ?? null) !== canonicalJson(to)) fields[k] = { from: before[k] ?? null, to };
  return Object.keys(fields).length ? fields : null;
}

/** An already imported punch or correction: recompute its day only if it has no stored shift (an interrupted import). */
async function touchIfUncomputed(ctx: MutationCtx, r: Result, workerId: Id<"workers">, date: string) {
  const shift = await ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", date)).first();
  if (!shift) r.touched.push({ workerId, date });
}

// ------------------------------------------------------------------ per-row handlers

const importWorker: Each = async (ctx, w, r) => {
  const existing = await byLegacy(ctx, "workers", w._id);
  const name = String(w.name ?? "").trim() || "Unnamed worker";
  const department = String(w.department ?? "").trim();
  const active = w.active === true;
  const wanted = normalizeEmployeeId(w.employeeId);
  let employeeId = wanted;
  if (wanted) {
    const holder = await ctx.db.query("workers").withIndex("by_employee_id", (q) => q.eq("employeeId", wanted)).first();
    if (holder && holder._id !== existing?._id) {
      employeeId = existing ? existing.employeeId : null;
      r.skipped.push({ table: "workers", id: w._id, reason: `employee ID ${wanted} already used; ${existing ? `kept ${existing.employeeId ?? "none"}` : "imported without it"}` });
    }
  }
  const updatedAt = Date.parse(w.updatedAt ?? "");
  if (!existing) {
    const joinedAt = Number(w._creationTime);
    const purgedAt = Date.parse(w.biometricsPurgedAt ?? "");
    await ctx.db.insert("workers", {
      name, employeeId, department, active, joinedAt, deactivatedAt: active ? null : Number.isFinite(updatedAt) ? updatedAt : joinedAt,
      rosterSequence: await bumpRoster(ctx), template: null, biometricsPurgedAt: Number.isFinite(purgedAt) ? purgedAt : null,
      enrollRequestKey: null, legacyId: w._id,
    });
    r.created++;
    r.changes.push({ table: "workers", id: w._id, action: "created" });
    return;
  }
  const next = { name, employeeId, department, active };
  const fields = diff(existing, next);
  if (!fields) { r.unchanged++; return; }
  const deactivatedAt = fields.active ? { deactivatedAt: active ? null : Number.isFinite(updatedAt) ? updatedAt : Date.now() } : {};
  await ctx.db.patch(existing._id, { ...next, ...deactivatedAt, rosterSequence: await bumpRoster(ctx) });
  // Same rule as workers.update / setActive: today and later dates that already have rows.
  if (fields.department || fields.active) await recomputeWorkerForward(ctx, existing._id);
  r.updated++;
  r.changes.push({ table: "workers", id: w._id, action: "updated", fields });
};

const importSchedule: Each = async (ctx, s, r) => {
  const days = parseV1Days(s.days);
  const times = { start: String(s.startTime ?? ""), end: String(s.endTime ?? "") };
  const supported = isSupportedSchedule(times);
  if (!days.length) r.skipped.push({ table: "schedules", id: s._id, reason: "no valid days; imported without days" });
  if (!supported) r.skipped.push({ table: "schedules", id: s._id, reason: `${times.start}-${times.end} is not a same-day schedule; imported with a warning` });
  const next = {
    name: String(s.name ?? "").trim() || "Schedule", days, ...times, department: String(s.department ?? "").trim() || null,
    active: s.active === true, supported,
  };
  const existing = await byLegacy(ctx, "schedules", s._id);
  if (!existing) {
    await ctx.db.insert("schedules", { ...next, legacyId: s._id });
    r.created++;
    r.changes.push({ table: "schedules", id: s._id, action: "created" });
    return;
  }
  const fields = diff(existing, next);
  if (!fields) { r.unchanged++; return; }
  await ctx.db.patch(existing._id, next);
  r.updated++;
  r.changes.push({ table: "schedules", id: s._id, action: "updated", fields });
};

/** Kiosks are matched but never updated: v2 devices get their own names, credentials and settings. */
const importKiosk: Each = async (ctx, k, r) => {
  if (await byLegacy(ctx, "kiosks", k._id)) { r.unchanged++; return; }
  const direction = V1_KIOSK_DIRECTION[String(k.type)];
  if (!direction) { r.skipped.push({ table: "kiosks", id: k._id, reason: `unknown kiosk type ${k.type}` }); return; }
  const id = await insertKiosk(ctx, { name: String(k.name ?? "") || "Kiosk", location: String(k.location ?? ""), direction });
  await ctx.db.patch(id, { active: k.active === true, legacyId: k._id });
  r.created++;
  r.changes.push({ table: "kiosks", id: k._id, action: "created" });
};

/** Rows carry kioskId already resolved to a v1 kiosk _id by the script (v1 accepted names and device ids too). */
const importAttendance: Each = async (ctx, a, r, { tz }) => {
  const skip = (reason: string) => r.skipped.push({ table: "attendance", id: a._id, reason });
  const worker = await byLegacy(ctx, "workers", a.workerId);
  const type = a.eventType === "clock_in" ? "in" : a.eventType === "clock_out" ? "out" : null;
  const t = parseV1Timestamp(a.timestamp, tz);
  const existing = await byLegacy(ctx, "punches", a._id);
  if (existing) {
    // v2 punches are immutable: a v1 row edited after import is reported, not applied.
    if (worker?._id !== existing.workerId || type !== existing.type || !t.ok || t.ms !== existing.occurredAt) {
      skip("changed in v1 after it was imported; v2 punches are immutable, so the imported punch is kept");
    }
    r.unchanged++;
    await touchIfUncomputed(ctx, r, existing.workerId, existing.factoryDate);
    return;
  }
  if (!worker) { skip(`unknown worker ${a.workerId}`); return; }
  if (!type) { skip(`unknown event type ${a.eventType}`); return; }
  if (!t.ok) { skip(t.reason); return; }
  const factoryDate = factoryDateOf(t.ms, tz);
  await ctx.db.insert("punches", {
    workerId: worker._id, kioskId: (await byLegacy(ctx, "kiosks", a.kioskId))?._id ?? null, type, source: "import", occurredAt: t.ms,
    receivedAt: Number(a._creationTime), factoryDate, idempotencyKey: `v1:${a._id}`,
    score: a.note === "manual_clock" || typeof a.confidence !== "number" ? null : a.confidence, margin: null,
    liveness: a.livenessConfirmed === true ? "passed" : "not_checked", supervisorId: null, clockTrust: "ok", modelVersion: null, legacyId: a._id,
  });
  r.touched.push({ workerId: worker._id, date: factoryDate });
  r.created++;
  r.changes.push({ table: "attendance", id: a._id, action: "created" });
};

const ACTIONS: Record<string, "add_in" | "add_out" | "void" | undefined> = { add_clock_in: "add_in", add_clock_out: "add_out", void_event: "void" };
const v1Actor = (id: unknown) => ` [v1 actor ${id ?? "unknown"}]`;

function reversalOf(c: any, me: Doc<"members">) {
  if (!c.reversal) return null;
  const at = Date.parse(c.reversal.createdAt ?? "");
  return {
    reason: `${String(c.reversal.reason ?? "").trim() || "Reversed in v1"}${v1Actor(c.reversal.actorUserId)}`,
    actorId: me._id, at: Number.isFinite(at) ? at : Number(c.reversal._creationTime),
  };
}

/** Rows are v1 attendanceCorrections, each with an optional inline `reversal` (from attendanceCorrectionReversals). */
const importCorrection: Each = async (ctx, c, r, { tz, me }) => {
  const skip = (reason: string) => r.skipped.push({ table: "attendanceCorrections", id: c._id, reason });
  const existing = await byLegacy(ctx, "corrections", c._id);
  if (existing) {
    const reversal = reversalOf(c, me);
    if (reversal && !existing.reversal) {
      // Reversed in v1 after the import: the one allowed change to a correction.
      await ctx.db.patch(existing._id, { reversal });
      r.updated++;
      r.changes.push({ table: "attendanceCorrections", id: c._id, action: "updated", fields: { reversal: { from: null, to: reversal } } });
      r.touched.push({ workerId: existing.workerId, date: existing.factoryDate });
      return;
    }
    if (!reversal && existing.reversal) skip("reversed in v2 but not in v1; the v2 reversal is kept");
    r.unchanged++;
    await touchIfUncomputed(ctx, r, existing.workerId, existing.factoryDate);
    return;
  }
  const worker = await byLegacy(ctx, "workers", c.workerId);
  if (!worker) { skip(`unknown worker ${c.workerId}`); return; }
  const action = ACTIONS[String(c.action)];
  if (!action) { skip(`unknown action ${c.action}`); return; }
  let occurredAt: number | null = null;
  let punchId: Id<"punches"> | null = null;
  let factoryDate: string;
  if (action === "void") {
    const punch = await byLegacy(ctx, "punches", c.originalAttendanceId);
    if (!punch) { skip(`voided punch ${c.originalAttendanceId} was not imported`); return; }
    if (punch.workerId !== worker._id) { skip("voided punch belongs to another worker"); return; }
    const voids = await ctx.db.query("corrections").withIndex("by_punch", (q) => q.eq("punchId", punch._id)).collect();
    if (!c.reversal && voids.some((x) => x.action === "void" && x.reversal === null)) { skip("punch already voided"); return; }
    punchId = punch._id;
    factoryDate = punch.factoryDate;
  } else {
    const t = parseV1Timestamp(c.correctedTimestamp, tz);
    if (!t.ok) { skip(t.reason); return; }
    occurredAt = t.ms;
    factoryDate = factoryDateOf(t.ms, tz);
    if (isFactoryDate(String(c.date)) && c.date !== factoryDate) skip(`time falls on ${factoryDate}, not ${c.date}; imported on ${factoryDate}`);
  }
  const createdAt = Date.parse(c.createdAt ?? "");
  await ctx.db.insert("corrections", {
    workerId: worker._id, factoryDate, action, occurredAt, punchId,
    reason: `${String(c.reason ?? "").trim() || "Imported from v1"}${v1Actor(c.actorUserId)}`, exceptionId: null, actorId: me._id,
    createdAt: Number.isFinite(createdAt) ? createdAt : Number(c._creationTime), reversal: reversalOf(c, me), legacyId: c._id,
  });
  r.touched.push({ workerId: worker._id, date: factoryDate });
  r.created++;
  r.changes.push({ table: "attendanceCorrections", id: c._id, action: "created" });
};

const HANDLERS: Record<Table, Each> = {
  workers: importWorker, schedules: importSchedule, kiosks: importKiosk, attendance: importAttendance, corrections: importCorrection,
};
const AUDIT_TABLE: Record<Table, string> = { workers: "workers", schedules: "schedules", kiosks: "kiosks", attendance: "punches", corrections: "corrections" };

function batch(of: Table) {
  return internalMutation({
    args: batchArgs,
    handler: async (ctx, { rows, actorEmail, dryRun, context }): Promise<Result> => {
      const me = await actor(ctx, actorEmail);
      const env = { tz: (await getSettings(ctx)).timezone, me };
      if (context) {
        if (!dryRun) throw new Error("context is only for dry runs");
        const scratch = emptyResult();
        for (const t of ["workers", "kiosks", "attendance"] as const) for (const row of context[t] ?? []) await HANDLERS[t](ctx, row, scratch, env);
      }
      const r = emptyResult();
      for (const row of rows) await HANDLERS[of](ctx, row, r, env);
      // R-SCHED-04, as schedules.update: a new or changed schedule recomputes today and later dates.
      if (of === "schedules" && (r.created || r.updated)) await scheduleForwardRecompute(ctx);
      if (r.created || r.updated) {
        await audit(ctx, {
          actor: { kind: "member", id: me._id }, action: `importV1.${of}`, targetTable: AUDIT_TABLE[of], targetId: "batch",
          details: { created: r.created, updated: r.updated, unchanged: r.unchanged, skipped: r.skipped.length },
        });
      }
      if (dryRun) {
        // Rolled-back ids differ per batch, so a dry run names worker-days by the v1 worker id.
        for (const t of r.touched) t.workerId = ((await ctx.db.get(t.workerId))?.legacyId ?? t.workerId) as Id<"workers">;
        throw new ConvexError({ code: DRY_RUN, result: r } as any); // rolls every write back
      }
      return r;
    },
  });
}

export const workers = batch("workers");
export const schedules = batch("schedules");
export const kiosks = batch("kiosks");
export const attendance = batch("attendance");
export const corrections = batch("corrections");

/**
 * Dry run of one batch: the same mutation, checks and writes as a real import, rolled back by throwing at the end.
 * The result travels back in the error and is returned here, so nothing is ever stored.
 */
export const dryRun = internalAction({
  args: { table, batch: v.object(batchArgs) },
  handler: async (ctx, { table: of, batch: args }): Promise<Result> => {
    const fn = {
      workers: internal.importV1.workers, schedules: internal.importV1.schedules, kiosks: internal.importV1.kiosks,
      attendance: internal.importV1.attendance, corrections: internal.importV1.corrections,
    }[of];
    try {
      await ctx.runMutation(fn, { ...args, dryRun: true });
    } catch (e) {
      const data = e instanceof ConvexError ? (e.data as { code?: string; result?: Result }) : null;
      if (data?.code === DRY_RUN && data.result) return data.result;
      throw e;
    }
    throw new Error("Dry run batch did not roll back.");
  },
});

/** Final step: recompute every touched (worker, date). Imports resolve past dates against current schedules. */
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

/** The target's factory time zone (used to read offset-free v1 times) and whether it is already locked (R-TZ-02). */
export const status = internalQuery({
  args: {},
  handler: async (ctx): Promise<{ timezone: string; timezoneLocked: boolean }> => ({
    timezone: (await getSettings(ctx)).timezone,
    timezoneLocked: (await ctx.db.query("punches").first()) !== null,
  }),
});

/** One page of rows that exist only in v2 (no legacyId), for the import report. Never changed by the importer. */
export const v2Only = internalQuery({
  args: { table, cursor: v.union(v.string(), v.null()) },
  handler: async (ctx, { table: of, cursor }) => {
    const name = AUDIT_TABLE[of] as "workers" | "schedules" | "kiosks" | "punches" | "corrections";
    const page = await ctx.db.query(name).withIndex("by_legacy_id", (q) => q.eq("legacyId", null)).paginate({ cursor, numItems: 200 });
    const names = new Map<string, string>();
    const workerName = async (id: Id<"workers">) => {
      if (!names.has(id)) names.set(id, (await ctx.db.get(id))?.name ?? "");
      return names.get(id)!;
    };
    const rows: Array<Record<string, unknown>> = [];
    for (const d of page.page as any[]) {
      if (name === "workers") rows.push({ id: d._id, name: d.name, employeeId: d.employeeId, active: d.active });
      else if (name === "schedules") rows.push({ id: d._id, name: d.name, days: d.days, start: d.start, end: d.end, department: d.department, active: d.active });
      else if (name === "kiosks") rows.push({ id: d._id, name: d.name, direction: d.direction, active: d.active });
      else if (name === "punches") rows.push({ id: d._id, worker: await workerName(d.workerId), factoryDate: d.factoryDate, type: d.type, source: d.source, occurredAt: d.occurredAt });
      else rows.push({ id: d._id, worker: await workerName(d.workerId), factoryDate: d.factoryDate, action: d.action, reversed: d.reversal !== null });
    }
    return { rows, cursor: page.isDone ? null : page.continueCursor };
  },
});

/** Paired hours per worker-day with the worker's v1 id, for scripts/compare-hours.ts (31 days at most). */
export const hours = internalQuery({
  args: { from: v.string(), to: v.string() },
  handler: async (ctx, { from, to }) => {
    if (!isFactoryDate(from) || !isFactoryDate(to) || to < from || addDays(from, 31) <= to) fail("INVALID_ARGUMENT", "Choose a range of up to 31 days.");
    const shifts = await ctx.db.query("shifts").withIndex("by_date", (q) => q.gte("factoryDate", from).lte("factoryDate", to)).collect();
    const workers = new Map<string, Doc<"workers"> | null>();
    const rows = [];
    for (const s of shifts) {
      if (s.punchCount === 0) continue;
      if (!workers.has(s.workerId)) workers.set(s.workerId, await ctx.db.get(s.workerId));
      const w = workers.get(s.workerId);
      rows.push({
        factoryDate: s.factoryDate, workerId: s.workerId, legacyId: w?.legacyId ?? null, name: w?.name ?? "", employeeId: w?.employeeId ?? null,
        hoursMs: s.hoursMs, withheld: s.withheld,
      });
    }
    return rows;
  },
});
