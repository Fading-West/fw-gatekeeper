// Shared domain types for FW Gatekeeper v2. Used by convex/ (backend) and web/ (dashboard).
// FROZEN: owner is the architect. Builders A and D must not change shapes; request changes.
// Ids use convex/values' GenericId so this file never depends on convex/_generated.
// GenericId<"workers"> is the same type as Id<"workers"> from convex/_generated/dataModel.
import type { GenericId } from "convex/values";

export type Id<T extends string> = GenericId<T>;

/** Milliseconds since the Unix epoch (UTC instant). */
export type EpochMs = number;
/** Factory-local calendar date "YYYY-MM-DD" in the factory timezone setting. */
export type FactoryDate = string;
/** Factory-local wall-clock time "HH:MM" (24h). */
export type WallTime = string;

export type Role = "admin" | "supervisor" | "viewer";

// ---------------------------------------------------------------- punches

export type PunchType = "in" | "out";
/** face = recognized at kiosk; manual = supervisor PIN at kiosk; import = v1 history. */
export type PunchSource = "face" | "manual" | "import";
/** Liveness evidence at capture. A failed check never produces a punch. */
export type LivenessEvidence = "passed" | "not_checked";
/** suspect = see rules R-CLOCK-*; evidence is kept but flagged. */
export type ClockTrust = "ok" | "suspect";

/** Immutable raw punch (one row in `punches`). Never edited or deleted. */
export interface Punch {
  _id: Id<"punches">;
  workerId: Id<"workers">;
  /** null only for source "import" rows whose v1 kiosk is unknown. */
  kioskId: Id<"kiosks"> | null;
  type: PunchType;
  source: PunchSource;
  occurredAt: EpochMs;
  receivedAt: EpochMs;
  /** Computed once at ingest from occurredAt + factory timezone. Never recomputed. */
  factoryDate: FactoryDate;
  /** Kiosk-generated UUID, unique per kiosk. */
  idempotencyKey: string;
  score: number | null;
  margin: number | null;
  liveness: LivenessEvidence;
  /** Set for source "manual": the supervisor whose PIN authorized it. */
  supervisorId: Id<"members"> | null;
  clockTrust: ClockTrust;
  modelVersion: string | null;
}

/**
 * A punch reference that is stable across recomputes:
 * "p:<punchId>" for raw punches, "c:<correctionId>" for punches added by a correction.
 */
export type PunchRef = `p:${string}` | `c:${string}`;

export type EffectiveSource = PunchSource | "correction";

/** Raw punches minus active voids, plus active add-corrections. Input to the engine. */
export interface EffectivePunch {
  ref: PunchRef;
  workerId: Id<"workers">;
  type: PunchType;
  occurredAt: EpochMs;
  factoryDate: FactoryDate;
  source: EffectiveSource;
  kioskId: Id<"kiosks"> | null;
  clockTrust: ClockTrust;
}

// ---------------------------------------------------------------- corrections

export type CorrectionAction = "add_in" | "add_out" | "void";

export interface CorrectionReversal {
  reason: string;
  actorId: Id<"members">;
  at: EpochMs;
}

/** Overlay row. Active while `reversal` is null. Reversal is set at most once. */
export interface Correction {
  _id: Id<"corrections">;
  workerId: Id<"workers">;
  factoryDate: FactoryDate;
  action: CorrectionAction;
  /** add_in / add_out only. Its factory date must equal factoryDate. */
  occurredAt: EpochMs | null;
  /** void only: the raw punch being voided. */
  punchId: Id<"punches"> | null;
  reason: string;
  exceptionId: Id<"exceptions"> | null;
  actorId: Id<"members">;
  createdAt: EpochMs;
  reversal: CorrectionReversal | null;
}

// ---------------------------------------------------------------- schedules

