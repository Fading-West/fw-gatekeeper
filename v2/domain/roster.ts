// Roster import (People > Import workers, CONTRACT 5.4 `workers.importRoster`). Pure: spreadsheet text -> grid ->
// sheet rows -> a plan against the existing workers. The dashboard previews with planImport; the server re-runs
// matchWorker and targetFields on its own data, so the preview is never trusted.
import { csvCell } from "./csv";

export type Grid = string[][];

// ---------------------------------------------------------------- cells

/** Trim and collapse whitespace (incl. no-break spaces Excel and web pages paste). */
export const clean = (s: string | null | undefined) => (s ?? "").replace(/[\s\u00a0\u2007\u202f\ufeff]+/g, " ").trim();

/**
 * Same normalization the server stores (convex/lib.ts normalizeEmployeeId): trimmed, uppercase, "" = none. A sheet's
 * placeholder ID, only a prefix and a dash with nothing after it ("F-", "X-", "-"), is none too.
 */
export const employeeIdOf = (s: string | null | undefined) => {
  const t = idText(s ?? "").toUpperCase();
  return t && !PLACEHOLDER_ID.test(t) ? t : null;
};

const PLACEHOLDER_ID = /^[A-Z]*\s*-+$/;

/**
 * An ID cell as text, exactly as written (trimmed): "1E02", "0E123" and "007" are IDs, never numbers. Numeric .xlsx
 * cells already arrive as plain digits (web/src/lib/xlsx.ts), so nothing here reads text as a number.
 */
export const idText = (s: string) => clean(s);

/** Excel's display form of a long number ("1.23457E+11"): the digits are gone, so the ID can't be recovered. */
export const shortenedByExcel = (id: string) => /^\d(\.\d+)?E\+\d+$/i.test(id);

/**
 * Name comparison key: exact match ignoring case, spacing and role tags (stripRoleTags), on both sides, so a worker
 * stored as "Quentin Harlow (SL)" and a sheet's "Quentin Harlow" (or the reverse) are the same name.
 */
export const nameKey = (s: string) => stripRoleTags(s).normalize("NFC").toLowerCase();

const SUFFIX = /^(jr|sr|ii|iii|iv|v)\.?$/i;

const ROLE_TAGS = /(\s*\([^()]*\))+\s*$/;
/** An all-capitals tag ("(TL)", "(CEO)") and whatever follows it ("(TL) Plumbing": the role's trade, not the name). */
const ABBREVIATION_TAG = /\s*\((?=[^()\p{Ll}]*\p{Lu})[^()\p{Ll}]*\).*$/u;
const ABBREVIATION_TAGS = /\((?=[^()\p{Ll}]*\p{Lu})[^()\p{Ll}]*\)/gu;

/**
 * Role tags in parentheses come off a name: trailing groups ("Quentin Harlow (SL)" -> "Quentin Harlow", "A B (CEO) (Yard)"
 * -> "A B"), and an all-capitals tag with the words after it ("A B (TL) HVAC" -> "A B"); a cell that is only a tag
 * ("(D)") becomes "". Quoted nicknames and mixed-case groups before the end ("Ana (Annie) Ruiz") stay.
 */
export const stripRoleTags = (s: string) => clean(clean(s).replace(ABBREVIATION_TAG, "").replace(ROLE_TAGS, ""));

/** "Ruiz, Ana" -> "Ana Ruiz" (one comma, both sides present, the right side is not a suffix like "Jr."). */
export function flipName(s: string): string {
  const t = clean(s);
  const m = /^([^,]+),([^,]+)$/.exec(t);
  if (!m) return t;
  const last = clean(m[1]);
  const first = clean(m[2]);
  if (!last || !first || SUFFIX.test(first)) return t;
  return `${first} ${last}`;
}

// ---------------------------------------------------------------- delimited text

/**
 * CSV / TSV text -> grid (RFC 4180 quoting, CRLF, quoted line breaks). Excel copies cells as tab-separated text and
 * quotes cells that hold tabs, quotes or line breaks, so pasted cells parse with the same rules.
 */
