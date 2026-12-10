// Factory-time helpers (R-TIME-*). Pure; epoch ms in, factory dates/wall times out. Owner: builder A.
import type { EpochMs, FactoryDate, WallTime } from "./types";

const DAY_MS = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** Factory wall-clock parts of an instant. */
export function wallParts(ms: EpochMs, tz: string) {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(new Date(ms))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  return { year: p.year, month: p.month, day: p.day, hour: p.hour % 24, minute: p.minute, second: p.second };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

export function factoryDateOf(ms: EpochMs, tz: string): FactoryDate {
  const p = wallParts(ms, tz);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
}

/** Minutes since factory-local midnight of the instant's wall clock. */
export function wallMinutesOf(ms: EpochMs, tz: string): number {
  const p = wallParts(ms, tz);
  return p.hour * 60 + p.minute;
}

export function wallTimeOf(ms: EpochMs, tz: string): WallTime {
  const p = wallParts(ms, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

export function isFactoryDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}

export function isWallTime(value: string): boolean {
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function wallTimeMinutes(time: WallTime): number {
  return Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
}

function utcOfDate(date: FactoryDate): number {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

export function addDays(date: FactoryDate, n: number): FactoryDate {
  return new Date(utcOfDate(date) + n * DAY_MS).toISOString().slice(0, 10);
}

/** 0 = Sunday ... 6 = Saturday. */
export function weekday(date: FactoryDate): number {
  return new Date(utcOfDate(date)).getUTCDay();
}

/** Inclusive day count from `from` to `to` (1 when equal). */
export function daySpan(from: FactoryDate, to: FactoryDate): number {
  return Math.round((utcOfDate(to) - utcOfDate(from)) / DAY_MS) + 1;
}

/** Offset (local - UTC) in ms at an instant. */
function offsetAt(ms: EpochMs, tz: string): number {
  const p = wallParts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * R-TIME-03: a wall time on a factory date as an instant. Repeated wall times (fall back) resolve to
 * the first occurrence; skipped wall times (spring forward) resolve to the moment the clocks jump.
 */
export function wallTimeToInstant(date: FactoryDate, time: WallTime, tz: string): EpochMs {
  const naive = utcOfDate(date) + wallTimeMinutes(time) * 60_000;
  const before = offsetAt(naive - DAY_MS, tz);
  const after = offsetAt(naive + DAY_MS, tz);
  const candidates = [...new Set([before, after])]
    .map((o) => naive - o)
    .filter((c) => naive === c + offsetAt(c, tz))
    .sort((a, b) => a - b);
  if (candidates.length) return candidates[0];
  // In the gap: binary search for the first instant using the post-transition offset.
  let lo = naive - Math.max(before, after);
  let hi = naive - Math.min(before, after);
  if (lo > hi) [lo, hi] = [hi, lo];
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2000) * 1000;
    if (offsetAt(mid, tz) === after) hi = mid; else lo = mid;
  }
  return hi;
}

/** Whole-minute floor of an instant (R-ATT-03 cuts both times to the minute). */
export function minuteFloor(ms: EpochMs): number {
  return Math.floor(ms / 60_000);
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
