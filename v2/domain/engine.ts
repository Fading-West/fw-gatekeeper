// The one shift engine (rules.md sections 4-8). Pure and synchronous; no Convex imports. Owner: builder A.
// Ports v1 convex/attendanceShifts.ts (pairing), src/lib/attendance-hours.ts (withheld hours),
// convex/scheduleAssignment.ts, convex/rosterMembership.ts and convex/shiftExceptions.ts.
import { C, MAX_SHIFT_MS } from "./constants";
import { canonicalJson, sha256HexSync } from "./digest";
import { addDays, factoryDateOf, isWallTime, minuteFloor, wallMinutesOf, wallTimeMinutes, wallTimeToInstant, weekday } from "./time";
import type {
  ArrivalStatus, AttemptDecision, Correction, EffectivePunch, EpochMs, ExceptionRow, ExceptionStatus, FactoryDate, Id,
  Presence, Punch, PunchRef, ReviewOnlyReason, ScheduleAssignmentKind, ScheduleDef, Severity, Shift, ShiftInterval,
  Suggestion, WithheldReason,
} from "./types";

// ------------------------------------------------------------------ effective punches

export type RawPunchInput = Pick<Punch, "_id" | "workerId" | "type" | "occurredAt" | "factoryDate" | "source" | "kioskId" | "clockTrust">;
export type CorrectionInput = Pick<Correction, "_id" | "workerId" | "factoryDate" | "action" | "occurredAt" | "punchId" | "reversal">;

export function comparePunches(a: { occurredAt: number; ref: string }, b: { occurredAt: number; ref: string }): number {
  return a.occurredAt - b.occurredAt || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0);
}

/** CONTRACT 4: raw punches minus active voids plus active add corrections, chronological (R-PAIR-01). */
export function effectivePunches(raw: RawPunchInput[], corrections: CorrectionInput[]): EffectivePunch[] {
  const active = corrections.filter((c) => c.reversal === null);
  const voided = new Set(active.filter((c) => c.action === "void").map((c) => c.punchId));
  const out: EffectivePunch[] = raw
    .filter((p) => !voided.has(p._id))
    .map((p) => ({
      ref: `p:${p._id}` as PunchRef, workerId: p.workerId, type: p.type, occurredAt: p.occurredAt,
      factoryDate: p.factoryDate, source: p.source, kioskId: p.kioskId, clockTrust: p.clockTrust,
    }));
  for (const c of active) {
    if (c.action === "void" || c.occurredAt === null) continue;
    out.push({
      ref: `c:${c._id}` as PunchRef, workerId: c.workerId, type: c.action === "add_in" ? "in" : "out",
      occurredAt: c.occurredAt, factoryDate: c.factoryDate, source: "correction", kioskId: null, clockTrust: "ok",
    });
  }
  return out.sort(comparePunches);
}

export const punchIdOfRef = (ref: PunchRef): Id<"punches"> | null =>
  ref.startsWith("p:") ? (ref.slice(2) as Id<"punches">) : null;

// ------------------------------------------------------------------ schedules (R-SCHED-*)

/** R-SCHED-01: same-day HH:MM range, end after start. */
export function isSupportedSchedule(s: Pick<ScheduleDef, "start" | "end">): boolean {
  return isWallTime(s.start) && isWallTime(s.end) && s.end > s.start;
}

const departmentKey = (d: string | null | undefined) => (d ?? "").trim().toLowerCase();

/** R-SCHED-02/03. kind "unsupported" = exactly one candidate that breaks R-SCHED-01. */
export function resolveSchedule(department: string | null | undefined, schedules: ScheduleDef[], date: FactoryDate): {
  kind: ScheduleAssignmentKind; tier: "department" | "default" | null; schedule: ScheduleDef | null; candidates: ScheduleDef[];
} {
  const day = weekday(date);
  const today = schedules.filter((s) => s.active && s.days.includes(day));
  const key = departmentKey(department);
  const dept = key ? today.filter((s) => departmentKey(s.department) === key) : [];
  return assignmentOf(dept.length ? dept : today.filter((s) => !departmentKey(s.department)));
}

