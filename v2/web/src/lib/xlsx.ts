// Minimal .xlsx reader for People > Import workers: cell text of every sheet, nothing else (no styles, formulas or
// dates). Loaded lazily, so fflate (unzip) lands in the import page's own chunk. Owner: builder D.
import { strFromU8, unzipSync } from "fflate";

export interface Sheet {
  name: string;
  hidden: boolean;
  /** Rows by sheet position (row 1 = index 0); missing cells and rows are "". */
  rows: string[][];
}

/** Refuse archives that would unpack to more than this (a worker list is a few hundred KB). */
const MAX_UNPACKED = 64 * 1024 * 1024;
const MAX_ROWS = 20_000;
const MAX_COLS = 200;

export class XlsxError extends Error {}

export function readXlsx(data: Uint8Array): Sheet[] {
  if (data[0] !== 0x50 || data[1] !== 0x4b) throw new XlsxError("This file isn't an .xlsx workbook. Save it from Excel as .xlsx or .csv.");
  let total = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(data, {
      filter: (f) => {
        const wanted = /^xl\/(workbook\.xml|sharedStrings\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/i.test(f.name);
        if (wanted) total += f.originalSize;
        if (total > MAX_UNPACKED) throw new XlsxError("This workbook is too large to import.");
        return wanted;
      },
    });
  } catch (e) {
    if (e instanceof XlsxError) throw e;
    throw new XlsxError("This file couldn't be opened. Save it from Excel as .xlsx or .csv and try again.");
  }
  const text = (name: string) => {
    const key = Object.keys(files).find((k) => k.toLowerCase() === name.toLowerCase());
    return key ? strFromU8(files[key]) : null;
  };
  const workbook = text("xl/workbook.xml");
  if (!workbook) throw new XlsxError("This file isn't an Excel workbook. Save it from Excel as .xlsx or .csv.");
  const rels = new Map<string, string>();
  for (const tag of tags(text("xl/_rels/workbook.xml.rels") ?? "", "Relationship")) {
    const a = attrs(tag);
    if (a.Id && a.Target) rels.set(a.Id, a.Target.startsWith("/") ? a.Target.slice(1) : `xl/${a.Target.replace(/^\.\//, "")}`);
  }
  const shared = sharedStrings(text("xl/sharedStrings.xml") ?? "");
  const sheets: Sheet[] = [];
  for (const tag of tags(workbook, "sheet")) {
    const a = attrs(tag);
    const rid = Object.entries(a).find(([k]) => /(^|:)id$/.test(k) && k !== "sheetId")?.[1];
    const path = rid ? rels.get(rid) : undefined;
    const xml = path ? text(path) : null;
    if (xml === null) continue;
    sheets.push({ name: decode(a.name ?? `Sheet ${sheets.length + 1}`), hidden: a.state === "hidden" || a.state === "veryHidden", rows: sheetRows(xml, shared) });
  }
  if (!sheets.length) throw new XlsxError("This workbook has no sheets to import.");
  return sheets;
}

// ---------------------------------------------------------------- XML (the small, regular subset Excel writes)

/** Opening (or self-closing) tags named `name`, any namespace prefix. */
function tags(xml: string, name: string): string[] {
  return xml.match(new RegExp(`<(?:\\w+:)?${name}\\b[^>]*>`, "g")) ?? [];
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = m[2] ?? m[3];
  return out;
}

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decode(s: string): string {
  return s
    .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
      e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ENTITY[e.toLowerCase()])
    // OOXML escapes control characters as _xHHHH_ (e.g. _x000D_ for a carriage return).
    .replace(/_x([0-9a-f]{4})_/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

/** All <t> text of a string item, skipping phonetic runs (<rPh>). */
function itemText(xml: string): string {
  const body = xml.replace(/<(?:\w+:)?rPh\b[\s\S]*?<\/(?:\w+:)?rPh>/g, "");
  let out = "";
  for (const m of body.matchAll(/<(?:\w+:)?t\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?t>)/g)) out += decode(m[1] ?? "");
  return out;
}

function sharedStrings(xml: string): string[] {
  const out: string[] = [];
  for (const m of xml.matchAll(/<(?:\w+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?si>)/g)) out.push(itemText(m[1] ?? ""));
  return out;
}

/** "BC12" -> 54 (0-based column). */
function columnIndex(ref: string): number {
  const letters = /^[A-Z]+/i.exec(ref)?.[0].toUpperCase() ?? "";
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** A stored number as plain text: 1001, never 1001.0 or 1.001E3. */
function numberText(v: string): string {
  const n = Number(v);
  if (v.trim() === "" || !Number.isFinite(n)) return v;
  if (Number.isInteger(n)) return Math.abs(n) < 1e21 ? String(n) : BigInt(n).toString();
  return String(n);
}

function sheetRows(xml: string, shared: string[]): string[][] {
  const rows: string[][] = [];
  let next = 0;
  for (const rm of xml.matchAll(/<(?:\w+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)) {
    const r = attrs(rm[1]).r;
    const index = r ? Number(r) - 1 : next;
    next = index + 1;
    if (index >= MAX_ROWS) break;
    const cells: string[] = [];
    let col = 0;
    for (const cm of (rm[2] ?? "").matchAll(/<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g)) {
      const a = attrs(cm[1]);
      const c = a.r ? columnIndex(a.r) : col;
      col = c + 1;
      if (c >= MAX_COLS) continue;
      const body = cm[2] ?? "";
      const v = /<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/.exec(body)?.[1];
      let value = "";
      if (a.t === "s") value = shared[Number(v)] ?? "";
      else if (a.t === "inlineStr") value = itemText(/<(?:\w+:)?is\b[^>]*>([\s\S]*?)<\/(?:\w+:)?is>/.exec(body)?.[1] ?? "");
      else if (a.t === "b") value = v === "1" ? "TRUE" : v === "0" ? "FALSE" : "";
      else if (a.t === "str" || a.t === "e") value = decode(v ?? "");
      else if (v !== undefined) value = numberText(decode(v));
      while (cells.length < c) cells.push("");
      cells[c] = value;
    }
    while (rows.length < index) rows.push([]);
    rows[index] = cells;
  }
  return rows;
}
