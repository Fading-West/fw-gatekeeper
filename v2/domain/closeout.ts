// Closeout blockers, blocker digest and signed evidence (R-CLOSE-*, CONTRACT 5.3). Pure. Owner: builder A.
import { canonicalJson, sha256HexSync } from "./digest";
import type { ArrivalStatus, BlockerId, ExceptionStatus, ExceptionType, FactoryDate, Id, KioskWarning, Severity, Shift, SignedEvidence, WallTime } from "./types";

export const SCHEDULE_PROBLEM_TYPES: ReadonlySet<ExceptionType> = new Set(["ambiguous_schedule", "unassigned_schedule", "unsupported_schedule"]);

export interface BlockerInput {
  date: FactoryDate;
  shifts: Array<{ workerId: Id<"workers">; arrival: ArrivalStatus; scheduledStart: WallTime | null; scheduledEnd: WallTime | null }>;
  exceptions: Array<{ _id: Id<"exceptions">; workerId: Id<"workers"> | null; type: ExceptionType; severity: Severity; status: ExceptionStatus; evidenceKey: string }>;
  /** Active kiosks only. */
  kiosks: Array<{ _id: Id<"kiosks">; warnings: KioskWarning[] }>;
}

export interface Blockers {
  counts: Array<{ id: BlockerId; count: number }>;
  total: number;
  digest: string;
  firstExceptionId: Partial<Record<BlockerId, Id<"exceptions">>>;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Sort by first element (ties by the whole row) so digests never depend on read order. */
const byFirst = <T extends unknown[]>(rows: T[]) => rows.sort((a, b) => cmp(String(a[0]), String(b[0])) || cmp(canonicalJson(a), canonicalJson(b)));

/** R-CLOSE-02 blockers and the CONTRACT 5.3 blockerDigest. */
export function closeoutBlockers(input: BlockerInput): Blockers {
  const live = input.exceptions.filter((e) => e.status !== "cleared");
  const coverage = live.filter((e) => SCHEDULE_PROBLEM_TYPES.has(e.type) && e.workerId);
  const notYetDue = input.shifts.filter((s) => s.arrival === "not_yet_due");
  const open = live.filter((e) => e.status === "open");
  const critical = open.filter((e) => e.severity === "critical");
  const mco = open.filter((e) => e.type === "missing_clock_out");
  const recog = open.filter((e) => e.type === "recognition_review");
  const kiosks = input.kiosks.filter((k) => k.warnings.length > 0);
  const blocking = new Map([...critical, ...mco, ...recog].map((e) => [e._id, e]));
  const payload = {
    v: 1,
    date: input.date,
    coverage: byFirst(coverage.map((e) => [e.workerId, e.type, e.evidenceKey])),
    notYetDue: byFirst(notYetDue.map((s) => [s.workerId, s.scheduledStart, s.scheduledEnd])),
    exceptions: byFirst([...blocking.values()].map((e) => [e._id, e.evidenceKey])),
    kiosks: byFirst(kiosks.map((k) => [k._id, ...[...k.warnings].sort()])),
  };
  const counts: Blockers["counts"] = [
    { id: "schedule_coverage", count: new Set(coverage.map((e) => e.workerId)).size },
    { id: "not_yet_due", count: notYetDue.length },
    { id: "critical_exceptions", count: critical.length },
    { id: "missing_clock_outs", count: mco.length },
    { id: "kiosk_warnings", count: kiosks.length },
    { id: "recognition_reviews", count: recog.length },
  ];
  const first = (rows: typeof open) => [...rows].sort((a, b) => (a._id < b._id ? -1 : 1))[0]?._id;
  return {
    counts,
    total: counts.reduce((s, c) => s + c.count, 0),
    digest: sha256HexSync(canonicalJson(payload)),
    firstExceptionId: { critical_exceptions: first(critical), missing_clock_outs: first(mco), recognition_reviews: first(recog) },
  };
}

export interface EvidenceInput {
  punches: Array<{ _id: string; workerId: string; type: string; occurredAt: number; kioskId: string | null; source: string; idempotencyKey: string }>;
  corrections: Array<{
    _id: string; workerId: string; action: string; occurredAt: number | null; punchId: string | null;
    reason: string; actorId: string; createdAt: number; reversal: { reason: string; actorId: string; at: number } | null;
  }>;
  /** Intervals of this date's shifts whose clock-out falls on the next factory date. */
  crossDay: Array<{ workerId: string; inRef: string; outRef: string; outAt: number }>;
}

type HoursEvidence = Pick<Shift, "workerId" | "punchCount" | "firstInAt" | "lastOutAt" | "hoursMs" | "withheld" | "overnightFrom">;

/** R-CLOSE-06. Only use the original encoding to compare a pre-v3 signature. */
export function signedEvidence(input: EvidenceInput, shifts: readonly HoursEvidence[] | "legacy"): SignedEvidence {
  const punches = byFirst(input.punches.map((p) => [p._id, p.workerId, p.type, p.occurredAt, p.kioskId, p.source, p.idempotencyKey]));
  const corrections = byFirst(input.corrections.map((c) => [
    c._id, c.workerId, c.action, c.occurredAt, c.punchId, c.reason, c.actorId, c.createdAt,
    c.reversal ? [c.reversal.reason, c.reversal.actorId, c.reversal.at] : null,
  ]));
  const crossDay = byFirst(input.crossDay.map((x) => [x.workerId, x.inRef, x.outRef, x.outAt]));
  // Mirror records.hours. A prior-day scan can change withholding or close an
  // overnight interval without changing any punch on this factory date.
  const hours = shifts === "legacy" ? undefined : byFirst(shifts.filter(s => s.punchCount > 0)
    .map(s => [s.workerId, s.firstInAt, s.lastOutAt, s.hoursMs, s.withheld, s.overnightFrom]));
  const version = shifts === "legacy" ? 2 : 3;
  return {
    version,
    digest: sha256HexSync(canonicalJson({ v: version, punches, corrections, crossDay, hours })),
    punches: punches.length,
    corrections: corrections.length,
    crossDay: crossDay.length,
  };
}

export type CloseoutAction = "save" | "complete" | "reopen";

export interface CloseoutState {
  status: "open" | "completed" | "reopened";
  revision: number;
  notes: string | null;
  acknowledged: boolean;
  blockerDigest: string | null;
}

export type CloseoutDecision =
  | { ok: false; code: "CLOSEOUT_REVISION_CONFLICT" | "CLOSEOUT_BLOCKERS_CHANGED" | "CLOSEOUT_ACK_REQUIRED" | "INVALID_ARGUMENT"; message: string }
  | { ok: true; noop: true; status: CloseoutState["status"]; revision: number }
  | { ok: true; noop: false; next: CloseoutState };

/** R-CLOSE-01/03/04/05 (v1 shiftCloseouts.ts save). `current` = blockers right now. */
export function decideCloseout(
  existing: CloseoutState | null,
  args: { expectedRevision: number | null; action: CloseoutAction; notes?: string; acknowledge?: boolean; blockerDigest?: string },
  current: { total: number; digest: string },
): CloseoutDecision {
  const fail = (code: Exclude<CloseoutDecision, { ok: true }>["code"], message: string): CloseoutDecision => ({ ok: false, code, message });
  if (args.expectedRevision !== (existing?.revision ?? null)) {
    return fail("CLOSEOUT_REVISION_CONFLICT", "Someone else changed this closeout. Refresh and try again.");
  }
  if (existing?.status === "completed" && args.action === "complete") {
    return { ok: true, noop: true, status: existing.status, revision: existing.revision };
  }
  if (existing?.status === "completed" && args.action === "save") {
    return fail("INVALID_ARGUMENT", "Reopen the day before changing its notes.");
  }
  if (args.action === "reopen" && existing?.status !== "completed") {
    return fail("INVALID_ARGUMENT", "Only a completed day can be reopened.");
  }
  const notes = args.notes !== undefined ? args.notes.trim() || null : existing?.notes ?? null;
  const revision = (existing?.revision ?? 0) + 1;
  if (args.action === "reopen") {
    return { ok: true, noop: false, next: { status: "reopened", revision, notes, acknowledged: false, blockerDigest: null } };
  }
  const acknowledged = args.acknowledge ?? Boolean(existing?.acknowledged && existing.blockerDigest === current.digest);
  const hasBlockers = current.total > 0;
  if (hasBlockers && args.acknowledge === true && args.blockerDigest !== current.digest) {
    return fail("CLOSEOUT_BLOCKERS_CHANGED", "The problems for this day changed. Review them and acknowledge again.");
  }
  if (hasBlockers && acknowledged && !notes) {
    return fail("CLOSEOUT_ACK_REQUIRED", "Add a note that explains the open problems.");
  }
  if (args.action === "complete" && hasBlockers && (!acknowledged || !notes)) {
    return args.blockerDigest !== undefined && args.blockerDigest !== current.digest
      ? fail("CLOSEOUT_BLOCKERS_CHANGED", "The problems for this day changed. Review them and acknowledge again.")
      : fail("CLOSEOUT_ACK_REQUIRED", "This day still has open problems. Acknowledge them and add a note to sign it off.");
  }
  return {
    ok: true, noop: false,
    next: {
      status: args.action === "complete" ? "completed" : existing?.status ?? "open",
      revision, notes, acknowledged: hasBlockers && acknowledged, blockerDigest: hasBlockers && acknowledged ? current.digest : null,
    },
  };
}
