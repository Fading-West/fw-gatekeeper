// v1 import helpers (CONTRACT 10). Pure. Owner: builder A.
import { wallTimeOf, wallTimeToInstant } from "./time";

export type V1Time = { ok: true; ms: number } | { ok: false; reason: string };

/**
 * v1 stored mixed timestamps. With an offset or Z: that instant. Offset-free text is factory-local
 * wall time: repeated hours take the first occurrence; times in a daylight-saving gap are refused.
 */
export function parseV1Timestamp(text: unknown, tz: string): V1Time {
  if (typeof text !== "string") return { ok: false, reason: "missing timestamp" };
  const t = text.trim();
  if (/(?:Z|[+-]\d{2}:?\d{2})$/.test(t)) {
    const ms = Date.parse(t);
    return Number.isFinite(ms) ? { ok: true, ms } : { ok: false, reason: `unreadable timestamp ${t}` };
  }
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(t);
  if (!m) return { ok: false, reason: `unreadable timestamp ${t}` };
  const base = wallTimeToInstant(m[1], m[2], tz);
  if (wallTimeOf(base, tz) !== m[2]) return { ok: false, reason: `time ${t} does not exist in ${tz} (daylight saving gap)` };
  return { ok: true, ms: base + Number(m[3] ?? 0) * 1000 + Number((m[4] ?? "0").padEnd(3, "0")) };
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
