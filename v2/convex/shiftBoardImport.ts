// One-time load. Materialize the applicable worker-days inside the same transaction.
import { v } from "convex/values";
import { canonicalJson, sha256HexSync } from "../domain/digest";
import { resolveSchedule } from "../domain/engine";
import {
  cleanText, deviceFreeDigest, directoryDigest, headerDigest, LEGACY_SHIFTBOARD_SIZE, PACKET_VERSION, rowsDigest,
  scheduleDigest, SHIFTBOARD_MAX_ROWS, structuralProblem, validSheet, validNamedRoster, aliasKey,
  type ImportTarget, type PacketHeader, type ReviewedDirectory,
} from "../domain/shiftBoardImport";
import { factoryDateOf, isFactoryDate, minuteFloor, wallTimeToInstant } from "../domain/time";
import type { ScheduleDef } from "../domain/types";
import { normalizeDepartment } from "../domain/workerFields";
import { activeSchedules, recomputeWorker } from "./engine";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./_generated/server";
import { A, audit, bumpRoster, fail, getSettings, memberActor, normalizeEmployeeId, requireDate, requireMember, requireText, rosterCounter } from "./lib";
import { importCoverage, importState, sourceBinding, workbookSource as source } from "./schema";

const headerFields = {
  version: v.literal(3), inputHash: v.string(), reviewHash: v.string(), asOf: v.string(), reviewer: v.string(),
  source, count: v.number(),
};
const header = v.object(headerFields);
const batch = v.object({
  ...headerFields,
  rows: v.array(v.object({
    sourceId: v.string(), sourceRow: v.number(), name: v.string(), department: v.optional(v.union(v.string(), v.null())),
    employeeId: v.optional(v.union(v.string(), v.null())),
    active: v.boolean(), sourceActive: v.union(v.boolean(), v.null()),
  })),
});
const key = { approvalId: v.id("shiftBoardImports"), digest: v.string() };
const summary = v.object({ created: v.number(), active: v.number(), inactive: v.number() });
const phase = v.union(v.literal("ready"), v.literal("approved"), v.literal("applied"), v.literal("blocked"), v.literal("reconcile"));
const reasons = ["invalid", "not-enabled", "device-free", "date", "consumed", "occupied", "not-quiet",
  "schedule-changed", "receipt", "retired", "legacy"] as const;
type Reason = typeof reasons[number];
const reason = v.union(v.null(), ...reasons.map(r => v.literal(r)));
type Approval = Doc<"shiftBoardImports">;
type Coverage = { scheduled: number; unscheduled: number; inactive: number };
const conflict = (): never => fail("INVALID_ARGUMENT", "Import state conflicts with the reviewed batch. Stop and reconcile.");
const hash = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);

const admin = (ctx: QueryCtx) => requireMember(ctx, A, { checkExpiry: true });

// Deployment identity must come from the platform. Never trust a caller-supplied URL.
async function targetOf(ctx: QueryCtx): Promise<ImportTarget> {
  const deployment = process.env.CONVEX_CLOUD_URL;
  if (!deployment || !/^https:\/\/[a-z0-9][a-z0-9-]*\.convex\.cloud$/.test(deployment)) {
    fail("FORBIDDEN", "An identified Convex deployment is required.");
  }
  return { deployment, timezone: (await getSettings(ctx)).timezone };
}

const sameTarget = (doc: Approval, target: ImportTarget) =>
  doc.target?.deployment === target.deployment && doc.target.timezone === target.timezone;

async function requireScope(ctx: QueryCtx, doc: Approval) {
  const target = await targetOf(ctx);
  if (!sameTarget(doc, target)) conflict();
  return target;
}

// Independent, non-secret deployment allowlist. The caller cannot set it.
function requirePinned(digest: string) {
  if (process.env.FWG_SHIFTBOARD_APPROVED_SHA256 !== digest) {
    fail("FORBIDDEN", "This exact ShiftBoard review is not enabled on this deployment.");
  }
}

