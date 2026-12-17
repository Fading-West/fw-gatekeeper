// v1 import and re-import (CONTRACT 10, docs/CUTOVER.md). Internal functions called in batches of <= 25 rows by
// scripts/import-v1.ts. Matched to earlier imports via legacyId; v1 is authoritative for the fields it owns, so a
// rerun updates changed workers and schedules, adds new punches and corrections, and never deletes v2-only data.
// Each batch returns counts, every change, skipped rows (not imported) and warnings (rows imported or kept with a
// note), each with a reason. Owner: builder A.
import { normalizeDepartment } from "../domain/workerFields";
import { ConvexError, v } from "convex/values";
import { canonicalJson } from "../domain/digest";
import { isSupportedSchedule } from "../domain/engine";
import { addDays, factoryDateOf, isFactoryDate } from "../domain/time";
import { IMPORT_MAX_BYTES, IMPORT_MAX_ROWS, IMPORT_PROTOCOL, type ImportRoster, parseV1Days, parseV1Timestamp, V1_KIOSK_DIRECTION } from "../domain/v1";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery, type MutationCtx } from "./_generated/server";
import { activeChangePastDates, recomputeWorker, scheduleForwardRecompute, startWorkerLater } from "./engine";
import { insertKiosk } from "./kiosks";
import { audit, bumpRoster, fail, getSettings, normalizeEmployeeId, rosterCounter } from "./lib";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Skipped = { table: string; id: string; reason: string };
type Change = { table: string; id: string; action: "created" | "updated"; fields?: Record<string, { from: any; to: any }> };
type Result = {
  sequence: number;
  /** skipped: rows not imported. warnings: rows imported (or kept) but reported; they also count as created/updated/unchanged. */
  created: number; updated: number; unchanged: number; skipped: Skipped[]; warnings: Skipped[]; changes: Change[];
  touched: Array<{ workerId: Id<"workers">; date: string }>;
};
/** `released`: legacyId -> the employee ID it gives up to another imported worker (see scripts/import-v1.ts). */
type Env = { tz: string; me: Doc<"members">; released: Record<string, string> };
type Each = (ctx: MutationCtx, row: any, r: Result, env: Env) => Promise<void>;

type Table = "workers" | "schedules" | "kiosks" | "attendance" | "corrections";
const DRY_RUN = "DRY_RUN";
const table = v.union(v.literal("workers"), v.literal("schedules"), v.literal("kiosks"), v.literal("attendance"), v.literal("corrections"));

const batchArgs = {
  protocol: v.literal(IMPORT_PROTOCOL),
  expectedSequence: v.number(),
  rows: v.array(v.any()),
  actorEmail: v.string(),
  /** Run every check and write, then roll the transaction back and return the result (see `dryRun`). */
  dryRun: v.optional(v.boolean()),
  /** Dry run only: rows this batch depends on (earlier tables are not stored in a dry run). Replayed silently first. */
  context: v.optional(v.object({ workers: v.optional(v.array(v.any())), kiosks: v.optional(v.array(v.any())), attendance: v.optional(v.array(v.any())) })),
  // Both ends of every transfer must commit in this batch.
  release: v.optional(v.record(v.string(), v.string())),
};

const emptyResult = (): Result => ({ sequence: 0, created: 0, updated: 0, unchanged: 0, skipped: [], warnings: [], changes: [], touched: [] });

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

/** Sorted unique dates, split where they are more than two days apart, so each recompute reads one short range. */
function clusters(dates: Iterable<string>): string[][] {
  const out: string[][] = [];
  for (const d of [...new Set(dates)].sort()) {
    const last = out[out.length - 1];
    if (last && addDays(last[last.length - 1], 2) >= d) last.push(d);
    else out.push([d]);
  }
  return out;
}

/**
 * Recompute D-1, D and D+1 of every (worker, D) whose evidence this batch changed (CONTRACT 4), in the same
 * transaction as that change, so an interrupted import never leaves stale totals. D resolves against current
 * schedules (`resolvePast`); its neighbours follow the live rule. Returns every worker-day recomputed.
 */
