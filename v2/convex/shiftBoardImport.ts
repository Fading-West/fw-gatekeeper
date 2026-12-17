import { normalizeDepartment } from "../domain/workerFields";
// One-time load. Materialize the applicable worker-days inside the same transaction.
import { v } from "convex/values";
import { canonicalJson, sha256HexSync } from "../domain/digest";
import { resolveSchedule } from "../domain/engine";
import { factoryDateOf, minuteFloor, wallTimeToInstant } from "../domain/time";
import { activeSchedules, recomputeWorker } from "./engine";
import { deviceFreeDigest, directoryDigest, SHIFTBOARD_SIZE, type ImportTarget, type ReviewedDirectory } from "../domain/shiftBoardImport";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./_generated/server";
import { A, audit, bumpRoster, fail, getSettings, memberActor, normalizeEmployeeId, requireDate, requireMember, requireText, rosterCounter } from "./lib";
import { importState, sourceBinding } from "./schema";

const batch = v.object({
  inputHash: v.string(), reviewHash: v.string(), asOf: v.string(), reviewer: v.string(),
  rows: v.array(v.object({
    sourceId: v.string(), name: v.string(), department: v.optional(v.union(v.string(), v.null())),
    employeeId: v.optional(v.union(v.string(), v.null())),
    active: v.boolean(), sourceActive: v.union(v.boolean(), v.null()),
  })),
});
const key = { approvalId: v.id("shiftBoardImports"), digest: v.string() };
const summary = v.object({ created: v.number(), active: v.number(), inactive: v.number() });
type Approval = Doc<"shiftBoardImports">;
const conflict = (): never => fail("INVALID_ARGUMENT", "Import state conflicts with the reviewed batch. Stop and reconcile.");
const hash = (s: string) => /^[a-f0-9]{64}$/.test(s);
const clean = (s: string) => s.length <= 200 && s.trim() !== "" && !/[\p{Cc}\p{Cf}]/u.test(s);

const admin = (ctx: QueryCtx) => requireMember(ctx, A, { checkExpiry: true });

// Deployment identity must come from the platform. Never trust a caller-supplied URL.
async function targetOf(ctx: QueryCtx): Promise<ImportTarget> {
  const deployment = process.env.CONVEX_CLOUD_URL;
  if (!deployment || !/^https:\/\/[a-z0-9][a-z0-9-]*\.convex\.cloud$/.test(deployment)) {
    fail("FORBIDDEN", "An identified Convex deployment is required.");
  }
  return { deployment, timezone: (await getSettings(ctx)).timezone };
}

async function requireScope(ctx: QueryCtx, doc: Approval) {
  const target = await targetOf(ctx);
  if (doc.target?.deployment !== target.deployment || doc.target.timezone !== target.timezone) conflict();
  return target;
}

// Independent, non-secret deployment allowlist. The caller cannot set it.
function requirePinned(digest: string) {
  if (process.env.FWG_SHIFTBOARD_APPROVED_SHA256 !== digest) {
    fail("FORBIDDEN", "This exact ShiftBoard review is not enabled on this deployment.");
  }
}

function validate(b: ReviewedDirectory, digest: string, target: ImportTarget) {
  requireDate(b.asOf);
  if (!hash(b.inputHash) || !hash(b.reviewHash) || !clean(b.reviewer) || b.rows.length !== SHIFTBOARD_SIZE) conflict();
  const sources = new Set<string>();
  const employees = new Set<string>();
  const rows = b.rows.map(({ sourceId, name, department, employeeId, active, sourceActive }) => {
    const dept = normalizeDepartment(department);
    if (!clean(sourceId) || sourceId !== sourceId.trim() || sources.has(sourceId)
        || !clean(name) || (sourceActive !== null && active !== sourceActive)) conflict();
    if (department != null && (department.length > 200 || (dept && !clean(department)))) conflict();
    sources.add(sourceId);
    if (employeeId != null && employeeId.length > 200) conflict();
    const id = normalizeEmployeeId(employeeId);
    if (id) {
      // Conservative veto only, never a match. Same collision rule as the offline planner.
      const k = id.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      if (!clean(id) || !k || employees.has(k)) fail("EMPLOYEE_ID_TAKEN", "Check the reviewed employee IDs.");
      employees.add(k);
    }
    return { sourceId, name: name.trim(), department: dept, employeeId: id, active };
  });
  if (directoryDigest(b, target) !== digest) conflict();
  return rows;
}

async function requireNoActivity(ctx: QueryCtx) {
  // Refuse automatic compensation once normal operations have produced evidence.
  for (const table of ["pendingEnrollments", "recognitionAttempts", "punches", "corrections", "shifts",
    "exceptions", "closeouts", "closeoutHistory"] as const) {
    if (await ctx.db.query(table).first()) conflict();
  }
}

