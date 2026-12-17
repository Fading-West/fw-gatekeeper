// v1 import helpers (CONTRACT 10). Pure. Owner: builder A.
import { factoryDateOf, isFactoryDate, isWallTime, wallTimeOf, wallTimeToInstant } from "./time";

// Bump when the importer's planning or write semantics change.
export const IMPORT_PROTOCOL = "sparse-workers-v2";
export const IMPORT_MAX_ROWS = 25;
export const IMPORT_MAX_BYTES = 90_000;
export type ImportRoster = {
  sequence: number;
  workers: { workerId: string; active: boolean; legacyId: string | null; employeeId: string | null; department: string }[];
};

export type V1Time = { ok: true; ms: number } | { ok: false; reason: string };

/**
 * v1 stored mixed timestamps. With an offset or Z: that instant. Offset-free text is factory-local
 * wall time: repeated hours take the first occurrence; times in a daylight-saving gap are refused.
 */
export function parseV1Timestamp(text: unknown, tz: string): V1Time {
  if (typeof text !== "string") return { ok: false, reason: "missing timestamp" };
  const t = text.trim();
  const invalid = { ok: false, reason: `unreadable timestamp ${t}` } as const;
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::([0-5]\d)(?:\.(\d+))?)?(Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)?$/i.exec(t);
  if (!m || !isFactoryDate(m[1]) || !isWallTime(m[2])) return invalid;
  const [, date, time, seconds = "00", fraction = "", offset] = m;
  const millis = fraction.slice(0, 3).padEnd(3, "0");
  if (offset) {
    const zone = offset.length === 5 ? `${offset.slice(0, 3)}:${offset.slice(3)}` : offset.toUpperCase();
    const ms = Date.parse(`${date}T${time}:${seconds}.${millis}${zone}`);
    return Number.isFinite(ms) ? { ok: true, ms } : invalid;
  }
  const base = wallTimeToInstant(date, time, tz);
  if (factoryDateOf(base, tz) !== date || wallTimeOf(base, tz) !== time) {
    return { ok: false, reason: `time ${t} does not exist in ${tz} (daylight saving gap)` };
  }
  return { ok: true, ms: base + Number(seconds) * 1000 + Number(millis) };
}

export const V1_KIOSK_DIRECTION: Record<string, "in" | "out" | "auto"> = { entry: "in", exit: "out", auto: "auto" };

export function parseV1Days(days: unknown): number[] {
  try {
    const parsed: unknown = typeof days === "string" ? JSON.parse(days) : days;
    return Array.isArray(parsed) ? [...new Set(parsed.filter((d): d is number => Number.isInteger(d) && d >= 0 && d <= 6))].sort() : [];
  } catch {
    return [];
  }
}
