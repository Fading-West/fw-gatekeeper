// View logic for the Today worker list (pure, unit-tested).
import { departmentLabel } from "../../../domain/workerFields";
import type { TodayWorkerRow } from "../../../domain";
import type { Tone } from "../ui";
import { formatTime, formatWallTime } from "./time";

export const FILTERS = ["all", "missing", "late", "in", "not_yet_due", "out"] as const;
export type WorkerFilter = (typeof FILTERS)[number];
export const FILTER_TEXT: Record<WorkerFilter, string> = {
  all: "Everyone",
  missing: "Missing",
  late: "Late",
  in: "In",
  not_yet_due: "Not due yet",
  out: "Clocked out",
};

export function matchesFilter(w: TodayWorkerRow, f: WorkerFilter): boolean {
  switch (f) {
    case "all":
      return true;
    case "missing":
      return w.arrival === "missing";
    case "late":
      return w.arrival === "late";
    case "in":
      return w.presence === "in";
    case "not_yet_due":
      return w.arrival === "not_yet_due" && w.presence !== "in";
    case "out":
      return w.presence === "out";
  }
}

export function filterWorkers(rows: TodayWorkerRow[], f: WorkerFilter, search: string): TodayWorkerRow[] {
  const q = search.trim().toLowerCase();
  return rows.filter(
    (w) => matchesFilter(w, f) && (!q || w.name.toLowerCase().includes(q) || departmentLabel(w.department).toLowerCase().includes(q)),
  );
}

/** One status line per worker: label, tone, and the time that matters. */
export function workerStatus(w: TodayWorkerRow, tz: string): { label: string; tone: Tone; detail: string } {
  const start = w.scheduledStart ? formatWallTime(w.scheduledStart) : null;
  const late = w.minutesLate != null ? `Late ${w.minutesLate} min` : "Late";
  if (w.arrival === "missing") return { label: "Missing", tone: "crit", detail: start ? `Due ${start}` : "" };
  if (w.presence === "in") {
    const since = w.firstInAt != null ? `In since ${formatTime(w.firstInAt, tz)}` : "In";
    if (w.arrival === "late") return { label: late, tone: "warn", detail: since };
    return { label: "In", tone: "ok", detail: since };
  }
  if (w.presence === "out") {
    const left = w.lastPunchAt != null ? `Left ${formatTime(w.lastPunchAt, tz)}` : "Clocked out";
    return w.arrival === "late" ? { label: late, tone: "warn", detail: left } : { label: "Out", tone: "info", detail: left };
  }
  if (w.arrival === "not_yet_due") return { label: "Not due yet", tone: "info", detail: start ? `Due ${start}` : "" };
  return { label: "No schedule", tone: "info", detail: "" };
}
