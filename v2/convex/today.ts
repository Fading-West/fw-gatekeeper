// Today view (CONTRACT 5.2, R-ATT-*). Reads stored rows only; "now" comes from the rows' computedAt. Owner: builder A.
import { v } from "convex/values";
import type { AttentionItem, TodayView, TodayWorkerRow } from "../domain/api";
import { C } from "../domain/constants";
import { addDays, wallTimeToInstant } from "../domain/time";
import { departmentCoverage, todayRank } from "../domain/today";
import type { ExceptionType, Severity } from "../domain/types";
import type { Doc, Id } from "./_generated/dataModel";
import { query, type QueryCtx } from "./_generated/server";
import { evaluatedAt } from "./engine";
import { recomputeStatus } from "./jobs";
import { ALL, getSettings, purgePending as needsPurgeAck, requireDate, requireMember, rosterCounter, rosterEvidence } from "./lib";

const EXCEPTION_TEXT: Record<ExceptionType, string> = {
  missing_arrival: "Not arrived",
  late_arrival: "Late",
  missing_clock_out: "Still clocked in after shift end",
  scan_sequence: "Punches out of order",
  ambiguous_schedule: "More than one schedule fits",
  unassigned_schedule: "Came in without a schedule",
  unsupported_schedule: "Schedule needs fixing",
  inactive_worker_scan: "Deactivated worker scanned in",
  clock_suspect: "Kiosk time looks wrong",
  recognition_review: "Face match to check",
};
const SEV: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

