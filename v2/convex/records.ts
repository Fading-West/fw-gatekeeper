// Punch log and hours export rows (CONTRACT 5.5, R-HOURS-04). Owner: builder A.
import { v } from "convex/values";
import type { HoursPage, HoursRow, PunchRow } from "../domain/api";
import { C } from "../domain/constants";
import { compareHoursRows } from "../domain/csv";
import { sha256HexSync } from "../domain/digest";
import { effectivePunches } from "../domain/engine";
import { crossKioskPairs } from "../domain/reviewWarnings";
import { addDays, daySpan, isFactoryDate } from "../domain/time";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { ALL, AS, fail, requireDate, requireMember } from "./lib";

export const punches = query({
  args: { date: v.string(), workerId: v.optional(v.id("workers")) },
  handler: async (ctx, { date, workerId }): Promise<PunchRow[]> => {
    const showActor = (await requireMember(ctx, ALL)).role !== "viewer"; // same redaction as corrections.ts
    requireDate(date);
    const raw = workerId
      ? await ctx.db.query("punches").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", date)).collect()
      // Bounded: a day's log shows its newest records.maxDayRows scans.
      : await ctx.db.query("punches").withIndex("by_date", (q) => q.eq("factoryDate", date)).order("desc").take(C.records.maxDayRows);
    const corrections = workerId
      ? await ctx.db.query("corrections").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", date)).collect()
      : await ctx.db.query("corrections").withIndex("by_date", (q) => q.eq("factoryDate", date)).collect();
    const voided = new Set(corrections.filter((c) => c.action === "void" && c.reversal === null).map((c) => c.punchId));
    const cache = new Map<string, Doc<"workers"> | Doc<"kiosks"> | Doc<"members"> | null>();
    const load = async <T,>(id: Id<"workers"> | Id<"kiosks"> | Id<"members"> | null): Promise<T | null> => {
      if (!id) return null;
      if (!cache.has(id)) cache.set(id, await ctx.db.get(id));
      return cache.get(id) as T | null;
    };
    const rows: PunchRow[] = [];
    for (const p of raw) {
      const w = await load<Doc<"workers">>(p.workerId);
      rows.push({
        ref: `p:${p._id}`, punchId: p._id, correctionId: null, workerId: p.workerId, workerName: w?.name ?? "", employeeId: w?.employeeId ?? null,
        department: w?.department ?? "", type: p.type, occurredAt: p.occurredAt, factoryDate: p.factoryDate, source: p.source,
        kioskName: (await load<Doc<"kiosks">>(p.kioskId))?.name ?? null, supervisorName: showActor ? (await load<Doc<"members">>(p.supervisorId))?.name ?? null : null,
        score: p.score, liveness: p.liveness, voided: voided.has(p._id), clockSuspect: p.clockTrust === "suspect",
      });
    }
    for (const c of corrections) {
      if (c.action === "void" || c.occurredAt === null) continue;
      const w = await load<Doc<"workers">>(c.workerId);
      rows.push({
        ref: `c:${c._id}`, punchId: null, correctionId: c._id, workerId: c.workerId, workerName: w?.name ?? "", employeeId: w?.employeeId ?? null,
        department: w?.department ?? "", type: c.action === "add_in" ? "in" : "out", occurredAt: c.occurredAt, factoryDate: c.factoryDate,
        source: "correction", kioskName: null, supervisorName: showActor ? (await load<Doc<"members">>(c.actorId))?.name ?? null : null,
        score: null, liveness: null, voided: c.reversal !== null, clockSuspect: false,
      });
    }
    return rows.sort((a, b) => b.occurredAt - a.occurredAt || (a.ref < b.ref ? 1 : -1));
  },
});

/** Cursor of the hours export: the date to continue on and, within it, an index cursor (null = from its start). */
function parseCursor(cursor: string | null | undefined, from: string, to: string): { date: string; inner: string | null } {
  if (cursor === null || cursor === undefined) return { date: from, inner: null };
  try {
    const c = JSON.parse(cursor) as { d?: unknown; c?: unknown };
    if (typeof c.d === "string" && isFactoryDate(c.d) && c.d >= from && c.d <= to && (c.c === null || typeof c.c === "string")) return { date: c.d, inner: c.c };
  } catch {
    // fall through
  }
  return fail("INVALID_ARGUMENT", "The export changed; start it again.");
}

/**
 * Still clocked in, not overdue (R-HOURS-05): the only withheld reason is the open clock-in, the worker is still in
 * (under shift.maxShiftHours, as of the row's last evaluation), and no "still clocked in" exception was raised for it.
 */
async function inProgress(ctx: QueryCtx, s: Doc<"shifts">): Promise<boolean> {
  if (s.openInAt === null || s.presence !== "in" || s.withheld.length !== 1 || s.withheld[0] !== "unclosed_in") return false;
  const own = await ctx.db.query("exceptions").withIndex("by_worker_date", (q) => q.eq("workerId", s.workerId).eq("factoryDate", s.factoryDate)).collect();
  return !own.some((e) => e.type === "missing_clock_out" && e.status !== "cleared");
}

