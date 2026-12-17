// Return/argument shapes of every public Convex function the dashboard calls (the A <-> D contract).
// FROZEN: owner is the architect. Builder A annotates each handler's return type with these types;
// builder D consumes them through the generated `api` object. See CONTRACT.md section 5.
import type {
  ArrivalStatus,
  AttemptDecision,
  BlockerId,
  CloseoutSnapshot,
  CloseoutStatus,
  CorrectionAction,
  DegradedReason,
  EpochMs,
  ExceptionFacts,
  ExceptionStatus,
  ExceptionType,
  FactoryDate,
  Id,
  KioskDirection,
  KioskStatus,
  KioskWarning,
  LivenessEvidence,
  Presence,
  PunchRef,
  PunchSource,
  PunchType,
  RejectedPunchGroup,
  Role,
  ScheduleAssignmentKind,
  Severity,
  ShiftInterval,
  SignedEvidence,
  Suggestion,
  WallTime,
  WithheldReason,
} from "./types";

/** Error payload of every ConvexError thrown by a public function: `new ConvexError<ApiError>({...})`. */
export interface ApiError {
  code: ApiErrorCode;
  message: string;
  /** QUALITY_REJECTED carries QualityRejection; other codes omit it. */
  details?: QualityRejection;
}

export type ApiErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "PASSWORD_CHANGE_REQUIRED"
  | "NOT_FOUND"
  | "INVALID_ARGUMENT"
  | "EXCEPTION_CHANGED"
  | "CORRECTION_CONFLICT"
  | "CLOSEOUT_REVISION_CONFLICT"
  | "CLOSEOUT_BLOCKERS_CHANGED"
  | "CLOSEOUT_REVIEW_CHANGED"
  | "CLOSEOUT_ACK_REQUIRED"
  | "EMPLOYEE_ID_TAKEN"
  | "QUALITY_REJECTED"
  | "MODEL_VERSION_MISMATCH"
  | "CONSENT_STALE"
  | "LAST_ADMIN"
  | "TIMEZONE_LOCKED"
  | "RATE_LIMITED";

// ---------------------------------------------------------------- members / settings

export interface MeView {
  memberId: Id<"members">;
  email: string;
  name: string;
  role: Role;
  mustChangePassword: boolean;
  hasKioskPin: boolean;
  /** Set before kiosks got a lossy verifier: kiosks ignore it until it is set again. */
  kioskPinMustBeReset: boolean;
}

export interface MemberRow {
  memberId: Id<"members">;
  email: string;
  name: string;
  role: Role;
  active: boolean;
  hasKioskPin: boolean;
  /** Set before kiosks got a lossy verifier: kiosks ignore it until it is set again. */
  kioskPinMustBeReset: boolean;
  createdAt: EpochMs;
}

export interface FactorySettingsView {
  factoryName: string;
  timezone: string;
  /** false once any punch exists (R-TZ-02). */
  timezoneEditable: boolean;
  modelVersion: string;
}

// ---------------------------------------------------------------- today

export interface TodayWorkerRow {
  workerId: Id<"workers">;
  name: string;
  department: string;
  scheduleName: string | null;
  scheduledStart: WallTime | null;
  scheduledEnd: WallTime | null;
  arrival: ArrivalStatus;
  minutesLate: number | null;
  presence: Presence;
  firstInAt: EpochMs | null;
  lastPunchAt: EpochMs | null;
  lastPunchType: PunchType | null;
  openExceptions: number;
  enrolled: boolean;
}

export type DepartmentCoverage = "covered" | "short" | "critical" | "not_yet_due";

export interface DepartmentRow {
  department: string;
  scheduleName: string;
  scheduledStart: WallTime;
  scheduledEnd: WallTime;
  expected: number;
  present: number;
  late: number;
  missing: number;
  notYetDue: number;
  status: DepartmentCoverage;
}

export interface AttentionItem {
  kind: "exception" | "kiosk" | "closeout" | "purge" | "enrollment" | "system";
  severity: Severity;
  /** Plain-language one-liner composed by the backend. */
  label: string;
  /** Dashboard route to act on it, e.g. "/review?date=2026-12-09&exception=<id>". */
  href: string;
  count: number;
}