async function recomputeTouched(ctx: MutationCtx, touched: Result["touched"]): Promise<Result["touched"]> {
  const byWorker = new Map<Id<"workers">, Set<string>>();
  for (const { workerId, date } of touched) byWorker.set(workerId, (byWorker.get(workerId) ?? new Set()).add(date));
  const now = Date.now();
  const out: Result["touched"] = [];
  for (const [workerId, days] of byWorker) {
    const around = new Set([...days].flatMap((d) => [addDays(d, -1), addDays(d, 1)]).filter((d) => !days.has(d)));
    for (const dates of clusters(days)) await recomputeWorker(ctx, workerId, dates, now, { resolvePast: true });
    for (const dates of clusters(around)) await recomputeWorker(ctx, workerId, dates, now);
    for (const date of [...days, ...around].sort()) out.push({ workerId, date });
  }
  return out;
}

// Internal callers must satisfy the same bounds and ownership invariants as the planner.
function validateWorkerBatch(rows: any[], release: Record<string, string>) {
  if (rows.length > IMPORT_MAX_ROWS ||
      new TextEncoder().encode(JSON.stringify({ rows, release })).length > IMPORT_MAX_BYTES) {
    fail("INVALID_ARGUMENT", "Worker batch too large. Replan the import.");
  }
  const identities = new Set<string>();
  const claims = new Map<string, string>();
  for (const w of rows) {
    if (typeof w?._id !== "string" || !w._id.trim() || identities.has(w._id) ||
        typeof w.name !== "string" || !w.name.trim() || typeof w.active !== "boolean" ||
        !Number.isFinite(w._creationTime) ||
        (w.employeeId != null && typeof w.employeeId !== "string") ||
        (w.department != null && typeof w.department !== "string")) {
      fail("INVALID_ARGUMENT", "Invalid or duplicate worker in import batch.");
    }
    identities.add(w._id);
    const id = normalizeEmployeeId(w.employeeId);
    if (id && claims.has(id)) fail("INVALID_ARGUMENT", "Duplicate employee ID in import batch.");
    if (id) claims.set(id, w._id);
  }
  return claims;
}

/** Frees employee IDs that the export-wide plan gives to other imported workers, before any is assigned. */
async function releaseEmployeeIds(ctx: MutationCtx, rows: any[], released: Record<string, string>): Promise<Array<{ legacyId: string; employeeId: string }>> {
  const done: Array<{ legacyId: string; employeeId: string }> = [];
  for (const [legacyId, employeeId] of Object.entries(released)) {
    const w = await byLegacy(ctx, "workers", legacyId);
    const replacement = normalizeEmployeeId(rows.find(r => r._id === legacyId)?.employeeId);
    if (!w || w.employeeId !== employeeId || !replacement || replacement === employeeId ||
        !rows.some(r => r._id !== legacyId && normalizeEmployeeId(r.employeeId) === employeeId)) {
      fail("INVALID_ARGUMENT", "Incomplete employee ID transfer. Replan the import.");
    }
    await ctx.db.patch(w._id, { employeeId: null, rosterSequence: await bumpRoster(ctx) });
    done.push({ legacyId, employeeId });
  }
  return done;
}

// ------------------------------------------------------------------ per-row handlers

