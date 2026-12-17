// Day closeout (R-CLOSE-*, CONTRACT 5.3). Owner: builder A.
import { v } from "convex/values";
import type { BlockerView, CloseoutListRow, CloseoutView, EvidenceComparison } from "../domain/api";
import { closeoutBlockers, decideCloseout, signedEvidence } from "../domain/closeout";
import { C } from "../domain/constants";
import { canonicalJson, sha256HexSync } from "../domain/digest";
import { EXPECTED_ARRIVALS } from "../domain/engine";
import { addDays, daySpan, factoryDateOf, wallTimeToInstant } from "../domain/time";
import type { BlockerId, CloseoutSnapshot, SignedEvidence } from "../domain/types";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type QueryCtx } from "./_generated/server";
import { evaluatedAt } from "./engine";
import { recomputeRunning } from "./jobs";
import { ALL, AS, audit, fail, getSettings, memberActor, memberName, requireDate, requireMember } from "./lib";

/** Current blockers, snapshot and digest for a factory date (R-CLOSE-02). */
export async function closeoutState(ctx: QueryCtx, date: string) {
  const shifts = await ctx.db.query("shifts").withIndex("by_date", (q) => q.eq("factoryDate", date)).collect();
  const exceptions = await ctx.db.query("exceptions").withIndex("by_date_status", (q) => q.eq("factoryDate", date)).collect();
  const kiosks = await ctx.db.query("kiosks").withIndex("by_active", (q) => q.eq("active", true)).collect();
  const corrections = await ctx.db.query("corrections").withIndex("by_date", (q) => q.eq("factoryDate", date)).collect();
  const schedules = new Map<Id<"schedules">, Doc<"schedules"> | null>();
  const scheduleOf = async (id: Id<"schedules"> | null) => {
    if (!id) return null;
    if (!schedules.has(id)) schedules.set(id, await ctx.db.get(id));
    return schedules.get(id)!;
  };
  const shiftInputs = await Promise.all(shifts.map(async (s) => {
    const sch = await scheduleOf(s.scheduleId);
    return { workerId: s.workerId, arrival: s.arrival, scheduledStart: sch?.start ?? null, scheduledEnd: sch?.end ?? null };
  }));
  const blockers = closeoutBlockers({ date, shifts: shiftInputs, exceptions, kiosks });
  const open = exceptions.filter((e) => e.status === "open");
  const snapshot: CloseoutSnapshot = {
    expected: shifts.filter((s) => EXPECTED_ARRIVALS.has(s.arrival)).length,
    attended: shifts.filter((s) => s.firstInAt !== null).length,
    late: shifts.filter((s) => s.arrival === "late").length,
    missing: shifts.filter((s) => s.arrival === "missing").length,
    notYetDue: shifts.filter((s) => s.arrival === "not_yet_due").length,
    openExceptions: open.length,
    criticalExceptions: open.filter((e) => e.severity === "critical").length,
    kioskWarnings: kiosks.filter((k) => k.warnings.length > 0).length,
    corrections: corrections.length,
  };
  return { blockers, snapshot, shifts, corrections };
}

/** R-CLOSE-06 evidence fingerprint for a date. */
async function readEvidence(
  ctx: QueryCtx, date: string, state: Awaited<ReturnType<typeof closeoutState>>, version: SignedEvidence["version"] = 3,
): Promise<SignedEvidence | null> {
  const punches = await ctx.db.query("punches").withIndex("by_date", (q) => q.eq("factoryDate", date)).take(C.closeout.maxEvidenceRows + 1);
  if (punches.length > C.closeout.maxEvidenceRows) return null;
  const { timezone } = await getSettings(ctx);
  const crossDay = state.shifts.flatMap((sh) => sh.intervals
    .filter((iv) => factoryDateOf(iv.outAt, timezone) > date)
    .map((iv) => ({ workerId: sh.workerId, inRef: iv.inRef, outRef: iv.outRef, outAt: iv.outAt })));
  return signedEvidence({ punches, corrections: state.corrections, crossDay }, version === 2 ? "legacy" : state.shifts);
}

type DayState = Awaited<ReturnType<typeof closeoutState>>;

export async function currentEvidence(ctx: QueryCtx, date: string, state?: DayState, version: SignedEvidence["version"] = 3) {
  const evidence = await readEvidence(ctx, date, state ?? await closeoutState(ctx, date), version);
  if (!evidence) fail("INVALID_ARGUMENT", "This day has too many punches to sign.");
  return evidence;
}