/** R-SCHED-03 over an already chosen candidate list (also used for frozen past-day candidates, R-SCHED-04). */
export function assignmentOf(list: ScheduleDef[]): ReturnType<typeof resolveSchedule> {
  const candidates = [...list].sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
  if (!candidates.length) return { kind: "none", tier: null, schedule: null, candidates: [] };
  const tier = departmentKey(candidates[0].department) ? "department" : "default";
  if (candidates.length > 1) return { kind: "ambiguous", tier, schedule: null, candidates };
  const schedule = candidates[0];
  return { kind: isSupportedSchedule(schedule) ? "unique" : "unsupported", tier, schedule, candidates };
}

// ------------------------------------------------------------------ pairing (R-PAIR-*)

export interface Pairing {
  intervals: Array<{ start: EffectivePunch; end: EffectivePunch }>;
  /** Clock-ins of closed groups and the clock-outs that closed them. */
  paired: Set<PunchRef>;
  /** Clock-outs more than maxShiftHours after the open clock-in (R-PAIR-05). */
  overlongOuts: Set<PunchRef>;
  /** Clock-ins dropped by an overlong clock-out. */
  overlongIns: Set<PunchRef>;
  /** Clock-ins never closed: left by a later-date clock-in, or still open at the end of the window. */
  unclosed: Set<PunchRef>;
  /** Group still open at the end of the window (first clock-in first). */
  openAtEnd: EffectivePunch[];
  /** R-PAIR-07: punch -> the same-type punch just before it. */
  repeatOf: Map<PunchRef, EffectivePunch>;
  /** R-PAIR-09. */
  couldPair: Set<PunchRef>;
}

const plausible = (start: EffectivePunch, end: EffectivePunch) => {
  const elapsed = end.occurredAt - start.occurredAt;
  return elapsed >= 0 && elapsed <= MAX_SHIFT_MS;
};

/** Pair one worker's chronological effective punches (R-PAIR-01..09, v1 attendanceShifts.ts). */
export function pairPunches(sorted: EffectivePunch[]): Pairing {
  const r: Pairing = {
    intervals: [], paired: new Set(), overlongOuts: new Set(), overlongIns: new Set(), unclosed: new Set(),
    openAtEnd: [], repeatOf: new Map(), couldPair: new Set(),
  };
  const ins = sorted.filter((p) => p.type === "in");
  const outs = sorted.filter((p) => p.type === "out");
  let k = 0;
  for (const start of ins) {
    while (k < outs.length && outs[k].occurredAt < start.occurredAt) k++;
    if (k < outs.length && plausible(start, outs[k])) r.couldPair.add(start.ref);
  }
  let j = ins.length - 1;
  for (let i = outs.length - 1; i >= 0; i--) {
    while (j >= 0 && ins[j].occurredAt > outs[i].occurredAt) j--;
    if (j >= 0 && plausible(ins[j], outs[i])) r.couldPair.add(outs[i].ref);
  }
  let open: EffectivePunch[] = [];
  let previous: EffectivePunch | undefined;
  for (const p of sorted) {
    if (previous?.type === p.type) r.repeatOf.set(p.ref, previous);
    previous = p;
    if (p.type === "in") {
      if (open.length && open[0].factoryDate !== p.factoryDate) {
        open.forEach((x) => r.unclosed.add(x.ref)); // R-PAIR-03
        open = [];
      }
      open.push(p);
    } else if (open.length) {
      if (plausible(open[0], p)) {
        open.forEach((x) => r.paired.add(x.ref));
        r.paired.add(p.ref);
        r.intervals.push({ start: open[0], end: p });
      } else if (p.occurredAt - open[0].occurredAt > MAX_SHIFT_MS) {
        r.overlongOuts.add(p.ref);
        open.forEach((x) => r.overlongIns.add(x.ref));
      }
      open = [];
    }
  }
  open.forEach((x) => r.unclosed.add(x.ref));
  r.openAtEnd = open;
  return r;
}

// ------------------------------------------------------------------ worker-day

export type ComputedException = Pick<
  ExceptionRow, "key" | "type" | "severity" | "evidenceKey" | "facts" | "suggestion" | "firstSeenAt" | "lastSeenAt" | "kioskId"
>;