export interface ScheduleDef {
  _id: Id<"schedules">;
  name: string;
  /** 0 = Sunday ... 6 = Saturday. */
  days: number[];
  start: WallTime;
  end: WallTime;
  /** null = default tier (applies to workers whose department has no schedule). */
  department: string | null;
  active: boolean;
}

export type ScheduleAssignmentKind = "unique" | "none" | "ambiguous" | "unsupported";

// ---------------------------------------------------------------- shifts (worker-day)

export interface ShiftInterval {
  inRef: PunchRef;
  outRef: PunchRef;
  inAt: EpochMs;
  outAt: EpochMs;
  durationMs: number;
}

/** Why hours for a worker-day are withheld (R-HOURS-02). */
export type WithheldReason = "orphan_out" | "repeated_in" | "unclosed_in" | "overlong";

/** R-ATT-*: arrival judgement for the worker-day. */
export type ArrivalStatus =
  | "on_time"
  | "late"
  | "missing"
  | "not_yet_due"
  /** Joined after the shift start but has punches: punches kept, arrival never judged. */
  | "no_arrival_checks"
  /** No unique supported schedule for this worker and date. */
  | "unscheduled";

export type Presence = "in" | "out" | "none";

/** One stored row per (worker, factoryDate). Recomputed by the engine; stable _id. */
export interface Shift {
  _id: Id<"shifts">;
  workerId: Id<"workers">;
  factoryDate: FactoryDate;
  /** Intervals whose clock-in is on factoryDate (R-PAIR-08). */
  intervals: ShiftInterval[];
  /** Clock-in on factoryDate still open at compute time, if any. */
  openInRef: PunchRef | null;
  openInAt: EpochMs | null;
  /** Sum of intervals, or null when withheld (R-HOURS-02). */
  hoursMs: number | null;
  withheld: WithheldReason[];
  /** Set when an out on this date closed the previous date's interval (hours counted there). */
  overnightFrom: FactoryDate | null;
  firstInAt: EpochMs | null;
  lastOutAt: EpochMs | null;
  punchCount: number;
  scheduleId: Id<"schedules"> | null;
  assignment: ScheduleAssignmentKind;
  arrival: ArrivalStatus;
  minutesLate: number | null;
  presence: Presence;
  computedAt: EpochMs;
}

// ---------------------------------------------------------------- exceptions

export type ExceptionType =
  | "missing_arrival"
  | "late_arrival"
  | "missing_clock_out"
  | "scan_sequence"
  | "ambiguous_schedule"
  | "unassigned_schedule"
  | "unsupported_schedule"
  | "inactive_worker_scan"
  | "clock_suspect"
  | "recognition_review";

export type Severity = "critical" | "warning" | "info";

/** open/reviewed/ignored are set by people; cleared is set by the engine when evidence no longer produces it. */
export type ExceptionStatus = "open" | "reviewed" | "ignored" | "cleared";

export type ScanSequenceReason = "repeated" | "orphan_out" | "overlong";

export type ReviewOnlyReason =
  | "late_arrival_evidence"
  | "competing_exit"
  | "may_be_in_progress"
  | "clock_in_after_scheduled_end"
  | "overlong"
  | "plausible_pair"
  | "repeat_crosses_midnight"
  | "added_by_correction"
  | "schedule_config"
  | "access_review"
  | "clock_review"
  | "recognition_review";

export type Suggestion =
  | { action: "add_in"; at: EpochMs }
  | { action: "add_out"; at: EpochMs }
  | { action: "void"; punchId: Id<"punches"> }
  | { action: "review_only"; why: ReviewOnlyReason };

/** Structured facts; the UI renders text from type + facts. All fields optional by type. */
export interface ExceptionFacts {
  punchRefs?: PunchRef[];
  scheduleId?: Id<"schedules">;
  scheduleName?: string;
  scheduledStart?: WallTime;
  scheduledEnd?: WallTime;
  minutesLate?: number;
  scanReason?: ScanSequenceReason;
  candidateScheduleIds?: Id<"schedules">[];
  assignmentTier?: "department" | "default" | null;
  attemptId?: Id<"recognitionAttempts">;
  decision?: AttemptDecision;
  margin?: number | null;
  deactivatedAt?: EpochMs;
}

