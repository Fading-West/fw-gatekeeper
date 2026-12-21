// Review queue (CONTRACT 5.3, R-EXC-05). Owner: builder A.
import { v } from "convex/values";
import type { EvidencePunch, ExceptionCounts, ExceptionDetail, ExceptionView } from "../domain/api";
import { C } from "../domain/constants";
import { compareExceptions } from "../domain/engine";
import type { ExceptionFacts, ExceptionStatus, Severity } from "../domain/types";
import { addDays } from "../domain/time";
import type { Doc } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./_generated/server";
import { correctionView } from "./corrections";
import { workerEvidence } from "./engine";
import { ALL, AS, audit, fail, memberActor, memberName, requireDate, requireMember, type Role } from "./lib";
import { shiftView } from "./workers";

export async function exceptionView(ctx: QueryCtx, e: Doc<"exceptions">, viewerRole: Role): Promise<ExceptionView> {
  const worker = e.workerId ? await ctx.db.get(e.workerId) : null;
  const kiosk = e.kioskId ? await ctx.db.get(e.kioskId) : null;
  return {
    exceptionId: e._id, factoryDate: e.factoryDate, type: e.type, severity: e.severity, status: e.status, evidenceKey: e.evidenceKey,
    workerId: e.workerId, workerName: worker?.name ?? null, department: worker?.department ?? null,
    kioskId: e.kioskId, kioskName: kiosk?.name ?? null, facts: e.facts as ExceptionFacts, suggestion: e.suggestion,
    firstSeenAt: e.firstSeenAt, lastSeenAt: e.lastSeenAt,
    reviewNote: e.review?.note ?? null, reviewedByName: viewerRole !== "viewer" ? await memberName(ctx, e.review?.by ?? null) : null, reviewedAt: e.review?.at ?? null,
  };
}

const SEVERITIES: Severity[] = ["critical", "warning", "info"];
const SETTLED: ExceptionStatus[] = ["reviewed", "ignored", "cleared"];

/**
 * Up to `max` of a day's exceptions with one of `statuses`, most severe first (R-EXC-05), so a capped read drops the
 * least severe rows: a busy door's recognition reviews can't push a critical out of the list or the counts.
 */
export async function dayExceptions(ctx: QueryCtx, date: string, statuses: ExceptionStatus[], max: number): Promise<Doc<"exceptions">[]> {
  const out: Doc<"exceptions">[] = [];
  for (const severity of SEVERITIES) {
    for (const status of statuses) {
      if (out.length >= max) return out;
      out.push(...await ctx.db.query("exceptions")
        .withIndex("by_date_status_severity", (q) => q.eq("factoryDate", date).eq("status", status).eq("severity", severity))
        .take(max - out.length));
    }
  }
  return out;
}

export const list = query({
  args: { date: v.string(), status: v.optional(v.union(v.literal("open"), v.literal("all"))) },
  handler: async (ctx, { date, status }): Promise<ExceptionView[]> => {
    const me = await requireMember(ctx, ALL);
    requireDate(date);
    // Bounded per day (records.maxDayRows), open rows first, most severe first.
    const max = C.records.maxDayRows;
    const rows = await dayExceptions(ctx, date, ["open"], max);
    if (status === "all" && rows.length < max) rows.push(...await dayExceptions(ctx, date, SETTLED, max - rows.length));
    return Promise.all(rows.sort(compareExceptions).map((e) => exceptionView(ctx, e, me.role)));
  },
});