export interface WorkerDayInput {
  worker: { id: Id<"workers">; department: string; active: boolean; joinedAt: EpochMs; deactivatedAt: EpochMs | null };
  date: FactoryDate;
  timezone: string;
  now: EpochMs;
  /** This worker, factoryDate in [date-1, date+1]. */
  punches: EffectivePunch[];
  /** All active schedules. */
  schedules: ScheduleDef[];
  /** R-SCHED-04: candidates a past date was computed with; used instead of resolving `schedules`. */
  frozenCandidates?: ScheduleDef[];
}

export interface WorkerDayResult {
  shift: Omit<Shift, "_id" | "workerId" | "factoryDate" | "computedAt">;
  exceptions: ComputedException[];
  /** The schedule candidates used (stored so past dates keep them, R-SCHED-04). */
  scheduleCandidates: ScheduleDef[];
}

const WITHHELD_ORDER: WithheldReason[] = ["orphan_out", "repeated_in", "unclosed_in", "overlong"];
export const EXPECTED_ARRIVALS: ReadonlySet<ArrivalStatus> = new Set(["on_time", "late", "missing", "not_yet_due"]);

export const evidenceKeyOf = (evidence: unknown) => sha256HexSync(canonicalJson(evidence));
const punchEvidence = (p: EffectivePunch) => [p.ref, p.type, p.occurredAt];
const reviewOnly = (why: ReviewOnlyReason): Suggestion => ({ action: "review_only", why });

