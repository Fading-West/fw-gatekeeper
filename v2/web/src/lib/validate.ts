// Client-side checks that mirror server rules, so people see the problem before submitting.
import { C } from "../../../domain";

/** R-AUTH password rule; null when fine. */
export function passwordProblem(pw: string): string | null {
  if (pw.length < C.accounts.minPasswordLength) return `Use at least ${C.accounts.minPasswordLength} characters.`;
  if (!/[A-Z]/.test(pw) || !/[a-z]/.test(pw) || !/[^A-Za-z]/.test(pw)) return `Use ${C.accounts.passwordRule}.`;
  return null;
}

/** Same check as the server's account email check (convex/members.ts); null when fine. */
export function emailProblem(email: string): string | null {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ? null : "Enter a valid email address.";
}

/** R-PIN-01; null when fine. */
export function pinProblem(pin: string): string | null {
  const { minLength, maxLength } = C.pin;
  return new RegExp(`^\\d{${minLength},${maxLength}}$`).test(pin) ? null : `Use ${minLength} to ${maxLength} digits.`;
}

/** R-SCHED-01 same-day schedule; null when fine. */
export function scheduleProblem(s: { name: string; days: number[]; start: string; end: string }): string | null {
  if (!s.name.trim()) return "Give the schedule a name.";
  if (s.days.length === 0) return "Pick at least one day.";
  if (!/^\d{2}:\d{2}$/.test(s.start) || !/^\d{2}:\d{2}$/.test(s.end)) return "Enter a start and end time.";
  if (s.end <= s.start) return "The end must be later the same day. Overnight shifts aren't supported.";
  return null;
}

/** Hours export range: from <= to, at most maxDays days inclusive. */
export function rangeProblem(from: string, to: string, maxDays: number, days: (a: string, b: string) => number): string | null {
  if (!from || !to) return "Pick both dates.";
  const n = days(from, to);
  if (n < 0) return "The start date must be on or before the end date.";
  if (n + 1 > maxDays) return `Pick ${maxDays} days or fewer.`;
  return null;
}
