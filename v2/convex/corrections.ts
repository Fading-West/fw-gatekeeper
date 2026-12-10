// Audited corrections overlay (R-CORR-*). Owner: builder A.
import { v } from "convex/values";
import type { CorrectionView } from "../domain/api";
import { validateCorrection } from "../domain/corrections";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./_generated/server";
import { recomputeAround } from "./engine";
import { ALL, AS, audit, fail, getSettings, memberActor, memberName, requireDate, requireMember, requireText, type Role } from "./lib";
import { correctionAction } from "./schema";
import { C } from "../domain/constants";

export async function correctionView(ctx: QueryCtx, c: Doc<"corrections">, viewerRole: Role): Promise<CorrectionView> {
  const showActor = viewerRole !== "viewer";
  const punch = c.punchId ? await ctx.db.get(c.punchId) : null;
  return {
    correctionId: c._id, workerId: c.workerId, workerName: (await ctx.db.get(c.workerId))?.name ?? "",
    factoryDate: c.factoryDate, action: c.action, occurredAt: c.occurredAt, punchId: c.punchId, punchOccurredAt: punch?.occurredAt ?? null,
    reason: c.reason, exceptionId: c.exceptionId, actorName: showActor ? await memberName(ctx, c.actorId) : null, createdAt: c.createdAt,
    reversed: c.reversal !== null, reversalReason: c.reversal?.reason ?? null,
    reversedByName: showActor ? await memberName(ctx, c.reversal?.actorId ?? null) : null, reversedAt: c.reversal?.at ?? null,
  };
}

export const list = query({
  args: { date: v.string(), workerId: v.optional(v.id("workers")) },
  handler: async (ctx, { date, workerId }): Promise<CorrectionView[]> => {
    const me = await requireMember(ctx, ALL);
    requireDate(date);
    const rows = workerId
      ? await ctx.db.query("corrections").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", date)).collect()
      : await ctx.db.query("corrections").withIndex("by_date", (q) => q.eq("factoryDate", date)).collect();
    return Promise.all(rows.sort((a, b) => b.createdAt - a.createdAt).map((c) => correctionView(ctx, c, me.role)));
  },
});

export const create = mutation({
  args: {
    workerId: v.id("workers"), date: v.string(), action: correctionAction, occurredAt: v.optional(v.number()),
    punchId: v.optional(v.id("punches")), reason: v.string(), exceptionId: v.optional(v.id("exceptions")),
    exceptionEvidenceKey: v.optional(v.string()),
  },
  handler: async (ctx, a): Promise<{ correctionId: Id<"corrections"> }> => {
    const actor = await requireMember(ctx, AS);
    requireDate(a.date);
    if (!(await ctx.db.get(a.workerId))) fail("NOT_FOUND", "Worker not found.");
    const now = Date.now();
    const punch = a.punchId ? await ctx.db.get(a.punchId) : null;
    const activeVoidExists = a.punchId
      ? (await ctx.db.query("corrections").withIndex("by_punch", (q) => q.eq("punchId", a.punchId!)).collect())
        .some((c) => c.action === "void" && c.reversal === null)
      : false;
    const exception = a.exceptionId ? await ctx.db.get(a.exceptionId) : undefined;
    const verdict = validateCorrection({
      action: a.action, workerId: a.workerId, date: a.date, reason: a.reason, occurredAt: a.occurredAt, punchId: a.punchId,
      punch, activeVoidExists, exception, exceptionEvidenceKey: a.exceptionEvidenceKey, now, timezone: (await getSettings(ctx)).timezone,
    });
    if (!verdict.ok) fail(verdict.code, verdict.message);
    const correctionId = await ctx.db.insert("corrections", {
      workerId: a.workerId, factoryDate: a.date, action: a.action,
      occurredAt: a.action === "void" ? null : a.occurredAt!, punchId: a.action === "void" ? a.punchId! : null,
      reason: a.reason.trim(), exceptionId: a.exceptionId ?? null, actorId: actor._id, createdAt: now, reversal: null, legacyId: null,
    });
    await recomputeAround(ctx, a.workerId, a.date, now);
    await audit(ctx, {
      actor: memberActor(actor), action: "corrections.create", targetTable: "corrections", targetId: correctionId, reason: a.reason.trim(),
      details: { workerId: a.workerId, date: a.date, action: a.action, occurredAt: a.occurredAt ?? null, punchId: a.punchId ?? null, exceptionId: a.exceptionId ?? null },
    });
    return { correctionId };
  },
});

export const reverse = mutation({
  args: { correctionId: v.id("corrections"), reason: v.string() },
  handler: async (ctx, a): Promise<null> => {
    const actor = await requireMember(ctx, AS);
    const reason = requireText(a.reason, "Reason", C.corrections.reasonMaxLength);
    const c = await ctx.db.get(a.correctionId);
    if (!c) fail("NOT_FOUND", "Correction not found.");
    if (c.reversal) fail("CORRECTION_CONFLICT", "This correction was already reversed.");
    const now = Date.now();
    await ctx.db.patch(c._id, { reversal: { reason, actorId: actor._id, at: now } });
    await recomputeAround(ctx, c.workerId, c.factoryDate, now);
    await audit(ctx, { actor: memberActor(actor), action: "corrections.reverse", targetTable: "corrections", targetId: c._id, reason });
    return null;
  },
});
