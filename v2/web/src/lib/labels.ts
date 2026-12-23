// Every user-facing word for domain enums, in plain language (CONTRACT §3 "Plain language").
// Exception text explains what happened, why it is flagged (spec/rules.md §8), and the fix.
import {
  C,
  type ArrivalStatus,
  type AttemptDecision,
  type BlockerId,
  type DegradedReason,
  type ExceptionType,
  type ExceptionView,
  type KioskDirection,
  type KioskWarning,
  type KioskSummary,
  type RejectedPunchGroup,
  type ReviewOnlyReason,
  type Role,
  type WithheldReason,
} from "../../../domain";
import { formatDateTime, formatTime, formatWallTime } from "./time";

/** Roster acknowledgment notice for a kiosk; "" when the latest roster is confirmed. Takes the fields Today and Kiosks rows share. */
export function rosterNotice(k: Pick<KioskSummary, "rosterStatus" | "rosterSequence" | "rosterAppliedSequence" | "status" | "lastSeenAt">, now: number): string {
  switch (k.rosterStatus) {
    case "current":
      if (k.rosterSequence == null || !Number.isSafeInteger(k.rosterSequence) || k.rosterSequence < 0
          || k.rosterAppliedSequence !== k.rosterSequence) return "Roster confirmation unavailable";
      if (k.status !== "online" || !Number.isSafeInteger(k.lastSeenAt) || k.lastSeenAt === null
          || now - k.lastSeenAt > C.kioskHealth.onlineMs) return "Roster confirmation may be out of date";
      return "";
    case "pending": return "Waiting for the kiosk to confirm the latest roster";
    case "conflict": return "Roster conflict. Reconcile the kiosk and server before continuing";
    case "unauthorized": return "No active credential. Uploads and roster updates are blocked";
    default: return "Roster confirmation unavailable";
  }
}

const MAX_H = C.shift.maxShiftHours;
const minutes = (ms: number) => Math.round(ms / 60_000);

export const ROLE_TEXT: Record<Role, string> = { admin: "Admin", supervisor: "Supervisor", viewer: "Viewer" };
export const ROLE_HELP: Record<Role, string> = {
  admin: "Everything, including accounts, kiosks and schedules",
  supervisor: "Review, fix records, sign off days and add workers",
  viewer: "Read only",
};

export const ARRIVAL_TEXT: Record<ArrivalStatus, string> = {
  on_time: "On time",
  late: "Late",
  missing: "Missing",
  not_yet_due: "Not due yet",
  no_arrival_checks: "New starter",
  unscheduled: "No schedule",
};

export const DIRECTION_TEXT: Record<KioskDirection, string> = {
  in: "Clock-in only",
  out: "Clock-out only",
  auto: "Clock-in and out",
};

export const KIOSK_WARNING_TEXT: Record<KioskWarning, string> = {
  stale: `No contact for over ${minutes(C.kioskHealth.onlineMs)} min`,
  offline: `No contact for over ${minutes(C.kioskHealth.staleMs)} min`,
  never: "Has never connected",
  device_fault: "Can't scan faces",
  queued_punches: "Scans waiting to upload",
  clock_skew: `Clock is off by more than ${minutes(C.clock.maxSkewMs)} min`,
};

export const DEGRADED_TEXT: Record<DegradedReason, string> = {
  camera_error: "No camera picture. Check that the camera isn't covered or unplugged",
  model_error: "Face model failed to load",
  no_roster: "No workers loaded yet",
  model_version_mismatch: "Face model doesn't match the server",
  liveness_required_unavailable: "Photo check is required but not available",
  clock_unsynced: "Clock not synchronized",
  upload_quarantine: "Some scans were refused by the server",
};

/** Why the server refused a punch a kiosk still holds (CONTRACT 6.4 row codes). */
export const REJECTED_CODE_TEXT: Record<string, string> = {
  PIN_INVALID: "wrong supervisor PIN",
  PIN_LOCKED: "too many wrong PINs at this kiosk",
  PIN_REQUIRED: "no PIN sent (old kiosk software)",
  PIN_SEAL_INVALID: "PIN could not be read",
  PIN_CHECK_UNAVAILABLE: "the server can't check PINs (no PIN sealing key)",
  SUPERVISOR_NOT_ALLOWED: "supervisor wasn't allowed to punch at that time",
  UNKNOWN_SUPERVISOR: "unknown supervisor",
  UNKNOWN_WORKER: "unknown worker",
  IMPLAUSIBLE_TIME: "impossible time",
  KEY_CONFLICT: "conflicting duplicate",
  INVALID_ROW: "invalid data",
};