export function parseDelimited(text: string, delimiter: string): Grid {
  const rows: Grid = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  const s = text.replace(/^\ufeff/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === delimiter) { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const SAMPLE_CHARS = 64 * 1024;
const SAMPLE_ROWS = 50;

/**
 * Pasted cells are split on tabs only: a typed list of "Ruiz, Ana" names has no tabs and stays one column, and Excel
 * copies cells as tab-separated text. A file uses the delimiter that splits its first rows most consistently (outside
 * quotes; rows with one cell, like a title above the headings, don't count; a tie goes to the one giving more
 * columns), so one tab inside a CSV cell, or a title row above a semicolon CSV (European Excel), changes nothing.
 */
export function detectDelimiter(text: string, source: "paste" | "file"): string {
  if (source === "paste") return "\t";
  const sample = text.slice(0, SAMPLE_CHARS);
  let best = { delimiter: ",", rows: 0, width: 0 };
  for (const delimiter of [",", ";", "\t"]) {
    let rows = parseDelimited(sample, delimiter).filter((r) => r.some((c) => c.trim()));
    if (sample.length < text.length) rows = rows.slice(0, -1); // the sample may end mid-row
    const widths = new Map<number, number>();
    for (const r of rows.slice(0, SAMPLE_ROWS)) if (r.length > 1) widths.set(r.length, (widths.get(r.length) ?? 0) + 1);
    for (const [width, n] of widths) {
      if (n > best.rows || (n === best.rows && width > best.width)) best = { delimiter, rows: n, width };
    }
  }
  return best.delimiter;
}

export const parseText = (text: string, source: "paste" | "file") => parseDelimited(text, detectDelimiter(text, source));

// ---------------------------------------------------------------- columns

export const FIELDS = ["name", "first", "last", "employeeId", "department"] as const;
export type Field = (typeof FIELDS)[number];
export const FIELD_LABEL: Record<Field, string> = {
  name: "Full name", first: "First name", last: "Last name", employeeId: "Employee ID", department: "Department",
};

const ALIASES: Record<Field, string[]> = {
  name: ["name", "fullname", "employeename", "employee", "worker", "workername", "staffname", "namelastfirst", "lastfirst",
    "lastnamefirstname", "employeefullname"],
  first: ["firstname", "first", "givenname", "fname", "forename"],
  last: ["lastname", "last", "surname", "familyname", "lname"],
  employeeId: ["id", "idnumber", "employeeid", "empid", "emp", "empnumber", "empno", "employeenumber", "employeeno", "badge",
    "badgeid", "badgenumber", "badgeno", "clocknumber", "clockno", "clockid", "workerid", "staffid", "payrollid",
    "payrollnumber", "payrollno", "employeecode", "empcode"],
  department: ["department", "dept", "deptname", "departmentname", "team", "area", "crew", "division", "station"],
};

/** "Emp #" -> "empnumber", "Employee ID" -> "employeeid", "Dept." -> "dept". */
export const headerKey = (s: string) => clean(s).toLowerCase().replace(/#/g, "number").replace(/[^a-z0-9]/g, "");

/**
 * The forms a heading key is looked up by: as written, then with its number word ("#", "No.", "Num", "Nbr") read as
 * "number" or "no", and for an ID with a number word after it ("Employee ID #", "Badge ID No.") without the word.
 */
function keyForms(k: string): string[] {
  const m = /^(.+?)(number|num|nbr|no)$/.exec(k);
  if (!m) return [k];
  return [k, `${m[1]}number`, `${m[1]}no`, ...(m[1].endsWith("id") ? [m[1]] : [])];
}

export function fieldOfHeader(cell: string): Field | null {
  const k = headerKey(cell);
  if (!k) return null;
  for (const form of keyForms(k)) for (const f of FIELDS) if (ALIASES[f].includes(form)) return f;
  return null;
}

export interface Mapping {
  /** 0-based grid row holding the headings; -1 when the sheet has none (data starts at row 0). */
  headerRow: number;
  columns: Record<Field, number | null>;
}

const HEADER_SCAN_ROWS = 30;
const noColumns = (): Record<Field, number | null> => ({ name: null, first: null, last: null, employeeId: null, department: null });

/** Find the heading row (not always row 1: titles often sit above it) and map columns by common names. */
export function detectMapping(grid: Grid): Mapping {
  let best: { row: number; columns: Record<Field, number | null>; score: number } | null = null;
  for (let r = 0; r < Math.min(grid.length, HEADER_SCAN_ROWS); r++) {
    const columns = noColumns();
    grid[r].forEach((cell, c) => {
      const f = fieldOfHeader(cell);
      if (f && columns[f] === null) columns[f] = c;
    });
    const score = FIELDS.filter((f) => columns[f] !== null).length;
    const identifies = columns.name !== null || columns.first !== null || columns.last !== null || columns.employeeId !== null;
    if (identifies && score > (best?.score ?? 0)) best = { row: r, columns, score };
  }
  if (best) return { headerRow: best.row, columns: best.columns };
  return { headerRow: -1, columns: guessColumns(grid) };
}

const ID_LIKE = /^[A-Z]{0,4}[-#]?\d[\dA-Z-]*$/i;
const NAME_LIKE = /^[^\d]*\p{L}[^\d]*$/u;

/** No headings: the first mostly-text column is the name, a mostly-code column the ID, a repetitive text column the department. */
function guessColumns(grid: Grid): Record<Field, number | null> {
  const rows = grid.filter((r) => r.some((c) => clean(c))).slice(0, 50);
  const width = Math.max(0, ...rows.map((r) => r.length));
  const columns = noColumns();
  const stats = Array.from({ length: width }, (_, c) => {
    const values = rows.map((r) => clean(r[c])).filter(Boolean);
    const share = (re: RegExp) => (values.length ? values.filter((v) => re.test(v)).length / values.length : 0);
    return { filled: values.length, id: share(ID_LIKE), text: share(NAME_LIKE), distinct: new Set(values.map((v) => v.toLowerCase())).size };
  });
  for (let c = 0; c < width; c++) {
    const s = stats[c];
    if (!s.filled) continue;
    if (columns.employeeId === null && s.id >= 0.6) columns.employeeId = c;
    else if (columns.name === null && s.text >= 0.6) columns.name = c;
    else if (columns.name !== null && columns.department === null && s.text >= 0.6 && s.filled > 1 && s.distinct <= s.filled / 2) columns.department = c;
  }
  // Nothing reads as a name (e.g. names with digits): the fullest remaining column, which for a pasted list is the only one.
  if (columns.name === null) {
    const free = stats.map((s, c) => ({ c, filled: s.filled })).filter(({ c, filled }) => filled && c !== columns.employeeId && c !== columns.department);
    if (free.length) columns.name = free.sort((a, b) => b.filled - a.filled || a.c - b.c)[0].c;
  }
  return columns;
}

// ---------------------------------------------------------------- rows

export interface SheetRow {
  /** 1-based row number in the sheet (or pasted line), for messages. */
  line: number;
  /** Without trailing role tags (stripRoleTags). */
  name: string;
  /** The name as the sheet wrote it, set only when role tags were removed. */
  original?: string;
  employeeId: string | null;
  /** "" when the sheet has none for this row. */
  department: string;
}

/**
 * Data rows below the heading row. Fully blank rows are skipped; values are trimmed with inner spaces collapsed; names
 * lose trailing role tags ("Ana Ruiz (SL)"), then "Last, First" flips.
 */
export function extractRows(grid: Grid, m: Mapping): SheetRow[] {
  const out: SheetRow[] = [];
  const at = (r: string[], c: number | null) => (c === null ? "" : clean(r[c]));
  for (let r = m.headerRow + 1; r < grid.length; r++) {
    const cells = grid[r];
    if (!cells.some((c) => clean(c))) continue;
    const rawFull = at(cells, m.columns.name);
    const rawParts = clean(`${at(cells, m.columns.first)} ${at(cells, m.columns.last)}`);
    const full = flipName(stripRoleTags(rawFull));
    // Separate columns: the first name loses only all-capitals tags ("Ana (SL)"), so a nickname ("Ana (Annie)") stays
    // inside the full name; the last name loses tags as a full name does.
    const first = clean(at(cells, m.columns.first).replace(ABBREVIATION_TAGS, " "));
    const parts = clean(`${first} ${stripRoleTags(at(cells, m.columns.last))}`);
    const name = full || parts;
    const raw = full ? rawFull : parts ? rawParts : rawFull || rawParts;
    const tagged = full ? stripRoleTags(rawFull) !== rawFull : parts ? parts !== rawParts : raw !== "";
    out.push({
      line: r + 1, name, ...(tagged ? { original: raw } : {}),
      employeeId: employeeIdOf(at(cells, m.columns.employeeId)), department: at(cells, m.columns.department),
    });
  }
  return out;
}

/** Column choices for the mapping dropdowns: the heading text, or "Column C" when the sheet has no headings. */
export function columnLabels(grid: Grid, headerRow: number): string[] {
  const width = Math.max(0, ...grid.slice(0, 200).map((r) => r.length));
  return Array.from({ length: width }, (_, c) => {
    const letter = columnLetter(c);
    const head = headerRow >= 0 ? clean(grid[headerRow]?.[c]) : "";
    return head ? `${head} (column ${letter})` : `Column ${letter}`;
  });
}

export function columnLetter(c: number): string {
  let s = "";
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

// ---------------------------------------------------------------- matching (shared with the server)

export interface ExistingWorker {
  workerId: string;
  name: string;
  employeeId: string | null;
  department: string;
  active: boolean;
}

export type Match<W> = { kind: "new" } | { kind: "match"; worker: W; by: "id" | "name" } | { kind: "problem"; message: string };

/**
 * Employee ID first; otherwise the exact (case-insensitive) name when exactly one worker has it. A name match never
 * overrides a different stored ID, and an ID is not moved onto a name that belongs to another worker.
 */
export function matchWorker<W extends ExistingWorker>(
  row: { name: string; employeeId: string | null },
  lookup: { byId: (id: string) => W | null; byName: (key: string) => W[] },
): Match<W> {
  const key = nameKey(row.name);
  if (row.employeeId) {
    const w = lookup.byId(row.employeeId);
    if (w) {
      const other = nameKey(w.name) === key ? undefined : lookup.byName(key).find((o) => o.workerId !== w.workerId);
      if (other) return { kind: "problem", message: `Employee ID ${row.employeeId} belongs to ${w.name}, but ${other.name} is a different worker.` };
      return { kind: "match", worker: w, by: "id" };
    }
  }
  const named = lookup.byName(key);
  if (named.length === 0) return { kind: "new" };
  if (named.length > 1) return { kind: "problem", message: `${named.length} workers are named ${named[0].name}. Add their employee IDs to the sheet.` };
  const w = named[0];
  if (row.employeeId && w.employeeId !== null) {
    return { kind: "problem", message: `${w.name} already has employee ID ${w.employeeId}. Fix the ID in the sheet, or change it on the worker's page first.` };
  }
  return { kind: "match", worker: w, by: "name" };
}

/**
 * Values to store. A blank ID or department in the sheet keeps the worker's current one; a name that differs only in
 * case, spacing or role tags, or a department that differs only in case, keeps the stored spelling (an import never
 * renames "Quentin Harlow (SL)" to "Quentin Harlow").
 */
export function targetFields(row: { name: string; employeeId: string | null; department: string | null }, w: ExistingWorker | null) {
  const dept = clean(row.department);
  if (!w) return { name: clean(row.name), employeeId: row.employeeId, department: dept };
  return {
    name: nameKey(row.name) === nameKey(w.name) ? w.name : clean(row.name),
    employeeId: row.employeeId ?? w.employeeId,
    department: !dept || dept.toLowerCase() === w.department.toLowerCase() ? w.department : dept,
  };
}

// ---------------------------------------------------------------- plan (dashboard preview)

export type PlanKind = "new" | "update" | "unchanged" | "problem";
export type ChangeField = "name" | "employeeId" | "department" | "active";

export interface PlanRow {
  line: number;
  kind: PlanKind;
  /** What the row asks for (department after the default and existing spelling are applied; "" = none). */
  name: string;
  /** The name as the sheet wrote it, when role tags were removed. */
  original: string | null;
  employeeId: string | null;
  department: string;
  /** The department as sent: null keeps a matched worker's current one. */
  sendDepartment: string | null;
  workerId: string | null;
  /** The matched worker is inactive; importing the row reactivates them (opt-in). */
  reactivate: boolean;
  changes: Array<{ field: ChangeField; from: string; to: string }>;
  problem: string | null;
  /** Checked by default: new and changed rows; not problems or reactivations. */
  include: boolean;
}

export interface PlanOptions {
  /** Department for rows without one (new workers only; a matched worker keeps theirs). "" = new workers get none. */
  defaultDepartment: string;
  /** Admins only: supervisors can add workers but not change or reactivate existing ones (R-AUTH-01). */
  canChangeExisting: boolean;
  /** Known spellings (workers and schedules); a sheet value equal ignoring case uses the known spelling. */
  departments: string[];
}

export const NAME_MAX = 200;

export interface Plan {
  rows: PlanRow[];
  /** Sheet rows with neither a name nor an employee ID (a role tag alone, notes): left out quietly. */
  skipped: number[];
  /** Active workers no row matched. Never deactivated by an import. */
  notInSheet: ExistingWorker[];
}

export function planImport(rows: SheetRow[], existing: ExistingWorker[], opts: PlanOptions): Plan {
  const spelling = new Map<string, string>();
  for (const d of opts.departments) if (clean(d)) spelling.set(clean(d).toLowerCase(), clean(d));
  // A department new to v2 takes the sheet's first spelling, so "Electrical" and "electrical" in one sheet stay one department.
  for (const d of [...rows.map((r) => r.department), opts.defaultDepartment]) {
    if (clean(d) && !spelling.has(clean(d).toLowerCase())) spelling.set(clean(d).toLowerCase(), clean(d));
  }
  const dept = (d: string) => spelling.get(clean(d).toLowerCase()) ?? clean(d);
  const byId = new Map(existing.filter((w) => w.employeeId).map((w) => [w.employeeId!, w]));
  const byName = new Map<string, ExistingWorker[]>();
  for (const w of existing) byName.set(nameKey(w.name), [...(byName.get(nameKey(w.name)) ?? []), w]);
  const lookup = { byId: (id: string) => byId.get(id) ?? null, byName: (k: string) => byName.get(k) ?? [] };

  const skipped = rows.filter((r) => !r.name && !r.employeeId).map((r) => r.line);
  const named = rows.filter((r) => r.name || r.employeeId);
  const sheetProblem = duplicateProblems(named);
  const out: PlanRow[] = named.map((r) => {
    const base = {
      line: r.line, name: r.name, original: r.original ?? null, employeeId: r.employeeId, department: dept(r.department), sendDepartment: dept(r.department) || null,
    };
    const row = (kind: PlanKind, extra: Partial<PlanRow> = {}): PlanRow => ({
      ...base, kind, workerId: null, reactivate: false, changes: [], problem: null, include: kind === "new" || kind === "update", ...extra,
    });
    const problem = (message: string, extra: Partial<PlanRow> = {}) => row("problem", { problem: message, include: false, ...extra });
    if (!r.name) return problem(`No name for employee ID ${r.employeeId}.`);
    if (r.name.length > NAME_MAX) return problem("Name is too long.");
    if (r.employeeId && shortenedByExcel(r.employeeId)) {
      return problem(`Employee ID ${r.employeeId} was shortened by Excel. Save the sheet as .xlsx, or format the ID column as Text, and try again.`);
    }
    const dup = sheetProblem.get(r.line);
    if (dup) return problem(dup);
    const m = matchWorker(r, lookup);
    if (m.kind === "problem") return problem(m.message);
    if (m.kind === "new") {
      const department = base.department || dept(opts.defaultDepartment);
      return row("new", { department, sendDepartment: department || null });
    }
    const w = m.worker;
    const t = targetFields({ name: r.name, employeeId: r.employeeId, department: base.department }, w);
    const changes: PlanRow["changes"] = [];
    if (t.name !== w.name) changes.push({ field: "name", from: w.name, to: t.name });
    if (t.employeeId !== w.employeeId) changes.push({ field: "employeeId", from: w.employeeId ?? "", to: t.employeeId ?? "" });
    if (t.department !== w.department) changes.push({ field: "department", from: w.department, to: t.department });
    if (!w.active) changes.push({ field: "active", from: "Inactive", to: "Active" });
    const matched = { ...t, workerId: w.workerId, reactivate: !w.active, changes };
    if (changes.length === 0) return row("unchanged", { ...matched, include: false });
    if (!opts.canChangeExisting) return problem(`${w.name} already exists. Only an admin can change or reactivate an existing worker.`, matched);
    return row("update", { ...matched, include: w.active });
  });

  // Two rows aimed at one worker would overwrite each other: neither is imported.
  const targets = new Map<string, number[]>();
  for (const p of out) if (p.workerId && p.kind !== "problem") targets.set(p.workerId, [...(targets.get(p.workerId) ?? []), p.line]);
  for (const p of out) {
    const lines = p.workerId ? targets.get(p.workerId) : undefined;
    if (lines && lines.length > 1) {
      const w = existing.find((e) => e.workerId === p.workerId)!;
      Object.assign(p, { kind: "problem", include: false, problem: `Rows ${lines.join(" and ")} both match ${w.name}. Keep one of them.` });
    }
  }
  const matchedIds = new Set(out.map((p) => p.workerId).filter(Boolean));
  return { rows: out, skipped, notInSheet: existing.filter((w) => w.active && !matchedIds.has(w.workerId)).sort((a, b) => a.name.localeCompare(b.name)) };
}

/** Repeated rows: an exact copy is left out (the first copy imports); one ID or ID-less name with different details stops every copy. */
function duplicateProblems(rows: SheetRow[]): Map<number, string> {
  const out = new Map<number, string>();
  const firstCopy = new Map<string, number>();
  const unique: SheetRow[] = [];
  for (const r of rows) {
    if (!r.name) continue;
    const sig = `${nameKey(r.name)}\u0000${r.employeeId ?? ""}\u0000${r.department.toLowerCase()}`;
    const first = firstCopy.get(sig);
    if (first !== undefined) out.set(r.line, `Same as row ${first}.${r.employeeId ? "" : " If they are two people, add employee IDs to tell them apart."}`);
    else { firstCopy.set(sig, r.line); unique.push(r); }
  }
  const group = (key: (r: SheetRow) => string | null, message: (lines: number[]) => string) => {
    const by = new Map<string, number[]>();
    for (const r of unique) {
      const k = key(r);
      if (k) by.set(k, [...(by.get(k) ?? []), r.line]);
    }
    for (const lines of by.values()) if (lines.length > 1) for (const l of lines) if (!out.has(l)) out.set(l, message(lines));
  };
  group((r) => r.employeeId, (lines) => `Employee ID is on rows ${lines.join(", ")} with different details. Keep one.`);
  group((r) => (r.employeeId ? null : nameKey(r.name)), (lines) => `Same name on rows ${lines.join(", ")} without employee IDs to tell them apart.`);
  return out;
}

// ---------------------------------------------------------------- template

export const TEMPLATE_HEADERS = ["Name", "Employee ID", "Department"];

/** The downloadable template: headings only (formula-injection safe cells, like the hours CSV). */
export const templateCsv = () => `${TEMPLATE_HEADERS.map(csvCell).join(",")}\r\n`;
