// Shift templates (R-SCHED-*). Owner: builder A.
import { v } from "convex/values";
import type { ScheduleRow } from "../domain/api";
import { isSupportedSchedule, resolveSchedule } from "../domain/engine";
import { addDays } from "../domain/time";
import type { Id } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { scheduleForwardRecompute } from "./engine";
import { A, ALL, audit, fail, memberActor, requireMember, requireText } from "./lib";

const SUNDAY = "2026-01-04";

function checkSchedule(s: { days: number[]; start: string; end: string }) {
  if (!isSupportedSchedule(s)) fail("INVALID_ARGUMENT", "Use HH:MM times with the end after the start on the same day. Overnight schedules are not supported.");
  const days = [...new Set(s.days)].sort();
  if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) fail("INVALID_ARGUMENT", "Choose at least one day of the week.");
  return days;
}

const dept = (d: string | null | undefined) => (d ?? "").trim() || null;

export const list = query({
  args: {},
  handler: async (ctx): Promise<ScheduleRow[]> => {
    await requireMember(ctx, ALL);
    const all = await ctx.db.query("schedules").withIndex("by_active", (q) => q.eq("active", true)).collect();
    const defs = all;
    const workers = await ctx.db.query("workers").withIndex("by_active", (q) => q.eq("active", true)).collect();
    // Workers this schedule is the one resolved schedule for, on any of its days (2026-01-04 is a Sunday).
    const counts = new Map<Id<"schedules">, number>();
    for (const s of defs) {
      counts.set(s._id, workers.filter((w) => s.days.some((d) => resolveSchedule(w.department, defs, addDays(SUNDAY, d)).schedule?._id === s._id)).length);
    }
    return defs
      .map((s) => ({ scheduleId: s._id, name: s.name, days: s.days, start: s.start, end: s.end, department: s.department, supported: s.supported, assignedWorkers: counts.get(s._id) ?? 0 }))
      .sort((a, b) => a.start.localeCompare(b.start) || a.name.localeCompare(b.name));
  },
});

export const create = mutation({
  args: { name: v.string(), days: v.array(v.number()), start: v.string(), end: v.string(), department: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, a): Promise<{ scheduleId: Id<"schedules"> }> => {
    const actor = await requireMember(ctx, A);
    const row = { name: requireText(a.name, "Name"), days: checkSchedule(a), start: a.start, end: a.end, department: dept(a.department), active: true, supported: true, legacyId: null };
    const scheduleId = await ctx.db.insert("schedules", row);
    await audit(ctx, { actor: memberActor(actor), action: "schedules.create", targetTable: "schedules", targetId: scheduleId, details: row });
    await scheduleForwardRecompute(ctx);
    return { scheduleId };
  },
});

export const update = mutation({
  args: {
    scheduleId: v.id("schedules"), name: v.optional(v.string()), days: v.optional(v.array(v.number())),
    start: v.optional(v.string()), end: v.optional(v.string()), department: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, a): Promise<null> => {
    const actor = await requireMember(ctx, A);
    const s = await ctx.db.get(a.scheduleId);
    if (!s || !s.active) fail("NOT_FOUND", "Schedule not found.");
    const merged = { days: a.days ?? s.days, start: a.start ?? s.start, end: a.end ?? s.end };
    const next = {
      name: a.name === undefined ? s.name : requireText(a.name, "Name"), days: checkSchedule(merged), start: merged.start, end: merged.end,
      department: a.department === undefined ? s.department : dept(a.department), supported: true,
    };
    await ctx.db.patch(s._id, next);
    await audit(ctx, { actor: memberActor(actor), action: "schedules.update", targetTable: "schedules", targetId: s._id, details: { before: s, after: next } });
    await scheduleForwardRecompute(ctx);
    return null;
  },
});

export const remove = mutation({
  args: { scheduleId: v.id("schedules") },
  handler: async (ctx, { scheduleId }): Promise<null> => {
    const actor = await requireMember(ctx, A);
    const s = await ctx.db.get(scheduleId);
    if (!s) fail("NOT_FOUND", "Schedule not found.");
    if (!s.active) return null;
    await ctx.db.patch(s._id, { active: false });
    await audit(ctx, { actor: memberActor(actor), action: "schedules.remove", targetTable: "schedules", targetId: s._id });
    await scheduleForwardRecompute(ctx);
    return null;
  },
});