// Same header rules as structuralProblem, without rows. Used before any row leaves the browser.
function headerValid(h: PacketHeader, rowsHash: string) {
  return h.version === PACKET_VERSION && hash(h.inputHash) && hash(h.reviewHash) && hash(rowsHash) &&
    cleanText(h.reviewer) && cleanText(h.asOf) && isFactoryDate(h.asOf) &&
    hash(h.source.workbookSha256) && validSheet(h.source.sheet) &&
    (h.source.namedRoster === undefined || (validNamedRoster(h.source.namedRoster)
      && h.count === (h.source.namedRoster.representedOnce ? 159 : 160))) &&
    Number.isSafeInteger(h.count) && h.count >= 1 && h.count <= SHIFTBOARD_MAX_ROWS;
}

// The cohort size is only ever the packet's bound count. Never pad, truncate or split.
function validate(b: ReviewedDirectory, digest: string, target: ImportTarget) {
  requireDate(b.asOf);
  if (structuralProblem(b)) conflict();
  const employees = new Set<string>();
  const rows = b.rows.map(({ sourceId, sourceRow, name, department, employeeId, active, sourceActive }) => {
    const dept = normalizeDepartment(department);
    if (!cleanText(name) || (sourceActive !== null && active !== sourceActive)) conflict();
    if (department != null && (department.length > 200 || (dept && !cleanText(department)))) conflict();
    if (employeeId != null && employeeId.length > 200) conflict();
    const id = normalizeEmployeeId(employeeId);
    if (id) {
      // Conservative veto only, never a match. Same collision rule as the offline planner.
      const k = aliasKey(id);
      if (!cleanText(id) || !k || employees.has(k)) fail("EMPLOYEE_ID_TAKEN", "Check the reviewed employee IDs.");
      employees.add(k);
    }
    return { sourceId, sourceRow, name: name.trim(), department: dept, employeeId: id, active };
  });
  if (directoryDigest(b, target) !== digest) conflict();
  return rows;
}

// Resolve each active row against one schedule read. Ambiguous or unsupported scheduling needs review first.
function plan(rows: { department: string; active: boolean }[], schedules: ScheduleDef[], asOf: string) {
  const coverage: Coverage = { scheduled: 0, unscheduled: 0, inactive: 0 };
  const starts = new Set<string>();
  for (const row of rows) {
    if (!row.active) { coverage.inactive++; continue; }
    const assignment = resolveSchedule(row.department, schedules, asOf);
    if (assignment.kind === "ambiguous" || assignment.kind === "unsupported") conflict();
    if (assignment.schedule) {
      coverage.scheduled++;
      starts.add(assignment.schedule.start);
    } else coverage.unscheduled++;
  }
  return { coverage, starts };
}

/*
 * Device and attendance evidence. Any one row means the site is not the never-provisioned target this
 * path supports, even after a partial restore removed the kiosk itself. Never delete evidence to qualify.
 * Not evidence: auth tables, members (except kiosk PIN failures), settings (except legacy job flags), schedules,
 * recompute marks, the import ledger, and workers/rosterCounter (checked separately as target emptiness).
 * Recompute jobs are checked separately: any row (running, failed or canceled) is unfinished schedule work.
 */
const EVIDENCE_TABLES = ["kiosks", "benchGrants", "alertEpisodes", "alertEmails", "pendingEnrollments",
  "cancelledEnrollmentKeys", "recognitionAttempts", "punches", "corrections", "shifts", "exceptions",
  "closeouts", "closeoutHistory", "kioskPinFailures"] as const;
// An audit naming any evidence table (or a worker) is evidence even when the row itself is gone.
const EVIDENCE_AUDIT_TARGETS = [...EVIDENCE_TABLES, "workers"] as const;

// Never infer retroactive membership. An import after a matching start needs review.
function requireNotStarted(starts: Iterable<string>, asOf: string, timezone: string, now: number) {
  for (const start of starts) {
    if (minuteFloor(now) > minuteFloor(wallTimeToInstant(asOf, start, timezone))) {
      fail("INVALID_ARGUMENT", "A matching shift has already started. Review the import date before proceeding.");
    }
  }
}

