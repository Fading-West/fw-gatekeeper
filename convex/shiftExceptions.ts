import { mutation, query } from "./_generated/server";
import { ConvexError, v } from "convex/values";
import { listEffectiveAttendanceByFactoryDates } from "./attendance";
import { createActiveKioskResolver } from "./kioskLookup";
import { buildInactiveWorkerScanExceptions } from "./inactiveWorkerScans";
import { listAllRecognitionAttemptsByFactoryDate } from "./recognitionAttempts";
import { assertPortalRole } from "./access";
import { writeAuditLog } from "./audit";
import { getFactoryLocalDateKey, getPreviousFactoryLocalDateKey, getNextFactoryLocalDateKey, isValidFactoryLocalDateKey } from "./localDate";
import { createShiftClock, MAX_PLAUSIBLE_SHIFT_HOURS, pairShiftEvents } from "./attendanceShifts";
import { createRecognitionTimestampSortKey, getRecognitionDisplayTimestamp } from "./recognitionTimestamp";

import { createScheduleMinutesElapsed, createScheduleTimeHasPassed, isSupportedScheduleTimeRange, SCHEDULE_TIME_ERROR } from "./scheduleTimes";
import { resolveScheduleAssignment } from "./scheduleAssignment";
import { buildExceptionSourceFingerprint } from "./exceptionSourceFingerprint";
import { createRosterMembership } from "./rosterMembership";

const LOW_MARGIN_THRESHOLD = 0.08;

type ExceptionStatus = "open" | "reviewed" | "ignored" | "resolved";
type ExceptionSeverity = "critical" | "warning" | "info";
type SuggestedResolutionAction =
  | "review_only"
  | "add_clock_in"
  | "add_clock_out"
  | "void_event"
  | "open_recognition_review";
type SuggestedResolution = {
  action: SuggestedResolutionAction;
  label: string;
  cta: string;
  reason: string;
  corrected_time: string | null;
  original_attendance_id: string | null;
  href: string | null;
  source_href: string | null;
  requires_worker: boolean;
  requires_original_event: boolean;
  can_apply: boolean;
  disabled_reason: string | null;
  source_exception_key: string;
};
type ShiftException = {
  key: string;
  source_fingerprint: string;
  date: string;
  type: string;
  severity: ExceptionSeverity;
  status: ExceptionStatus;
  title: string;
  description: string;
  worker_id: string | null;
  worker_name: string | null;
  department: string | null;
  kiosk_id: string | null;
  kiosk_name: string | null;
  first_seen: string | null;
  last_seen: string | null;
  first_seen_utc?: string | null;
  last_seen_utc?: string | null;
  schedule_name: string | null;
  scheduled_start: string | null;
  scheduled_end: string | null;
  event_count: number;
  attendance_id?: string | null;
  // Effective identities include synthetic corrections even when no raw scan can be voided.
  source_event_ids?: string[];
  source_evidence?: string;
  review_note: string | null;
  reviewed_at: string | null;
  suggested_resolution: SuggestedResolution;
  links: {
    activity_log?: string;
    worker?: string;
    recognition_lab?: string;
    kiosk?: string;
    schedules?: string;
  };
};

function getDayOfWeek(dateKey: string): number {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(year, month - 1, day).getDay();
}