export interface TodayView {
  date: FactoryDate;
  timezone: string;
  counts: {
    expected: number;
    present: number;
    late: number;
    missing: number;
    notYetDue: number;
    clockedOut: number;
    attended: number;
    unscheduledIn: number;
  };
  workers: TodayWorkerRow[];
  departments: DepartmentRow[];
  attention: AttentionItem[];
  kiosks: KioskSummary[];
  computedAt: EpochMs;
}

export type RosterStatus = "current" | "pending" | "conflict" | "unauthorized";

export interface KioskSummary {
  rosterSequence?: number;
  rosterAppliedSequence?: number | null;
  rosterStatus?: RosterStatus;
  kioskId: Id<"kiosks">;
  name: string;
  status: KioskStatus;
  warnings: KioskWarning[];
  lastSeenAt: EpochMs | null;
  /** Refused punches the kiosk still holds (not a KioskWarning: it never blocks a closeout). */
  rejectedPunches: RejectedPunchGroup[];
}

// ---------------------------------------------------------------- review: exceptions

export interface ExceptionView {
  exceptionId: Id<"exceptions">;
  factoryDate: FactoryDate;
  type: ExceptionType;
  severity: Severity;
  status: ExceptionStatus;
  evidenceKey: string;
  workerId: Id<"workers"> | null;
  workerName: string | null;
  department: string | null;
  kioskId: Id<"kiosks"> | null;
  kioskName: string | null;
  facts: ExceptionFacts;
  suggestion: Suggestion;
  firstSeenAt: EpochMs | null;
  lastSeenAt: EpochMs | null;
  reviewNote: string | null;
  reviewedByName: string | null;
  reviewedAt: EpochMs | null;
}

export interface EvidencePunch {
  ref: PunchRef;
  punchId: Id<"punches"> | null;
  correctionId: Id<"corrections"> | null;
  type: PunchType;
  occurredAt: EpochMs;
  factoryDate: FactoryDate;
  source: PunchSource | "correction";
  kioskName: string | null;
  score: number | null;
  voided: boolean;
  clockSuspect: boolean;
}

export interface ExceptionDetail {
  exception: ExceptionView;
  /** The worker's effective and voided punches for factoryDate-1 .. factoryDate+1, chronological. */
  punches: EvidencePunch[];
  corrections: CorrectionView[];
  shift: ShiftView | null;
}

export interface ExceptionCounts {
  date: FactoryDate;
  open: number;
  critical: number;
  /** Oldest factory date in the last 14 days without a completed closeout, if any. */
  oldestUnclosedDate: FactoryDate | null;
}

// ---------------------------------------------------------------- corrections

export interface CorrectionView {
  correctionId: Id<"corrections">;
  workerId: Id<"workers">;
  workerName: string;
  factoryDate: FactoryDate;
  action: CorrectionAction;
  occurredAt: EpochMs | null;
  punchId: Id<"punches"> | null;
  punchOccurredAt: EpochMs | null;
  reason: string;
  exceptionId: Id<"exceptions"> | null;
  /** null for viewers. */
  actorName: string | null;
  createdAt: EpochMs;
  reversed: boolean;
  reversalReason: string | null;
  reversedByName: string | null;
  reversedAt: EpochMs | null;
}

// ---------------------------------------------------------------- closeouts

export interface BlockerView {
  id: BlockerId;
  count: number;
  /** Cleared by acknowledgement (only true when the stored acknowledgement matches blockerDigest). */
  acknowledged: boolean;
  href: string;
}

export type EvidenceComparison =
  | { status: "not_applicable"; reason?: "legacy" }
  | { status: "unchanged"; signed: SignedEvidence; current: SignedEvidence }
  | { status: "changed"; signed: SignedEvidence; current: SignedEvidence };

export interface CloseoutHistoryRow {
  action: "complete" | "reopen";
  actorName: string;
  at: EpochMs;
  notes: string | null;
}

export interface CloseoutView {
  date: FactoryDate;
  status: CloseoutStatus | "none";
  revision: number | null;
  notes: string | null;
  acknowledged: boolean;
  /** true when an acknowledgement exists but blockers changed since. */
  acknowledgementStale: boolean;
  blockers: BlockerView[];
  blockerDigest: string;
  /** Present only for editable days within the evidence limit. Never stored. */
  reviewDigest?: string;
  canComplete: boolean;
  current: CloseoutSnapshot;
  signed: CloseoutSnapshot | null;
  evidence: EvidenceComparison;
  completedAt: EpochMs | null;
  completedByName: string | null;
  history: CloseoutHistoryRow[];
}