const importWorker: Each = async (ctx, w, r, { tz, released }) => {
  const stored = await byLegacy(ctx, "workers", w._id);
  // A worker whose ID was released for another worker is compared with the ID it had before the release.
  const existing = stored && stored.employeeId === null && Object.prototype.hasOwnProperty.call(released, w._id) ? { ...stored, employeeId: released[w._id] } : stored;
  if (typeof w.name !== "string" || !w.name.trim()) fail("INVALID_ARGUMENT", "Missing worker name.");
  const name = w.name.trim();
  // Sparse legacy snapshots are not instructions to clear reviewed metadata.
  if (typeof w.active !== "boolean") fail("INVALID_ARGUMENT", "Missing worker status.");
  const department = normalizeDepartment(w.department) || existing?.department || "";
  const active = w.active;
  const employeeId = normalizeEmployeeId(w.employeeId) ?? existing?.employeeId ?? null;
  if (employeeId) {
    const holder = await ctx.db.query("workers").withIndex("by_employee_id", (q) => q.eq("employeeId", employeeId)).first();
    if (holder && holder._id !== existing?._id) {
      fail("EMPLOYEE_ID_TAKEN", "Employee ID ownership changed. Replan the import.");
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
  // Same rule as workers.update / setActive: today and later dates that already have rows (and, for an active change,
  // yesterday where the cron covers it). Today here; later dates (any number, any distance ahead) in bounded pages,
  // scheduled in this transaction so an interruption cannot lose them.
  if (fields.department || fields.active) {
    const now = Date.now();
    const today = factoryDateOf(now, tz);
    const past = fields.active ? await activeChangePastDates(ctx, (await ctx.db.get(existing._id))!, today) : [];
    await recomputeWorker(ctx, existing._id, [...past, today], now);
    const later = await ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", existing._id).gt("factoryDate", today)).first();
    if (later) await startWorkerLater(ctx, existing._id, today);
  }
  r.updated++;
  r.changes.push({ table: "workers", id: w._id, action: "updated", fields });
};

const importSchedule: Each = async (ctx, s, r) => {
  const days = parseV1Days(s.days);
  const times = { start: String(s.startTime ?? ""), end: String(s.endTime ?? "") };
  const supported = isSupportedSchedule(times);
  if (!days.length) r.warnings.push({ table: "schedules", id: s._id, reason: "no valid days; imported without days" });
  if (!supported) r.warnings.push({ table: "schedules", id: s._id, reason: `${times.start}-${times.end} is not a same-day schedule; imported with a warning` });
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
  const warn = (reason: string) => r.warnings.push({ table: "attendance", id: a._id, reason });
  const worker = await byLegacy(ctx, "workers", a.workerId);
  const type = a.eventType === "clock_in" ? "in" : a.eventType === "clock_out" ? "out" : null;
  const t = parseV1Timestamp(a.timestamp, tz);
  const existing = await byLegacy(ctx, "punches", a._id);
  if (existing) {
    // v2 punches are immutable: a v1 row edited after import is reported, not applied.
    if (worker?._id !== existing.workerId || type !== existing.type || !t.ok || t.ms !== existing.occurredAt) {
      warn("changed in v1 after it was imported; v2 punches are immutable, so the imported punch is kept");
    }
    r.unchanged++;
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
  const warn = (reason: string) => r.warnings.push({ table: "attendanceCorrections", id: c._id, reason });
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
    if (!reversal && existing.reversal) warn("reversed in v2 but not in v1; the v2 reversal is kept");
    r.unchanged++;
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
    if (isFactoryDate(String(c.date)) && c.date !== factoryDate) warn(`time falls on ${factoryDate}, not ${c.date}; imported on ${factoryDate}`);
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
    handler: async (ctx, { rows, actorEmail, dryRun, context, release, expectedSequence }): Promise<Result> => {
      const me = await actor(ctx, actorEmail);
      if ((await rosterCounter(ctx)).value !== expectedSequence) {
        fail("INVALID_ARGUMENT", "Roster changed since planning. Stop and replan the import.");
      }
      if (release && of !== "workers") throw new Error("release is only for workers");
      const env = { tz: (await getSettings(ctx)).timezone, me, released: release ?? {} };
      const claims = of === "workers" ? validateWorkerBatch(rows, env.released) : null;
      const releasedNow = await releaseEmployeeIds(ctx, rows, env.released);
      // Audited in the same transaction (CONTRACT 4): each release commits with the reassignment.
      if (releasedNow.length) {
        await audit(ctx, {
          actor: { kind: "member", id: me._id }, action: "importV1.releaseEmployeeIds", targetTable: "workers", targetId: "batch",
          details: { released: releasedNow },
        });
      }
      if (context) {
        if (!dryRun) throw new Error("context is only for dry runs");
        const scratch = emptyResult();
        for (const t of ["workers", "kiosks", "attendance"] as const) for (const row of context[t] ?? []) {
          // Context reproduces membership for evidence. ID transfers belong to worker batches only.
          await HANDLERS[t](ctx, t === "workers" ? { ...row, employeeId: null } : row, scratch, env);
        }
      }
      const r = emptyResult();
      for (const row of rows) await HANDLERS[of](ctx, row, r, env);
      for (const { employeeId } of releasedNow) {
        const holder = await ctx.db.query("workers").withIndex("by_employee_id", q => q.eq("employeeId", employeeId)).unique();
        if (!holder || holder.legacyId !== claims?.get(employeeId)) {
          fail("INVALID_ARGUMENT", "Incomplete employee ID transfer. Replan the import.");
        }
      }
      // R-SCHED-04, as schedules.update: a new or changed schedule recomputes today and later dates.
      if (of === "schedules" && (r.created || r.updated)) await scheduleForwardRecompute(ctx);
      r.touched = await recomputeTouched(ctx, r.touched);
      if (r.created || r.updated) {
        await audit(ctx, {
          actor: { kind: "member", id: me._id }, action: `importV1.${of}`, targetTable: AUDIT_TABLE[of], targetId: "batch",
          details: { created: r.created, updated: r.updated, unchanged: r.unchanged, skipped: r.skipped.length, warnings: r.warnings.length },
        });
      }
      r.sequence = dryRun ? expectedSequence : (await rosterCounter(ctx)).value;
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

/** Read ownership, effective departments and their revision in the same snapshot. */
export const employeeIds = internalQuery({
  args: { protocol: v.literal(IMPORT_PROTOCOL) },
  handler: async (ctx): Promise<ImportRoster> => ({
    sequence: (await rosterCounter(ctx)).value,
    workers: (await ctx.db.query("workers").collect()).map(({ _id, active, legacyId, employeeId, department }) =>
      ({ workerId: _id, active, legacyId, employeeId, department })),
  }),
});

/** The target's factory time zone (used to read offset-free v1 times) and whether it is already locked (R-TZ-02). */
export const status = internalQuery({
  args: {},
  handler: async (ctx): Promise<{ protocol: string; timezone: string; timezoneLocked: boolean }> => ({
    protocol: IMPORT_PROTOCOL,
    timezone: (await getSettings(ctx)).timezone,
    timezoneLocked: (await ctx.db.query("punches").first()) !== null,
  }),
});

/**
 * One page of rows that exist only in v2 (no legacyId), for the import report. Never changed by the importer.
 * Punches and corrections carry what a rollback needs to replay them in v1 (docs/CUTOVER.md gate 8): the worker's
 * v1 id and employee ID, the correction kind and times, a void's target punch with its v1 id, and reversal status.
 */
export const v2Only = internalQuery({
  args: { table, cursor: v.union(v.string(), v.null()), protocol: v.literal(IMPORT_PROTOCOL), expectedSequence: v.number() },
  handler: async (ctx, { table: of, cursor, expectedSequence }) => {
    if ((await rosterCounter(ctx)).value !== expectedSequence) fail("INVALID_ARGUMENT", "Roster changed while reporting. Rerun the import.");
    const name = AUDIT_TABLE[of] as "workers" | "schedules" | "kiosks" | "punches" | "corrections";
    const page = await ctx.db.query(name).withIndex("by_legacy_id", (q) => q.eq("legacyId", null)).paginate({ cursor, numItems: 200 });
    const workers = new Map<string, Record<string, unknown>>();
    const workerOf = async (id: Id<"workers">) => {
      if (!workers.has(id)) {
        const w = await ctx.db.get(id);
        workers.set(id, { workerId: id, worker: w?.name ?? "", workerLegacyId: w?.legacyId ?? null, employeeId: w?.employeeId ?? null });
      }
      return workers.get(id)!;
    };
    const rows: Array<Record<string, unknown>> = [];
    for (const d of page.page as any[]) {
      if (name === "workers") rows.push({ id: d._id, name: d.name, employeeId: d.employeeId, department: d.department, active: d.active });
      else if (name === "schedules") rows.push({ id: d._id, name: d.name, days: d.days, start: d.start, end: d.end, department: d.department, active: d.active });
      else if (name === "kiosks") rows.push({ id: d._id, name: d.name, direction: d.direction, active: d.active });
      else if (name === "punches") rows.push({ id: d._id, ...await workerOf(d.workerId), factoryDate: d.factoryDate, type: d.type, source: d.source, occurredAt: d.occurredAt });
      else {
        const c = d as Doc<"corrections">;
        const target = c.punchId ? await ctx.db.get(c.punchId) : null;
        rows.push({
          id: c._id, ...await workerOf(c.workerId), factoryDate: c.factoryDate, action: c.action, occurredAt: c.occurredAt, createdAt: c.createdAt,
          reason: c.reason,
          targetPunch: target && { id: target._id, legacyId: target.legacyId, type: target.type, occurredAt: target.occurredAt, factoryDate: target.factoryDate },
          reversed: c.reversal !== null, reversedAt: c.reversal?.at ?? null,
        });
      }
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