function getMinutesFromTime(value?: string | null): number | null {
  if (!value) return null;
  const match = value.match(/^(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return null;
  return hours * 60 + minutes;
}

function getMinutesFromTimestamp(timestamp?: string | null): number | null {
  if (!timestamp) return null;
  const match = timestamp.match(/T(\d{2}):(\d{2})/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

// Missing clock-out rule. Schedules end on their start date
// (scheduleTimes.ts), so an overnight worker's schedule can end before the
// real shift does. An unpaired clock-in can legitimately end on the NEXT
// factory date when, in factory-local wall time, either:
//   (a) it is at or after the scheduled end: the schedule does not describe
//       this shift, and a clock-out at the scheduled end would precede it; or
//   (b) clock-in + max(scheduled duration, STANDARD_SHIFT_MINUTES) reaches
//       midnight, i.e. a normal-length shift started then runs into the next
//       date (8 h covers schedules truncated at midnight, e.g. 22:00-23:00).
// Such a shift is "possibly in progress" (review-only) until
// MAX_PLAUSIBLE_SHIFT_HOURS after the clock-in. Any other shift is a day
// shift, and after its scheduled end it keeps the one-tap "Add missing
// clock-out" at that end, unless plausible exit evidence exists.
const STANDARD_SHIFT_MINUTES = 8 * 60;
const MINUTES_PER_DAY = 24 * 60;

function getClockInReach(clockInTimestamp: string, schedule: { startTime: string; endTime: string }) {
  const clockIn = getMinutesFromTimestamp(clockInTimestamp);
  const start = getMinutesFromTime(schedule.startTime);
  const end = getMinutesFromTime(schedule.endTime);
  // Unknown times cannot prove a day shift; stay conservative.
  if (clockIn === null || start === null || end === null) return { afterScheduledEnd: false, couldEndNextDate: true };
  const afterScheduledEnd = clockIn >= end;
  const couldEndNextDate = afterScheduledEnd || clockIn + Math.max(end - start, STANDARD_SHIFT_MINUTES) >= MINUTES_PER_DAY;
  return { afterScheduledEnd, couldEndNextDate };
}

function formatTime(value?: string | null) {
  return value || "not set";
}

function titleCase(value: string) {
  return value.replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function normalizeText(value?: string | null) {
  const trimmed = value?.trim();
  return trimmed || undefined;
}

/**
 * Both screens can review or reopen a recognition exception. The latest action wins;
 * an old exception disposition must not undo a newer Recognition Lab review.
 */
function explicitReviewIsNewer(explicitReview: { updatedAt: string } | null | undefined, attemptUpdatedAt: string | null) {
  return Boolean(explicitReview) && (!attemptUpdatedAt || Date.parse(explicitReview!.updatedAt) > Date.parse(attemptUpdatedAt));
}

/** The note the summary shows for a review row, so an omitted note keeps what supervisors see. */
async function currentReviewNote(ctx: any, args: { exceptionKey: string; date: string; type: string }, existing: any) {
  const prefix = `${args.date}:recognition_review:`;
  if (args.type === "recognition_review" && args.exceptionKey.startsWith(prefix)) {
    const attemptId = ctx.db.normalizeId("recognitionAttempts", args.exceptionKey.slice(prefix.length));
    const attempt = attemptId ? await ctx.db.get(attemptId) : null;
    const attemptUpdatedAt = normalizeText(attempt?.updatedAt) || normalizeText(attempt?.reviewedAt) || null;
    if (attempt && !explicitReviewIsNewer(existing, attemptUpdatedAt)) return normalizeText(attempt.reviewedNote);
  }
  return existing?.note;
}

function buildHref(path: string, params: Record<string, string | null | undefined>) {
  const query = Object.entries(params)
    .filter((entry): entry is [string, string] => entry[1] !== null && entry[1] !== undefined && entry[1] !== "")
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");
  return query ? `${path}?${query}` : path;
}

function getActivityLogHref(date: string, workerId?: string | null, attendanceId?: string | null) {
  return buildHref("/log", {
    date,
    worker_id: workerId || null,
    attendance_id: attendanceId || null,
  });
}

function getReviewStatus(review: any): ExceptionStatus {
  if (review?.status === "reviewed" || review?.status === "ignored" || review?.status === "resolved") {
    return review.status;
  }
  return "open";
}

function timeFromTimestamp(value?: string | null) {
  const match = value?.match(/T(\d{2}:\d{2})/);
  return match?.[1] || "";
}

function exceptionTypeLabel(type: string) {
  const labels: Record<string, string> = {
    missing_arrival: "Missing arrival",
    late_arrival: "Late arrival",
    missing_clock_out: "Still clocked in",
    scan_sequence: "Bad scan sequence",
    recognition_review: "Recognition review",
    inactive_worker_scan: "Deactivated worker scan",
  };
  return labels[type] || titleCase(type);
}

function correctionReason(
  exception: Omit<ShiftException, "suggested_resolution">,
  action: "add_clock_in" | "add_clock_out" | "void_event",
  correctedTime?: string | null,
) {
  const worker = exception.worker_name || "Unknown worker";
  const issue = exceptionTypeLabel(exception.type);
  const schedule = exception.schedule_name ? ` on ${exception.schedule_name}` : "";
  const source = `Source exception ${exception.key}.`;

  if (action === "add_clock_in") {
    return `${issue}: supervisor verified ${worker}${schedule} should have a clock-in at ${correctedTime}. ${source}`;
  }

  if (action === "add_clock_out") {
    return `${issue}: supervisor verified ${worker}${schedule} should have a clock-out at ${correctedTime}. ${source}`;
  }

  const sourceEvent = exception.attendance_id ? ` source event ${exception.attendance_id}` : " selected source scan event";
  return `${issue}: supervisor verified ${worker}'s${sourceEvent} should be voided from effective attendance. ${source}`;
}

function reviewReason(exception: Omit<ShiftException, "suggested_resolution">, detail: string) {
  const issue = exceptionTypeLabel(exception.type);
  const worker = exception.worker_name || "Unknown worker";
  return `${issue}: ${detail} for ${worker}. Source exception ${exception.key}.`;
}

function suggestedResolutionBase(exception: Omit<ShiftException, "suggested_resolution">) {
  return {
    corrected_time: null,
    original_attendance_id: null,
    href: exception.links.activity_log || exception.links.recognition_lab || exception.links.kiosk || null,
    source_href: exception.links.activity_log || exception.links.recognition_lab || exception.links.kiosk || null,
    requires_worker: false,
    requires_original_event: false,
    can_apply: false,
    disabled_reason: null,
    source_exception_key: exception.key,
  };
}

function buildSuggestedResolution(exception: Omit<ShiftException, "suggested_resolution">): SuggestedResolution {
  const base = suggestedResolutionBase(exception);
  const workerMissing = !exception.worker_id;
  const workerDisabledReason = "A worker-backed exception is required before an attendance correction can be created.";

  if (exception.type === "unsupported_schedule") {
    return { ...base, action: "review_only", label: "Fix schedule", cta: "Open schedules",
      reason: SCHEDULE_TIME_ERROR, href: exception.links.schedules || null,
      source_href: exception.links.schedules || null, disabled_reason: SCHEDULE_TIME_ERROR };
  }

  if (exception.type === "ambiguous_schedule" || exception.type === "unassigned_schedule") {
    return { ...base, action: "review_only", label: "Review schedule assignment", cta: "Open schedules",
      reason: "No unique schedule supports a schedule-based attendance correction for this worker and date.",
      href: "/schedules", can_apply: false, disabled_reason: "Review the worker's schedule assignment first." };
  }

  if (exception.type === "missing_arrival") {
    const correctedTime = exception.scheduled_start || "06:00";
    return {
      ...base,
      action: "add_clock_in",
      label: "Add missing clock-in",
      cta: "Correct attendance",
      reason: correctionReason(exception, "add_clock_in", correctedTime),
      corrected_time: correctedTime,
      href: null,
      requires_worker: true,
      can_apply: !workerMissing,
      disabled_reason: workerMissing ? workerDisabledReason : null,
    };
  }

  if (exception.type === "missing_clock_out") {
    const correctedTime = exception.scheduled_end || timeFromTimestamp(exception.last_seen) || "14:30";
    return {
      ...base,
      action: "add_clock_out",
      label: "Add missing clock-out",
      cta: "Correct attendance",
      reason: correctionReason(exception, "add_clock_out", correctedTime),
      corrected_time: correctedTime,
      href: null,
      requires_worker: true,
      can_apply: !workerMissing,
      disabled_reason: workerMissing ? workerDisabledReason : null,
    };
  }

  if (exception.type === "scan_sequence") {
    if (!exception.attendance_id) {
      return {
        ...base,
        action: "review_only",
        label: "Review scan sequence",
        cta: "Review source",
        reason: reviewReason(exception, "scan sequence has no raw attendance row to void automatically"),
        requires_worker: true,
        requires_original_event: true,
        disabled_reason: "No original attendance event is available to void; review the source scans before deciding on a correction.",
      };
    }

    return {
      ...base,
      action: "void_event",
      label: "Void mistaken scan",
      cta: "Correct attendance",
      reason: correctionReason(exception, "void_event"),
      corrected_time: timeFromTimestamp(exception.last_seen || exception.first_seen) || null,
      original_attendance_id: exception.attendance_id,
      href: null,
      requires_worker: true,
      requires_original_event: true,
      can_apply: !workerMissing,
      disabled_reason: workerMissing ? workerDisabledReason : null,
    };
  }

  if (exception.type === "late_arrival") {
    return {
      ...base,
      action: "review_only",
      label: "Review late arrival",
      cta: "Review source",
      reason: reviewReason(exception, "late arrival preserves the kiosk clock-in and should be reviewed without rewriting raw evidence"),
      href: exception.links.activity_log || null,
      disabled_reason: "Late arrivals use the kiosk clock-in as evidence; add an audited correction only if separate evidence proves a missing scan.",
    };
  }

  if (exception.type === "inactive_worker_scan") {
    return {
      ...base,
      action: "review_only",
      label: "Review deactivated-worker scan",
      cta: "Review source",
      reason: reviewReason(exception, "a kiosk accepted a scan after deactivation and needs an access review"),
      href: exception.links.activity_log || null,
      disabled_reason: "The scan is kept as door evidence. Confirm whether this person should have access: restore them through enrollment if the deactivation was a mistake, otherwise follow up on the kiosk roster. Use an audited void only if separate evidence shows the scan was not this person.",
    };
  }

  if (exception.type === "recognition_review") {
    return {
      ...base,
      action: "open_recognition_review",
      label: "Open recognition review",
      cta: "Open Recognition Lab",
      reason: reviewReason(exception, "supervisor should review the linked recognition attempt before changing attendance"),
      href: exception.links.recognition_lab || null,
      source_href: exception.links.recognition_lab || exception.links.activity_log || null,
      disabled_reason: exception.links.recognition_lab ? null : "No exact recognition attempt link is available; review the recognition backlog manually.",
    };
  }

  return {
    ...base,
    action: "review_only",
    label: "Review exception",
    cta: "Review source",
    reason: reviewReason(exception, "unknown exception type requires supervisor review before any audited correction"),
    disabled_reason: "This exception type does not have a one-tap audited correction path.",
  };
}

// Bind reviews to relevant evidence. Arrival checks read the date's clock-ins;
// missing exits cannot be affected by next-day scans past the pairing horizon;
// schedule coverage depends only on the worker's schedule and candidates;
// a scan-sequence issue depends on punches up to it (and, for a clock-in, the
// first later clock-out).
// source_fingerprint keeps the full pairing window for correction stale checks.
const SCHEDULE_COVERAGE_TYPES = new Set(["ambiguous_schedule", "unassigned_schedule", "unsupported_schedule"]);
const reviewFingerprints = new WeakMap<ShiftException, string>();
const legacyReviewMatchers = new WeakMap<ShiftException, (fingerprint: string) => boolean>();
const lazyReviewFingerprints = new WeakMap<ShiftException, () => string>();
export function getReviewFingerprint(exception: ShiftException): string {
  return reviewFingerprints.get(exception) ?? lazyReviewFingerprints.get(exception)?.() ?? exception.source_fingerprint;
}

function withReview(exception: ShiftException, review: any, reviewFingerprint = exception.source_fingerprint, legacyReviewMatches?: (fingerprint: string) => boolean): ShiftException {
  // Stable keys and timestamps cannot attribute legacy reviews to this evidence.
  // A full-window match (reviews stored before arrival binding) also proves it,
  // as does an earlier, broader binding whose evidence is still present.
  if (review?.sourceFingerprint !== reviewFingerprint && review?.sourceFingerprint !== exception.source_fingerprint &&
    !(typeof review?.sourceFingerprint === "string" && legacyReviewMatches?.(review.sourceFingerprint))) review = null;
  return {
    ...exception,
    status: getReviewStatus(review),
    review_note: review?.note || null,
    reviewed_at: review?.reviewedAt || null,
  };
}

function createException(input: Omit<ShiftException, "status" | "review_note" | "reviewed_at" | "suggested_resolution" | "source_fingerprint">, reviewOnlyReason?: string): ShiftException {
  const exception: Omit<ShiftException, "suggested_resolution"> = {
    ...input,
    source_fingerprint: "", // Hydrated from effective source evidence below.
    status: "open",
    review_note: null,
    reviewed_at: null,
  };
  const result: ShiftException = {
    ...exception,
    suggested_resolution: buildSuggestedResolution(exception),
  };
  if (reviewOnlyReason) {
    result.suggested_resolution = {
      ...suggestedResolutionBase(exception),
      action: "review_only", label: "Review shift evidence", cta: "Review source",
      reason: reviewReason(exception, reviewOnlyReason), disabled_reason: reviewOnlyReason,
    };
  }
  return result;
}

function summarize(exceptions: ShiftException[]) {
  const open = exceptions.filter((exception) => exception.status === "open");
  const bySeverity = { critical: 0, warning: 0, info: 0 };
  const byType: Record<string, number> = {};
  const byStatus = { open: 0, reviewed: 0, ignored: 0, resolved: 0 };

  for (const exception of exceptions) {
    bySeverity[exception.severity] += 1;
    byType[exception.type] = (byType[exception.type] || 0) + 1;
    byStatus[exception.status] += 1;
  }

  return {
    total: exceptions.length,
    open: open.length,
    critical: open.filter((exception) => exception.severity === "critical").length,
    warning: open.filter((exception) => exception.severity === "warning").length,
    info: open.filter((exception) => exception.severity === "info").length,
    by_severity: bySeverity,
    by_type: byType,
    by_status: byStatus,
  };
}

function attendanceSourceEvidence(events: any[]) {
  return JSON.stringify(events.map(event => [String(event._id), event.eventType, event.timestamp, event.kioskId ?? null]));
}

export async function buildShiftExceptions(ctx: any, date: string) {
  const dayOfWeek = getDayOfWeek(date);
  const scheduleMinutesElapsed = createScheduleMinutesElapsed();
  const rosterMembership = createRosterMembership();
  const now = new Date().toISOString();
  const hasScheduleTimePassed = createScheduleTimeHasPassed(now);
  const previousDate = getPreviousFactoryLocalDateKey(date);
  const nextDate = getNextFactoryLocalDateKey(date);
  const [workers, attendanceByDate, schedules, reviews, recognitionAttempts] = await Promise.all([
    ctx.db
      .query("workers")
      .withIndex("by_active", (q: any) => q.eq("active", true))
      .collect(),
    // One bounded indexed scan for D-1..D+1, partitioned per factory date with
    // corrections, reversals and chronological DST keys applied. Never infer
    // pairs from raw scans.
    listEffectiveAttendanceByFactoryDates(ctx, previousDate, nextDate),
    ctx.db
      .query("schedules")
      .withIndex("by_active", (q: any) => q.eq("active", true))
      .collect(),
    ctx.db
      .query("exceptionReviews")
      .withIndex("by_date", (q: any) => q.eq("date", date))
      .collect(),
    listAllRecognitionAttemptsByFactoryDate(ctx, { date }),
  ]);
  const attendance = attendanceByDate.get(date)!;
  const previousAttendance = attendanceByDate.get(previousDate)!;
  const nextAttendance = attendanceByDate.get(nextDate)!;

  const reviewsByKey = new Map(reviews.map((review: any) => [review.exceptionKey, review]));
  const schedulesByWorker = new Map<string, any>();
  const assignmentsByWorker = new Map<string, any>();
  const recognitionFingerprints = new Map<string, string>();
  const eventsByWorker = new Map<string, any[]>();
  const pairingEventsByWorker = new Map<string, any[]>();
  const scanSequenceReviewEvents = new Map<string, () => any[]>();
  const exceptions: ShiftException[] = [];
  const shiftClock = createShiftClock();

  for (const event of attendance) {
    const events = eventsByWorker.get(event.workerId) || [];
    events.push(event);
    eventsByWorker.set(event.workerId, events);
  }
  for (const event of [...previousAttendance, ...attendance, ...nextAttendance]) {
    const events = pairingEventsByWorker.get(event.workerId) || [];
    events.push(event);
    pairingEventsByWorker.set(event.workerId, events);
  }

  for (const worker of workers) {
    const assignment = resolveScheduleAssignment(worker.department, schedules, dayOfWeek);
    let schedule = assignment.kind === "unique" ? assignment.schedule : null;
    const workerId = String(worker._id);
    const workerEvents = eventsByWorker.get(workerId) || []; // Already chronological.
    const membership = rosterMembership(worker, date, schedule, workerEvents);
    if (membership === "omit") continue;
    const arrivalChecks = membership === "full";
    schedulesByWorker.set(workerId, schedule);
    if (assignment.kind !== "unique") assignmentsByWorker.set(workerId, {
      kind: assignment.kind, tier: assignment.tier, department: worker.department || "",
      candidates: assignment.candidates,
    });
    const clockIns = workerEvents.filter((event) => event.eventType === "clock_in");
    const firstIn = clockIns[0] || null;
    const lastEvent = workerEvents[workerEvents.length - 1] || null;
    const { pairedClockIns, pairedClockOuts, overlongClockOuts, repeatedEvents, plausiblePairEvents, clock } = pairShiftEvents(pairingEventsByWorker.get(workerId) || [], shiftClock);
    const workerName = worker.name || "Unknown worker";
    const department = worker.department || null;
    const baseLinks = {
      activity_log: getActivityLogHref(date, workerId),
      worker: `/workers`,
      schedules: "/schedules",
    };

    if (assignment.kind !== "unique") {
      const ambiguous = assignment.kind === "ambiguous";
      exceptions.push(createException({
        key: `${date}:${ambiguous ? "ambiguous_schedule" : "unassigned_schedule"}:${workerId}`,
        date, type: ambiguous ? "ambiguous_schedule" : "unassigned_schedule", severity: ambiguous ? "critical" : "warning",
        title: `${workerName} has ${ambiguous ? "ambiguous" : "no matching"} schedule coverage`,
        description: ambiguous
          ? `${assignment.candidates.length} ${assignment.tier} schedules match this worker and day: ${assignment.candidates.map(candidate => candidate.name).join(", ")}. No schedule is selected; schedule-based attendance checks are unavailable.`
          : "No active department or default schedule matches this worker and day. This does not establish that the worker was expected; schedule-based attendance checks are unavailable.",
        worker_id: workerId, worker_name: workerName, department,
        kiosk_id: null, kiosk_name: null, first_seen: firstIn?.timestamp || null, last_seen: lastEvent?.timestamp || null,
        schedule_name: null, scheduled_start: null, scheduled_end: null,
        event_count: workerEvents.length, links: baseLinks,
      }));
    }

    if (schedule && !isSupportedScheduleTimeRange(schedule.startTime, schedule.endTime)) {
      exceptions.push(createException({
        key: `${date}:unsupported_schedule:${workerId}`,
        date, type: "unsupported_schedule", severity: "critical",
        title: `${workerName} has an unsupported schedule`,
        description: `${schedule.name}: ${SCHEDULE_TIME_ERROR} Schedule-based attendance checks are unavailable until an administrator fixes the schedule.`,
        worker_id: workerId, worker_name: workerName, department,
        kiosk_id: null, kiosk_name: null,
        first_seen: firstIn?.timestamp || null, last_seen: lastEvent?.timestamp || null,
        schedule_name: schedule.name, scheduled_start: schedule.startTime, scheduled_end: schedule.endTime,
        event_count: workerEvents.length, links: baseLinks,
      }));
      // Keep scan-based checks, but never suggest a same-day correction from this range.
      schedule = null;
    }

    if (arrivalChecks && schedule && !firstIn && hasScheduleTimePassed(date, schedule.startTime)) {
      const key = `${date}:missing_arrival:${workerId}`;
      exceptions.push(createException({
        key,
        date,
        type: "missing_arrival",
        severity: "critical",
        title: `${workerName} has not arrived`,
        description: `${workerName} is expected for ${schedule.name} starting at ${formatTime(schedule.startTime)}, but has no clock-in scan.`,
        worker_id: workerId,
        worker_name: workerName,
        department,
        kiosk_id: null,
        kiosk_name: null,
        first_seen: null,
        last_seen: null,
        schedule_name: schedule.name,
        scheduled_start: schedule.startTime,
        scheduled_end: schedule.endTime,
        event_count: 0,
        attendance_id: null,
        links: baseLinks,
      }));
    }

    if (arrivalChecks && schedule && firstIn) {
      const minutesLate = scheduleMinutesElapsed(date, schedule.startTime, firstIn);
      if (minutesLate !== null && minutesLate > 0) {
        const key = `${date}:late_arrival:${workerId}`;
        exceptions.push(createException({
          key,
          date,
          type: "late_arrival",
          severity: minutesLate >= 30 ? "critical" : "warning",
          title: `${workerName} arrived late`,
          description: `${workerName} clocked in at ${firstIn.timestamp.slice(11, 16)}, after the ${formatTime(schedule.startTime)} scheduled start.`,
          worker_id: workerId,
          worker_name: workerName,
          department,
          kiosk_id: firstIn.kioskId || null,
          kiosk_name: null,
          first_seen: firstIn.timestamp,
          last_seen: firstIn.timestamp,
          schedule_name: schedule.name,
          scheduled_start: schedule.startTime,
          scheduled_end: schedule.endTime,
          event_count: clockIns.length,
          attendance_id: String(firstIn._id).startsWith("correction:") ? null : String(firstIn._id),
          source_event_ids: clockIns.map((event) => String(event._id)),
          source_evidence: attendanceSourceEvidence(clockIns),
          links: {
            ...baseLinks,
            activity_log: getActivityLogHref(date, workerId, String(firstIn._id).startsWith("correction:") ? null : String(firstIn._id)),
          },
        }));
      }
    }

    const unfinishedShift = lastEvent?.eventType === "clock_in" && !pairedClockIns.has(lastEvent);
    if (schedule && unfinishedShift) {
      const shouldFlagMissingClockOut = hasScheduleTimePassed(date, schedule.endTime);
      if (shouldFlagMissingClockOut) {
        // Pairing may refuse a plausible exit (e.g. after a repeated entry across
        // midnight). Inventing an exit would then shorten a real shift.
        const competingExit = plausiblePairEvents.has(lastEvent);
        const reach = getClockInReach(lastEvent.timestamp, schedule);
        // Only a shift that could legitimately end on the next date is treated as
        // possibly in progress; a day shift keeps the scheduled-end suggestion.
        const inProgress = !competingExit && reach.couldEndNextDate && clock.isPlausibleShift(lastEvent, { timestamp: now });
        const clockInTime = lastEvent.timestamp.slice(11, 16);
        const scheduledEnd = formatTime(schedule.endTime);
        const key = `${date}:missing_clock_out:${workerId}`;
        exceptions.push(createException({
          key,
          date,
          type: "missing_clock_out",
          severity: "warning",
          title: `${workerName} is still clocked in`,
          description: competingExit
            ? `${workerName}'s ${clockInTime} clock-in was not paired automatically, but a later clock-out within the ${MAX_PLAUSIBLE_SHIFT_HOURS}-hour window could close it. Review the competing scans before correcting attendance; do not add a clock-out.`
            : inProgress
            ? `${workerName} clocked in at ${clockInTime}${reach.afterScheduledEnd ? `, after the ${scheduledEnd} scheduled end,` : ""} and has no clock-out yet${reach.afterScheduledEnd ? "" : ` after the ${scheduledEnd} scheduled end`}. A shift starting then can run past midnight, so it may still be in progress within the ${MAX_PLAUSIBLE_SHIFT_HOURS}-hour window. Confirm its status and acknowledge it in closeout notes; do not invent an exit punch.`
            : reach.afterScheduledEnd
            ? `${workerName} last scanned in at ${clockInTime}, after the ${scheduledEnd} scheduled end, and has no clock-out within the ${MAX_PLAUSIBLE_SHIFT_HOURS}-hour window. The scheduled end precedes the clock-in, so review the source scans and record the actual exit time.`
            : `${workerName} last scanned in at ${clockInTime} and has no clock-out after the ${scheduledEnd} scheduled end.`,
          worker_id: workerId,
          worker_name: workerName,
          department,
          kiosk_id: lastEvent.kioskId || null,
          kiosk_name: null,
          first_seen: firstIn?.timestamp || lastEvent.timestamp,
          last_seen: lastEvent.timestamp,
          schedule_name: schedule.name,
          scheduled_start: schedule.startTime,
          scheduled_end: schedule.endTime,
          event_count: workerEvents.length,
          attendance_id: String(lastEvent._id).startsWith("correction:") ? null : String(lastEvent._id),
          source_event_ids: workerEvents.map((event) => String(event._id)),
          source_evidence: attendanceSourceEvidence(workerEvents),
          links: {
            ...baseLinks,
            activity_log: getActivityLogHref(date, workerId, String(lastEvent._id).startsWith("correction:") ? null : String(lastEvent._id)),
          },
        }, competingExit
          ? "A later clock-out could close this shift; review the competing scans before adding a clock-out."
          : inProgress ? "The shift may still be in progress; confirm its status before adding a clock-out."
          : reach.afterScheduledEnd ? "The clock-in is after the scheduled end, so the scheduled end cannot be used as its clock-out; review the source scans." : undefined));
      }
    }

    for (let index = 0; index < workerEvents.length; index += 1) {
      const event = workerEvents[index];
      const previous = repeatedEvents.get(event) || workerEvents[index - 1];
      const repeated = repeatedEvents.has(event);
      const firstEventIsOut = index === 0 && event.eventType === "clock_out" && !pairedClockOuts.has(event);
      const overlong = overlongClockOuts.has(event);
      if (!repeated && !firstEventIsOut && !overlong) continue;
      const reviewOnlyReason = overlong
        ? "The interval exceeds the maximum shift; review both punches before correcting attendance."
        : plausiblePairEvents.has(event)
          ? "This punch has a plausible opposite punch; review the competing shift evidence before deciding which scan needs correction."
          : repeated && getFactoryLocalDateKey(previous.timestamp) !== date
            ? "Repeated scans cross midnight; review both days before deciding which scan needs correction."
            : undefined;

      // Use the source ID, including synthetic correction IDs: independent scans
      // can share a timestamp and type. Timestamp-only legacy reviews cannot be
      // safely attributed after later scans/corrections, so they are not reused.
      const key = `${date}:scan_sequence:${workerId}:${event._id}`;
      // Only punches up to this one decide whether and how it is flagged, plus,
      // for a clock-in, the first later clock-out when it could pair (a plausible
      // exit makes the fix review-only). Pairing compares whole milliseconds, so
      // punches in the same millisecond count as earlier. Later unrelated punches
      // must not reopen its review. Collected only when a review needs it: a large
      // repeated-scan day has one exception per scan.
      const windowEvents = pairingEventsByWorker.get(workerId) || [];
      scanSequenceReviewEvents.set(key, () => {
        const instant = clock.instantMs(event);
        const upToEvent = (other: any) => clock.compare(other, event) <= 0 || clock.instantMs(other) <= instant;
        // An exit in the entry's own millisecond is its first candidate exit and
        // already decides pairing; later exits then cannot change it.
        const exitDecided = windowEvents.some(other => other.eventType === "clock_out" && upToEvent(other) && clock.instantMs(other) >= instant);
        const laterClockOut = event.eventType === "clock_in" && !exitDecided
          ? windowEvents.filter(other => other.eventType === "clock_out" && !upToEvent(other))
            .reduce((first: any, other: any) => !first || clock.compare(other, first) < 0 ? other : first, null)
          : null;
        return [
          ...windowEvents.filter(upToEvent),
          ...(laterClockOut && clock.isPlausibleShift(event, laterClockOut) ? [laterClockOut] : []),
        ];
      });
      exceptions.push(createException({
        key,
        date,
        type: "scan_sequence",
        severity: firstEventIsOut || overlong ? "critical" : "warning",
        title: `${workerName} has a scan sequence issue`,
        description: overlong
          ? `${workerName}'s clock-out exceeds the ${MAX_PLAUSIBLE_SHIFT_HOURS}-hour maximum shift. Review both punches; the exit is not automatically a mistaken scan.`
          : firstEventIsOut && plausiblePairEvents.has(event)
            ? `${workerName}'s clock-out has competing scan evidence within the ${MAX_PLAUSIBLE_SHIFT_HOURS}-hour window. Review the possible pairings before correcting attendance.`
            : firstEventIsOut
              ? `${workerName} clocked out without a plausible prior clock-in within the ${MAX_PLAUSIBLE_SHIFT_HOURS}-hour window.`
              : `${workerName} has repeated ${event.eventType.replace("_", " ")} scans without the opposite event between them.`,
        worker_id: workerId,
        worker_name: workerName,
        department,
        kiosk_id: event.kioskId || null,
        kiosk_name: null,
        first_seen: previous?.timestamp || event.timestamp,
        last_seen: event.timestamp,
        schedule_name: schedule?.name || null,
        scheduled_start: schedule?.startTime || null,
        scheduled_end: schedule?.endTime || null,
        event_count: workerEvents.length,
        attendance_id: String(event._id).startsWith("correction:") ? null : String(event._id),
        source_event_ids: [previous, event].filter(Boolean).map((source) => String(source._id)),
        source_evidence: attendanceSourceEvidence([previous, event].filter(Boolean)),
        links: {
          ...baseLinks,
          activity_log: getActivityLogHref(date, workerId, String(event._id).startsWith("correction:") ? null : String(event._id)),
        },
      }, reviewOnlyReason));
    }
  }

  const resolveKiosk = createActiveKioskResolver(ctx);
  const inactiveWorkerScans = await buildInactiveWorkerScanExceptions(ctx, {
    date,
    attendance,
    activeWorkerIds: new Set(workers.map((worker: any) => String(worker._id))),
    resolveKiosk,
    activityLogHref: getActivityLogHref,
  });
  for (const { sourceFingerprint, ...input } of inactiveWorkerScans) {
    // Each inactive scan stands alone; a later scan does not invalidate its review.
    recognitionFingerprints.set(input.key, sourceFingerprint);
    exceptions.push(createException(input));
  }

  const kioskNameCache = new Map<string, string | null>();
  async function resolveKioskName(kioskId?: string | null) {
    if (!kioskId) return null;
    if (kioskNameCache.has(kioskId)) return kioskNameCache.get(kioskId) || null;
    const kiosk = await resolveKiosk(kioskId);
    const name = kiosk?.name || null;
    kioskNameCache.set(kioskId, name);
    return name;
  }

  function recognitionText(attempt: any, serializedKey: string, rawKey: string) {
    return normalizeText(attempt?.[serializedKey]) || normalizeText(attempt?.[rawKey]) || null;
  }

  function recognitionNumber(attempt: any, serializedKey: string, rawKey: string) {
    const serializedValue = attempt?.[serializedKey];
    if (typeof serializedValue === "number" && Number.isFinite(serializedValue)) return serializedValue;
    const rawValue = attempt?.[rawKey];
    if (typeof rawValue === "number" && Number.isFinite(rawValue)) return rawValue;
    return null;
  }

  function recognitionReviewed(attempt: any) {
    return attempt?.reviewed === true || attempt?.reviewed === 1;
  }

  for (const attempt of recognitionAttempts) {
    const decision = String(attempt.decision || "unknown");
    const scoreMargin = recognitionNumber(attempt, "score_margin", "scoreMargin");
    const kioskId = recognitionText(attempt, "kiosk_id", "kioskId");
    const candidateWorkerId = recognitionText(attempt, "candidate_worker_id", "candidateWorkerId");
    const candidateWorkerName = recognitionText(attempt, "candidate_worker_name", "candidateWorkerName");
    const reviewed = recognitionReviewed(attempt);
    const lowMarginAccepted = decision.startsWith("accepted") && scoreMargin !== null && scoreMargin <= LOW_MARGIN_THRESHOLD;
    const riskyDecision =
      decision === "near_miss" ||
      decision === "rejected_unknown" ||
      decision === "unknown" ||
      decision.startsWith("rejected");
    const attemptId = String(attempt.id || attempt._id);
    const key = `${date}:recognition_review:${attemptId}`;
    const sourceFingerprint = buildExceptionSourceFingerprint({
      date, type: "recognition_review", workerId: candidateWorkerId,
      recognitionAttempt: {
        id: attemptId, timestamp: attempt.timestamp, decision, kioskId, candidateWorkerId, scoreMargin,
        bestScore: recognitionNumber(attempt, "best_score", "bestScore"),
        secondBestScore: recognitionNumber(attempt, "second_best_score", "secondBestScore"),
        threshold: recognitionNumber(attempt, "threshold", "threshold"),
        modelVersion: recognitionText(attempt, "model_version", "modelVersion"),
        livenessConfirmed: attempt.liveness_confirmed === 1 ? true : attempt.liveness_confirmed === 0 ? false
          : typeof attempt.livenessConfirmed === "boolean" ? attempt.livenessConfirmed : null,
      },
    });
    recognitionFingerprints.set(key, sourceFingerprint);
    const label = recognitionText(attempt, "reviewed_label", "reviewedLabel") || "confirmed";
    const completed = reviewed && ["confirmed", "corrected", "ignored"].includes(label);
    const attemptReviewedAt = recognitionText(attempt, "reviewed_at", "reviewedAt");
    const attemptUpdatedAt = recognitionText(attempt, "updated_at", "updatedAt") || attemptReviewedAt;
    const storedReview = reviewsByKey.get(key) as { updatedAt: string; sourceFingerprint?: string } | undefined;
    const explicitReview = storedReview?.sourceFingerprint === sourceFingerprint ? storedReview : undefined;
    if (!explicitReviewIsNewer(explicitReview, attemptUpdatedAt)) {
      reviewsByKey.set(key, {
        sourceFingerprint, // Recognition Lab is already bound to this exact attempt.
        status: completed ? (label === "ignored" ? "ignored" : "reviewed") : "open",
        note: recognitionText(attempt, "reviewed_note", "reviewedNote"),
        reviewedAt: completed ? attemptReviewedAt : null,
      });
    }
    if (completed && !lowMarginAccepted && !riskyDecision && !explicitReview) continue;
    const candidate = candidateWorkerName || "Unknown person";
    const kioskName = await resolveKioskName(kioskId);
    exceptions.push(createException({
      key,
      date,
      type: "recognition_review",
      severity: decision === "near_miss" || lowMarginAccepted ? "warning" : "info",
      title: `${candidate} needs recognition review`,
      description: `${decision.replace(/_/g, " ")} at ${kioskId || "unknown kiosk"}${scoreMargin !== null ? ` with ${scoreMargin.toFixed(3)} score margin` : ""}.`,
      worker_id: candidateWorkerId,
      worker_name: candidateWorkerName,
      department: null,
      kiosk_id: kioskId,
      kiosk_name: kioskName,
      first_seen: attempt.timestamp,
      last_seen: attempt.timestamp,
      schedule_name: null,
      scheduled_start: null,
      scheduled_end: null,
      event_count: 1,
      attendance_id: null,
      source_evidence: JSON.stringify([attemptId, decision, candidateWorkerId, scoreMargin,
        recognitionNumber(attempt, "best_score", "bestScore"),
        recognitionNumber(attempt, "second_best_score", "secondBestScore"),
        recognitionNumber(attempt, "threshold", "threshold"),
        recognitionText(attempt, "model_version", "modelVersion"),
        attempt.liveness_confirmed ?? attempt.livenessConfirmed ?? null]),
      links: {
        activity_log: getActivityLogHref(date, candidateWorkerId),
        recognition_lab: buildHref("/calibration/recognition", {
          date,
          review_status: "all",
          attempt_id: attemptId,
        }),
        kiosk: "/kiosks",
      },
    }));
  }

  const attendanceFingerprints = new Map<string, string>();
  const hydrated = exceptions.map((exception) => {
    let source_fingerprint = recognitionFingerprints.get(exception.key);
    if (!source_fingerprint) {
      // Compute each worker/type identity once across the complete pairing window.
      const sourceKey = JSON.stringify([exception.type, exception.worker_id]);
      source_fingerprint = attendanceFingerprints.get(sourceKey);
      if (!source_fingerprint) {
        source_fingerprint = buildExceptionSourceFingerprint({
          date: exception.date, type: exception.type, workerId: exception.worker_id,
          attendanceEvents: pairingEventsByWorker.get(exception.worker_id || "") ?? [],
          schedule: schedulesByWorker.get(exception.worker_id || "") ?? null,
          scheduleAssignment: assignmentsByWorker.get(exception.worker_id || ""),
        });
        attendanceFingerprints.set(sourceKey, source_fingerprint);
      }
    }
    if (SCHEDULE_COVERAGE_TYPES.has(exception.type)) {
      // Coverage describes schedule configuration, not scans: a clock-out or
      // next-day scan must not reopen its review. Schedule and candidate changes do.
      const reviewFingerprint = buildExceptionSourceFingerprint({
        date: exception.date, type: exception.type, workerId: exception.worker_id,
        schedule: schedulesByWorker.get(exception.worker_id || "") ?? null,
        scheduleAssignment: assignmentsByWorker.get(exception.worker_id || ""),
      });
      const reviewed = withReview({ ...exception, source_fingerprint }, reviewsByKey.get(exception.key), reviewFingerprint);
      reviewFingerprints.set(reviewed, reviewFingerprint);
      return reviewed;
    }
    const scanSequenceEvents = scanSequenceReviewEvents.get(exception.key);
    if (exception.type === "scan_sequence" && scanSequenceEvents) {
      let reviewFingerprint: string | undefined;
      const getScanSequenceReviewFingerprint = () => reviewFingerprint ??= buildExceptionSourceFingerprint({
        date: exception.date, type: exception.type, workerId: exception.worker_id,
        attendanceEvents: scanSequenceEvents(),
        schedule: schedulesByWorker.get(exception.worker_id || "") ?? null,
      });
      // Reviews saved before this binding hold the full pairing window as it was
      // then. Later punches append to that window, so the review still proves the
      // bound evidence while it matches a chronological prefix that contains it.
      // Hashed only for a stored review that matches nothing else.
      const legacyReviewMatches = (fingerprint: string) => {
        const window = [...(pairingEventsByWorker.get(exception.worker_id || "") ?? [])].sort(shiftClock.compare);
        const bound = new Set(scanSequenceEvents());
        let length = window.reduce((last, candidate, index) => bound.has(candidate) ? index + 1 : last, 0);
        for (; length < window.length; length += 1) {
          if (buildExceptionSourceFingerprint({
            date: exception.date, type: exception.type, workerId: exception.worker_id,
            attendanceEvents: window.slice(0, length),
            schedule: schedulesByWorker.get(exception.worker_id || "") ?? null,
            scheduleAssignment: assignmentsByWorker.get(exception.worker_id || ""),
          }) === fingerprint) return true;
        }
        return false;
      };
      const review: any = reviewsByKey.get(exception.key);
      const reviewed = withReview({ ...exception, source_fingerprint }, review,
        review && review.sourceFingerprint !== source_fingerprint ? getScanSequenceReviewFingerprint() : undefined, legacyReviewMatches);
      lazyReviewFingerprints.set(reviewed, getScanSequenceReviewFingerprint);
      legacyReviewMatchers.set(reviewed, legacyReviewMatches);
      return reviewed;
    }
    if (exception.type !== "late_arrival" && exception.type !== "missing_arrival" && exception.type !== "missing_clock_out") {
      return withReview({ ...exception, source_fingerprint }, reviewsByKey.get(exception.key));
    }
    const dayEvents = eventsByWorker.get(exception.worker_id || "") ?? [];
    const lastEvent = dayEvents[dayEvents.length - 1];
    const reviewEvents = exception.type === "missing_clock_out"
      ? (pairingEventsByWorker.get(exception.worker_id || "") ?? []).filter(event =>
          // Keep the full prior/current date evidence. Only next-date events
          // beyond the last entry's maximum shift duration are irrelevant.
          getFactoryLocalDateKey(event.timestamp) !== nextDate || shiftClock.isPlausibleShift(lastEvent, event))
      : dayEvents.filter(event => event.eventType === "clock_in");
    const reviewFingerprint = buildExceptionSourceFingerprint({
      date: exception.date, type: exception.type, workerId: exception.worker_id,
      attendanceEvents: reviewEvents,
      schedule: schedulesByWorker.get(exception.worker_id || "") ?? null,
    });
    const reviewed = withReview({ ...exception, source_fingerprint }, reviewsByKey.get(exception.key), reviewFingerprint);
    reviewFingerprints.set(reviewed, reviewFingerprint);
    return reviewed;
  });
  const timestampKey = createRecognitionTimestampSortKey();
  const chronologicalKeys = new Map(hydrated.map(exception =>
    [exception.key, timestampKey(exception.first_seen || "")],
  ));
  hydrated.sort((a, b) => {
    const severityOrder = { critical: 0, warning: 1, info: 2 };
    const statusOrder = { open: 0, reviewed: 1, resolved: 2, ignored: 3 };
    return (
      statusOrder[a.status] - statusOrder[b.status] ||
      severityOrder[a.severity] - severityOrder[b.severity] ||
      chronologicalKeys.get(a.key)!.localeCompare(chronologicalKeys.get(b.key)!) ||
      a.title.localeCompare(b.title)
    );
  });

  // Order by evidence instants, then expose factory wall time for all
  // display/export consumers. Relative-time consumers still need the instant.
  return hydrated.map(exception => {
    if (exception.type !== "recognition_review") return exception;
    const key = timestampKey(exception.first_seen || "");
    const timestampUtc = key ? `${key}Z`.replace(".Z", "Z") : null;
    const timestamp = getRecognitionDisplayTimestamp(exception.first_seen);
    return {
      ...exception,
      first_seen: timestamp,
      last_seen: timestamp,
      first_seen_utc: timestampUtc,
      last_seen_utc: timestampUtc,
    };
  });
}

export const summary = query({
  args: { date: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await assertPortalRole(ctx, ["admin", "enrollment", "viewer"]);
    const date = args.date || getFactoryLocalDateKey(new Date().toISOString())!;
    const exceptions = await buildShiftExceptions(ctx, date);
    return {
      date,
      generated_at: new Date().toISOString(),
      exceptions,
      summary: summarize(exceptions),
    };
  },
});

export const review = mutation({
  args: {
    exceptionKey: v.string(),
    sourceFingerprint: v.optional(v.string()),
    date: v.string(),
    type: v.string(),
    status: v.union(v.literal("open"), v.literal("reviewed"), v.literal("ignored"), v.literal("resolved")),
    note: v.optional(v.string()),
  },
  returns: v.object({
    id: v.id("exceptionReviews"), exceptionKey: v.optional(v.string()), sourceFingerprint: v.string(), date: v.string(), type: v.string(),
    status: v.union(v.literal("open"), v.literal("reviewed"), v.literal("ignored"), v.literal("resolved")),
    note: v.optional(v.string()), reviewedAt: v.optional(v.string()), updatedAt: v.string(),
  }),
  handler: async (ctx, args) => {
    const actor = await assertPortalRole(ctx, ["admin", "enrollment"]);
    if (!isValidFactoryLocalDateKey(args.date)) {
      throw new ConvexError({ code: "INVALID_EXCEPTION_SOURCE", message: "date must be a valid YYYY-MM-DD date." });
    }
    const source = (await buildShiftExceptions(ctx, args.date)).find(exception => exception.key === args.exceptionKey);
    if (!source || source.date !== args.date || source.type !== args.type || source.source_fingerprint !== args.sourceFingerprint) {
      throw new ConvexError({ code: "EXCEPTION_SOURCE_CONFLICT", message: "This exception no longer matches current evidence. Refresh the queue and review its current source." });
    }
    const now = new Date().toISOString();
    const existing = await ctx.db
      .query("exceptionReviews")
      .withIndex("by_key", (q) => q.eq("exceptionKey", args.exceptionKey))
      .first();
    const reviewFingerprint = getReviewFingerprint(source);
    const patch = {
      sourceFingerprint: reviewFingerprint,
      date: source.date,
      type: source.type,
      status: args.status,
      // An omitted note keeps the note currently shown (for recognition reviews, a newer
      // Recognition Lab note wins over an older exceptions note); an empty or whitespace-only note clears it.
      note: args.note === undefined
        ? await currentReviewNote(ctx, args, existing?.sourceFingerprint === reviewFingerprint || existing?.sourceFingerprint === source.source_fingerprint ||
          (typeof existing?.sourceFingerprint === "string" && legacyReviewMatchers.get(source)?.(existing.sourceFingerprint)) ? existing : null)
        : normalizeText(args.note),
      reviewedAt: args.status === "open" ? undefined : now,
      updatedAt: now,
    };

    const id = existing?._id ?? await ctx.db.insert("exceptionReviews", {
      exceptionKey: args.exceptionKey,
      ...patch,
    });
    if (existing) await ctx.db.patch(existing._id, patch);
    await writeAuditLog(ctx, {
      actorUserId: actor.userId, action: "exception.review",
      targetTable: "exceptionReviews", targetId: id,
      details: JSON.stringify({ exceptionKey: args.exceptionKey, date: args.date, type: args.type,
        before: existing ? { date: existing.date, type: existing.type, sourceFingerprint: existing.sourceFingerprint ?? null, status: existing.status, note: existing.note ?? null,
          reviewedAt: existing.reviewedAt ?? null, updatedAt: existing.updatedAt } : null,
        after: { date: patch.date, type: patch.type, sourceFingerprint: patch.sourceFingerprint, status: patch.status, note: patch.note ?? null,
          reviewedAt: patch.reviewedAt ?? null, updatedAt: patch.updatedAt } }),
    });
    return existing ? { id, ...patch } : { id, exceptionKey: args.exceptionKey, ...patch };
  },
});