export interface ExceptionReview {
  note: string | null;
  by: Id<"members">;
  at: EpochMs;
}

export interface ExceptionRow {
  _id: Id<"exceptions">;
  /** `${date}:${type}:${workerId}[:${subject}]` or `${date}:recognition_review:${attemptId}`. Unique. */
  key: string;
  factoryDate: FactoryDate;
  type: ExceptionType;
  severity: Severity;
  status: ExceptionStatus;
  /** Status to restore if a cleared exception reappears with the same evidenceKey. */
  statusBeforeClear: ExceptionStatus | null;
  /** Digest of the evidence relevant to a review (R-EXC-04). */
  evidenceKey: string;
  workerId: Id<"workers"> | null;
  kioskId: Id<"kiosks"> | null;
  facts: ExceptionFacts;
  suggestion: Suggestion;
  firstSeenAt: EpochMs | null;
  lastSeenAt: EpochMs | null;
  openedAt: EpochMs;
  clearedAt: EpochMs | null;
  review: ExceptionReview | null;
  updatedAt: EpochMs;
}

// ---------------------------------------------------------------- recognition attempts

export type AttemptDecision =
  | "accepted"
  | "near_miss"
  | "rejected_unknown"
  | "rejected_ambiguous"
  | "rejected_liveness"
  | "rejected_quality";

// ---------------------------------------------------------------- closeouts

export type CloseoutStatus = "open" | "completed" | "reopened";

export interface SignedEvidence {
  version: 2 | 3;
  digest: string;
  punches: number;
  corrections: number;
  crossDay: number;
}

export interface CloseoutSnapshot {
  expected: number;
  attended: number;
  late: number;
  missing: number;
  notYetDue: number;
  openExceptions: number;
  criticalExceptions: number;
  kioskWarnings: number;
  corrections: number;
}

export interface Closeout {
  _id: Id<"closeouts">;
  factoryDate: FactoryDate;
  status: CloseoutStatus;
  revision: number;
  notes: string | null;
  acknowledged: boolean;
  blockerDigest: string | null;
  evidence: SignedEvidence | null;
  snapshot: CloseoutSnapshot | null;
  completedAt: EpochMs | null;
  completedBy: Id<"members"> | null;
  reopenedAt: EpochMs | null;
  updatedAt: EpochMs;
}

export type BlockerId =
  | "schedule_coverage"
  | "not_yet_due"
  | "critical_exceptions"
  | "missing_clock_outs"
  | "kiosk_warnings"
  | "recognition_reviews";

// ---------------------------------------------------------------- kiosks

export type KioskDirection = "in" | "out" | "auto";
export type KioskStatus = "online" | "stale" | "offline" | "never";
export type KioskWarning = "stale" | "offline" | "never" | "device_fault" | "queued_punches" | "clock_skew";
export type DegradedReason =
  | "camera_error"
  | "model_error"
  | "no_roster"
  | "model_version_mismatch"
  | "liveness_required_unavailable"
  | "clock_unsynced"
  | "upload_quarantine";

/** Punches the server refused that a kiosk still holds, grouped by reason (CONTRACT 6.1). */
export interface RejectedPunchGroup {
  /** The server's row code, e.g. PIN_INVALID. */
  code: string;
  source: "face" | "manual";
  count: number;
  lastAt: EpochMs | null;
}

export interface KioskHealth {
  cameraOk: boolean;
  modelOk: boolean;
  livenessAvailable: boolean;
  rosterSize: number;
  queuedPunches: number;
  queuedAttempts: number;
  quarantinedPunches: number;
  rejectedPunches?: RejectedPunchGroup[];
  lastScanAt: EpochMs | null;
  degraded: DegradedReason[];
  softwareVersion: string;
  modelVersion: string;
}