export function computeWorkerDay(input: WorkerDayInput): WorkerDayResult {
  const { worker, date, timezone: tz, now } = input;
  const prev = addDays(date, -1);
  const next = addDays(date, 1);
  const window = input.punches.filter((p) => p.factoryDate >= prev && p.factoryDate <= next).sort(comparePunches);
  const day = window.filter((p) => p.factoryDate === date);
  const pairing = pairPunches(window);

  // ---- hours (R-HOURS-*, R-PAIR-08)
  const intervals: ShiftInterval[] = pairing.intervals
    .filter((iv) => iv.start.factoryDate === date)
    .map(({ start, end }) => ({
      inRef: start.ref, outRef: end.ref, inAt: start.occurredAt, outAt: end.occurredAt,
      durationMs: end.occurredAt - start.occurredAt,
    }));
  const overnight = pairing.intervals.find((iv) => iv.end.factoryDate === date && iv.start.factoryDate < date);
  const withheldSet = new Set<WithheldReason>();
  for (const p of day) {
    if (p.type === "out") {
      if (pairing.overlongOuts.has(p.ref)) withheldSet.add("overlong");
      else if (!pairing.paired.has(p.ref)) withheldSet.add("orphan_out");
    } else {
      if (pairing.repeatOf.has(p.ref)) withheldSet.add("repeated_in");
      if (pairing.unclosed.has(p.ref)) withheldSet.add("unclosed_in");
      if (pairing.overlongIns.has(p.ref)) withheldSet.add("overlong");
    }
  }
  const withheld = WITHHELD_ORDER.filter((w) => withheldSet.has(w));
  const firstIn = day.find((p) => p.type === "in") ?? null;
  const outTimes = [...day.filter((p) => p.type === "out").map((p) => p.occurredAt), ...intervals.map((iv) => iv.outAt)];
  const openGroup = pairing.openAtEnd[0]?.factoryDate === date ? pairing.openAtEnd[0] : null;
  // A later date's clock-in belongs to that date's presence, not this one (G1); its clock-outs still close ours.
  const lastSeen = [...window].reverse().find((p) => p.occurredAt <= now && (p.factoryDate <= date || p.type === "out"));
  const presence: Presence =
    lastSeen?.type === "in" && now - lastSeen.occurredAt < MAX_SHIFT_MS ? "in" : day.length ? "out" : "none";

  // ---- schedule and arrival (R-SCHED-*, R-ROSTER-01, R-ATT-*)
  const assignment = input.frozenCandidates
    ? assignmentOf(input.frozenCandidates) : resolveSchedule(worker.department, input.schedules, date);
  const schedule = assignment.kind === "unique" ? assignment.schedule : null;
  const startAt = schedule ? wallTimeToInstant(date, schedule.start, tz) : null;
  const endAt = schedule ? wallTimeToInstant(date, schedule.end, tz) : null;
  const joinDate = factoryDateOf(worker.joinedAt, tz);
  const joinedAfterStart = joinDate > date ||
    (joinDate === date && startAt !== null && minuteFloor(worker.joinedAt) - minuteFloor(startAt) > 0);
  const membership = !joinedAfterStart ? "full" : day.length ? "no_arrival_checks" : "omit";
  let arrival: ArrivalStatus;
  let minutesLate: number | null = null;
  if (!schedule || startAt === null) arrival = "unscheduled";
  else if (!worker.active || membership !== "full") arrival = "no_arrival_checks";
  else if (firstIn) {
    const m = minuteFloor(firstIn.occurredAt) - minuteFloor(startAt);
    arrival = m > 0 ? "late" : "on_time";
    if (m > 0) minutesLate = m;
  } else arrival = now > startAt ? "missing" : "not_yet_due";

  const shift: WorkerDayResult["shift"] = {
    intervals,
    openInRef: openGroup?.ref ?? null,
    openInAt: openGroup?.occurredAt ?? null,
    hoursMs: withheld.length ? null : intervals.reduce((s, iv) => s + iv.durationMs, 0),
    withheld,
    overnightFrom: overnight ? overnight.start.factoryDate : null,
    firstInAt: firstIn?.occurredAt ?? null,
    lastOutAt: outTimes.length ? Math.max(...outTimes) : null,
    punchCount: day.length,
    scheduleId: assignment.schedule?._id ?? null,
    assignment: assignment.kind,
    arrival,
    minutesLate,
    presence,
  };

  // ---- exceptions (R-EXC-*)
  const exceptions: ComputedException[] = [];
  const key = (type: string, subject?: string) => `${date}:${type}:${worker.id}${subject ? `:${subject}` : ""}`;
  const scheduleFacts = (s: ScheduleDef) => ({ scheduleId: s._id, scheduleName: s.name, scheduledStart: s.start, scheduledEnd: s.end });
  const scheduleEvidence = {
    kind: assignment.kind,
    candidates: assignment.candidates.map((s) => [s._id, s.start, s.end, s.days, s.department]),
  };
  const lastDay = day.length ? day[day.length - 1] : null;

  // Roster checks need an active worker; arrival checks already do (arrival); punch checks never do (S9).
  if (membership !== "omit") {
    // R-EXC-SCHED
    if (worker.active && (assignment.kind === "ambiguous" || assignment.kind === "unsupported" || (assignment.kind === "none" && day.length))) {
      const type = assignment.kind === "ambiguous" ? "ambiguous_schedule"
        : assignment.kind === "unsupported" ? "unsupported_schedule" : "unassigned_schedule";
      exceptions.push({
        key: key(type), type, severity: assignment.kind === "none" ? "warning" : "critical",
        evidenceKey: evidenceKeyOf({ type, ...scheduleEvidence }),
        facts: {
          ...(assignment.schedule ? scheduleFacts(assignment.schedule) : {}),
          candidateScheduleIds: assignment.candidates.map((s) => s._id), assignmentTier: assignment.tier,
        },
        suggestion: reviewOnly("schedule_config"),
        firstSeenAt: firstIn?.occurredAt ?? null, lastSeenAt: lastDay?.occurredAt ?? null, kioskId: null,
      });
    }

    if (schedule && startAt !== null && endAt !== null) {
      const dayIns = day.filter((p) => p.type === "in");
      const arrivalEvidence = { schedule: [schedule._id, schedule.start, schedule.end], ins: dayIns.map(punchEvidence) };
      // R-EXC-MA
      if (arrival === "missing") {
        exceptions.push({
          key: key("missing_arrival"), type: "missing_arrival", severity: "critical",
          evidenceKey: evidenceKeyOf({ type: "missing_arrival", ...arrivalEvidence }),
          facts: scheduleFacts(schedule), suggestion: { action: "add_in", at: startAt },
          firstSeenAt: null, lastSeenAt: null, kioskId: null,
        });
      }
      // R-EXC-LA
      if (arrival === "late" && firstIn && minutesLate !== null) {
        exceptions.push({
          key: key("late_arrival"), type: "late_arrival",
          severity: minutesLate >= C.shift.lateCriticalMinutes ? "critical" : "warning",
          evidenceKey: evidenceKeyOf({ type: "late_arrival", ...arrivalEvidence }),
          facts: { ...scheduleFacts(schedule), minutesLate, punchRefs: [firstIn.ref] },
          suggestion: reviewOnly("late_arrival_evidence"),
          firstSeenAt: firstIn.occurredAt, lastSeenAt: firstIn.occurredAt, kioskId: firstIn.kioskId,
        });
      }
      // R-EXC-MCO-01..04
      if (lastDay && lastDay.type === "in" && !pairing.paired.has(lastDay.ref) && now > endAt) {
        const competing = pairing.couldPair.has(lastDay.ref);
        const inMin = wallMinutesOf(lastDay.occurredAt, tz);
        const startMin = wallTimeMinutes(schedule.start);
        const endMin = wallTimeMinutes(schedule.end);
        const afterEnd = inMin >= endMin || lastDay.occurredAt >= endAt; // instant check: repeated fall-back hour
        const couldEndNextDate = afterEnd || inMin + Math.max(endMin - startMin, C.shift.standardShiftMinutes) >= 24 * 60;
        const age = now - lastDay.occurredAt;
        const inProgress = !competing && couldEndNextDate && age >= 0 && age <= MAX_SHIFT_MS;
        const suggestion: Suggestion = competing ? reviewOnly("competing_exit")
          : inProgress ? reviewOnly("may_be_in_progress")
          : afterEnd ? reviewOnly("clock_in_after_scheduled_end")
          : { action: "add_out", at: endAt };
        const relevant = window.filter((p) =>
          p.factoryDate !== next || (p.occurredAt >= lastDay.occurredAt && p.occurredAt - lastDay.occurredAt <= MAX_SHIFT_MS));
        exceptions.push({
          key: key("missing_clock_out"), type: "missing_clock_out", severity: "warning",
          evidenceKey: evidenceKeyOf({
            type: "missing_clock_out", schedule: [schedule._id, schedule.start, schedule.end], punches: relevant.map(punchEvidence),
          }),
          facts: { ...scheduleFacts(schedule), punchRefs: [lastDay.ref] },
          suggestion,
          firstSeenAt: firstIn?.occurredAt ?? lastDay.occurredAt, lastSeenAt: lastDay.occurredAt, kioskId: lastDay.kioskId,
        });
      }
    }

    // R-EXC-SEQ-01..03
    day.forEach((p, index) => {
      const repeatOf = pairing.repeatOf.get(p.ref);
      const firstIsOrphanOut = index === 0 && p.type === "out" && !pairing.paired.has(p.ref);
      const overlong = pairing.overlongOuts.has(p.ref);
      if (!repeatOf && !firstIsOrphanOut && !overlong) return;
      const punchId = punchIdOfRef(p.ref);
      const suggestion: Suggestion = overlong ? reviewOnly("overlong")
        : pairing.couldPair.has(p.ref) ? reviewOnly("plausible_pair")
        : repeatOf && repeatOf.factoryDate !== date ? reviewOnly("repeat_crosses_midnight")
        : !punchId ? reviewOnly("added_by_correction")
        : { action: "void", punchId };
      const earlier = repeatOf ?? (index > 0 ? day[index - 1] : undefined);
      exceptions.push({
        key: key("scan_sequence", p.ref), type: "scan_sequence",
        severity: firstIsOrphanOut || overlong ? "critical" : "warning",
        evidenceKey: evidenceKeyOf({ type: "scan_sequence", punch: punchEvidence(p) }),
        facts: {
          punchRefs: earlier ? [earlier.ref, p.ref] : [p.ref],
          scanReason: overlong ? "overlong" : firstIsOrphanOut ? "orphan_out" : "repeated",
          ...(schedule ? scheduleFacts(schedule) : {}),
        },
        suggestion,
        firstSeenAt: earlier?.occurredAt ?? p.occurredAt, lastSeenAt: p.occurredAt, kioskId: p.kioskId,
      });
    });
  }

  for (const p of day) {
    // R-EXC-INACTIVE
    if (p.source === "face" && worker.deactivatedAt !== null && p.occurredAt >= worker.deactivatedAt) {
      exceptions.push({
        key: key("inactive_worker_scan", p.ref), type: "inactive_worker_scan", severity: "critical",
        evidenceKey: evidenceKeyOf({ type: "inactive_worker_scan", punch: punchEvidence(p), deactivatedAt: worker.deactivatedAt }),
        facts: { punchRefs: [p.ref], deactivatedAt: worker.deactivatedAt },
        suggestion: reviewOnly("access_review"),
        firstSeenAt: p.occurredAt, lastSeenAt: p.occurredAt, kioskId: p.kioskId,
      });
    }
    // R-EXC-CLOCK
    if (p.clockTrust === "suspect") {
      exceptions.push({
        key: key("clock_suspect", p.ref), type: "clock_suspect", severity: "warning",
        evidenceKey: evidenceKeyOf({ type: "clock_suspect", punch: punchEvidence(p) }),
        facts: { punchRefs: [p.ref] },
        suggestion: reviewOnly("clock_review"),
        firstSeenAt: p.occurredAt, lastSeenAt: p.occurredAt, kioskId: p.kioskId,
      });
    }
  }

  return { shift, exceptions, scheduleCandidates: assignment.candidates };
}

