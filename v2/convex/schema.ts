// FW Gatekeeper v2 Convex schema. Written by the architect; owned by builder A after handoff.
// Field shapes mirror domain/types.ts (nullable = `T | null`). Changing a shape requires a CONTRACT.md change.
import { authTables } from "@convex-dev/auth/server";
import { defineSchema, defineTable } from "convex/server";
import { v, type Validator } from "convex/values";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const nullable = <T extends Validator<any, "required", any>>(x: T) => v.union(x, v.null());

export const pinVerifier = v.object({
  algorithm: v.literal("pbkdf2-sha256-trunc"),
  iterations: v.number(),
  salt: v.string(), // base64, independent of the hash salt
  bits: v.number(),
  value: v.number(),
});
export const role = v.union(v.literal("admin"), v.literal("supervisor"), v.literal("viewer"));
export const punchType = v.union(v.literal("in"), v.literal("out"));
export const punchSource = v.union(v.literal("face"), v.literal("manual"), v.literal("import"));
export const liveness = v.union(v.literal("passed"), v.literal("not_checked"));
export const clockTrust = v.union(v.literal("ok"), v.literal("suspect"));
export const punchRef = v.string(); // "p:<punchId>" | "c:<correctionId>"
export const correctionAction = v.union(v.literal("add_in"), v.literal("add_out"), v.literal("void"));
export const kioskDirection = v.union(v.literal("in"), v.literal("out"), v.literal("auto"));
export const kioskStatus = v.union(v.literal("online"), v.literal("stale"), v.literal("offline"), v.literal("never"));
export const kioskWarning = v.union(
  v.literal("stale"), v.literal("offline"), v.literal("never"),
  v.literal("device_fault"), v.literal("queued_punches"), v.literal("clock_skew"),
);
export const degradedReason = v.union(
  v.literal("camera_error"), v.literal("model_error"), v.literal("no_roster"),
  v.literal("model_version_mismatch"), v.literal("liveness_required_unavailable"),
  v.literal("clock_unsynced"), v.literal("upload_quarantine"),
);
export const exceptionType = v.union(
  v.literal("missing_arrival"), v.literal("late_arrival"), v.literal("missing_clock_out"),
  v.literal("scan_sequence"), v.literal("ambiguous_schedule"), v.literal("unassigned_schedule"),
  v.literal("unsupported_schedule"), v.literal("inactive_worker_scan"), v.literal("clock_suspect"),
  v.literal("recognition_review"),
);
export const severity = v.union(v.literal("critical"), v.literal("warning"), v.literal("info"));
export const exceptionStatus = v.union(v.literal("open"), v.literal("reviewed"), v.literal("ignored"), v.literal("cleared"));
export const attemptDecision = v.union(
  v.literal("accepted"), v.literal("near_miss"), v.literal("rejected_unknown"),
  v.literal("rejected_ambiguous"), v.literal("rejected_liveness"), v.literal("rejected_quality"),
);
export const reviewOnlyReason = v.union(
  v.literal("late_arrival_evidence"), v.literal("competing_exit"), v.literal("may_be_in_progress"),
  v.literal("clock_in_after_scheduled_end"), v.literal("overlong"), v.literal("plausible_pair"),
  v.literal("repeat_crosses_midnight"), v.literal("added_by_correction"), v.literal("schedule_config"),
  v.literal("access_review"), v.literal("clock_review"), v.literal("recognition_review"),
);
export const suggestion = v.union(
  v.object({ action: v.literal("add_in"), at: v.number() }),
  v.object({ action: v.literal("add_out"), at: v.number() }),
  v.object({ action: v.literal("void"), punchId: v.id("punches") }),
  v.object({ action: v.literal("review_only"), why: reviewOnlyReason }),
);
export const exceptionFacts = v.object({
  punchRefs: v.optional(v.array(punchRef)),
  scheduleId: v.optional(v.id("schedules")),
  scheduleName: v.optional(v.string()),
  scheduledStart: v.optional(v.string()),
  scheduledEnd: v.optional(v.string()),
  minutesLate: v.optional(v.number()),
  scanReason: v.optional(v.union(v.literal("repeated"), v.literal("orphan_out"), v.literal("overlong"))),
  candidateScheduleIds: v.optional(v.array(v.id("schedules"))),
  assignmentTier: v.optional(nullable(v.union(v.literal("department"), v.literal("default")))),
  attemptId: v.optional(v.id("recognitionAttempts")),
  decision: v.optional(attemptDecision),
  margin: v.optional(nullable(v.number())),
  deactivatedAt: v.optional(v.number()),
});
export const shiftInterval = v.object({
  inRef: punchRef, outRef: punchRef, inAt: v.number(), outAt: v.number(), durationMs: v.number(),
});
export const withheldReason = v.union(
  v.literal("orphan_out"), v.literal("repeated_in"), v.literal("unclosed_in"), v.literal("overlong"),
);
export const arrivalStatus = v.union(
  v.literal("on_time"), v.literal("late"), v.literal("missing"), v.literal("not_yet_due"),
  v.literal("no_arrival_checks"), v.literal("unscheduled"),
);
export const closeoutStatus = v.union(v.literal("open"), v.literal("completed"), v.literal("reopened"));
export const closeoutSnapshot = v.object({
  expected: v.number(), attended: v.number(), late: v.number(), missing: v.number(), notYetDue: v.number(),
  openExceptions: v.number(), criticalExceptions: v.number(), kioskWarnings: v.number(), corrections: v.number(),
});
export const signedEvidence = v.object({
  version: v.union(v.literal(2), v.literal(3)), digest: v.string(), punches: v.number(), corrections: v.number(), crossDay: v.number(),
});