async function hasEvidence(ctx: QueryCtx) {
  for (const table of EVIDENCE_TABLES) if (await ctx.db.query(table).first()) return true;
  // A partial restore can retain either side of the actor record independently.
  if (await ctx.db.query("auditLog").withIndex("by_actor_kind", q => q.eq("actorKind", "kiosk")).first()) return true;
  if (await ctx.db.query("auditLog").withIndex("by_actor_kiosk", q => q.gt("actorKioskId", null)).first()) return true;
  for (const t of EVIDENCE_AUDIT_TARGETS) {
    if (await ctx.db.query("auditLog").withIndex("by_table", q => q.eq("targetTable", t)).first()) return true;
  }
  // Only a PIN typed at a kiosk sets this legacy field. Members are a small table.
  if (await ctx.db.query("members").filter(q => q.neq(q.field("pinFailures"), null)).first()) return true;
  if (await ctx.db.query("recomputeJobs").first()) return true;
  // Legacy job flags from before recomputeJobs: a value left behind is still unreconciled work.
  const { doc } = await getSettings(ctx);
  return doc?.scheduleRecompute != null || (doc?.forwardJobs ?? 0) !== 0;
}

// No heartbeat, even a recent empty queue, proves absence of offline work.
// This initial-load path only supports an independently verified, never-provisioned site.
async function quietProblem(ctx: QueryCtx, digest: string, today: string): Promise<"device-free" | "not-quiet" | null> {
  if (process.env.FWG_SHIFTBOARD_DEVICE_FREE_SHA256 !== deviceFreeDigest(digest, today)) return "device-free";
  return await hasEvidence(ctx) ? "not-quiet" : null;
}

async function requireQuiet(ctx: QueryCtx, digest: string, today: string) {
  const problem = await quietProblem(ctx, digest, today);
  if (problem === "device-free") fail("FORBIDDEN", "A current device-free verification for this target is required.");
  if (problem) conflict();
}

async function occupiedRoster(ctx: QueryCtx) {
  const counter = await rosterCounter(ctx);
  return !!await ctx.db.query("workers").first() || counter.value !== 0 || counter.lastPurgeSequence !== null;
}

async function requireEmptyTarget(ctx: QueryCtx, asOf: string, digest: string, target: ImportTarget) {
  const today = factoryDateOf(Date.now(), target.timezone);
  if (asOf !== today) conflict();
  if (await occupiedRoster(ctx)) conflict();
  await requireQuiet(ctx, digest, today);
}

// The same gates as requireEmptyTarget plus the allowlist, as a deterministic reason.
async function writeProblem(ctx: QueryCtx, digest: string, asOf: string, target: ImportTarget): Promise<Reason | null> {
  if (process.env.FWG_SHIFTBOARD_APPROVED_SHA256 !== digest) return "not-enabled";
  const today = factoryDateOf(Date.now(), target.timezone);
  if (asOf !== today) return "date";
  const quiet = await quietProblem(ctx, digest, today);
  if (quiet === "device-free") return quiet;
  return quiet || await occupiedRoster(ctx) ? "not-quiet" : null;
}

async function current(ctx: QueryCtx) {
  return ctx.db.query("shiftBoardImports").withIndex("by_current", q => q.eq("current", true)).unique();
}

// A partially restored committed ledger must not release its one-time slot.
async function slotTaken(ctx: QueryCtx) {
  for (const state of ["approved", "applied", "retired"] as const) {
    if (await ctx.db.query("shiftBoardImports").withIndex("by_state", q => q.eq("state", state)).first()) return true;
  }
  return false;
}

async function find(ctx: QueryCtx, k: { approvalId: Id<"shiftBoardImports">; digest: string }) {
  const doc = await ctx.db.get(k.approvalId);
  if (!doc || doc.digest !== k.digest) return conflict();
  return doc;
}