/** Whether the engine's worker-day result deserves a stored shifts row (CONTRACT 4). */
export function shouldStoreShift(r: WorkerDayResult): boolean {
  return r.shift.punchCount > 0 || r.exceptions.length > 0 || EXPECTED_ARRIVALS.has(r.shift.arrival);
}

// ------------------------------------------------------------------ recognition review (R-EXC-RECOG)

export interface AttemptInput {
  _id: Id<"recognitionAttempts">;
  kioskId: Id<"kiosks">;
  factoryDate: FactoryDate;
  occurredAt: EpochMs;
  decision: AttemptDecision;
  candidateWorkerId: Id<"workers"> | null;
  bestScore: number | null;
  secondScore: number | null;
  margin: number | null;
  threshold: number;
  modelVersion: string;
}

export function attemptException(a: AttemptInput): ComputedException | null {
  const lowMargin = a.decision === "accepted" && a.margin !== null && a.margin <= C.recognition.lowMarginReview;
  if (!lowMargin && a.decision !== "near_miss") return null;
  return {
    key: `${a.factoryDate}:recognition_review:${a._id}`, type: "recognition_review", severity: "warning",
    evidenceKey: evidenceKeyOf({
      type: "recognition_review", attempt: [a._id, a.decision, a.candidateWorkerId, a.bestScore, a.secondScore, a.margin, a.threshold, a.modelVersion],
    }),
    facts: { attemptId: a._id, decision: a.decision, margin: a.margin },
    suggestion: reviewOnly("recognition_review"),
    firstSeenAt: a.occurredAt, lastSeenAt: a.occurredAt, kioskId: a.kioskId,
  };
}

