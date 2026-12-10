// Factory-time display helpers. Everything shown to people is in the factory timezone
// (settings.timezone), never the browser's. Dates are "YYYY-MM-DD", wall times "HH:MM" (CONTRACT §3).
import type { EpochMs, FactoryDate, WallTime } from "../../../domain";

const cache = new Map<string, Intl.DateTimeFormat>();
function fmt(tz: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = tz + JSON.stringify(opts);
  let f = cache.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, ...opts });
    cache.set(key, f);
  }
  return f;
}

function parts(ms: EpochMs, tz: string): Record<string, number> {
  const out: Record<string, number> = {};
  const f = fmt(tz, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  for (const p of f.formatToParts(ms)) if (p.type !== "literal") out[p.type] = Number(p.value);
  return out;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Factory date of an instant. */
export function factoryDateOf(ms: EpochMs, tz: string): FactoryDate {
  const p = parts(ms, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** "HH:MM" wall time of an instant in the factory timezone. */
export function wallTimeOf(ms: EpochMs, tz: string): WallTime {
  const p = parts(ms, tz);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/**
 * Instant for a factory wall time on a date (R-TIME-03): the first occurrence when the hour repeats,
 * and the moment the clocks jump forward when the time doesn't exist.
 */
export function wallTimeToInstant(date: FactoryDate, time: WallTime, tz: string): EpochMs {
  const [y, m, d] = date.split("-").map(Number);
  const [hh, mm] = time.split(":").map(Number);
  const target = Date.UTC(y, m - 1, d, hh, mm);
  const offsetAt = (ms: EpochMs) => {
    const p = parts(ms, tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
  };
  const wall = (ms: EpochMs) => `${factoryDateOf(ms, tz)} ${wallTimeOf(ms, tz)}`;
  const want = `${date} ${time}`;
  // The offsets a day either side bracket any transition; the earliest exact match wins.
  const [lo, hi] = [target - offsetAt(target - 86_400_000), target - offsetAt(target + 86_400_000)].sort((a, b) => a - b);
  if (wall(lo) === want) return lo;
  if (wall(hi) === want) return hi;
  // In a gap: the first minute in [lo, hi] whose wall time is at or after the wanted one.
  let [a, b] = [lo, hi];
  while (b - a > 60_000) {
    const mid = a + Math.max(1, Math.floor((b - a) / 120_000)) * 60_000;
    if (wall(mid) >= want) b = mid;
    else a = mid;
  }
  return b;
}

export function addDays(date: FactoryDate, n: number): FactoryDate {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function daysBetween(from: FactoryDate, to: FactoryDate): number {
  const ms = (s: FactoryDate) => Date.parse(`${s}T00:00:00Z`);
  return Math.round((ms(to) - ms(from)) / 86_400_000);
}

/** "7:02 AM" in factory time. */
export function formatTime(ms: EpochMs, tz: string): string {
  return fmt(tz, { hour: "numeric", minute: "2-digit" }).format(ms);
}

/** "7:02 AM" from a wall time "07:02" (no timezone involved). */
export function formatWallTime(t: WallTime): string {
  const [h, m] = t.split(":").map(Number);
  return `${h % 12 === 0 ? 12 : h % 12}:${pad(m)} ${h < 12 ? "AM" : "PM"}`;
}

/** "Tue Dec 9" for a factory date. */
export function formatDate(date: FactoryDate): string {
  const [y, m, d] = date.split("-").map(Number);
  return fmt("UTC", { weekday: "short", month: "short", day: "numeric" }).format(Date.UTC(y, m - 1, d)).replace(",", "");
}

/** "Tue Dec 9, 7:02 AM" in factory time. */
export function formatDateTime(ms: EpochMs, tz: string): string {
  return `${formatDate(factoryDateOf(ms, tz))}, ${formatTime(ms, tz)}`;
}

/** Time if on `date`, else date and time. Keeps evidence timelines short. */
export function formatTimeOn(ms: EpochMs, tz: string, date: FactoryDate): string {
  return factoryDateOf(ms, tz) === date ? formatTime(ms, tz) : formatDateTime(ms, tz);
}

/** "7h 45m" */
export function formatDuration(ms: number): string {
  const total = Math.round(ms / 60_000);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? (m ? `${h}h ${m}m` : `${h}h`) : `${m}m`;
}

/** "just now", "12 min ago", "3 h ago", "Dec 4" */
export function formatAgo(ms: EpochMs, now: EpochMs, tz: string): string {
  const min = Math.floor((now - ms) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  if (min < 24 * 60) return `${Math.floor(min / 60)} h ago`;
  return formatDate(factoryDateOf(ms, tz));
}

/** "1 scan", "3 scans" */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "Mon–Fri", "Mon, Wed, Fri", "Every day" */
export function formatDays(days: number[]): string {
  const s = [...days].sort((a, b) => a - b);
  if (s.length === 7) return "Every day";
  const run = s.length > 2 && s.every((d, i) => i === 0 || d === s[i - 1] + 1);
  return run ? `${WEEKDAYS[s[0]]}–${WEEKDAYS[s[s.length - 1]]}` : s.map((d) => WEEKDAYS[d]).join(", ");
}
