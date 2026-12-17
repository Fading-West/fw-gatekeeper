// One-time initial directory load. No calls to enrollment, account or attendance code.
import { normalizeDepartment } from "../domain/workerFields";
import { v } from "convex/values";
import { canonicalJson, sha256HexSync } from "../domain/digest";
import { directoryDigest, SHIFTBOARD_SIZE, type ReviewedDirectory } from "../domain/shiftBoardImport";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./_generated/server";
import { A, audit, bumpRoster, fail, memberActor, normalizeEmployeeId, requireDate, requireMember, requireText, rosterCounter } from "./lib";
import { importState, sourceBinding } from "./schema";

const batch = v.object({
  inputHash: v.string(), reviewHash: v.string(), asOf: v.string(), reviewer: v.string(),
  rows: v.array(v.object({
    sourceId: v.string(), name: v.string(), department: v.optional(v.union(v.string(), v.null())),
    employeeId: v.optional(v.union(v.string(), v.null())),
    active: v.boolean(), sourceActive: v.optional(v.boolean()),
  })),
});
const key = { approvalId: v.id("shiftBoardImports"), digest: v.string() };
const summary = v.object({ created: v.number(), active: v.number(), inactive: v.number() });
type Approval = Doc<"shiftBoardImports">;
const conflict = (): never => fail("INVALID_ARGUMENT", "Import state conflicts with the reviewed batch. Stop and reconcile.");
const hash = (s: string) => /^[a-f0-9]{64}$/.test(s);
const clean = (s: string) => s.length <= 200 && s.trim() !== "" && !/[\p{Cc}\p{Cf}]/u.test(s);

// Independent, non-secret deployment allowlist. A dashboard caller cannot
// authorize an arbitrary file by computing a new digest and checking a box.
function requirePinned(digest: string) {
  if (process.env.FWG_SHIFTBOARD_APPROVED_SHA256 !== digest) {
    fail("FORBIDDEN", "This exact ShiftBoard review is not enabled on this deployment.");
  }
}

function validate(b: ReviewedDirectory, digest: string) {
  requireDate(b.asOf);
  if (!hash(b.inputHash) || !hash(b.reviewHash) || !clean(b.reviewer) || b.rows.length !== SHIFTBOARD_SIZE) conflict();
  const sources = new Set<string>();
  const employees = new Set<string>();
  const rows = b.rows.map(({ sourceId, name, department, employeeId, active, sourceActive }) => {
    const dept = normalizeDepartment(department);
    if (!clean(sourceId) || sourceId !== sourceId.trim() || sources.has(sourceId)
        || !clean(name) || (sourceActive !== undefined && active !== sourceActive)) conflict();
    if (department != null && (department.length > 200 || (dept && !clean(department)))) conflict();
    sources.add(sourceId);
    const id = normalizeEmployeeId(employeeId);
    if (id) {
      // Conservative veto only, never a match. Same collision rule as the offline planner.
      const k = id.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      if (!clean(id) || !k || employees.has(k)) fail("EMPLOYEE_ID_TAKEN", "Check the reviewed employee IDs.");
      employees.add(k);
    }
    return { sourceId, name: name.trim(), department: dept, employeeId: id, active };
  });
  if (directoryDigest(b) !== digest) conflict();
  return rows;
}

async function requireNoActivity(ctx: QueryCtx) {
  // Refuse automatic compensation once normal operations have produced evidence.
  for (const table of ["pendingEnrollments", "recognitionAttempts", "punches", "corrections", "shifts",
    "exceptions", "closeouts", "closeoutHistory"] as const) {
    if (await ctx.db.query(table).first()) conflict();
  }
}

async function requireEmptyTarget(ctx: QueryCtx) {
  if (await ctx.db.query("workers").first() || (await rosterCounter(ctx)).value !== 0) conflict();
  await requireNoActivity(ctx);
}

async function current(ctx: QueryCtx) {
  return ctx.db.query("shiftBoardImports").withIndex("by_current", q => q.eq("current", true)).unique();
}

async function find(ctx: QueryCtx, k: { approvalId: Id<"shiftBoardImports">; digest: string }) {
  const doc = await ctx.db.get(k.approvalId);
  if (!doc || doc.digest !== k.digest) return conflict();
  return doc;
}

// Re-read by internal ID only. Seal includes the source mapping, status, every worker
// field (including sequence), and the roster counter. A later edit blocks all repairs.
async function snapshot(ctx: QueryCtx, doc: Approval, bindings: Approval["bindings"]) {
  const workers = await ctx.db.query("workers").take(SHIFTBOARD_SIZE + 1);
  const byId = new Map(workers.map(w => [w._id, w]));
  if (bindings.length !== SHIFTBOARD_SIZE || workers.length !== SHIFTBOARD_SIZE
      || new Set(bindings.map(b => b.sourceId)).size !== SHIFTBOARD_SIZE
      || new Set(bindings.map(b => b.workerId)).size !== SHIFTBOARD_SIZE) return null;
  const rows = [];
  for (const b of bindings) {
    const w = byId.get(b.workerId);
    if (!w || w.template !== null || w.biometricsPurgedAt !== null || w.legacyId !== null || w.enrollRequestKey !== null) return null;
    // Exclude database-assigned creation time. Only application fields are sealed.
    rows.push({ binding: b, worker: { ...w, _creationTime: undefined } });
  }
  const { _id, digest, inputHash, reviewHash, asOf, approvedBy, approvedAt } = doc;
  return sha256HexSync(canonicalJson({
    approval: { _id, digest, inputHash, reviewHash, asOf, approvedBy, approvedAt },
    rows, counter: (await rosterCounter(ctx)).value,
  }));
}

