// Approval of kiosk enrollments (R-PIN-04): a kiosk enrollment waits until a member other than the
// supervisor whose PIN was used approves it in the dashboard. Owner: builder A.
import { v } from "convex/values";
import type { PendingEnrollmentView } from "../domain/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internal } from "./_generated/api";
import { internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { AS, audit, fail, memberActor, memberName, requireMember } from "./lib";
import { insertWorker, writeTemplate } from "./workers";

const EXPIRE_BATCH = 100;
const openStates = ["pending", "awaiting_review"] as const;

// Old approval code requires status === "pending". Move existing open rows out
// of its reach before enabling writers. Never infer a missing selection revision.
export const protectPending = internalMutation({
  args: {},
  handler: async ctx => {
    const rows = await ctx.db.query("pendingEnrollments")
      .withIndex("by_status_expires", q => q.eq("status", "pending")).take(EXPIRE_BATCH);
    for (const row of rows) {
      await ctx.db.patch(row._id, { status: "awaiting_review" });
      await audit(ctx, { actor: { kind: "system" }, action: "kioskEnrollments.protect",
        targetTable: "pendingEnrollments", targetId: row._id });
    }
    return { protected: rows.length };
  },
});

function verifiedTarget(p: Doc<"pendingEnrollments">, worker: Doc<"workers"> | null) {
  if (p.status !== "awaiting_review" || !p.template) return false;
  if (p.newWorker) return p.workerId === null && p.targetSequence === null;
  return worker !== null && worker.active && p.targetSequence === worker.rosterSequence;
}

export const list = query({
  args: {},
  handler: async (ctx): Promise<PendingEnrollmentView[]> => {
    const me = await requireMember(ctx, AS);
    const rows = (await Promise.all(openStates.map(status =>
      ctx.db.query("pendingEnrollments").withIndex("by_status_expires", q => q.eq("status", status)).collect()))).flat();
    const out: PendingEnrollmentView[] = [];
    for (const p of rows) {
      const w = p.workerId ? await ctx.db.get(p.workerId) : null;
      const who = p.newWorker ?? { name: w?.name ?? "Unknown worker", employeeId: w?.employeeId ?? null, department: w?.department ?? "" };
      const current = verifiedTarget(p, w);
      out.push({
        pendingId: p._id, workerId: p.workerId, isNew: p.newWorker !== null, ...who,
        kioskName: (await ctx.db.get(p.kioskId))?.name ?? "Unknown kiosk",
        supervisorName: (await memberName(ctx, p.supervisorId)) ?? "Unknown",
        submittedAt: p.submittedAt, expiresAt: p.expiresAt, canApprove: current && p.supervisorId !== me._id,
        ...(!current ? { needsRecapture: true } : {}),
      });
    }
    return out.sort((a, b) => a.submittedAt - b.submittedAt);
  },
});

async function getPending(ctx: MutationCtx, id: Id<"pendingEnrollments">) {
  const p = await ctx.db.get(id);
  if (!p) fail("NOT_FOUND", "This enrollment was not found.");
  if (p.status !== "pending" && p.status !== "awaiting_review") fail("INVALID_ARGUMENT", `This enrollment was already ${p.status}.`);
  return p;
}

const decided = (p: Doc<"pendingEnrollments">) => ({ kioskId: p.kioskId, supervisorId: p.supervisorId, workerId: p.workerId, newWorker: p.newWorker });

/** Apply exactly what a kiosk enrollment applied before approval existed: create the worker or replace the template. */
export const approve = mutation({
  args: { pendingId: v.id("pendingEnrollments"), identityVerified: v.literal(true) },
  handler: async (ctx, { pendingId }): Promise<{ workerId: Id<"workers"> }> => {
    const actor = await requireMember(ctx, AS);
    const p = await getPending(ctx, pendingId);
    if (p.supervisorId === actor._id) fail("FORBIDDEN", "Someone else must approve an enrollment made with your PIN.");
    const now = Date.now();
    if (p.expiresAt <= now) fail("INVALID_ARGUMENT", "This enrollment expired. Enroll the face again.");
    const existing = p.workerId ? await ctx.db.get(p.workerId) : null;
    if (!verifiedTarget(p, existing)) {
      fail("INVALID_ARGUMENT", "Enrollment target changed or cannot be verified. Reject and recapture this enrollment.");
    }
    const worker = existing ?? await ctx.db.get(await insertWorker(ctx, p.newWorker!));
    if (!worker) fail("NOT_FOUND", "Worker not found.");
    await writeTemplate(ctx, worker, { ...p.template!, via: "kiosk", consentBy: p.supervisorId, kioskId: p.kioskId, actor: actor._id });
    await ctx.db.patch(p._id, { status: "approved", template: null, workerId: worker._id, decidedAt: now, decidedBy: actor._id });
    await audit(ctx, {
      actor: memberActor(actor), action: "kioskEnrollments.approve", targetTable: "pendingEnrollments", targetId: p._id,
      details: { ...decided(p), workerId: worker._id },
    });
    return { workerId: worker._id };
  },
});

/** Discard the scans. The supervisor whose PIN was used may reject (cancel) their own enrollment. */
export const reject = mutation({
  args: { pendingId: v.id("pendingEnrollments") },
  handler: async (ctx, { pendingId }): Promise<null> => {
    const actor = await requireMember(ctx, AS);
    const p = await getPending(ctx, pendingId);
    await ctx.db.patch(p._id, { status: "rejected", template: null, decidedAt: Date.now(), decidedBy: actor._id });
    await audit(ctx, { actor: memberActor(actor), action: "kioskEnrollments.reject", targetTable: "pendingEnrollments", targetId: p._id, details: decided(p) });
    return null;
  },
});

/** Cron: pending enrollments older than enrollment.kioskApprovalDays expire and their scans are discarded. */
export const expire = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const rows: Doc<"pendingEnrollments">[] = [];
    for (const status of openStates) {
      if (rows.length === EXPIRE_BATCH) break;
      rows.push(...await ctx.db.query("pendingEnrollments")
        .withIndex("by_status_expires", q => q.eq("status", status).lte("expiresAt", now)).take(EXPIRE_BATCH - rows.length));
    }
    for (const p of rows) {
      await ctx.db.patch(p._id, { status: "expired", template: null, decidedAt: now });
      await audit(ctx, { actor: { kind: "system" }, action: "kioskEnrollments.expire", targetTable: "pendingEnrollments", targetId: p._id, details: decided(p) });
    }
    if (rows.length === EXPIRE_BATCH) await ctx.scheduler.runAfter(0, internal.kioskEnrollments.expire, {});
    return null;
  },
});