// Transient compare-and-set value. Keep signed v2/v3 encodings and blocker acknowledgements independent.
function reviewDigest(date: string, state: DayState, evidence: SignedEvidence) {
  return sha256HexSync(canonicalJson({
    date, snapshot: state.snapshot, blockers: state.blockers.digest, evidence: evidence.digest,
  }));
}

/**
 * S4: a row of an active worker evaluated at or before a scheduled start/end that has since passed is stale
 * until the engine cron reaches it (today and yesterday only; older days were refreshed while they were recent).
 * S9: a row with an open clock-in is stale once its scheduled end passed, even for an inactive worker.
 * A row was evaluated at its `computedAt` (last write) or, if later, the cron's pass over the date (recomputeMarks):
 * the cron leaves an unchanged row as it is.
 */
async function hasStaleRows(ctx: QueryCtx, date: string, shifts: Doc<"shifts">[], now: number): Promise<boolean> {
  const { timezone } = await getSettings(ctx);
  if (date < addDays(factoryDateOf(now, timezone), -1)) return false;
  const marked = await evaluatedAt(ctx, date);
  for (const s of shifts) {
    const sch = s.assignment !== "unique" ? null : s.scheduleCandidates?.[0] ?? (s.scheduleId && await ctx.db.get(s.scheduleId));
    if (!sch) continue;
    const passed = (time: string) => {
      const at = wallTimeToInstant(date, time, timezone);
      return Math.max(s.computedAt, marked) <= at && at < now;
    };
    if (s.openInAt !== null && passed(sch.end)) return true;
    if ([sch.start, sch.end].some(passed) && (await ctx.db.get(s.workerId))?.active) return true;
  }
  return false;
}

const BLOCKER_HREF = (id: BlockerId, date: string, exceptionId?: string) =>
  id === "schedule_coverage" ? "/people" : id === "not_yet_due" ? "/" : id === "kiosk_warnings" ? "/kiosks"
    : `/review?date=${date}${exceptionId ? `&exception=${exceptionId}` : ""}`;

export const get = query({
  args: { date: v.string() },
  handler: async (ctx, { date }): Promise<CloseoutView> => {
    const member = await requireMember(ctx, ALL);
    requireDate(date);
    const row = await ctx.db.query("closeouts").withIndex("by_date", (q) => q.eq("factoryDate", date)).unique();
    const state = await closeoutState(ctx, date);
    const { blockers, snapshot } = state;
    // Let editors read oversized open days and save notes even when signing is unavailable.
    const preview = row?.status !== "completed" && member.role !== "viewer"
      ? await readEvidence(ctx, date, state) : null;
    const ackValid = Boolean(row?.acknowledged && row.blockerDigest === blockers.digest);
    const views: BlockerView[] = blockers.counts.filter((c) => c.count > 0)
      .map((c) => ({ id: c.id, count: c.count, acknowledged: ackValid, href: BLOCKER_HREF(c.id, date, blockers.firstExceptionId[c.id]) }));
    let evidence: EvidenceComparison = { status: "not_applicable" };
    if (row?.status === "completed" && row.evidence) {
      const signed = row.evidence;
      const current = await currentEvidence(ctx, date, state, signed.version);
      // Preserve known v2 changes. A matching v2 digest cannot verify hours.
      if (current.digest !== signed.digest) evidence = { status: "changed", signed, current };
      else if (signed.version === 2) evidence = { status: "not_applicable", reason: "legacy" };
      else evidence = { status: "unchanged", signed, current };
    }
    const history = row ? await ctx.db.query("closeoutHistory").withIndex("by_closeout", (q) => q.eq("closeoutId", row._id)).collect() : [];
    return {
      date, status: row?.status ?? "none", revision: row?.revision ?? null, notes: row?.notes ?? null,
      acknowledged: row?.acknowledged ?? false, acknowledgementStale: Boolean(row?.acknowledged && !ackValid),
      blockers: views, blockerDigest: blockers.digest,
      ...(preview && { reviewDigest: reviewDigest(date, state, preview) }),
      canComplete: Boolean(preview) && (blockers.total === 0 || (ackValid && Boolean(row?.notes))),
      current: snapshot, signed: row?.snapshot ?? null, evidence,
      completedAt: row?.completedAt ?? null, completedByName: await memberName(ctx, row?.completedBy ?? null),
      history: await Promise.all(history.map(async (h) => ({ action: h.action, actorName: (await memberName(ctx, h.actorId)) ?? "", at: h.at, notes: h.notes }))),
    };
  },
});