export async function buildToday(ctx: QueryCtx, date: string): Promise<TodayView> {
  const { timezone } = await getSettings(ctx);
  const rows = await ctx.db.query("shifts").withIndex("by_date", (q) => q.eq("factoryDate", date)).collect();
  const yesterday = (await ctx.db.query("shifts").withIndex("by_date", (q) => q.eq("factoryDate", addDays(date, -1))).collect())
    .filter((s) => s.presence === "in");
  const workers = new Map((await ctx.db.query("workers").withIndex("by_active", (q) => q.eq("active", true)).collect()).map((w) => [w._id, w]));
  const open = await ctx.db.query("exceptions").withIndex("by_date_status", (q) => q.eq("factoryDate", date).eq("status", "open")).collect();
  const kiosks = await ctx.db.query("kiosks").withIndex("by_active", (q) => q.eq("active", true)).collect();
  const schedules = new Map<Id<"schedules">, Doc<"schedules"> | null>();
  const scheduleOf = async (id: Id<"schedules"> | null) => {
    if (!id) return null;
    if (!schedules.has(id)) schedules.set(id, await ctx.db.get(id));
    return schedules.get(id)!;
  };
  const openByWorker = new Map<string, number>();
  for (const e of open) if (e.workerId) openByWorker.set(e.workerId, (openByWorker.get(e.workerId) ?? 0) + 1);

  const seen = new Set<string>();
  const list: Array<TodayWorkerRow & { scheduleId: Id<"schedules"> | null }> = [];
  for (const s of [...rows, ...yesterday]) {
    const w = workers.get(s.workerId);
    if (!w || seen.has(s.workerId)) continue;
    seen.add(s.workerId);
    const own = s.factoryDate === date;
    const sch = own && s.assignment === "unique" ? await scheduleOf(s.scheduleId) : null;
    list.push({
      workerId: w._id, name: w.name, department: w.department, scheduleId: sch?._id ?? null,
      scheduleName: sch?.name ?? null, scheduledStart: sch?.start ?? null, scheduledEnd: sch?.end ?? null,
      arrival: own ? s.arrival : "unscheduled", minutesLate: own ? s.minutesLate : null, presence: s.presence,
      firstInAt: own ? s.firstInAt : null,
      lastPunchAt: s.presence === "in" ? s.openInAt ?? s.firstInAt : s.presence === "out" ? s.lastOutAt ?? s.firstInAt : null,
      lastPunchType: s.presence === "in" ? "in" : s.presence === "out" ? "out" : null,
      openExceptions: openByWorker.get(w._id) ?? 0,
      enrolled: w.template !== null && w.template.modelVersion === C.face.modelVersion,
    });
  }
  list.sort((a, b) => todayRank(a.arrival, a.presence) - todayRank(b.arrival, b.presence) || a.name.localeCompare(b.name));

  // The cron leaves unchanged rows as they are; its last full pass over the date counts as their evaluation too.
  const computedAt = rows.length ? Math.max(rows.reduce((m, s) => Math.max(m, s.computedAt), 0), await evaluatedAt(ctx, date)) : 0;
  const departments = departmentCoverage(
    list.filter((r) => r.scheduleId && r.scheduledStart && r.scheduledEnd).map((r) => ({
      department: r.department, scheduleId: r.scheduleId!, scheduleName: r.scheduleName!, start: r.scheduledStart!, end: r.scheduledEnd!,
      arrival: r.arrival, presence: r.presence,
    })),
    (end) => computedAt > wallTimeToInstant(date, end, timezone),
  );

  const attention: AttentionItem[] = [];
  const groups = new Map<string, Doc<"exceptions">[]>();
  for (const e of open) groups.set(`${e.type}|${e.severity}`, [...(groups.get(`${e.type}|${e.severity}`) ?? []), e]);
  for (const [, es] of groups) {
    const e = es[0];
    attention.push({
      kind: "exception", severity: e.severity, label: `${EXCEPTION_TEXT[e.type]}${es.length > 1 ? ` (${es.length})` : ""}`,
      href: `/review?date=${date}${es.length === 1 ? `&exception=${e._id}` : `&type=${e.type}`}`, count: es.length,
    });
  }
  for (const k of kiosks) {
    if (!k.warnings.length) continue;
    const critical = k.warnings.some((w) => w === "offline" || w === "never" || w === "device_fault");
    const what = k.warnings.includes("never") ? "has never connected" : k.warnings.includes("offline") ? "is offline"
      : k.warnings.includes("device_fault") ? "cannot scan faces" : k.warnings.includes("stale") ? "has not checked in recently"
      : k.warnings.includes("clock_skew") ? "has the wrong time" : "has punches waiting to upload";
    attention.push({ kind: "kiosk", severity: critical ? "critical" : "warning", label: `${k.name} ${what}`, href: "/kiosks", count: 1 });
  }
  const recompute = await recomputeStatus(ctx);
  if (recompute.stopped) {
    attention.push({ kind: "system", severity: "critical", label: "Attendance stopped updating after a schedule change", href: "/settings", count: 1 });
  }
  const { value, lastPurgeSequence } = await rosterCounter(ctx);
  const purgePending = kiosks.filter((k) => needsPurgeAck(k, value, lastPurgeSequence)).length;
  if (purgePending) attention.push({ kind: "purge", severity: "warning", label: `Face data removal not yet confirmed by ${purgePending} kiosk${purgePending > 1 ? "s" : ""}`, href: "/kiosks", count: purgePending });
  const prev = addDays(date, -1);
  const prevCloseout = await ctx.db.query("closeouts").withIndex("by_date", (q) => q.eq("factoryDate", prev)).unique();
  if (prevCloseout?.status !== "completed" && (await ctx.db.query("shifts").withIndex("by_date", (q) => q.eq("factoryDate", prev)).first())) {
    attention.push({ kind: "closeout", severity: "warning", label: "Yesterday is not signed off", href: `/review?date=${prev}`, count: 1 });
  }
  const notEnrolled = [...workers.values()].filter((w) => !w.template || w.template.modelVersion !== C.face.modelVersion).length;
  if (notEnrolled) attention.push({ kind: "enrollment", severity: "info", label: `${notEnrolled} worker${notEnrolled > 1 ? "s" : ""} need face enrollment`, href: "/people", count: notEnrolled });
  // A stopped recompute comes first: it can make every other item out of date, and only 8 items are shown.
  attention.sort((a, b) => Number(b.kind === "system") - Number(a.kind === "system") || SEV[a.severity] - SEV[b.severity]);

  const expected = list.filter((r) => ["on_time", "late", "missing", "not_yet_due"].includes(r.arrival));
  return {
    date, timezone,
    counts: {
      expected: expected.length,
      present: list.filter((r) => r.presence === "in").length,
      late: list.filter((r) => r.arrival === "late").length,
      missing: list.filter((r) => r.arrival === "missing").length,
      notYetDue: list.filter((r) => r.arrival === "not_yet_due").length,
      clockedOut: list.filter((r) => r.presence === "out").length,
      attended: list.filter((r) => r.firstInAt !== null).length,
      unscheduledIn: list.filter((r) => r.presence === "in" && r.arrival === "unscheduled").length,
    },
    workers: list.map(({ scheduleId: _s, ...r }) => r),
    departments,
    attention: attention.slice(0, 8),
    kiosks: kiosks.map((k) => ({
      ...rosterEvidence(k, value), kioskId: k._id, name: k.name, status: k.status, warnings: k.warnings, lastSeenAt: k.lastSeenAt,
      rejectedPunches: k.health?.rejectedPunches ?? [],
    })),
    computedAt,
  };
}

export const get = query({
  args: { date: v.string() },
  handler: async (ctx, { date }): Promise<TodayView> => {
    await requireMember(ctx, ALL);
    return buildToday(ctx, requireDate(date));
  },
});