// No heartbeat, even a recent empty queue, proves absence of offline work.
// This initial-load path only supports an independently verified, never-provisioned site.
async function requireQuiet(ctx: QueryCtx, digest: string, today: string) {
  if (process.env.FWG_SHIFTBOARD_DEVICE_FREE_SHA256 !== deviceFreeDigest(digest, today)) {
    fail("FORBIDDEN", "A current device-free verification for this target is required.");
  }
  if (await ctx.db.query("kiosks").first() ||
      await ctx.db.query("auditLog").withIndex("by_table_action", q => q.eq("targetTable", "kiosks")).first()) conflict();
  const { doc } = await getSettings(ctx);
  if (doc?.scheduleRecompute != null || (doc?.forwardJobs ?? 0) !== 0) conflict();
  await requireNoActivity(ctx);
}

async function requireEmptyTarget(ctx: QueryCtx, b: Pick<ReviewedDirectory, "asOf">, digest: string, target: ImportTarget) {
  const today = factoryDateOf(Date.now(), target.timezone);
  if (b.asOf !== today) conflict();
  const counter = await rosterCounter(ctx);
  if (await ctx.db.query("workers").first() || counter.value !== 0 || counter.lastPurgeSequence !== null) conflict();
  await requireQuiet(ctx, digest, today);
}

async function current(ctx: QueryCtx) {
  return ctx.db.query("shiftBoardImports").withIndex("by_current", q => q.eq("current", true)).unique();
}

async function find(ctx: QueryCtx, k: { approvalId: Id<"shiftBoardImports">; digest: string }) {
  const doc = await ctx.db.get(k.approvalId);
  if (!doc || doc.digest !== k.digest) return conflict();
  return doc;
}

