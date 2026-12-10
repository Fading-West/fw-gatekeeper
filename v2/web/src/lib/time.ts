// Factory-time display helpers. Everything shown to people is in the factory timezone
// (settings.timezone), never the browser's. Dates are "YYYY-MM-DD", wall times "HH:MM" (CONTRACT §3).
import type { EpochMs, FactoryDate, WallTime } from "../../../domain";
import { factoryDateOf } from "../../../domain/time";

// Factory-date arithmetic is the backend's (domain/time.ts), so the dashboard and engine agree.
export { addDays, factoryDateOf, wallTimeOf, wallTimeToInstant } from "../../../domain/time";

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

const pad = (n: number) => String(n).padStart(2, "0");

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