export interface CloseoutListRow {
  date: FactoryDate;
  status: CloseoutStatus | "none";
  openExceptions: number;
  criticalExceptions: number;
  completedAt: EpochMs | null;
}

// ---------------------------------------------------------------- people

export interface WorkerRow {
  /** Only on the admin list including inactive workers. Required for reviewed deactivation. */
  rosterSequence?: number;
  workerId: Id<"workers">;
  name: string;
  employeeId: string | null;
  department: string;
  active: boolean;
  enrolled: boolean;
  /** true when the stored template's modelVersion differs from the current one. */
  needsReenroll: boolean;
  templateUpdatedAt: EpochMs | null;
  biometricsPurgedAt: EpochMs | null;
}

export interface WorkerDetail extends WorkerRow {
  rosterSequence: number;
  joinedAt: EpochMs;
  deactivatedAt: EpochMs | null;
  consentAt: EpochMs | null;
  /** "dashboard" | "kiosk" | null */
  enrolledVia: "dashboard" | "kiosk" | null;
  scheduleToday: { scheduleId: Id<"schedules">; name: string; start: WallTime; end: WallTime } | null;
  assignmentToday: ScheduleAssignmentKind;
}

export interface ScheduleRow {
  scheduleId: Id<"schedules">;
  name: string;
  days: number[];
  start: WallTime;
  end: WallTime;
  department: string | null;
  /** false for imported same-day-violating rows (R-SCHED-01); they raise unsupported_schedule. */
  supported: boolean;
  assignedWorkers: number;
}

export interface SaveTemplateResult {
  workerId: Id<"workers">;
  templateUpdatedAt: EpochMs;
  keptIndexes: number[];
}

/** workers.importRoster: one sheet row as previewed (domain/roster.ts planImport). */
export interface RosterImportRow {
  /** Caller's row key, echoed in the result (the sheet row number). */
  key: number;
  name: string;
  /** null: none for a new worker, keep the current one for a matched worker. */
  employeeId: string | null;
  /** null: "" for a new worker, keep the current one for a matched worker. */
  department: string | null;
  /** The worker the preview matched, or null for a new worker. A different server-side match skips the row. */
  match: Id<"workers"> | null;
  /** The preview showed an inactive match and the user opted in to reactivate it (admin only). */
  reactivate: boolean;
}

export interface RosterImportResult {
  key: number;
  /** skipped: the row no longer matches the preview, or is a problem; failed: the same check `create`/`update` refuse. */
  status: "created" | "updated" | "unchanged" | "skipped" | "failed";
  workerId: Id<"workers"> | null;
  reactivated: boolean;
  code: ApiErrorCode | null;
  message: string | null;
}

/** kioskEnrollments.list: a kiosk enrollment waiting for approval (R-PIN-04). Worker fields are the new worker's, or the current worker's. */
export interface PendingEnrollmentView {
  pendingId: Id<"pendingEnrollments">;
  /** null for a new worker */
  workerId: Id<"workers"> | null;
  isNew: boolean;
  name: string;
  employeeId: string | null;
  department: string;
  kioskName: string;
  /** the member whose PIN was used at the kiosk */
  supervisorName: string;
  submittedAt: EpochMs;
  expiresAt: EpochMs;
  /** false when the viewer is that member: someone else must approve */
  canApprove: boolean;
  needsRecapture?: boolean;
}

/** data of ConvexError code QUALITY_REJECTED */
export interface QualityRejection {
  keptIndexes: number[];
  disagreeingPairs: [number, number, number][];
}

// ---------------------------------------------------------------- kiosks