export const get = query({
  args: { exceptionId: v.id("exceptions") },
  handler: async (ctx, { exceptionId }): Promise<ExceptionDetail> => {
    const me = await requireMember(ctx, ALL);
    const e = await ctx.db.get(exceptionId);
    if (!e) fail("NOT_FOUND", "This problem no longer exists.");
    const exception = await exceptionView(ctx, e, me.role);
    if (!e.workerId) return { exception, punches: [], corrections: [], shift: null };
    const workerId = e.workerId;
    const dates = [addDays(e.factoryDate, -1), e.factoryDate, addDays(e.factoryDate, 1)];
    const { punches, corrections, effective } = await workerEvidence(ctx, workerId, dates);
    const live = new Set(effective.map((p) => p.ref));
    const kioskNames = new Map<string, string | null>();
    const kioskName = async (id: Doc<"punches">["kioskId"]) => {
      if (!id) return null;
      if (!kioskNames.has(id)) kioskNames.set(id, (await ctx.db.get(id))?.name ?? null);
      return kioskNames.get(id)!;
    };
    const rows: EvidencePunch[] = [];
    for (const p of punches) {
      rows.push({
        ref: `p:${p._id}`, punchId: p._id, correctionId: null, type: p.type, occurredAt: p.occurredAt, factoryDate: p.factoryDate,
        source: p.source, kioskName: await kioskName(p.kioskId), score: p.score, voided: !live.has(`p:${p._id}`), clockSuspect: p.clockTrust === "suspect",
      });
    }
    for (const c of corrections) {
      if (c.action === "void" || c.occurredAt === null) continue;
      rows.push({
        ref: `c:${c._id}`, punchId: null, correctionId: c._id, type: c.action === "add_in" ? "in" : "out", occurredAt: c.occurredAt,
        factoryDate: c.factoryDate, source: "correction", kioskName: null, score: null, voided: c.reversal !== null, clockSuspect: false,
      });
    }
    rows.sort((a, b) => a.occurredAt - b.occurredAt || (a.ref < b.ref ? -1 : 1));
    const shift = await ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", e.factoryDate)).unique();
    return {
      exception, punches: rows,
      corrections: await Promise.all(corrections.sort((a, b) => b.createdAt - a.createdAt).map((c) => correctionView(ctx, c, me.role))),
      shift: shift ? shiftView(shift) : null,
    };
  },
});

export const counts = query({
  args: { date: v.string() },
  handler: async (ctx, { date }): Promise<ExceptionCounts> => {
    await requireMember(ctx, ALL);
    requireDate(date);
    const open = await dayExceptions(ctx, date, ["open"], C.records.maxDayRows);
    let oldestUnclosedDate: string | null = null;
    for (let i = 14; i >= 1 && !oldestUnclosedDate; i--) {
      const d = addDays(date, -i);
      const closeout = await ctx.db.query("closeouts").withIndex("by_date", (q) => q.eq("factoryDate", d)).unique();
      if (closeout?.status === "completed") continue;
      if (await ctx.db.query("shifts").withIndex("by_date", (q) => q.eq("factoryDate", d)).first()) oldestUnclosedDate = d;
    }
    return { date, open: open.length, critical: open.filter((e) => e.severity === "critical").length, oldestUnclosedDate };
  },
});

export const setStatus = mutation({
  args: {
    exceptionId: v.id("exceptions"), evidenceKey: v.string(),
    status: v.union(v.literal("open"), v.literal("reviewed"), v.literal("ignored")), note: v.optional(v.string()),
  },
  handler: async (ctx, a): Promise<null> => {
    const actor = await requireMember(ctx, AS);
    const e = await ctx.db.get(a.exceptionId);
    if (!e) fail("NOT_FOUND", "This problem no longer exists.");
    if (e.status === "cleared" || e.evidenceKey !== a.evidenceKey) {
      fail("EXCEPTION_CHANGED", "This problem changed since you opened it. Refresh and check again.");
    }
    const note = a.note?.trim() || null;
    if (note && note.length > C.corrections.noteMaxLength) fail("INVALID_ARGUMENT", "The note is too long.");
    const now = Date.now();
    const review = a.status === "open" ? null : { note, by: actor._id, at: now };
    await ctx.db.patch(e._id, { status: a.status, review, updatedAt: now });
    await audit(ctx, {
      actor: memberActor(actor), action: "exceptions.setStatus", targetTable: "exceptions", targetId: e._id, reason: note,
      details: { key: e.key, before: e.status, after: a.status, evidenceKey: e.evidenceKey },
    });
    return null;
  },
});
