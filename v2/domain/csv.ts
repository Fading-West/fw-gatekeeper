// Hours CSV (R-HOURS-04). Formula-injection safe. Owner: builder A.
import { normalizeDepartment, type WorkerFields } from "./workerFields";
import type { HoursRow } from "./api";
import { C } from "./constants";
import type { WithheldReason } from "./types";
import { wallTimeOf } from "./time";

export const WITHHELD_TEXT: Record<WithheldReason, string> = {
  orphan_out: "clock-out without clock-in",
  repeated_in: "repeated clock-in",
  unclosed_in: "clock-in without clock-out",
  overlong: `shift longer than ${C.shift.maxShiftHours} hours`,
};

/** Leading whitespace is kept behind the marker: some importers skip it before looking for "=" (v1 src/lib/csv.ts). */
export function needsFormulaGuard(value: string): boolean {
  return /^\s*[=+\-@＝＋－＠]/u.test(value) || /^[\t\r\n]/.test(value);
}

export function csvCell(value: string): string {
  const safe = needsFormulaGuard(value) ? `'${value}` : value;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Shown for a shift that is still running (R-HOURS-05); its hours are not final yet, but nothing is wrong. */
export const IN_PROGRESS_NOTE = "still clocked in; hours not final";

/** `inProgress` is absent on rows built before R-HOURS-05 (treated as false). */
export function hoursNote(row: Pick<HoursRow, "hoursMs" | "withheld" | "overnightFrom"> & { inProgress?: boolean }): string {
  if (row.inProgress) return IN_PROGRESS_NOTE;
  if (row.withheld.length) return `needs review: ${row.withheld.map((w) => WITHHELD_TEXT[w]).join("; ")}; hours withheld`;
  return row.overnightFrom ? `overnight shift hours counted on ${row.overnightFrom}` : "";
}

/** R-HOURS-02/05: withheld hours a person must look at before payroll; a shift still in progress is not one yet. */
export const needsReview = (row: Pick<HoursRow, "hoursMs"> & { inProgress?: boolean }) => row.hoursMs === null && !row.inProgress;

/** Export order: date, then name, then worker id. */
export const compareHoursRows = (a: HoursRow, b: HoursRow) =>
  a.factoryDate.localeCompare(b.factoryDate) || a.name.localeCompare(b.name) || (a.workerId < b.workerId ? -1 : a.workerId > b.workerId ? 1 : 0);

export function hoursCsv(rows: (Omit<HoursRow, keyof WorkerFields | "inProgress"> & WorkerFields & { inProgress?: boolean })[], tz: string, format: "legacy" | "with-worker-ids" = "legacy"): string {
  const header = ["Date", "Employee ID", "Name", "Department", "First in", "Last out", "Hours", "Note"];
  if (format === "with-worker-ids") header.push("Worker ID");
  const lines = rows.map((r) => [
    r.factoryDate,
    r.employeeId?.trim() ?? "",
    r.name,
    normalizeDepartment(r.department),
    r.firstInAt === null ? "" : wallTimeOf(r.firstInAt, tz),
    r.lastOutAt === null ? "" : wallTimeOf(r.lastOutAt, tz),
    r.hoursMs === null ? "" : (r.hoursMs / 3_600_000).toFixed(2),
    hoursNote(r),
    ...(format === "with-worker-ids" ? [r.workerId] : []),
  ].map(csvCell).join(","));
  return [header.join(","), ...lines].join("\r\n") + "\r\n";
}