// Legacy (pre-v3) rows are exactly 84 and carry none of the v3 fields. v3 rows carry all of them consistently.
function cohortSize(doc: Approval): number | null {
  if (doc.version === undefined) {
    return doc.count === undefined && doc.source === undefined && doc.rowsHash === undefined && doc.coverage === undefined
      && doc.bindings.every(b => b.sourceRow === undefined) ? LEGACY_SHIFTBOARD_SIZE : null;
  }
  const { count, coverage } = doc;
  if (count === undefined || !Number.isSafeInteger(count) || count < 1 || count > SHIFTBOARD_MAX_ROWS ||
      !doc.source || !hash(doc.rowsHash) || !hash(doc.scheduleDigest) || !coverage ||
      coverage.scheduled + coverage.unscheduled + coverage.inactive !== count) return null;
  let last = 0;
  for (const b of doc.bindings) {
    if (b.sourceRow === undefined || !Number.isSafeInteger(b.sourceRow) || b.sourceRow <= last) return null;
    last = b.sourceRow;
  }
  if (doc.bindings.length && doc.bindings.filter(b => !b.approvedActive).length !== coverage.inactive) return null;
  return count;
}

// Seal the lifecycle as well as worker data. No database-assigned creation times.
// The algorithm is unchanged from the 84-row v2 receipts. Only the count now comes from the sealed record.
async function snapshot(ctx: QueryCtx, doc: Approval) {
  const size = cohortSize(doc);
  const closed = doc.state === "retired" || doc.state === "cancelled";
  const committed = doc.state === "applied" || doc.state === "retired";
  if (size === null || !doc.target || doc.current !== (doc.state !== "cancelled") ||
      committed !== (doc.appliedAt !== null) || closed !== (doc.closedAt !== null) ||
      closed !== (doc.closedBy !== undefined) || closed !== (doc.reasonHash !== undefined)) return null;
  const header = { ...doc, _creationTime: undefined, snapshotHash: undefined };
  const { bindings } = doc;
  if (!committed) return bindings.length === 0 ? sha256HexSync(canonicalJson(header)) : null;
  const workers = await ctx.db.query("workers").take(size + 1);
  const byId = new Map(workers.map(w => [w._id, w]));
  if (bindings.length !== size || workers.length !== size
      || new Set(bindings.map(b => b.sourceId)).size !== size
      || new Set(bindings.map(b => b.workerId)).size !== size) return null;
  const rows = [];
  let sequence = size;
  for (const [i, b] of bindings.entries()) {
    const w = byId.get(b.workerId);
    const retired = doc.state === "retired" && b.approvedActive;
    if (!w || w.template !== null || w.biometricsPurgedAt !== null || w.legacyId !== null || w.enrollRequestKey !== null ||
        w.active !== (b.approvedActive && !retired) || w.joinedAt !== doc.appliedAt ||
        w.deactivatedAt !== (retired ? doc.closedAt : b.approvedActive ? null : doc.appliedAt) ||
        w.rosterSequence !== (retired ? ++sequence : i + 1)) return null;
    rows.push({ ...w, _creationTime: undefined });
  }
  const counter = await rosterCounter(ctx);
  if (counter.value !== sequence || counter.lastPurgeSequence !== null) return null;
  return sha256HexSync(canonicalJson({ header, rows, counter: counter.value }));
}

async function intact(ctx: QueryCtx, doc: Approval) {
  return doc.snapshotHash !== null && doc.snapshotHash === await snapshot(ctx, doc);
}

async function seal(ctx: QueryCtx, doc: Approval) {
  const result = await snapshot(ctx, doc);
  if (!result) return conflict();
  return result;
}