// ------------------------------------------------------------------ stored exception status (R-EXC-03..05)

export type StoredExceptionState = Pick<ExceptionRow, "status" | "statusBeforeClear" | "evidenceKey" | "clearedAt" | "review">;

/**
 * Next status fields for a stored exception given this recompute's result (null = not produced).
 * Returns null when nothing about the status changes.
 */
export function reconcileStatus(
  existing: StoredExceptionState, computed: { evidenceKey: string } | null, now: EpochMs,
): Partial<StoredExceptionState> | null {
  if (!computed) {
    if (existing.status === "cleared") return null;
    return { status: "cleared", statusBeforeClear: existing.status, clearedAt: now };
  }
  const same = existing.evidenceKey === computed.evidenceKey;
  if (existing.status === "cleared") {
    const restored: ExceptionStatus = same ? (existing.statusBeforeClear ?? "open") : "open";
    return { status: restored, statusBeforeClear: null, clearedAt: null, review: restored === "open" ? null : existing.review };
  }
  if (!same && (existing.status === "reviewed" || existing.status === "ignored")) {
    return { status: "open", review: null };
  }
  return null;
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, warning: 1, info: 2 };

/** R-EXC-05: open first, then critical, warning, info, then by time. */
export function compareExceptions(
  a: { status: ExceptionStatus; severity: Severity; firstSeenAt: EpochMs | null; key: string },
  b: { status: ExceptionStatus; severity: Severity; firstSeenAt: EpochMs | null; key: string },
): number {
  return (Number(a.status !== "open") - Number(b.status !== "open")) ||
    SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    (a.firstSeenAt ?? Infinity) - (b.firstSeenAt ?? Infinity) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}