export interface KioskRow {
  rosterStatus?: RosterStatus;
  rosterSequence?: number;
  kioskId: Id<"kiosks">;
  name: string;
  location: string;
  direction: KioskDirection;
  active: boolean;
  status: KioskStatus;
  warnings: KioskWarning[];
  lastSeenAt: EpochMs | null;
  credential: "none" | "active" | "revoked";
  credentialIssuedAt: EpochMs | null;
  health: {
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
    reportedAt: EpochMs;
  } | null;
  clock: { offsetMs: number; ntpSynced: boolean; observedAt: EpochMs } | null;
  rosterAppliedSequence: number | null;
  /** true when a biometric purge is not yet confirmed by this kiosk (R-BIO-04). */
  purgePending: boolean;
  settings: {
    livenessRequired: boolean;
    matchThreshold: number | null;
    minMargin: number | null;
  };
}

/** pinSealing.status: can the server check manual-punch PINs (CONTRACT 6.4)? */
export interface PinSealingStatus {
  configured: boolean;
  /** why not: env var unset, not a private RSA JWK, or a modulus under pin.sealing.minModulusBits */
  problem: "missing" | "invalid" | "too_small" | null;
}

export interface IssuedCredential {
  kioskId: Id<"kiosks">;
  /** Plaintext token, shown once. Format: credentialPrefix + 43 base64url chars. */
  token: string;
  issuedAt: EpochMs;
}

export interface AttemptRow {
  attemptId: Id<"recognitionAttempts">;
  kioskId: Id<"kiosks">;
  kioskName: string;
  occurredAt: EpochMs;
  decision: AttemptDecision;
  candidateWorkerId: Id<"workers"> | null;
  candidateName: string | null;
  bestScore: number | null;
  secondScore: number | null;
  margin: number | null;
  threshold: number;
  minMargin: number;
  liveness: LivenessEvidence | "failed";
  punchId: Id<"punches"> | null;
}

export interface AttemptStats {
  total: number;
  byDecision: Record<AttemptDecision, number>;
  /** Histogram of bestScore for accepted + near_miss, 20 buckets over [0,1). */
  scoreBuckets: number[];
  lowMarginAccepted: number;
}

export interface AttemptsView {
  date: FactoryDate;
  /** Newest first, at most `records.maxDayRows`; the stats cover the same rows. */
  attempts: AttemptRow[];
  stats: AttemptStats;
  /** The day has more attempts than `records.maxDayRows`; only the newest are shown. */
  truncated: boolean;
}

// ---------------------------------------------------------------- records

export interface PunchRow {
  ref: PunchRef;
  punchId: Id<"punches"> | null;
  correctionId: Id<"corrections"> | null;
  workerId: Id<"workers">;
  workerName: string;
  employeeId: string | null;
  department: string;
  type: PunchType;
  occurredAt: EpochMs;
  factoryDate: FactoryDate;
  source: PunchSource | "correction";
  kioskName: string | null;
  supervisorName: string | null;
  score: number | null;
  liveness: LivenessEvidence | null;
  voided: boolean;
  clockSuspect: boolean;
}

export interface ShiftView {
  workerId: Id<"workers">;
  factoryDate: FactoryDate;
  intervals: ShiftInterval[];
  openInAt: EpochMs | null;
  hoursMs: number | null;
  withheld: WithheldReason[];
  overnightFrom: FactoryDate | null;
  arrival: ArrivalStatus;
  minutesLate: number | null;
}

/** One CSV row: worker x factoryDate (R-HOURS-*). */
export interface HoursRow {
  factoryDate: FactoryDate;
  workerId: Id<"workers">;
  employeeId: string | null;
  name: string;
  department: string;
  firstInAt: EpochMs | null;
  lastOutAt: EpochMs | null;
  /** null = withheld; see withheld[] */
  hoursMs: number | null;
  withheld: WithheldReason[];
  overnightFrom: FactoryDate | null;
  /**
   * Still clocked in and not overdue yet: the only reason hours are withheld is today's open clock-in, it is under
   * `shift.maxShiftHours` old, and no "still clocked in" exception was raised (R-EXC-MCO-01, R-HOURS-05).
   */
  inProgress: boolean;
}

/** One page of the hours export; `cursor` null = the last page (CONTRACT 5.5). */
export interface HoursPage {
  rows: HoursRow[];
  cursor: string | null;
}

/** Tracked recompute chains (R-SYS-01): `stopped` ones failed or were canceled and no longer block closeout. */
export interface RecomputeStatusView {
  running: number;
  stopped: number;
  /** When the oldest stopped chain last made progress. */
  stoppedSince: EpochMs | null;
}