export const list = query({
  args: { from: v.string(), to: v.string() },
  handler: async (ctx, { from, to }): Promise<CloseoutListRow[]> => {
    await requireMember(ctx, ALL);
    requireDate(from, "from");
    requireDate(to, "to");
    if (to < from || daySpan(from, to) > 62) fail("INVALID_ARGUMENT", "Choose a range of up to 62 days.");
    const out: CloseoutListRow[] = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      const row = await ctx.db.query("closeouts").withIndex("by_date", (q) => q.eq("factoryDate", d)).unique();
      const open = await ctx.db.query("exceptions").withIndex("by_date_status", (q) => q.eq("factoryDate", d).eq("status", "open")).take(C.records.maxDayRows);
      out.push({ date: d, status: row?.status ?? "none", openExceptions: open.length, criticalExceptions: open.filter((e) => e.severity === "critical").length, completedAt: row?.completedAt ?? null });
    }
    return out;
  },
});

export const save = mutation({
  args: {
    date: v.string(), expectedRevision: v.union(v.number(), v.null()),
    expectedReviewDigest: v.optional(v.string()),
    action: v.union(v.literal("save"), v.literal("complete"), v.literal("reopen")),
    notes: v.optional(v.string()), acknowledge: v.optional(v.boolean()), blockerDigest: v.optional(v.string()),
  },
  handler: async (ctx, a): Promise<{ revision: number; status: Doc<"closeouts">["status"] }> => {
    const actor = await requireMember(ctx, AS);
    requireDate(a.date);
    if (a.notes && a.notes.length > C.corrections.noteMaxLength) fail("INVALID_ARGUMENT", "The note is too long.");
    const row = await ctx.db.query("closeouts").withIndex("by_date", (q) => q.eq("factoryDate", a.date)).unique();
    const state = await closeoutState(ctx, a.date);
    const d = decideCloseout(row, a, { total: state.blockers.total, digest: state.blockers.digest });
    if (!d.ok) fail(d.code, d.message);
    if (d.noop) return { revision: d.revision, status: d.status };
    const now = Date.now();
    const complete = a.action === "complete";
    if (complete) {
      // After the revision check and the completed-day no-op (R-CLOSE-04).
      const settings = await getSettings(ctx);
      if (a.date > factoryDateOf(now, settings.timezone)) fail("INVALID_ARGUMENT", "A day can only be completed once it has started.");
      // Only chains still pending or running wait; a failed one is shown to admins instead (R-SYS-01).
      if (await recomputeRunning(ctx)) {
        fail("INVALID_ARGUMENT", "Attendance is still updating after a schedule change. Try again in a minute.");
      }
    }
    if (complete && await hasStaleRows(ctx, a.date, state.shifts, now)) {
      fail("INVALID_ARGUMENT", `Attendance for this day is still updating after a shift start or end. Try again in ${C.engine.recomputeCronMinutes} minutes.`);
    }
    let evidence = row?.evidence ?? null;
    if (complete) {
      evidence = await currentEvidence(ctx, a.date, state);
      if (!a.expectedReviewDigest) fail("CLOSEOUT_REVIEW_CHANGED", "Reload the dashboard and review this day before signing.");
      if (a.expectedReviewDigest !== reviewDigest(a.date, state, evidence)) {
        fail("CLOSEOUT_REVIEW_CHANGED", "Attendance or open items changed. Review this day again before signing.");
      }
    }
    const fields = {
      ...d.next, evidence,
      snapshot: complete ? state.snapshot : row?.snapshot ?? null,
      completedAt: complete ? now : row?.completedAt ?? null,
      completedBy: complete ? actor._id : row?.completedBy ?? null,
      reopenedAt: a.action === "reopen" ? now : row?.reopenedAt ?? null,
      updatedAt: now,
    };
    const id = row?._id ?? await ctx.db.insert("closeouts", { factoryDate: a.date, ...fields });
    if (row) await ctx.db.patch(row._id, fields);
    if (a.action !== "save") {
      await ctx.db.insert("closeoutHistory", {
        closeoutId: id, action: a.action, actorId: actor._id, at: now, notes: fields.notes,
        snapshot: complete ? state.snapshot : null, evidence: complete ? evidence : null,
      });
    }
    await audit(ctx, {
      actor: memberActor(actor), action: `closeouts.${a.action}`, targetTable: "closeouts", targetId: id, reason: fields.notes,
      details: { date: a.date, revision: fields.revision, status: fields.status, acknowledged: fields.acknowledged, blockerDigest: fields.blockerDigest },
    });
    return { revision: fields.revision, status: fields.status };
  },
});