// A header-only check before the browser may transmit any directory rows. The server computes the digest
// for its own target, so a pin copied from another deployment reads "not-enabled". Deterministic refusals
// are returned, not thrown. The authoritative checks still run again inside each write transaction.
export const readiness = query({
  // A unique click-time argument forces a separate query from the cached subscription.
  args: { header, rowsHash: v.string(), checkId: v.optional(v.string()) },
  returns: v.object({
    schedules: v.optional(v.array(v.object({
      _id: v.id("schedules"), name: v.string(), days: v.array(v.number()), start: v.string(), end: v.string(),
      department: v.union(v.string(), v.null()), active: v.boolean(),
    }))),
    phase, reason, approvalId: v.union(v.id("shiftBoardImports"), v.null()), digest: v.union(v.string(), v.null()),
    target: v.object({ deployment: v.string(), timezone: v.string() }),
    scheduleDigest: v.union(v.string(), v.null()), coverage: v.union(importCoverage, v.null()),
  }),
  handler: async (ctx, a) => {
    const actor = await admin(ctx);
    const target = await targetOf(ctx);
    type Extra = { schedules?: ScheduleDef[]; approvalId?: Id<"shiftBoardImports">; digest?: string; scheduleDigest?: string; coverage?: Coverage | null };
    const out = (phase: "ready" | "approved" | "applied" | "blocked" | "reconcile", reason: Reason | null, x: Extra = {}) => ({
      ...(x.schedules?.length ? { schedules: x.schedules } : {}),
      phase, reason, approvalId: x.approvalId ?? null, digest: x.digest ?? null, target,
      scheduleDigest: x.scheduleDigest ?? null, coverage: x.coverage ?? null,
    });
    if (!headerValid(a.header, a.rowsHash)) return out("blocked", "invalid");
    const digest = headerDigest(a.header, a.rowsHash, target);
    const doc = await current(ctx);
    if (doc && doc.digest === digest) {
      if (doc.approvedBy !== actor._id) return out("blocked", "occupied", { digest });
      const mine = { approvalId: doc._id, digest, coverage: doc.coverage ?? null };
      if (!sameTarget(doc, target) || !await intact(ctx, doc)) return out("reconcile", "receipt", mine);
      if (doc.state === "retired") return out("reconcile", "retired", mine);
      // Still reported after the allowlist has been removed.
      if (doc.state === "applied") return out("applied", null, mine);
      if (doc.version !== PACKET_VERSION) return out("reconcile", "legacy", mine);
      const problem = await writeProblem(ctx, digest, a.header.asOf, target);
      if (problem) return out("blocked", problem, mine);
      const schedules = await activeSchedules(ctx);
      if (scheduleDigest(schedules) !== doc.scheduleDigest) return out("reconcile", "schedule-changed", mine);
      return out("approved", null, { ...mine, schedules, scheduleDigest: doc.scheduleDigest });
    }
    // The digest binds the review hash, so a cancelled review covers a cancelled digest too.
    const used = await ctx.db.query("shiftBoardImports").withIndex("by_review_hash", q => q.eq("reviewHash", a.header.reviewHash)).take(8);
    if (used.some(r => r._id !== doc?._id)) return out("blocked", "consumed", { digest });
    if (doc || await slotTaken(ctx)) return out("blocked", "occupied", { digest });
    const problem = await writeProblem(ctx, digest, a.header.asOf, target);
    if (problem) return out("blocked", problem, { digest });
    const schedules = await activeSchedules(ctx);
    return out("ready", null, { digest, schedules, scheduleDigest: scheduleDigest(schedules) });
  },
});

// Allows recovery of a lost approval response after the allowlist has been removed.
export const recover = query({
  args: { digest: v.string() }, returns: v.id("shiftBoardImports"),
  handler: async (ctx, { digest }) => {
    const actor = await admin(ctx);
    const doc = await current(ctx);
    if (!doc || doc.approvedBy !== actor._id || doc.digest !== digest) return conflict();
    await requireScope(ctx, doc);
    return doc._id;
  },
});