/** "3 manual punches refused: wrong supervisor PIN" */
export function rejectedText(g: RejectedPunchGroup): string {
  const what = `${g.count} ${g.source === "manual" ? "manual punch" : "scan"}${g.count === 1 ? "" : g.source === "manual" ? "es" : "s"}`;
  return `${what} refused: ${REJECTED_CODE_TEXT[g.code] ?? g.code}`;
}

export const WITHHELD_TEXT: Record<WithheldReason, string> = {
  orphan_out: "clock-out without a clock-in",
  repeated_in: "clocked in twice",
  unclosed_in: "no clock-out",
  overlong: `shift over ${MAX_H} h`,
};

export const DECISION_TEXT: Record<AttemptDecision, string> = {
  accepted: "Matched",
  near_miss: "Near miss",
  rejected_unknown: "Not recognized",
  rejected_ambiguous: "Too close to call",
  rejected_liveness: "Failed photo check",
  rejected_quality: "Poor image",
};

export const BLOCKER_TEXT: Record<BlockerId, string> = {
  schedule_coverage: "Workers with a schedule problem",
  not_yet_due: "Workers whose shift hasn't started",
  critical_exceptions: "Critical items still open",
  missing_clock_outs: "Workers still clocked in",
  kiosk_warnings: "Kiosks with a problem",
  recognition_reviews: "Face matches to check",
};

export const EXCEPTION_TITLE: Record<ExceptionType, string> = {
  missing_arrival: "No clock-in",
  late_arrival: "Late",
  missing_clock_out: "Still clocked in",
  scan_sequence: "Scans out of order",
  ambiguous_schedule: "More than one schedule fits",
  unassigned_schedule: "Came in without a schedule",
  unsupported_schedule: "Schedule runs past midnight",
  inactive_worker_scan: "Deactivated worker scanned",
  clock_suspect: "Kiosk clock may be wrong",
  recognition_review: "Uncertain face match",
};

export const REVIEW_ONLY_TEXT: Record<ReviewOnlyReason, string> = {
  late_arrival_evidence: "The kiosk clock-in is the record. Mark it reviewed once you've checked.",
  competing_exit: "A clock-out nearby could close this shift. Check the timeline before adding one.",
  may_be_in_progress: "They may still be working past midnight. Check before adding a clock-out.",
  clock_in_after_scheduled_end:
    "They clocked in after the shift's end time, so there's no clock-out to suggest. Add one by hand if you know it.",
  overlong: "The gap is too long to be one shift. Check whether a clock-in or clock-out is missing.",
  plausible_pair: "This scan could still pair with a nearby one. Check the timeline before removing anything.",
  repeat_crosses_midnight: "The matching scan is on another day. Check the timeline before removing anything.",
  added_by_correction: "This scan was added by a correction. Undo that correction instead.",
  schedule_config: "Fix the schedule on the People page. This clears by itself once one schedule applies.",
  access_review: "Check who used the kiosk. Reactivate the worker if they still work here.",
  clock_review: "Confirm the time with the worker, or fix it with a correction.",
  recognition_review: "Check the match on the Kiosks page. Re-enroll the worker if matches stay uncertain.",
};

/** Short one-line headline for a queue row, e.g. "Late by 12 min". */
export function exceptionHeadline(ex: ExceptionView): string {
  const f = ex.facts;
  switch (ex.type) {
    case "late_arrival":
      return f.minutesLate != null ? `Late by ${f.minutesLate} min` : "Late";
    case "scan_sequence":
      if (f.scanReason === "repeated") return "Scanned twice in a row";
      if (f.scanReason === "orphan_out") return "Clock-out without a clock-in";
      if (f.scanReason === "overlong") return `Clock-out over ${MAX_H} h after clock-in`;
      return EXCEPTION_TITLE.scan_sequence;
    case "recognition_review":
      return f.decision === "near_miss" ? "Face almost matched" : "Matched, but another face was close";
    default:
      return EXCEPTION_TITLE[ex.type];
  }
}