async function intact(ctx: QueryCtx, doc: Approval) {
  return doc.snapshotHash !== null && doc.snapshotHash === await snapshot(ctx, doc, doc.bindings);
}

export const approve = mutation({
  args: { batch, digest: v.string(), ownerApproved: v.literal(true) },
  returns: v.id("shiftBoardImports"),
  handler: async (ctx, a) => {
    const actor = await requireMember(ctx, A);
    validate(a.batch, a.digest);
    requirePinned(a.digest);
    // An indexed empty range is part of the transaction's conflict set.
    const prior = await current(ctx);
    if (prior) {
      if (prior.digest !== a.digest || prior.approvedBy !== actor._id || prior.state === "retired") conflict();
      return prior._id;
    }
    if (await ctx.db.query("shiftBoardImports").withIndex("by_review_hash", q => q.eq("reviewHash", a.batch.reviewHash)).first()) conflict();
    await requireEmptyTarget(ctx);
    const { inputHash, reviewHash, asOf } = a.batch;
    const id = await ctx.db.insert("shiftBoardImports", {
      digest: a.digest, inputHash, reviewHash, asOf, approvedBy: actor._id, approvedAt: Date.now(),
      state: "approved", current: true, appliedAt: null, closedAt: null, bindings: [], snapshotHash: null,
    });
    await audit(ctx, { actor: memberActor(actor), action: "shiftBoardImport.approve", targetTable: "shiftBoardImports",
      targetId: id, details: { digest: a.digest, inputHash, reviewHash, asOf, ownerApproved: true } });
    return id;
  },
});

export const apply = mutation({
  args: { ...key, batch },
  returns: summary,
  handler: async (ctx, a) => {
    const actor = await requireMember(ctx, A);
    const doc = await find(ctx, a);
    if (doc.approvedBy !== actor._id) fail("FORBIDDEN", "The approving administrator must apply this batch.");
    const rows = validate(a.batch, doc.digest);
    if (a.batch.inputHash !== doc.inputHash || a.batch.reviewHash !== doc.reviewHash || a.batch.asOf !== doc.asOf) conflict();
    const active = rows.filter(r => r.active).length;
    const counts = { active, inactive: rows.length - active };
    if (!doc.current || (await current(ctx))?._id !== doc._id) conflict();
    if (doc.state === "applied") {
      if (!await intact(ctx, doc)) conflict();
      return { created: 0, ...counts };
    }
    if (doc.state !== "approved" || doc.bindings.length || doc.snapshotHash !== null || doc.appliedAt !== null || doc.closedAt !== null) conflict();
    requirePinned(doc.digest);
    await requireEmptyTarget(ctx);
    const now = Date.now();
    const bindings: Approval["bindings"] = [];
    for (const { sourceId, ...row } of rows) {
      const workerId = await ctx.db.insert("workers", {
        ...row, joinedAt: now, deactivatedAt: row.active ? null : now, rosterSequence: await bumpRoster(ctx),
        template: null, biometricsPurgedAt: null, enrollRequestKey: null, legacyId: null,
      });
      bindings.push({ sourceId, workerId, approvedActive: row.active });
    }
    const snapshotHash = await snapshot(ctx, doc, bindings);
    if (!snapshotHash) conflict();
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
    await requireMember(ctx, A);
    const doc = await find(ctx, a);
    return { state: doc.state, bindings: doc.bindings, intact: await intact(ctx, doc) };
  },
});

export const retire = mutation({
  args: { ...key, expectedState: v.union(v.literal("approved"), v.literal("applied")), reason: v.string() },
  returns: v.object({ deactivated: v.number() }),
  handler: async (ctx, a) => {
    const actor = await requireMember(ctx, A);
    const reason = requireText(a.reason, "Reason");
    const doc = await find(ctx, a);
    if (doc.state === (a.expectedState === "approved" ? "cancelled" : "retired")) return { deactivated: 0 };
    if (doc.state !== a.expectedState) conflict();
    if (!doc.current || (await current(ctx))?._id !== doc._id) conflict();
    const now = Date.now();
    let deactivated = 0;
    if (doc.state === "approved") {
      await ctx.db.patch(doc._id, { current: false, state: "cancelled", closedAt: now });
    } else {
      if (!await intact(ctx, doc)) conflict();
      await requireNoActivity(ctx);
      for (const b of doc.bindings) {
        if (!b.approvedActive) continue;
        await ctx.db.patch(b.workerId, { active: false, deactivatedAt: now, rosterSequence: await bumpRoster(ctx) });
        deactivated++;
      }
      const snapshotHash = await snapshot(ctx, doc, doc.bindings);
      if (!snapshotHash) conflict();
      await ctx.db.patch(doc._id, { state: "retired", closedAt: now, snapshotHash });
    }
    await audit(ctx, { actor: memberActor(actor), action: doc.state === "approved" ? "shiftBoardImport.cancel" : "shiftBoardImport.retire",
      targetTable: "shiftBoardImports", targetId: doc._id, reason, details: { digest: doc.digest, deactivated } });
    return { deactivated };
  },
});