export const approve = mutation({
  args: { batch, digest: v.string(), ownerApproved: v.literal(true), expectedScheduleDigest: v.string() },
  returns: v.id("shiftBoardImports"),
  handler: async (ctx, a) => {
    const actor = await admin(ctx);
    const target = await targetOf(ctx);
    const rows = validate(a.batch, a.digest, target);
    requirePinned(a.digest);
    // The owner confirmed coverage against this schedule revision. Any change needs a fresh confirmation.
    const schedules = await activeSchedules(ctx);
    const schedule = scheduleDigest(schedules);
    if (a.expectedScheduleDigest !== schedule) conflict();
    // An indexed empty range is part of the transaction's conflict set.
    const prior = await current(ctx);
    if (prior) {
      if (prior.digest !== a.digest || prior.approvedBy !== actor._id || prior.state === "retired") conflict();
      await requireScope(ctx, prior);
      if (!await intact(ctx, prior)) conflict();
      if (prior.state === "approved") {
        if (prior.version !== PACKET_VERSION || prior.scheduleDigest !== schedule) conflict();
        await requireEmptyTarget(ctx, a.batch.asOf, a.digest, target);
      }
      return prior._id;
    }
    if (await slotTaken(ctx)) conflict();
    if (await ctx.db.query("shiftBoardImports").withIndex("by_review_hash", q => q.eq("reviewHash", a.batch.reviewHash)).first()) conflict();
    await requireEmptyTarget(ctx, a.batch.asOf, a.digest, target);
    // Zero scheduled coverage is the owner's policy decision. Record and expose it, never block on it.
    const { coverage, starts } = plan(rows, schedules, a.batch.asOf);
    // Same rule as creation, so an approval that could never apply today is not recorded.
    requireNotStarted(starts, a.batch.asOf, target.timezone, Date.now());
    const { inputHash, reviewHash, asOf, count } = a.batch;
    const id = await ctx.db.insert("shiftBoardImports", {
      digest: a.digest, inputHash, reviewHash, asOf, target, version: PACKET_VERSION, count, source: a.batch.source,
      rowsHash: rowsDigest(a.batch.rows), scheduleDigest: schedule, coverage, approvedBy: actor._id, approvedAt: Date.now(),
      state: "approved", current: true, appliedAt: null, closedAt: null, bindings: [], snapshotHash: null,
    });
    const inserted = await ctx.db.get(id);
    if (!inserted) return conflict();
    await ctx.db.patch(id, { snapshotHash: await seal(ctx, inserted) });
    await audit(ctx, { actor: memberActor(actor), action: "shiftBoardImport.approve", targetTable: "shiftBoardImports",
      targetId: id, details: { digest: a.digest, inputHash, reviewHash, asOf, count, source: a.batch.source,
        scheduleDigest: schedule, coverage, ownerApproved: true } });
    return id;
  },
});

export const apply = mutation({
  args: { ...key, batch, expectedScheduleDigest: v.string() },
  returns: summary,
  handler: async (ctx, a) => {
    const actor = await admin(ctx);
    const doc = await find(ctx, a);
    if (doc.approvedBy !== actor._id) fail("FORBIDDEN", "The approving administrator must apply this batch.");
    const target = await requireScope(ctx, doc);
    const rows = validate(a.batch, doc.digest, target);
    if (doc.version !== PACKET_VERSION || a.batch.inputHash !== doc.inputHash || a.batch.reviewHash !== doc.reviewHash ||
        a.batch.asOf !== doc.asOf || a.batch.count !== doc.count || rowsDigest(a.batch.rows) !== doc.rowsHash ||
        a.expectedScheduleDigest !== doc.scheduleDigest) conflict();
    const active = rows.filter(r => r.active).length;
    const counts = { active, inactive: rows.length - active };
    if (!doc.current || (await current(ctx))?._id !== doc._id) conflict();
    if (doc.state === "applied") {
      if (!await intact(ctx, doc)) conflict();
      return { created: 0, ...counts };
    }
    if (doc.state !== "approved" || !await intact(ctx, doc)) conflict();
    requirePinned(doc.digest);
    await requireEmptyTarget(ctx, a.batch.asOf, a.digest, target);
    const now = Date.now();
    // One schedule read for the whole transaction, reused by every recompute below.
    const schedules = await activeSchedules(ctx);
    if (doc.scheduleDigest !== scheduleDigest(schedules)) conflict();
    const { coverage, starts } = plan(rows, schedules, doc.asOf);
    if (canonicalJson(coverage) !== canonicalJson(doc.coverage)) conflict();
    requireNotStarted(starts, doc.asOf, target.timezone, now);
    const bindings: Approval["bindings"] = [];
    for (const { sourceId, sourceRow, ...row } of rows) {
      const workerId = await ctx.db.insert("workers", {
        ...row, joinedAt: now, deactivatedAt: row.active ? null : now, rosterSequence: await bumpRoster(ctx),
        template: null, biometricsPurgedAt: null, enrollRequestKey: null, legacyId: null,
      });
      bindings.push({ sourceId, sourceRow, workerId, approvedActive: row.active });
      // Bounded to the reviewed count. Closeout cannot see half a schedule.
      if (row.active) await recomputeWorker(ctx, workerId, [doc.asOf], now, { schedules });
    }
    const snapshotHash = await seal(ctx, { ...doc, state: "applied", appliedAt: now, bindings });
    await ctx.db.patch(doc._id, { state: "applied", appliedAt: now, bindings, snapshotHash });
    await audit(ctx, { actor: memberActor(actor), action: "shiftBoardImport.apply", targetTable: "shiftBoardImports",
      targetId: doc._id, details: { digest: doc.digest, snapshotHash, ...counts } });
    return { created: rows.length, ...counts };
  },
});

