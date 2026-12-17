// v1 vs v2 paired hours per worker-day, for the rehearsal and the parallel run (docs/CUTOVER.md). Owner: builder A.
// Usage: npm run compare:hours -- --v1 DIR --from YYYY-MM-DD --to YYYY-MM-DD [--out FILE] [--all] [--with-worker-ids] [--url URL --confirm-target HOST]
// DIR holds the v1 hours CSVs from the v1 Log page ("Export hours CSV"), one per day, named gatekeeper-hours-<date>.csv.
// They are v1's own pairing with its corrections applied, so v1 code is not re-run here. The v2 side is read from the
// target deployment (same target rules as import-v1). Exits 1 when any worker-day differs.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { csvCell, needsFormulaGuard } from "../domain/csv";
import { addDays } from "../domain/time";
import { callFor, parseFlags, resolveTarget, type Call } from "./import-v1";

export type V1Hours = { date: string; workerId: string; name: string; employeeId: string; hasEmployeeColumn?: boolean; ambiguousEmployeeId?: boolean; hours: number | null; note: string };
export type V2Hours = { factoryDate: string; workerId: string; legacyId: string | null; name: string; employeeId: string | null; hoursMs: number | null; withheld: string[] };
export type Compared = {
  date: string; v1WorkerId: string | null; v2WorkerId: string | null; name: string; employeeId: string; v1: number | null; v2: number | null; diff: number | null;
  identityWarning: boolean;
  status: "match" | "differs" | "only in v1" | "only in v2"; note: string;
};

/** RFC 4180 rows (quoted fields, doubled quotes, CRLF or LF). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows.filter((r) => r.some((c) => c !== ""));
}

/** One v1 hours CSV (header: Worker,Department,First In,Last Out,Hours,Note,Worker ID,Employee ID). */
export function readV1Csv(text: string, date: string): V1Hours[] {
  const [header, ...rows] = parseCsv(text.replace(/^\uFEFF/, ""));
  if (header && new Set(header).size !== header.length) throw new Error("Duplicate V1 CSV column.");
  const col = (name: string) => {
    const i = header?.indexOf(name) ?? -1;
    if (i < 0) throw new Error(`v1 hours CSV for ${date} has no "${name}" column`);
    return i;
  };
  const [worker, hours, note, id] = ["Worker", "Hours", "Note", "Worker ID"].map(col);
  const emp = header.indexOf("Employee ID");
  // The V1 guard is not reversible. A literal apostrophe before a formula prefix
  // produces the same bytes as a guarded value. Preserve the ID and require review.
  const guarded = (s: string) => s.startsWith("'") && needsFormulaGuard(s.slice(1));
  const displayName = (s: string) => guarded(s) ? s.slice(1) : s;
  return rows.map((r) => ({
    date, hasEmployeeColumn: emp >= 0, workerId: r[id], name: displayName(r[worker] ?? ""),
    employeeId: (r[emp] ?? "").trim(), ambiguousEmployeeId: guarded(r[emp] ?? ""),
    hours: r[hours]?.trim() ? Number(r[hours]) : null, note: r[note] ?? "",
  }));
}

/** Worker-days from both sides, matched by date and v1 worker id. Hours are compared to the hundredth (v1 CSV precision). */
export function compareHours(v1: V1Hours[], v2: V2Hours[]): Compared[] {
  const out = new Map<string, Compared>();
  const missingColumn = new Set<string>();
  const round = (h: number | null) => (h === null ? null : Math.round(h * 100) / 100);
  for (const r of v1) {
    const key = JSON.stringify([r.date, "v1", r.workerId]);
    if (!r.workerId?.trim() || out.has(key)) throw new Error("Missing or duplicate V1 worker-day identity.");
    if (r.hasEmployeeColumn === false) missingColumn.add(key);
    out.set(key, { identityWarning: !!r.ambiguousEmployeeId, date: r.date, v1WorkerId: r.workerId, v2WorkerId: null, name: r.name, employeeId: r.employeeId, v1: round(r.hours), v2: null, diff: null, status: "only in v1", note: [r.note && "v1: " + r.note,
      r.ambiguousEmployeeId && "ambiguous V1 employee ID prefix"].filter(Boolean).join("; ") });
  }
  const seen = new Set<string>();
  for (const r of v2) {
    const local = JSON.stringify([r.factoryDate, "v2", r.workerId]);
    const key = r.legacyId == null ? local : JSON.stringify([r.factoryDate, "v1", r.legacyId]);
    if (!r.workerId?.trim() || (r.legacyId != null && !r.legacyId.trim()) || seen.has(local) || seen.has(key)) {
      throw new Error("Missing or duplicate V2 worker-day identity.");
    }
    seen.add(local);
    seen.add(key);
    // Match the v1 and v2 CSV exports at half-hundredths, where Math.round can disagree with toFixed.
    const hours = r.hoursMs === null ? null : Number((r.hoursMs / 3_600_000).toFixed(2));
    const v2Note = r.withheld.length ? `v2 withheld: ${r.withheld.join(", ")}` : "";
    const row = out.get(key);
    if (!row) {
      out.set(key, { identityWarning: false, date: r.factoryDate, v1WorkerId: r.legacyId, v2WorkerId: r.workerId, name: r.name, employeeId: r.employeeId?.trim() ?? "", v1: null, v2: hours, diff: null, status: "only in v2", note: v2Note });
      continue;
    }
    row.v2WorkerId = r.workerId;
    // Keep the V1 label (even blank) for matched rows. Never construct a hybrid roster.
    const currentId = r.employeeId?.trim() ?? "";
    row.identityWarning ||= !missingColumn.has(key) && row.employeeId.trim().toUpperCase() !== currentId.toUpperCase();
    row.v2 = hours;
    row.diff = row.v1 !== null && hours !== null ? round(hours - row.v1) : null;
    row.status = row.v1 === hours ? "match" : "differs";
    row.note = [row.note, v2Note, row.identityWarning && `review employee ID (V2: ${currentId || "blank"})`].filter(Boolean).join("; ");
  }
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name));
}

