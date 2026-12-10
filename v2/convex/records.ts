// Punch log and hours export rows (CONTRACT 5.5, R-HOURS-04). Owner: builder A.
import { v } from "convex/values";
import type { HoursRow, PunchRow } from "../domain/api";
import { daySpan } from "../domain/time";
import type { Doc, Id } from "./_generated/dataModel";
import { query } from "./_generated/server";
import { ALL, fail, requireDate, requireMember } from "./lib";

export const punches = query({
  args: { date: v.string(), workerId: v.optional(v.id("workers")) },
  handler: async (ctx, { date, workerId }): Promise<PunchRow[]> => {
    const showActor = (await requireMember(ctx, ALL)).role !== "viewer"; // same redaction as corrections.ts
    requireDate(date);
    const raw = workerId
      ? await ctx.db.query("punches").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).eq("factoryDate", date)).collect()
      : await ctx.db.query("punches").withIndex("by_date", (q) => q.eq("factoryDate", date)).collect();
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

export const hours = query({
  args: { from: v.string(), to: v.string() },
  handler: async (ctx, { from, to }): Promise<HoursRow[]> => {
    await requireMember(ctx, ALL);
    requireDate(from, "from");
    requireDate(to, "to");
    if (to < from || daySpan(from, to) > 31) fail("INVALID_ARGUMENT", "Choose a range of up to 31 days.");
    const shifts = await ctx.db.query("shifts").withIndex("by_date", (q) => q.gte("factoryDate", from).lte("factoryDate", to)).collect();
    const workers = new Map<string, Doc<"workers"> | null>();
    const rows: HoursRow[] = [];
    for (const s of shifts) {
      if (s.punchCount === 0) continue;
      if (!workers.has(s.workerId)) workers.set(s.workerId, await ctx.db.get(s.workerId));
      const w = workers.get(s.workerId);
      rows.push({
        factoryDate: s.factoryDate, workerId: s.workerId, employeeId: w?.employeeId ?? null, name: w?.name ?? "", department: w?.department ?? "",
        firstInAt: s.firstInAt, lastOutAt: s.lastOutAt, hoursMs: s.hoursMs, withheld: s.withheld, overnightFrom: s.overnightFrom,
      });
    }
    return rows.sort((a, b) => a.factoryDate.localeCompare(b.factoryDate) || a.name.localeCompare(b.name));
  },
});