export const receipt = query({
  args: key,
  returns: v.object({
    state: importState,
    bindings: v.array(sourceBinding), intact: v.boolean(), source: v.optional(source),
  }),
  handler: async (ctx, a) => {
    await admin(ctx);
    const doc = await find(ctx, a);
    await requireScope(ctx, doc);
    const committed = doc.state === "applied" || doc.state === "retired";
    return { state: doc.state, bindings: doc.bindings, ...(doc.source?.namedRoster ? { source: doc.source } : {}), intact: committed && await intact(ctx, doc) };
  },
});

export const retire = mutation({
  args: { ...key, expectedState: v.union(v.literal("approved"), v.literal("applied")), reason: v.string() },
  returns: v.object({ deactivated: v.number() }),
  handler: async (ctx, a) => {
    const actor = await admin(ctx);
    const reason = requireText(a.reason, "Reason");
    const doc = await find(ctx, a);
    const target = await requireScope(ctx, doc);
    const next = a.expectedState === "approved" ? "cancelled" : "retired";
    const reasonHash = sha256HexSync(reason);
    if (!await intact(ctx, doc)) conflict();
    if (doc.state === next) {
      if (doc.closedBy !== actor._id || doc.reasonHash !== reasonHash) conflict();
      if (next === "retired") {
        if ((await current(ctx))?._id !== doc._id) conflict();
        await requireQuiet(ctx, doc.digest, factoryDateOf(Date.now(), target.timezone));
      }
      return { deactivated: 0 };
    }
    if (doc.state !== a.expectedState || !doc.current || (await current(ctx))?._id !== doc._id) conflict();
    const now = Date.now();
    let deactivated = 0;
    if (doc.state === "applied") {
      await requireQuiet(ctx, doc.digest, factoryDateOf(now, target.timezone));
      for (const b of doc.bindings) {
        if (!b.approvedActive) continue;
        await ctx.db.patch(b.workerId, { active: false, deactivatedAt: now, rosterSequence: await bumpRoster(ctx) });
        deactivated++;
      }
    }
    const closed = { current: next === "retired", state: next, closedAt: now, closedBy: actor._id, reasonHash } as const;
    const snapshotHash = await seal(ctx, { ...doc, ...closed });
    await ctx.db.patch(doc._id, { ...closed, snapshotHash });
    await audit(ctx, { actor: memberActor(actor), action: doc.state === "approved" ? "shiftBoardImport.cancel" : "shiftBoardImport.retire",
      targetTable: "shiftBoardImports", targetId: doc._id, reason, details: { digest: doc.digest, deactivated } });
    return { deactivated };
  },
});
