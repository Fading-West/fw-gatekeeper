// Turn anything thrown by Convex (ConvexError<ApiError>) or the browser into one plain sentence.
import { ConvexError } from "convex/values";
import { C, type ApiError, type ApiErrorCode } from "../../../domain";

const TEXT: Partial<Record<ApiErrorCode, string>> = {
  UNAUTHENTICATED: "You're signed out. Sign in again.",
  FORBIDDEN: "Your account can't do this. Ask an admin.",
  PASSWORD_CHANGE_REQUIRED: "Change your password first.",
  NOT_FOUND: "This item no longer exists.",
  EXCEPTION_CHANGED: "New scans came in for this item. Look it over again, then retry.",
  CORRECTION_CONFLICT: "Someone already changed this. Look it over again.",
  CLOSEOUT_REVISION_CONFLICT: "Someone else saved this day while you were working. Your view is now up to date; try again.",
  CLOSEOUT_BLOCKERS_CHANGED: "The open items changed since you looked. Check them and acknowledge again.",
  CLOSEOUT_ACK_REQUIRED: "Some items are still open. Tick the acknowledgement and add a note to sign off anyway.",
  EMPLOYEE_ID_TAKEN: "Another worker already has this employee ID.",
  MODEL_VERSION_MISMATCH: "The face model in this browser is out of date. Reload the page and enroll again.",
  CONSENT_STALE: `Consent was given more than ${C.enrollment.consentMaxAgeMs / 60_000} minutes ago. Confirm consent again.`,
  LAST_ADMIN: "There must always be at least one active admin.",
  TIMEZONE_LOCKED: "The time zone can't change once punches have been recorded.",
  RATE_LIMITED: "Too many wrong attempts. Wait an hour and try again.",
};

export function apiError(e: unknown): ApiError | null {
  if (e instanceof ConvexError && e.data && typeof e.data === "object" && "code" in e.data) return e.data as ApiError;
  return null;
}

/**
 * Sign-in failures. Convex Auth throws plain Errors whose names ("InvalidSecret", "InvalidAccountId",
 * "TooManyFailedAttempts") reach the browser only inside the message text; our own refusals
 * (disabled account) are ConvexErrors.
 */
export function signInErrorText(e: unknown): string {
  const api = apiError(e);
  if (api) return api.message;
  const msg = e instanceof Error ? e.message : "";
  if (/TooManyFailedAttempts/.test(msg))
    return `Too many wrong passwords for this account. Wait up to an hour, or ask an admin to reset the password.`;
  if (/network|failed to fetch|connection/i.test(msg)) return "Can't reach the server. Check the connection and try again.";
  return "That email and password don't match an account.";
}

export function errorText(e: unknown): string {
  const api = apiError(e);
  if (api) {
    // INVALID_ARGUMENT and QUALITY_REJECTED carry a plain message written for the specific case.
    if (api.code === "INVALID_ARGUMENT" || api.code === "QUALITY_REJECTED") return api.message;
    return TEXT[api.code] ?? api.message;
  }
  if (e instanceof Error && /network|fetch|connection/i.test(e.message)) return "Can't reach the server. Check the connection and try again.";
  return "Something went wrong. Try again.";
}
