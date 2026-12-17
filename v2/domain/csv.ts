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

export function hoursNote(row: Pick<HoursRow, "hoursMs" | "withheld" | "overnightFrom">): string {
  if (row.withheld.length) return `needs review: ${row.withheld.map((w) => WITHHELD_TEXT[w]).join("; ")}; hours withheld`;
  return row.overnightFrom ? `overnight shift hours counted on ${row.overnightFrom}` : "";
}

export function hoursCsv(rows: (Omit<HoursRow, keyof WorkerFields> & WorkerFields)[], tz: string, format: "legacy" | "with-worker-ids" = "legacy"): string {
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