const fmt = (h: number | null) => (h === null ? "-" : h.toFixed(2));

export function toCsv(rows: Compared[], format: "legacy" | "with-worker-ids" = "legacy"): string {
  const header = ["Date", "Worker", "Employee ID", "v1 hours", "v2 hours", "v2 - v1", "Status", "Note"];
  if (format === "with-worker-ids") header.push("V1 Worker ID", "V2 Worker ID");
  const lines = rows.map(r => [
    r.date, csvCell(r.name), csvCell(r.employeeId), fmt(r.v1), fmt(r.v2), r.diff === null ? "" : r.diff.toFixed(2),
    r.status, csvCell(r.note),
    ...(format === "with-worker-ids" ? [csvCell(r.v1WorkerId ?? ""), csvCell(r.v2WorkerId ?? "")] : []),
  ].join(","));
  return [header.join(","), ...lines].join("\n") + "\n";
}

export async function loadV2(call: Call, from: string, to: string): Promise<V2Hours[]> {
  const rows: V2Hours[] = [];
  for (let start = from; start <= to; start = addDays(start, 31)) {
    const end = addDays(start, 30) < to ? addDays(start, 30) : to;
    rows.push(...await call("importV1:hours", { from: start, to: end }));
  }
  return rows;
}

export function loadV1(dir: string, from: string, to: string): { rows: V1Hours[]; missing: string[] } {
  const files = new Map<string, string>();
  for (const f of readdirSync(dir)) {
    const m = /^gatekeeper-hours-(\d{4}-\d{2}-\d{2})\.csv$/.exec(f);
    if (m && m[1] >= from && m[1] <= to) files.set(m[1], join(dir, f));
  }
  const rows: V1Hours[] = [];
  const missing: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const file = files.get(d);
    if (file) rows.push(...readV1Csv(readFileSync(file, "utf8"), d));
    else missing.push(d);
  }
  return { rows, missing };
}

async function main(argv: string[]) {
  const flags = parseFlags(argv, ["--v1", "--from", "--to", "--out", "--url", "--confirm-target"], ["--all", "--with-worker-ids"]);
  const date = /^\d{4}-\d{2}-\d{2}$/;
  if ("error" in flags || !flags.v1 || !date.test(String(flags.from)) || !date.test(String(flags.to)) || flags.to < flags.from) {
    console.error(`${"error" in flags ? `${flags.error}\n` : ""}Usage: npm run compare:hours -- --v1 DIR --from YYYY-MM-DD --to YYYY-MM-DD [--out FILE] [--all] [--with-worker-ids] [--url URL --confirm-target HOST]`);
    process.exit(2);
  }
  const [from, to] = [String(flags.from), String(flags.to)];
  const target = resolveTarget({ url: flags.url as string | undefined, confirmTarget: flags["confirm-target"] as string | undefined }, process.env, process.cwd());
  if ("error" in target) {
    console.error(target.error);
    process.exit(1);
  }
  console.error(`v2 target: ${target.label} (read only)`);
  const v1 = loadV1(String(flags.v1), from, to);
  const rows = compareHours(v1.rows, await loadV2(callFor(target), from, to));
  const extended = flags["with-worker-ids"] === true;
  const out = typeof flags.out === "string" ? flags.out : `hours-compare-${extended ? "with-worker-ids-" : ""}${from}-to-${to}.csv`;
  writeFileSync(out, toCsv(rows, extended ? "with-worker-ids" : "legacy"));
  const warnings = rows.filter(r => r.identityWarning).length;
  if (warnings) console.error(`${warnings} employee ID discrepancies. Review the Note column before sign-off.`);
  const shown = flags.all ? rows : rows.filter((r) => r.status !== "match" || r.identityWarning);
  console.log(["Date        Worker                          Emp ID      v1      v2   v2-v1  Status", ...shown.map((r) =>
    `${r.date}  ${r.name.slice(0, 30).padEnd(30)}  ${r.employeeId.slice(0, 8).padEnd(8)}${fmt(r.v1).padStart(8)}${fmt(r.v2).padStart(8)}${(r.diff === null ? "" : r.diff.toFixed(2)).padStart(8)}  ${r.status}${r.note ? `  (${r.note})` : ""}`)].join("\n"));
  const count = (s: Compared["status"]) => rows.filter((r) => r.status === s).length;
  console.log(`\n${rows.length} worker-days: ${count("match")} match, ${count("differs")} differ, ${count("only in v1")} only in v1, ${count("only in v2")} only in v2.`);
  if (v1.missing.length) console.log(`No v1 CSV for: ${v1.missing.join(", ")}`);
  console.log(`Full table: ${out}`);
  if (warnings || rows.length !== count("match") || v1.missing.length) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
