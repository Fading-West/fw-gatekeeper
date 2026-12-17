// Stores the engine's results: shifts rows and exception rows (R-EXC-02..04, CONTRACT 4 recompute rule). Owner: builder A.
import { v } from "convex/values";
import { canonicalJson } from "../domain/digest";
import { C } from "../domain/constants";
import { computeWorkerDay, effectivePunches, reconcileStatus, shouldStoreShift, type ComputedException } from "../domain/engine";
import { addDays, factoryDateOf } from "../domain/time";
import type { EffectivePunch, ScheduleDef } from "../domain/types";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { continueJob, finishJob, startJob } from "./jobs";
import { getSettings } from "./lib";

export async function activeSchedules(ctx: QueryCtx): Promise<ScheduleDef[]> {
  const rows = await ctx.db.query("schedules").withIndex("by_active", (q) => q.eq("active", true)).collect();
  return rows.map((s) => ({ _id: s._id, name: s.name, days: s.days, start: s.start, end: s.end, department: s.department, active: s.active }));
}

/** Raw punches and corrections of one worker on the given dates. */
export async function workerEvidence(ctx: QueryCtx, workerId: Id<"workers">, dates: string[]) {
  const punches: Doc<"punches">[] = [];
  const corrections: Doc<"corrections">[] = [];
  for (const date of dates) {
    punches.push(...await ctx.db.query("punches").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", date)).collect());
    corrections.push(...await ctx.db.query("corrections").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", date)).collect());
  }
  return { punches, corrections, effective: effectivePunches(punches, corrections) };
}

const exceptionFields = (e: ComputedException) => ({
  severity: e.severity, evidenceKey: e.evidenceKey, facts: e.facts, suggestion: e.suggestion,
  firstSeenAt: e.firstSeenAt, lastSeenAt: e.lastSeenAt, kioskId: e.kioskId,
});

/** Insert/update/clear stored exception rows against a fresh computed set (R-EXC-03/04). */
export async function reconcileExceptions(
  ctx: MutationCtx, existing: Doc<"exceptions">[], computed: ComputedException[],
  base: { factoryDate: string; workerId: Id<"workers"> | null }, now: number,
) {
  const byKey = new Map(computed.map((e) => [e.key, e]));
  for (const row of existing) {
    const c = byKey.get(row.key) ?? null;
    byKey.delete(row.key);
    const status = reconcileStatus(row, c, now) ?? {};
    const fields = c ? exceptionFields(c) : {};
    const changed = Object.keys(status).length > 0 ||
      (c && canonicalJson(fields) !== canonicalJson(exceptionFields({ ...row, key: row.key } as ComputedException)));
    if (changed) await ctx.db.patch(row._id, { ...fields, ...status, updatedAt: now });
  }
  for (const e of byKey.values()) {
    await ctx.db.insert("exceptions", {
      key: e.key, factoryDate: base.factoryDate, type: e.type, status: "open", statusBeforeClear: null,
      workerId: base.workerId, ...exceptionFields(e), openedAt: now, clearedAt: null, review: null, updatedAt: now,
    });
  }
}

/**
 * Recompute and store one worker on the given factory dates (each uses its own D-1..D+1 window).
 * Call in the same mutation as any write that changes the worker's effective punches.
 */
export async function recomputeWorker(
  ctx: MutationCtx, workerId: Id<"workers">, dates: string[], now = Date.now(),
  opts: { resolvePast?: boolean; schedules?: ScheduleDef[] } = {},
) {
  const worker = await ctx.db.get(workerId);
  if (!worker || dates.length === 0) return;
  const { timezone } = await getSettings(ctx);
  // A caller that already read the active schedules in this transaction may pass them to stay within read limits.
  const schedules = opts.schedules ?? await activeSchedules(ctx);
  const sorted = [...new Set(dates)].sort();
  // Only each date's own window (D-1..D+1), not every date between the first and last: a forward recompute
  // to a far-future row would otherwise read every day in between and can exceed the transaction read limit.
  const evidenceDates = [...new Set(sorted.flatMap((d) => [addDays(d, -1), d, addDays(d, 1)]))];
  const { effective } = await workerEvidence(ctx, workerId, evidenceDates);
  const today = factoryDateOf(now, timezone);
  for (const date of sorted) {
    const window = effective.filter((p: EffectivePunch) => p.factoryDate >= addDays(date, -1) && p.factoryDate <= addDays(date, 1));
    const existing = await ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", date)).unique();
    // R-SCHED-04: a past date keeps the schedule candidates it was computed with; a past date without a row was
    // unscheduled if the worker was an active full member then. A new starter (R-ROSTER-01) or inactive worker has no
    // row on a scheduled day, so once that day has a punch it resolves against current schedules, as does the v1
    // importer (`resolvePast`). Without a punch the day stays unscheduled, so a schedule added later never rewrites it.
    const dayPunched = window.some((p: EffectivePunch) => p.factoryDate === date);
    const frozen = date >= today ? undefined : existing ? existing.scheduleCandidates
      : opts.resolvePast || (dayPunched && (!worker.active || factoryDateOf(worker.joinedAt, timezone) >= date)) ? undefined : [];
    const result = computeWorkerDay({
      worker: { id: workerId, department: worker.department, active: worker.active, joinedAt: worker.joinedAt, deactivatedAt: worker.deactivatedAt },
      date, timezone, now, punches: window, schedules,
      frozenCandidates: frozen?.map(({ id, ...s }) => ({ _id: id, ...s, active: true })),
    });
    const store = shouldStoreShift(result) && (date <= today || result.shift.punchCount > 0);
    if (store) {
      const scheduleCandidates = result.scheduleCandidates.map(({ _id, name, days, start, end, department }) => ({ id: _id, name, days, start, end, department }));
      const row = { workerId, factoryDate: date, ...result.shift, scheduleCandidates };
      // An unchanged row is not rewritten (no computedAt-only writes): every write re-runs the dashboard's queries.
      // Freshness after a cron pass comes from recomputeMarks instead (R-CLOSE-04).
      if (!existing) await ctx.db.insert("shifts", { ...row, computedAt: now });
      else if (!sameShift(existing, row)) await ctx.db.patch(existing._id, { ...row, computedAt: now });
    } else if (existing) {
      await ctx.db.delete(existing._id);
    }
    const stored = (await ctx.db.query("exceptions").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", date)).collect())
      .filter((e) => e.type !== "recognition_review");
    await reconcileExceptions(ctx, stored, result.exceptions, { factoryDate: date, workerId }, now);
  }
}

/** The stored row equals the fresh result apart from bookkeeping (`_id`, `_creationTime`, `computedAt`). */
export function sameShift(existing: Doc<"shifts">, row: Omit<Doc<"shifts">, "_id" | "_creationTime" | "computedAt">): boolean {
  const stored: Record<string, unknown> = { ...existing };
  for (const k of ["_id", "_creationTime", "computedAt"]) delete stored[k];
  return canonicalJson(stored) === canonicalJson(row);
}

/**
 * The dates before today that an active/inactive change must recompute: yesterday when the engine cron covers the
 * worker's row there under the new state (every row of an active worker, an open row of an inactive one; see `tick`).
 * That is exactly what the next cron pass would recompute, but a pass already under way chose its workers by the old
 * state and its recomputeMarks entry would vouch for a row it never evaluated (R-EXC-02, R-CLOSE-04).
 */
export async function activeChangePastDates(ctx: QueryCtx, worker: Doc<"workers">, today: string): Promise<string[]> {
  const yesterday = addDays(today, -1);
  if (worker.active) return [yesterday];
  const row = await ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", worker._id).eq("factoryDate", yesterday)).unique();
  return row && row.openInAt !== null ? [yesterday] : [];
}

/** Effective-punch write for (W, D): recompute D-1..D+1 (CONTRACT 4). */
export const recomputeAround = (ctx: MutationCtx, workerId: Id<"workers">, date: string, now?: number) =>
  recomputeWorker(ctx, workerId, [addDays(date, -1), date, addDays(date, 1)], now);

/**
 * Recompute every active worker on `dates`, 50 per transaction, continuing via the scheduler. With `forward`
 * (R-SCHED-04), each worker's own rows after today also go to its paged `recomputeWorkerLater` chain, so a transaction
 * stays bounded however many future dates the workers have. A tracked chain (`jobId`, see jobs.ts) is what closeout
 * completion waits for (R-CLOSE-04); each worker's later-dates chain is tracked on its own.
 * `markFrom` (the engine cron): when the last page is done, record that every active worker's row on `dates` was
 * evaluated at or after that instant (recomputeMarks).
 * `token` is accepted from steps scheduled before chains were tracked, and ignored.
 */
export const recomputeBatch = internalMutation({
  args: {
    dates: v.array(v.string()), cursor: v.union(v.string(), v.null()), token: v.optional(v.string()), forward: v.optional(v.boolean()),
    jobId: v.optional(v.id("recomputeJobs")), markFrom: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, { dates, cursor, forward, jobId, markFrom }) => {
    const page = await ctx.db.query("workers").withIndex("by_active", (q) => q.eq("active", true))
      .paginate({ cursor, numItems: C.engine.recomputeBatchWorkers });
    const now = Date.now();
    // Later dates are those after the edit's own dates, not after this page's today: a page that runs after factory
    // midnight must still hand the newly current date to the worker's chain.
    const after = dates.reduce((a, b) => (a > b ? a : b));
    for (const w of page.page) {
      await recomputeWorker(ctx, w._id, dates, now);
      if (forward && await ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", w._id).gt("factoryDate", after)).first()) {
        await startWorkerLater(ctx, w._id, after);
      }
    }
    if (!page.isDone) {
      if (markFrom !== undefined) await ctx.scheduler.runAfter(0, internal.engine.recomputeBatch, { dates, cursor: page.continueCursor, markFrom });
      else await continueJob(ctx, jobId, { kind: "batch", dates, cursor: page.continueCursor, forward: forward ?? false });
      return null;
    }
    if (markFrom !== undefined) for (const date of dates) await markEvaluated(ctx, date, markFrom);
    await finishJob(ctx, jobId);
    return null;
  },
});

/** recomputeMarks: the cron evaluated every row of `date` at or after `at` (kept monotonic). */
async function markEvaluated(ctx: MutationCtx, date: string, at: number) {
  const mark = await ctx.db.query("recomputeMarks").withIndex("by_date", (q) => q.eq("factoryDate", date)).unique();
  if (!mark) await ctx.db.insert("recomputeMarks", { factoryDate: date, evaluatedAt: at });
  else if (mark.evaluatedAt < at) await ctx.db.patch(mark._id, { evaluatedAt: at });
}

/** When the engine cron last evaluated every row of `date` (0 = never). */
export async function evaluatedAt(ctx: QueryCtx, date: string): Promise<number> {
  return (await ctx.db.query("recomputeMarks").withIndex("by_date", (q) => q.eq("factoryDate", date)).unique())?.evaluatedAt ?? 0;
}

const LATER_PAGE = 25;

/**
 * Forward recompute (R-SCHED-04) of one worker's dates after `after` that already have rows, LATER_PAGE dates per
 * transaction, continuing via the scheduler. Each date reads only its own D-1..D+1, so a page stays bounded however
 * far ahead the dates are (v1 accepted future-dated punches). Used by the v1 importer after a department change.
 */
export const recomputeWorkerLater = internalMutation({
  args: { workerId: v.id("workers"), after: v.string(), jobId: v.optional(v.id("recomputeJobs")) },
  returns: v.null(),
  handler: async (ctx, { workerId, after, jobId }) => {
    const page = await ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).gt("factoryDate", after)).take(LATER_PAGE);
    const now = Date.now();
    for (const s of page) await recomputeWorker(ctx, workerId, [s.factoryDate], now);
    if (page.length === LATER_PAGE) await continueJob(ctx, jobId, { kind: "worker", workerId, after: page[page.length - 1].factoryDate });
    else await finishJob(ctx, jobId);
    return null;
  },
});

/**
 * Start a worker's tracked forward chain in the caller's transaction, so closeout completion waits until it is done
 * (R-CLOSE-04): across factory midnight a pending future date becomes today before its job runs.
 */
export async function startWorkerLater(ctx: MutationCtx, workerId: Id<"workers">, after: string) {
  await startJob(ctx, { kind: "worker", workerId, after });
}

/**
 * Cron (every engine.recomputeCronMinutes): today and yesterday for every active worker (R-EXC-02), plus inactive
 * workers still clocked in on those dates, so they get missing_clock_out after the scheduled end (S9).
 */
export const tick = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const { timezone } = await getSettings(ctx);
    const now = Date.now();
    const today = factoryDateOf(now, timezone);
    const dates = [addDays(today, -1), today];
    // markFrom = now: the batch pages run later, and this transaction recomputes the inactive open rows below at `now`.
    await ctx.scheduler.runAfter(0, internal.engine.recomputeBatch, { dates, cursor: null, markFrom: now });
    const open = new Set<Id<"workers">>();
    for (const date of dates) {
      for (const s of await ctx.db.query("shifts").withIndex("by_date", (q) => q.eq("factoryDate", date)).collect()) {
        if (s.openInAt !== null) open.add(s.workerId);
      }
    }
    for (const workerId of open) if ((await ctx.db.get(workerId))?.active === false) await recomputeWorker(ctx, workerId, dates, now);
    return null;
  },
});

/** Schedule a forward recompute after schedule edits (R-SCHED-04). Closeout completion waits for it (R-CLOSE-04). */
export async function scheduleForwardRecompute(ctx: MutationCtx) {
  const today = factoryDateOf(Date.now(), (await getSettings(ctx)).timezone);
  await startJob(ctx, { kind: "batch", dates: [today], cursor: null, forward: true });
}