/**
 * Hours export (R-HOURS-04), one page at a time: only rows with a punch (index by_date_punches), at most
 * records.hoursPageRows rows per page (and at most as many reads again probing the next date), so a read stays bounded at any headcount. The client
 * follows `cursor` until it is null. Rows are sorted by date, then name, within a page.
 */
export const hours = query({
  args: { from: v.string(), to: v.string(), cursor: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, { from, to, cursor }): Promise<HoursPage> => {
    await requireMember(ctx, ALL);
    requireDate(from, "from");
    requireDate(to, "to");
    if (to < from || daySpan(from, to) > 31) fail("INVALID_ARGUMENT", "Choose a range of up to 31 days.");
    const start = parseCursor(cursor, from, to);
    const limit = C.records.hoursPageRows;
    const punched = (date: string) => ctx.db.query("shifts").withIndex("by_date_punches", (q) => q.eq("factoryDate", date).gt("punchCount", 0));
    // One paginated read continues the cursor's date (Convex allows one per query); later dates are read whole while
    // they fit in the page, and the first that does not becomes the next cursor.
    const first = await punched(start.date).paginate({ cursor: start.inner, numItems: limit });
    const shifts = [...first.page];
    let next: string | null = first.isDone ? null : JSON.stringify({ d: start.date, c: first.continueCursor });
    if (first.isDone) {
      for (let d = addDays(start.date, 1); d <= to; d = addDays(d, 1)) {
        const room = limit - shifts.length;
        const day = room > 0 ? await punched(d).take(room + 1) : [];
        if (room <= 0 || day.length > room) {
          next = JSON.stringify({ d, c: null });
          break;
        }
        shifts.push(...day);
      }
    }
    const workers = new Map<string, Doc<"workers"> | null>();
    const rows: HoursRow[] = [];
    for (const s of shifts) {
      if (!workers.has(s.workerId)) workers.set(s.workerId, await ctx.db.get(s.workerId));
      const w = workers.get(s.workerId);
      rows.push({
        factoryDate: s.factoryDate, workerId: s.workerId, employeeId: w?.employeeId ?? null, name: w?.name ?? "", department: w?.department ?? "",
        firstInAt: s.firstInAt, lastOutAt: s.lastOutAt, hoursMs: s.hoursMs, withheld: s.withheld, overnightFrom: s.overnightFrom,
        inProgress: await inProgress(ctx, s),
      });
    }
    return { rows: rows.sort(compareHoursRows), cursor: next };
  },
});

// Separate read projection. A disabled prototype does not read attendance tables.
// The limits bound this pilot query; never report a partial scan as an all-clear.
const MAX_ROWS = 2_000;
const PAGE = 20;
export const reviewWarnings = query({
  args: { date: v.string(), offset: v.optional(v.number()) },
  handler: async (ctx, { date, offset = 0 }) => {
    await requireMember(ctx, AS);
    if (process.env.FWG_REVIEW_WARNINGS !== "1") return { status: "disabled" } as const;
    requireDate(date);
    if (!Number.isSafeInteger(offset) || offset < 0) fail("INVALID_ARGUMENT", "Invalid page.");
    const from = addDays(date, -1);
    const raw = await ctx.db.query("punches").withIndex("by_date", q =>
      q.gte("factoryDate", from).lte("factoryDate", date)).take(MAX_ROWS + 1);
    if (raw.length > MAX_ROWS) return { status: "limit" } as const;
    const edits = await ctx.db.query("corrections").withIndex("by_date", q =>
      q.gte("factoryDate", from).lte("factoryDate", date)).take(MAX_ROWS + 1 - raw.length);
    if (raw.length + edits.length > MAX_ROWS) return { status: "limit" } as const;

    const pairs = crossKioskPairs(effectivePunches(raw, edits), date);
    // Bind all pages to the same ordered result, even when a replacement
    // leaves the total unchanged. Resolve display names only for this page.
    const revision = sha256HexSync(JSON.stringify([date, pairs.map(({ first, second, reason }) =>
      [first.ref, second.ref, reason])]));
    const byRef = new Map<string, Doc<"punches">>(raw.map(p => [`p:${p._id}`, p]));
    const page = Math.min(offset, Math.max(0, Math.ceil(pairs.length / PAGE) - 1) * PAGE);
    const describe = async (ref: string) => {
      const p = byRef.get(ref)!;
      return {
        ref, date: p.factoryDate, type: p.type, at: p.occurredAt, received: p.receivedAt,
        name: (await ctx.db.get(p.kioskId!))?.name ?? "Unknown kiosk",
      };
    };
    const rows = await Promise.all(pairs.slice(page, page + PAGE).map(async ({ first, second, reason }) => ({
      workerId: second.workerId, workerName: (await ctx.db.get(second.workerId))?.name ?? "Unknown worker",
      ref: second.ref, reason, first: await describe(first.ref), second: await describe(second.ref),
    })));
    return { status: "ready" as const, revision, total: pairs.length, offset: page, size: PAGE, rows };
  },
});
