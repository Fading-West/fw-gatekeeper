// Today-view helpers (R-ATT-04/05, CONTRACT 5.2). Pure. Owner: builder A.
import type { DepartmentCoverage, DepartmentRow } from "./api";
import type { ArrivalStatus, Presence, WallTime } from "./types";

export interface CoverageInput {
  department: string;
  scheduleId: string;
  scheduleName: string;
  start: WallTime;
  end: WallTime;
  arrival: ArrivalStatus;
  presence: Presence;
}

/** R-ATT-05 (v1 shiftBriefing.ts:632-645). `shiftEnded(end)` says whether the scheduled end has passed. */
export function departmentCoverage(rows: CoverageInput[], shiftEnded: (end: WallTime) => boolean): DepartmentRow[] {
  const groups = new Map<string, DepartmentRow>();
  for (const r of rows) {
    if (!["on_time", "late", "missing", "not_yet_due"].includes(r.arrival)) continue;
    const key = `${r.department.trim().toLowerCase()}\u0000${r.scheduleId}`;
    let g = groups.get(key);
    if (!g) {
      g = { department: r.department.trim(), scheduleName: r.scheduleName, scheduledStart: r.start, scheduledEnd: r.end,
        expected: 0, present: 0, late: 0, missing: 0, notYetDue: 0, status: "covered" };
      groups.set(key, g);
    }
    g.expected++;
    if (r.presence === "in" && (r.arrival === "on_time" || r.arrival === "late")) g.present++;
    if (r.arrival === "late") g.late++;
    if (r.arrival === "missing") g.missing++;
    if (r.arrival === "not_yet_due") g.notYetDue++;
  }
  const out = [...groups.values()].map((g) => {
    const due = g.expected - g.notYetDue;
    let status: DepartmentCoverage = g.missing > 0 || g.late > 0 ? "short" : "covered";
    if (g.present === 0 && due > 0 && (g.missing > 0 || !shiftEnded(g.scheduledEnd))) status = "critical";
    if (g.expected > 0 && due === 0) status = "not_yet_due";
    return { ...g, status };
  });
  // Workers without a department form one "No department" group, listed last.
  return out.sort((a, b) => Number(!a.department) - Number(!b.department) || b.missing + b.late - (a.missing + a.late) || a.department.localeCompare(b.department));
}

/** Today worker order: missing, late, in, not yet due, out, then everyone else. */
export function todayRank(arrival: ArrivalStatus, presence: Presence): number {
  if (arrival === "missing") return 0;
  if (presence === "out") return 4;
  if (arrival === "late") return 1;
  if (presence === "in") return 2;
  if (arrival === "not_yet_due") return 3;
  return 5;
}