// Seal the lifecycle as well as worker data. No database-assigned creation times.
async function snapshot(ctx: QueryCtx, doc: Approval) {
  const closed = doc.state === "retired" || doc.state === "cancelled";
  const committed = doc.state === "applied" || doc.state === "retired";
  if (!doc.target || doc.current !== (doc.state !== "cancelled") ||
      committed !== (doc.appliedAt !== null) || closed !== (doc.closedAt !== null) ||
      closed !== (doc.closedBy !== undefined) || closed !== (doc.reasonHash !== undefined)) return null;
  const header = { ...doc, _creationTime: undefined, snapshotHash: undefined };
  const { bindings } = doc;
  if (!committed) return bindings.length === 0 ? sha256HexSync(canonicalJson(header)) : null;
  const workers = await ctx.db.query("workers").take(SHIFTBOARD_SIZE + 1);
  const byId = new Map(workers.map(w => [w._id, w]));
  if (bindings.length !== SHIFTBOARD_SIZE || workers.length !== SHIFTBOARD_SIZE
      || new Set(bindings.map(b => b.sourceId)).size !== SHIFTBOARD_SIZE
      || new Set(bindings.map(b => b.workerId)).size !== SHIFTBOARD_SIZE) return null;
  const rows = [];
  let sequence = SHIFTBOARD_SIZE;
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

// A digest-only check before the browser may transmit any directory rows.
// The authoritative checks still run again inside each write transaction.
export const readiness = query({
  args: { digest: v.string(), asOf: v.string() },
  returns: v.object({
    phase: v.union(v.literal("ready"), v.literal("approved"), v.literal("applied"), v.literal("blocked"), v.literal("reconcile")),
    approvalId: v.union(v.id("shiftBoardImports"), v.null()),
  }),
  handler: async (ctx, a) => {
    const actor = await admin(ctx);
    const blocked = { phase: "blocked" as const, approvalId: null };
    if (!hash(a.digest)) return blocked;
    const target = await targetOf(ctx);
    const doc = await current(ctx);
    if (doc) {
      if (doc.digest !== a.digest || doc.approvedBy !== actor._id || doc.asOf !== a.asOf) return blocked;
      await requireScope(ctx, doc);
      if (!await intact(ctx, doc) || doc.state === "retired") {
        return { phase: "reconcile" as const, approvalId: doc._id };
      }
      if (doc.state === "applied") return { phase: "applied" as const, approvalId: doc._id };
      if (doc.state !== "approved") return blocked;
    }
    if (process.env.FWG_SHIFTBOARD_APPROVED_SHA256 !== a.digest ||
        process.env.FWG_SHIFTBOARD_DEVICE_FREE_SHA256 !== deviceFreeDigest(a.digest, a.asOf) ||
        a.asOf !== factoryDateOf(Date.now(), target.timezone)) return blocked;
    await requireEmptyTarget(ctx, a, a.digest, target);
    return doc ? { phase: "approved" as const, approvalId: doc._id } : { phase: "ready" as const, approvalId: null };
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
  args: { batch, digest: v.string(), ownerApproved: v.literal(true) },
  returns: v.id("shiftBoardImports"),
  handler: async (ctx, a) => {
    const actor = await admin(ctx);
    const target = await targetOf(ctx);
    validate(a.batch, a.digest, target);
    requirePinned(a.digest);
    // An indexed empty range is part of the transaction's conflict set.
    const prior = await current(ctx);
    if (prior) {
      if (prior.digest !== a.digest || prior.approvedBy !== actor._id || prior.state === "retired") conflict();
      await requireScope(ctx, prior);
      if (!await intact(ctx, prior)) conflict();
      if (prior.state === "approved") await requireEmptyTarget(ctx, a.batch, a.digest, target);
      return prior._id;
    }
    // A partially restored committed ledger must not release its one-time slot.
    for (const state of ["approved", "applied", "retired"] as const) {
      if (await ctx.db.query("shiftBoardImports").withIndex("by_state", q => q.eq("state", state)).first()) conflict();
    }
    if (await ctx.db.query("shiftBoardImports").withIndex("by_review_hash", q => q.eq("reviewHash", a.batch.reviewHash)).first()) conflict();
    await requireEmptyTarget(ctx, a.batch, a.digest, target);
    const { inputHash, reviewHash, asOf } = a.batch;
    const id = await ctx.db.insert("shiftBoardImports", {
      digest: a.digest, inputHash, reviewHash, asOf, target, approvedBy: actor._id, approvedAt: Date.now(),
      state: "approved", current: true, appliedAt: null, closedAt: null, bindings: [], snapshotHash: null,
    });
    const inserted = await ctx.db.get(id);
    if (!inserted) return conflict();
    await ctx.db.patch(id, { snapshotHash: await seal(ctx, inserted) });
    await audit(ctx, { actor: memberActor(actor), action: "shiftBoardImport.approve", targetTable: "shiftBoardImports",
      targetId: id, details: { digest: a.digest, inputHash, reviewHash, asOf, ownerApproved: true } });
    return id;
  },
});

export const apply = mutation({
  args: { ...key, batch },
  returns: summary,
  handler: async (ctx, a) => {
    const actor = await admin(ctx);
    const doc = await find(ctx, a);
    if (doc.approvedBy !== actor._id) fail("FORBIDDEN", "The approving administrator must apply this batch.");
    const target = await requireScope(ctx, doc);
    const rows = validate(a.batch, doc.digest, target);
    if (a.batch.inputHash !== doc.inputHash || a.batch.reviewHash !== doc.reviewHash || a.batch.asOf !== doc.asOf) conflict();
    const active = rows.filter(r => r.active).length;
    const counts = { active, inactive: rows.length - active };
    if (!doc.current || (await current(ctx))?._id !== doc._id) conflict();
    if (doc.state === "applied") {
      if (!await intact(ctx, doc)) conflict();
      return { created: 0, ...counts };
    }
    if (doc.state !== "approved" || !await intact(ctx, doc)) conflict();
    requirePinned(doc.digest);
    await requireEmptyTarget(ctx, a.batch, a.digest, target);
    const now = Date.now();
    const schedules = await activeSchedules(ctx);
    // Never infer retroactive membership. An import after a matching start needs review.
    for (const row of rows) {
      if (!row.active) continue;
      const assignment = resolveSchedule(row.department, schedules, doc.asOf);
      if (assignment.kind === "ambiguous" || assignment.kind === "unsupported") conflict();
      if (assignment.schedule && minuteFloor(now) > minuteFloor(wallTimeToInstant(doc.asOf, assignment.schedule.start, target.timezone))) {
        fail("INVALID_ARGUMENT", "A matching shift has already started. Review the import date before proceeding.");
      }
    }
    const bindings: Approval["bindings"] = [];
    for (const { sourceId, ...row } of rows) {
      const workerId = await ctx.db.insert("workers", {
        ...row, joinedAt: now, deactivatedAt: row.active ? null : now, rosterSequence: await bumpRoster(ctx),
        template: null, biometricsPurgedAt: null, enrollRequestKey: null, legacyId: null,
      });
      bindings.push({ sourceId, workerId, approvedActive: row.active });
      // Bounded to the exact 84-worker batch. Closeout cannot see half a schedule.
      if (row.active) await recomputeWorker(ctx, workerId, [doc.asOf], now);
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
    bindings: v.array(sourceBinding), intact: v.boolean(),
  }),
  handler: async (ctx, a) => {
    await admin(ctx);
    const doc = await find(ctx, a);
    await requireScope(ctx, doc);
    const committed = doc.state === "applied" || doc.state === "retired";
    return { state: doc.state, bindings: doc.bindings, intact: committed && await intact(ctx, doc) };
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
