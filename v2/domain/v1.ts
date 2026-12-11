// v1 import helpers (CONTRACT 10). Pure. Owner: builder A.
import { isFactoryDate, isWallTime, wallTimeOf, wallTimeToInstant } from "./time";

export type V1Time = { ok: true; ms: number } | { ok: false; reason: string };

/**
 * v1 stored mixed timestamps. With an offset or Z: that instant. Offset-free text is factory-local
 * wall time: repeated hours take the first occurrence; times in a daylight-saving gap are refused.
 */
export function parseV1Timestamp(text: unknown, tz: string): V1Time {
  if (typeof text !== "string") return { ok: false, reason: "missing timestamp" };
  const t = text.trim();
  const invalid = { ok: false, reason: `unreadable timestamp ${t}` } as const;
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::([0-5]\d)(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(t);
  if (!m || !isFactoryDate(m[1]) || !isWallTime(m[2])) return invalid;
  const [, date, time, seconds, fraction, offset] = m;
  if (offset) {
    const ms = Date.parse(t);
    return Number.isFinite(ms) ? { ok: true, ms } : invalid;
  }
  if (fraction && fraction.length > 3) return invalid;
  const base = wallTimeToInstant(date, time, tz);
  if (wallTimeOf(base, tz) !== time) return { ok: false, reason: `time ${t} does not exist in ${tz} (daylight saving gap)` };
  return { ok: true, ms: base + Number(seconds ?? 0) * 1000 + Number((fraction ?? "0").padEnd(3, "0")) };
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