// One bounded initial ShiftBoard batch. Bindings stay available after retirement.
export const importState = v.union(v.literal("approved"), v.literal("applied"), v.literal("retired"), v.literal("cancelled"));
export const sourceBinding = v.object({
  sourceId: v.string(), workerId: v.id("workers"), approvedActive: v.boolean(),
  sourceRow: v.optional(v.number()), // Original 1-based workbook row. Present on every v3 binding, absent on legacy ones.
});
export const workbookSource = v.object({
  workbookSha256: v.string(), sheet: v.string(),
  namedRoster: v.optional(v.object({
    roleOnlyRows: v.array(v.number()),
    representedOnce: nullable(v.object({ retainedRow: v.number(), additionalRow: v.number() })),
  })),
});
export const importCoverage = v.object({ scheduled: v.number(), unscheduled: v.number(), inactive: v.number() });

export default defineSchema({
  ...authTables,
  // Builder A: index for the session-expiry cron (R-AUTH-03); shape unchanged.
  authSessions: authTables.authSessions.index("by_expirationTime", ["expirationTime"]),

  // ------------------------------------------------------------ accounts & settings
  members: defineTable({
    userId: v.id("users"),
    email: v.string(), // lowercase, trimmed
    name: v.string(),
    role,
    active: v.boolean(),
    mustChangePassword: v.boolean(),
    /** JWTs for sessions created before this instant are rejected (R-AUTH-03). */
    sessionRevokedAt: nullable(v.number()),
    kioskPin: nullable(v.object({
      algorithm: v.literal("pbkdf2-sha256"),
      iterations: v.number(),
      salt: v.string(), // base64
      hash: v.string(), // base64
      setAt: v.number(),
      /** Lossy kiosk verifier (CONTRACT 6.7). Absent on PINs set before it existed: they must be set again. */
      verifier: v.optional(pinVerifier),
    })),
    /** The PIN this one replaced: still proves manual punches made before `replacedAt` (R-PUNCH-04). */
    kioskPinPrevious: v.optional(nullable(v.object({
      algorithm: v.literal("pbkdf2-sha256"),
      iterations: v.number(),
      salt: v.string(),
      hash: v.string(),
      setAt: v.number(),
      replacedAt: v.number(),
    }))),
    /**
     * Kiosk rights periods (R-PUNCH-04): when the member last became an active admin/supervisor (null while
     * not one; absent = since the account was created), and the last period that ended: from
     * `kioskRightsEndedFrom` (absent/null = account creation) to `kioskRightsEndedAt` (deactivated or made a viewer).
     */
    kioskRightsSince: v.optional(nullable(v.number())),
    kioskRightsEndedFrom: v.optional(nullable(v.number())),
    kioskRightsEndedAt: v.optional(nullable(v.number())),
    /** Unused since kiosk PIN lockouts became per kiosk (`kioskPinFailures`); kept for existing rows. */
    pinFailures: nullable(v.object({ count: v.number(), lockedUntil: nullable(v.number()) })),
    createdAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_email", ["email"])
    .index("by_active_and_role", ["active", "role"]),

  /** Singleton key "factory". */
  settings: defineTable({
    key: v.literal("factory"),
    factoryName: v.string(),
    timezone: v.string(), // IANA, default constants.factory.defaultTimezone
    // Unused since recompute chains are tracked in `recomputeJobs` (a failed chain left these set forever and every
    // forward job wrote this hot singleton); kept optional so older rows validate. Never read.
    scheduleRecompute: v.optional(nullable(v.string())),
    forwardJobs: v.optional(v.number()),
  }).index("by_key", ["key"]),

  /** Singleton key "roster". Incremented in the same transaction as every worker write (R-BIO-03). */
  rosterCounter: defineTable({
    key: v.literal("roster"),
    value: v.number(),
    lastPurgeSequence: nullable(v.number()),
  }).index("by_key", ["key"]),

  auditLog: defineTable({
    actorKind: v.union(v.literal("member"), v.literal("kiosk"), v.literal("system")),
    actorMemberId: nullable(v.id("members")),
    actorKioskId: nullable(v.id("kiosks")),
    action: v.string(), // e.g. "workers.purge", "corrections.create"
    targetTable: v.string(),
    targetId: v.string(),
    reason: nullable(v.string()),
    details: nullable(v.string()), // JSON
    at: v.number(),
  })
    .index("by_table", ["targetTable"]) // creation order, independent of actor wall time
    .index("by_target", ["targetTable", "targetId", "at"])
    .index("by_at", ["at"])
    // Activity feed (CONTRACT 6.8): one bounded scan per allowlisted action.
    .index("by_table_action", ["targetTable", "action", "at"])
    // Device-activity evidence for the one-time import quiet check.
    .index("by_actor_kind", ["actorKind"])
    .index("by_actor_kiosk", ["actorKioskId"]),

  // ------------------------------------------------------------ people
  shiftBoardImports: defineTable({
    digest: v.string(), inputHash: v.string(), reviewHash: v.string(), asOf: v.string(),
    approvedBy: v.id("members"), approvedAt: v.number(),
    // v3 packet binding. Absent on legacy (84-row v2) receipts, which are verified but can never apply.
    version: v.optional(v.literal(3)),
    count: v.optional(v.number()), // Owner-authorized cohort size, sealed with the receipt.
    source: v.optional(workbookSource),
    rowsHash: v.optional(v.string()),
    scheduleDigest: v.optional(v.string()), // Active-schedule revision at approval.
    coverage: v.optional(importCoverage), // Owner-visible schedule coverage at approval. Zero is a policy choice, not an error.
    // Optional only to retain pre-v2 receipts. Such rows cannot authorize a new write.
    target: v.optional(v.object({ deployment: v.string(), timezone: v.string() })),
    closedBy: v.optional(v.id("members")), reasonHash: v.optional(v.string()),
    state: importState,
    // Cancellation releases the empty target. A committed batch owns it permanently.
    current: v.boolean(),
    appliedAt: nullable(v.number()), closedAt: nullable(v.number()),
    bindings: v.array(sourceBinding), snapshotHash: nullable(v.string()),
  }).index("by_current", ["current"]).index("by_review_hash", ["reviewHash"]).index("by_state", ["state"]),

  workers: defineTable({
    name: v.string(),
    employeeId: nullable(v.string()), // trimmed, uppercase; unique across all workers
    department: v.string(), // trimmed; "" = none
    active: v.boolean(),
    /** Roster-membership instant (R-ROSTER-01). Import sets it from v1 _creationTime. */
    joinedAt: v.number(),
    deactivatedAt: nullable(v.number()),
    rosterSequence: v.number(),
    template: nullable(v.object({
      embedding: v.array(v.float64()), // 512, L2-normalized
      modelVersion: v.string(),
      updatedAt: v.number(),
      via: v.union(v.literal("dashboard"), v.literal("kiosk")),
      consentAt: v.number(),
      consentBy: v.id("members"),
      kioskId: nullable(v.id("kiosks")),
    })),
    biometricsPurgedAt: nullable(v.number()),
    /** Unused since kiosk enrollments need approval (the requestKey lives on pendingEnrollments); kept so older rows validate. */
    enrollRequestKey: nullable(v.string()),
    legacyId: nullable(v.string()),
  })
    .index("by_active", ["active"])
    .index("by_employee_id", ["employeeId"])
    .index("by_roster_sequence", ["rosterSequence"])
    .index("by_enroll_request_key", ["enrollRequestKey"])
    .index("by_legacy_id", ["legacyId"]),

  // A recovery that found no commit fences a delayed original request.
  cancelledEnrollmentKeys: defineTable({
    kioskId: v.id("kiosks"), requestKey: v.string(), supervisorId: v.id("members"), cancelledAt: v.number(),
  }).index("by_kiosk_request_key", ["kioskId", "requestKey"]),

  /** A kiosk enrollment waiting for a second member's approval (R-PIN-04). Not in the roster, never matched. */
  pendingEnrollments: defineTable({
    kioskId: v.id("kiosks"),
    requestKey: v.string(),
    /** The member whose PIN was used at the kiosk; also the consent witness. */
    supervisorId: v.id("members"),
    /** Re-enroll target; for a new worker, set on approval. */
    workerId: nullable(v.id("workers")),
    // Existing worker revision, null for new. Absent on legacy rows that require recapture.
    targetSequence: v.optional(nullable(v.number())),
    newWorker: nullable(v.object({ name: v.string(), employeeId: nullable(v.string()), department: v.string() })),
    /** Mean template; null once decided (approval moves it to the worker). */
    template: nullable(v.object({ embedding: v.array(v.float64()), modelVersion: v.string(), consentAt: v.number(), kept: v.array(v.number()) })),
    status: v.union(v.literal("pending"), v.literal("awaiting_review"), v.literal("approved"), v.literal("rejected"), v.literal("expired")),
    submittedAt: v.number(),
    expiresAt: v.number(),
    decidedAt: nullable(v.number()),
    decidedBy: nullable(v.id("members")),
  })
    .index("by_kiosk_request_key", ["kioskId", "requestKey"])
    .index("by_status_expires", ["status", "expiresAt"]),

  schedules: defineTable({
    name: v.string(),
    days: v.array(v.number()), // 0=Sun..6=Sat, unique, sorted
    start: v.string(), // HH:MM
    end: v.string(), // HH:MM
    department: nullable(v.string()),
    active: v.boolean(),
    /** false only for imported rows that violate R-SCHED-01. */
    supported: v.boolean(),
    legacyId: nullable(v.string()),
  })
    .index("by_active", ["active"])
    .index("by_legacy_id", ["legacyId"]),

  // ------------------------------------------------------------ kiosks
  kiosks: defineTable({
    registrationRevision: v.optional(v.number()), // internal, advanced on refresh and credential changes
    name: v.string(),
    location: v.string(),
    direction: kioskDirection,
    active: v.boolean(),
    credentialHash: nullable(v.string()), // sha256 hex of the full token
    credentialIssuedAt: nullable(v.number()),
    credentialRevokedAt: nullable(v.number()),
    settings: v.object({
      livenessRequired: v.boolean(),
      matchThreshold: nullable(v.number()),
      minMargin: nullable(v.number()),
    }),
    /** Materialized by heartbeat + cron (queries never read Date.now()). */
    status: kioskStatus,
    warnings: v.array(kioskWarning),
    lastSeenAt: nullable(v.number()),
    health: nullable(v.object({
      cameraOk: v.boolean(),
      modelOk: v.boolean(),
      livenessAvailable: v.boolean(),
      rosterSize: v.number(),
      queuedPunches: v.number(),
      queuedAttempts: v.number(),
      quarantinedPunches: v.number(),
      /** Refused punches still on the kiosk, by reason (newest first). Absent from older kiosks. */
      rejectedPunches: v.optional(v.array(v.object({
        code: v.string(), source: v.union(v.literal("face"), v.literal("manual")), count: v.number(), lastAt: nullable(v.number()),
      }))),
      lastScanAt: nullable(v.number()),
      degraded: v.array(degradedReason),
      softwareVersion: v.string(),
      modelVersion: v.string(),
      reportedAt: v.number(),
    })),
    clock: nullable(v.object({ offsetMs: v.number(), ntpSynced: v.boolean(), observedAt: v.number() })),
    rosterAppliedSequence: nullable(v.number()),
    // Preserve the previous credential's evidence until a replacement starts a full transfer.
    rosterRestartRequired: v.optional(v.boolean()),
    // A conflict remains even if the roster later passes the suspect sequence.
    rosterConflict: v.optional(v.object({ head: v.number(), detectedAt: v.number() })),
    pendingReceipt: nullable(v.object({
      id: v.string(),
      sequence: v.number(),
      sinceSequence: nullable(v.number()), // null = full roster
      // Missing on legacy receipts. Only explicit null proves the final page was issued.
      continuation: v.optional(nullable(v.object({ cursor: v.string(), after: v.number() }))),
      issuedAt: v.number(),
    })),
    legacyId: nullable(v.string()),
  })
    .index("by_active", ["active"])
    .index("by_credential_hash", ["credentialHash"])
    .index("by_applied_sequence", ["rosterAppliedSequence"])
    .index("by_pending_sequence", ["pendingReceipt.sequence"])
    .index("by_legacy_id", ["legacyId"]),

  // One immutable authorization for the isolated negative fixture. No ordinary receipt fields.
  benchGrants: defineTable({
    slot: v.literal("kiosk3"),
    monitor: v.string(),
    observations: v.array(v.object({ at: v.number(), digest: v.string() })),
    origin: v.string(),
    device: v.string(), // fingerprint of independently enrolled signing key
    kioskId: v.id("kiosks"),
    workerId: v.id("workers"),
    templateSha: v.string(),
    manifestSha: v.string(),
    baseline: v.string(),
    applied: nullable(v.number()),
    purge: nullable(v.number()),
    ticketSalt: v.string(), // private, never returned over HTTP
    issuedAt: v.number(),
    expiresAt: v.number(),
    owner: nullable(v.string()),
    reservedAt: nullable(v.number()),
    lastSignedAt: nullable(v.number()),
    deadline: nullable(v.number()),
    stop: nullable(v.object({ reason: v.string(), observedAt: v.number() })),
    // Length is the committed ordinal. Append once per operation, at most five times.
    commits: v.array(v.number()),
    signedCommits: v.array(v.number()), // signed at for each corresponding server observation
    receipt: nullable(v.string()),
    attempt: nullable(v.object({ key: v.string(), bestScore: v.number(), occurredAt: v.number() })),
  }).index("by_slot", ["slot"]),
  /** Wrong supervisor PINs checked by the server, per kiosk (R-PIN-02): a stolen kiosk can't lock a supervisor out elsewhere. */
  kioskPinFailures: defineTable({
    kioskId: v.id("kiosks"),
    memberId: v.id("members"),
    /** Checks counted since the last success or lockout (reserved before the check runs). */
    count: v.number(),
    lockedUntil: nullable(v.number()),
    /** Lockouts in a row without a success; each one doubles the next (up to pin.maxLockoutSeconds). */
    lockouts: v.number(),
    updatedAt: v.number(),
  })
    .index("by_kiosk_member", ["kioskId", "memberId"])
    .index("by_member", ["memberId"]),

  alertEpisodes: defineTable({
    kioskId: v.id("kiosks"),
    condition: v.union(
      v.literal("offline"), v.literal("never_synced"), v.literal("device_fault"),
      v.literal("stale"), v.literal("queue_backlog"), v.literal("clock_skew"),
    ),
    firstSeenAt: v.number(),
    lastNotifiedAt: nullable(v.number()),
    resolvedAt: nullable(v.number()),
  })
    .index("by_kiosk_condition", ["kioskId", "condition", "resolvedAt"])
    .index("by_resolved", ["resolvedAt"]),

  /** Alert email outbox (R-ALERT-03): one row per email, retried until delivered or given up. */
  alertEmails: defineTable({
    subject: v.string(),
    text: v.string(),
    status: v.union(v.literal("pending"), v.literal("delivered"), v.literal("failed")),
    attempts: v.number(),
    nextAttemptAt: v.number(),
    lastError: nullable(v.string()),
    createdAt: v.number(),
    finishedAt: nullable(v.number()),
  })
    .index("by_status_next", ["status", "nextAttemptAt"])
    .index("by_status_created", ["status", "createdAt"]),

  // ------------------------------------------------------------ evidence
  punches: defineTable({
    workerId: v.id("workers"),
    kioskId: nullable(v.id("kiosks")),
    type: punchType,
    source: punchSource,
    occurredAt: v.number(),
    receivedAt: v.number(),
    factoryDate: v.string(),
    idempotencyKey: v.string(),
    score: nullable(v.number()),
    margin: nullable(v.number()),
    liveness,
    supervisorId: nullable(v.id("members")),
    clockTrust,
    modelVersion: nullable(v.string()),
    legacyId: nullable(v.string()),
  })
    .index("by_kiosk_key", ["kioskId", "idempotencyKey"])
    .index("by_date", ["factoryDate", "occurredAt"])
    .index("by_worker_date", ["workerId", "factoryDate", "occurredAt"])
    .index("by_legacy_id", ["legacyId"]),

  corrections: defineTable({
    workerId: v.id("workers"),
    factoryDate: v.string(),
    action: correctionAction,
    occurredAt: nullable(v.number()),
    punchId: nullable(v.id("punches")),
    reason: v.string(),
    exceptionId: nullable(v.id("exceptions")),
    actorId: v.id("members"),
    createdAt: v.number(),
    reversal: nullable(v.object({ reason: v.string(), actorId: v.id("members"), at: v.number() })),
    legacyId: nullable(v.string()),
  })
    .index("by_date", ["factoryDate"])
    .index("by_worker_date", ["workerId", "factoryDate"])
    .index("by_punch", ["punchId"])
    .index("by_legacy_id", ["legacyId"]),

  recognitionAttempts: defineTable({
    kioskId: v.id("kiosks"),
    idempotencyKey: v.string(),
    occurredAt: v.number(),
    factoryDate: v.string(),
    decision: attemptDecision,
    candidateWorkerId: nullable(v.id("workers")),
    bestScore: nullable(v.number()),
    secondScore: nullable(v.number()),
    margin: nullable(v.number()),
    threshold: v.number(),
    minMargin: v.number(),
    modelVersion: v.string(),
    liveness: v.union(v.literal("passed"), v.literal("failed"), v.literal("not_checked")),
    punchKey: nullable(v.string()),
    punchId: nullable(v.id("punches")),
  })
    .index("by_kiosk_key", ["kioskId", "idempotencyKey"])
    .index("by_date", ["factoryDate", "occurredAt"])
    .index("by_kiosk_date", ["kioskId", "factoryDate", "occurredAt"]),

  // ------------------------------------------------------------ derived (stored, recomputed by the engine)
  shifts: defineTable({
    workerId: v.id("workers"),
    factoryDate: v.string(),
    intervals: v.array(shiftInterval),
    openInRef: nullable(punchRef),
    openInAt: nullable(v.number()),
    hoursMs: nullable(v.number()),
    withheld: v.array(withheldReason),
    overnightFrom: nullable(v.string()),
    firstInAt: nullable(v.number()),
    lastOutAt: nullable(v.number()),
    punchCount: v.number(),
    scheduleId: nullable(v.id("schedules")),
    /** R-SCHED-04: schedule candidates this row was computed with; past dates reuse them. Absent on older rows. */
    scheduleCandidates: v.optional(v.array(v.object({
      id: v.id("schedules"), name: v.string(), days: v.array(v.number()), start: v.string(), end: v.string(), department: nullable(v.string()),
    }))),
    assignment: v.union(v.literal("unique"), v.literal("none"), v.literal("ambiguous"), v.literal("unsupported")),
    arrival: arrivalStatus,
    minutesLate: nullable(v.number()),
    presence: v.union(v.literal("in"), v.literal("out"), v.literal("none")),
    computedAt: v.number(),
  })
    .index("by_worker_date", ["workerId", "factoryDate"])
    .index("by_date", ["factoryDate"])
    // Hours export (R-HOURS-04): only rows with a punch, per date, without reading every scheduled row.
    .index("by_date_punches", ["factoryDate", "punchCount"]),

  /**
   * A scheduled recompute chain that closeout completion waits for (R-CLOSE-04, R-SYS-01): the forward recompute after
   * a schedule edit (`batch`) and each worker's later-dates chain (`worker`). `scheduledId` is the chain's current step;
   * the row is deleted by the chain's last step. A row whose step failed or was canceled stays, does not block
   * closeout, and is shown to admins until "Recompute again" restarts it from `step`.
   */
  recomputeJobs: defineTable({
    step: v.union(
      v.object({ kind: v.literal("batch"), dates: v.array(v.string()), cursor: nullable(v.string()), forward: v.boolean() }),
      v.object({ kind: v.literal("worker"), workerId: v.id("workers"), after: v.string() }),
    ),
    scheduledId: nullable(v.id("_scheduled_functions")),
    startedAt: v.number(),
    updatedAt: v.number(),
  }),

  /**
   * Per factory date: every active worker's row (and every inactive worker's open clock-in row) was evaluated at or
   * after `evaluatedAt` by the engine cron (R-EXC-02). Rows the cron found unchanged keep their older `computedAt`, so
   * closeout's freshness check (R-CLOSE-04) and Today use the later of the two.
   */
  recomputeMarks: defineTable({
    factoryDate: v.string(),
    evaluatedAt: v.number(),
  }).index("by_date", ["factoryDate"]),

  exceptions: defineTable({
    key: v.string(),
    factoryDate: v.string(),
    type: exceptionType,
    severity,
    status: exceptionStatus,
    statusBeforeClear: nullable(exceptionStatus),
    evidenceKey: v.string(),
    workerId: nullable(v.id("workers")),
    kioskId: nullable(v.id("kiosks")),
    facts: exceptionFacts,
    suggestion,
    firstSeenAt: nullable(v.number()),
    lastSeenAt: nullable(v.number()),
    openedAt: v.number(),
    clearedAt: nullable(v.number()),
    review: nullable(v.object({ note: nullable(v.string()), by: v.id("members"), at: v.number() })),
    updatedAt: v.number(),
  })
    .index("by_key", ["key"])
    .index("by_date_status", ["factoryDate", "status"])
    .index("by_date_status_severity", ["factoryDate", "status", "severity"])
    .index("by_status_date", ["status", "factoryDate"])
    .index("by_worker_date", ["workerId", "factoryDate"]),

  // ------------------------------------------------------------ closeout
  closeouts: defineTable({
    factoryDate: v.string(),
    status: closeoutStatus,
    revision: v.number(),
    notes: nullable(v.string()),
    acknowledged: v.boolean(),
    blockerDigest: nullable(v.string()),
    evidence: nullable(signedEvidence),
    snapshot: nullable(closeoutSnapshot),
    completedAt: nullable(v.number()),
    completedBy: nullable(v.id("members")),
    reopenedAt: nullable(v.number()),
    updatedAt: v.number(),
  }).index("by_date", ["factoryDate"]),

  closeoutHistory: defineTable({
    closeoutId: v.id("closeouts"),
    action: v.union(v.literal("complete"), v.literal("reopen")),
    actorId: v.id("members"),
    at: v.number(),
    notes: nullable(v.string()),
    snapshot: nullable(closeoutSnapshot),
    evidence: nullable(signedEvidence),
  }).index("by_closeout", ["closeoutId", "at"]),
});
