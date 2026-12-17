import type { WorkerFields } from "./workerFields";
import { canonicalJson, sha256HexSync } from "./digest";

// Historical v2 packets and receipts are exactly 84 rows. Keep this only to verify them.
export const LEGACY_SHIFTBOARD_SIZE = 84;
// Capacity bound for one transaction, not a cohort choice. The owner review states the actual count.
export const SHIFTBOARD_MAX_ROWS = 250;
// Excel's last row. Rows are 1-based sheet row numbers as shown in the workbook.
export const SHIFTBOARD_MAX_SOURCE_ROW = 1_048_576;
export const PACKET_VERSION = 3;

export type ReviewedRow = WorkerFields & {
  sourceId: string;
  sourceRow: number; // original 1-based row in `source.sheet`, strictly ascending in the packet
  name: string;
  active: boolean;
  sourceActive: boolean | null; // explicit null only for a source with no supplied status
};

// An explicit owner selection, never inferred from names, row count or department.
// The additional physical row remains traceable through the retained row's binding.
export type NamedRoster = {
  roleOnlyRows: number[];
  representedOnce: { retainedRow: number; additionalRow: number } | null;
};
export type WorkbookSource = { workbookSha256: string; sheet: string; namedRoster?: NamedRoster };

const physical = (r: unknown): r is number =>
  typeof r === "number" && Number.isSafeInteger(r) && r >= 1 && r <= SHIFTBOARD_MAX_SOURCE_ROW;

export function validNamedRoster(value: unknown): value is NamedRoster {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2
      || !("roleOnlyRows" in value) || !("representedOnce" in value)) return false;
  const { roleOnlyRows: roles, representedOnce: pair } = value;
  if (!Array.isArray(roles) || roles.length !== 4 || !roles.every(physical) || new Set(roles).size !== 4) return false;
  return pair === null || (!!pair && typeof pair === "object" && Object.keys(pair).length === 2
    && "retainedRow" in pair && "additionalRow" in pair && physical(pair.retainedRow) && physical(pair.additionalRow)
    && pair.retainedRow !== pair.additionalRow && !roles.includes(pair.retainedRow) && !roles.includes(pair.additionalRow));
}

export type ReviewedDirectory = {
  version: typeof PACKET_VERSION;
  inputHash: string;
  reviewHash: string;
  asOf: string;
  reviewer: string;
  source: WorkbookSource;
  count: number; // owner-authorized cohort size; rows.length must equal it
  rows: ReviewedRow[];
};

export type PacketHeader = Omit<ReviewedDirectory, "rows">;
export type ImportTarget = { deployment: string; timezone: string };

export function packetHeader(batch: ReviewedDirectory): PacketHeader {
  const { version, inputHash, reviewHash, asOf, reviewer, source, count } = batch;
  return { version, inputHash, reviewHash, asOf, reviewer, source, count };
}

export function rowsDigest(rows: ReviewedRow[]): string {
  return sha256HexSync(canonicalJson({ purpose: "gatekeeper/shiftboard/rows/v3", rows }));
}

// The server can recompute this from the header and rows digest alone, so a
// pre-transmission readiness check is bound to the server's own target.
export function headerDigest(header: PacketHeader, rows: string, target: ImportTarget): string {
  return sha256HexSync(canonicalJson({ purpose: "gatekeeper/shiftboard/initial-create/v3", target, header, rows }));
}

// Pin the exact ordered projection, the original file hashes, the workbook provenance and the count.
// An offline reviewer can compute this without any network or Convex client.
export function directoryDigest(batch: ReviewedDirectory, target: ImportTarget): string {
  return headerDigest(packetHeader(batch), rowsDigest(batch.rows), target);
}

// Separate operator attestation. Never derive or install this from the dashboard.
export function deviceFreeDigest(digest: string, factoryDate: string): string {
  return sha256HexSync(canonicalJson({ purpose: "gatekeeper/shiftboard/no-devices/v1", digest, factoryDate }));
}

// Canonical schedule-definition revision. Any add, removal, edit or re-creation changes it.
export function scheduleDigest(schedules: { _id: string }[]): string {
  const ordered = [...schedules].sort((a, b) => a._id < b._id ? -1 : a._id > b._id ? 1 : 0);
  return sha256HexSync(canonicalJson({ purpose: "gatekeeper/shiftboard/schedules/v1", schedules: ordered }));
}

// Same conservative fold as the employee-ID collision veto. Catches case, width, accent and spacing aliases.
export const aliasKey = (s: string) =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

const hex = (s: unknown) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
export const cleanText = (s: unknown): s is string =>
  typeof s === "string" && s.length <= 200 && s.trim() !== "" && !/[\p{Cc}\p{Cf}]/u.test(s);
// Excel sheet-name rules, exactly as stored. No trimming or case folding.
export const validSheet = (s: unknown): s is string =>
  cleanText(s) && s.length <= 31 && s === s.trim() && !/[[\]:*?/\\]/.test(s) && !s.startsWith("'") && !s.endsWith("'");

// Exclamation look-alikes, checked after NFKC (which already folds full-width and small forms to "!").
const BANG = /[!\u01c3\u203c\u2049\u2755\u2757\ufe15\ufe57\uff01]/u;
/**
 * Locator grammar, shared by the compiler, the dashboard reader and the server: a source ID is either opaque,
 * with no "!" or look-alike in any normalization form, or exactly "<sheet>!<sourceRow>" for its own row.
 * Quoted, absolute, A1-style, padded, spaced, full-width or case-variant references are refused, not interpreted.
 */
export function locatorProblem(sourceId: string, sheet: string, sourceRow: number): boolean {
  return BANG.test(sourceId.normalize("NFKC")) && sourceId !== `${sheet}!${sourceRow}`;
}

/** Shared structural checks for header + rows. Returns a reason or null. Used offline, in the UI and on the server. */
export function structuralProblem(b: ReviewedDirectory): string | null {
  if (b.version !== PACKET_VERSION) return "version";
  if (!hex(b.inputHash) || !hex(b.reviewHash) || !cleanText(b.reviewer)) return "header";
  if (!b.source || !hex(b.source.workbookSha256) || !validSheet(b.source.sheet)) return "provenance";
  if (!Number.isSafeInteger(b.count) || b.count < 1 || b.count > SHIFTBOARD_MAX_ROWS) return "count";
  if (!Array.isArray(b.rows) || b.rows.length !== b.count) return "wrong-count";
  const named = b.source.namedRoster;
  if (named !== undefined && (!validNamedRoster(named) || b.count !== (named.representedOnce ? 159 : 160))) return "named-count";
  const pair = named?.representedOnce;
  if (pair && !b.rows.some(r => r.sourceRow === pair.retainedRow)) return "missing-retained-row";
  const ids = new Set<string>();
  let last = 0;
  for (const r of b.rows) {
    if (!Number.isSafeInteger(r.sourceRow) || r.sourceRow <= last || r.sourceRow > SHIFTBOARD_MAX_SOURCE_ROW) return "source-row";
    last = r.sourceRow;
    if (named && (named.roleOnlyRows.includes(r.sourceRow) || pair?.additionalRow === r.sourceRow
        || r.sourceId !== `${b.source.sheet}!${r.sourceRow}` || !r.active || r.employeeId != null)) return "named-roster";
    if (!cleanText(r.sourceId) || r.sourceId !== r.sourceId.trim()) return "source-id";
    if (locatorProblem(r.sourceId, b.source.sheet, r.sourceRow)) return "source-reference";
    const k = aliasKey(r.sourceId);
    if (!k || ids.has(k)) return "source-id";
    ids.add(k);
  }
  return null;
}