/** Why the system flagged it, in one or two plain sentences. */
export function exceptionWhy(ex: ExceptionView, tz: string): string {
  const f = ex.facts;
  const start = f.scheduledStart ? formatWallTime(f.scheduledStart) : "the start time";
  const end = f.scheduledEnd ? formatWallTime(f.scheduledEnd) : "the end time";
  const at = ex.firstSeenAt != null ? formatTime(ex.firstSeenAt, tz) : null;
  const held = "The day's hours are held back until it's fixed.";
  switch (ex.type) {
    case "missing_arrival":
      return `The shift started at ${start} and there's no clock-in.`;
    case "late_arrival": {
      const base = `First clock-in${at ? ` at ${at}` : ""} was ${f.minutesLate ?? "some"} min after the ${start} start.`;
      return ex.severity === "critical" ? `${base} ${C.shift.lateCriticalMinutes} min or more counts as critical.` : base;
    }
    case "missing_clock_out":
      return `Clocked in${at ? ` at ${at}` : ""}, the shift ended at ${end}, and there's no clock-out.`;
    case "scan_sequence":
      if (f.scanReason === "repeated") {
        const second = ex.lastSeenAt != null ? formatTime(ex.lastSeenAt, tz) : null; // firstSeenAt is the earlier scan
        return `Two scans of the same kind in a row${second ? ` (second at ${second})` : ""}. ${held}`;
      }
      if (f.scanReason === "orphan_out") return `The day starts with a clock-out${at ? ` at ${at}` : ""}, with no clock-in before it. ${held}`;
      return `This clock-out is more than ${MAX_H} hours after the clock-in, so it can't close that shift. ${held}`;
    case "ambiguous_schedule":
      return `${f.candidateScheduleIds?.length ?? "Several"} schedules apply${ex.department ? ` to ${ex.department}` : ""} on this day, so late and missing checks are off until only one does.`;
    case "unassigned_schedule":
      return `They came in, but no schedule applies${ex.department ? ` to ${ex.department}` : ""} on this day.`;
    case "unsupported_schedule":
      return `${f.scheduleName ? `"${f.scheduleName}"` : "This schedule"} was brought over from the old system and ends the next day. Schedules must start and end on the same day.`;
    case "inactive_worker_scan":
      return `This worker was deactivated${f.deactivatedAt != null ? ` ${formatDateTime(f.deactivatedAt, tz)}` : ""} but was recognized at ${ex.kioskName ?? "a kiosk"}${at ? ` at ${at}` : ""} afterward.`;
    case "clock_suspect":
      return `${ex.kioskName ?? "The kiosk"}'s clock wasn't trustworthy when this scan${at ? ` (${at})` : ""} was recorded. The time is kept, but confirm it.`;
    case "recognition_review":
      return f.decision === "near_miss"
        ? `At ${ex.kioskName ?? "a kiosk"}${at ? ` at ${at}` : ""}, a face scored just under the match cutoff.`
        : `Matched ${ex.workerName ?? "a worker"}${at ? ` at ${at}` : ""}, but another enrolled face scored almost as high${f.margin != null ? ` (gap ${f.margin.toFixed(2)})` : ""}.`;
  }
}

export function suggestionLabel(ex: ExceptionView, tz: string): string | null {
  const s = ex.suggestion;
  if (s.action === "add_in") return `Add clock-in at ${formatTime(s.at, tz)}`;
  if (s.action === "add_out") return `Add clock-out at ${formatTime(s.at, tz)}`;
  if (s.action === "void") return "Remove this scan";
  return null;
}

export function suggestionHelp(ex: ExceptionView): string {
  const s = ex.suggestion;
  if (s.action === "review_only") return REVIEW_ONLY_TEXT[s.why];
  if (s.action === "void") return "The scan stays on record but stops counting toward hours.";
  return "Adds a corrected punch. The original kiosk record is kept.";
}
