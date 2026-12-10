// Hours CSV (R-HOURS-04) and the browser download wrapper.
// CONTRACT §10 puts `hoursCsv` in domain/ (builder A). It is not in this checkout, so the dashboard
// keeps a local version with the same signature; at integration import A's and delete this one.
import type { HoursRow } from "../../../domain";
import { formatTime } from "./time";
import { WITHHELD_TEXT } from "./labels";

/** One CSV cell, with spreadsheet formula injection neutralized (port of v1 src/lib/csv.ts). */
export function csvField(value: unknown): string {
  let text = String(value ?? "");
  if (typeof value === "string" && (/^\s*[=+\-@＝＋－＠]/u.test(text) || /^[\t\r\n]/.test(text))) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(rows: unknown[][]): string {
  return rows.map((r) => r.map(csvField).join(",")).join("\r\n") + "\r\n";
}

export function hoursNote(r: HoursRow): string {
  if (r.hoursMs === null) return `Needs review: ${r.withheld.map((w) => WITHHELD_TEXT[w]).join("; ")}`;
  if (r.overnightFrom) return `Hours counted on ${r.overnightFrom}`;
  return "";
}

export function hoursCsv(rows: HoursRow[], tz: string): string {
  return toCsv([
    ["Date", "Employee ID", "Name", "Department", "First in", "Last out", "Hours", "Note"],
    ...rows.map((r) => [
      r.factoryDate,
      r.employeeId ?? "",
      r.name,
      r.department,
      r.firstInAt === null ? "" : formatTime(r.firstInAt, tz),
      r.lastOutAt === null ? "" : formatTime(r.lastOutAt, tz),
      r.hoursMs === null ? "" : (r.hoursMs / 3_600_000).toFixed(2),
      hoursNote(r),
    ]),
  ]);
}

/** Save text as a .csv file. A BOM keeps Excel from mangling non-ASCII names. */
export function downloadCsv(filename: string, text: string, doc: Document = document) {
  const url = URL.createObjectURL(new Blob(["\uFEFF", text], { type: "text/csv;charset=utf-8" }));
  const a = doc.createElement("a");
  a.href = url;
  a.download = filename.endsWith(".csv") ? filename : `${filename}.csv`;
  doc.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
