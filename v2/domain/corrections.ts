// Correction validation (R-CORR-01..04). Pure. Owner: builder A.
import { C } from "./constants";
import type { CorrectionAction, EpochMs, ExceptionStatus, FactoryDate, PunchSource, Suggestion } from "./types";
import { factoryDateOf } from "./time";

export interface CorrectionCheck {
  action: CorrectionAction;
  workerId: string;
  date: FactoryDate;
  reason: string;
  occurredAt?: EpochMs;
  punchId?: string;
  /** The raw punch named by punchId, if it exists. */
  punch?: { workerId: string; factoryDate: FactoryDate; source: PunchSource } | null;
  activeVoidExists?: boolean;
  exception?: { workerId: string | null; factoryDate: FactoryDate; evidenceKey: string; status: ExceptionStatus; suggestion: Suggestion } | null;
  exceptionEvidenceKey?: string;
  now: EpochMs;
  timezone: string;
}

export type CorrectionVerdict = { ok: true } | { ok: false; code: "INVALID_ARGUMENT" | "EXCEPTION_CHANGED" | "CORRECTION_CONFLICT"; message: string };

export function validateCorrection(c: CorrectionCheck): CorrectionVerdict {
  const bad = (message: string): CorrectionVerdict => ({ ok: false, code: "INVALID_ARGUMENT", message });
  const reason = c.reason.trim();
  if (!reason) return bad("A reason is required.");
  if (reason.length > C.corrections.reasonMaxLength) return bad(`Keep the reason under ${C.corrections.reasonMaxLength} characters.`);
  if (c.action === "void") {
    if (!c.punchId || c.occurredAt !== undefined) return bad("Choose the punch to void.");
    if (!c.punch || c.punch.workerId !== c.workerId || c.punch.factoryDate !== c.date) {
      return bad("Only a punch by this worker on this date can be voided.");
    }
    if (c.activeVoidExists) return { ok: false, code: "CORRECTION_CONFLICT", message: "This punch is already voided." };
  } else {
    if (c.occurredAt === undefined || !Number.isFinite(c.occurredAt) || c.punchId !== undefined) return bad("Choose the time for the added punch.");
    if (factoryDateOf(c.occurredAt, c.timezone) !== c.date) return bad("The time must be on the selected date.");
    if (c.occurredAt > c.now + C.corrections.futureToleranceMs) return bad("The time cannot be in the future.");
  }
  if (c.exception !== undefined) {
    const e = c.exception;
    if (!e || e.status === "cleared" || e.evidenceKey !== c.exceptionEvidenceKey || e.workerId !== c.workerId || e.factoryDate !== c.date) {
      return { ok: false, code: "EXCEPTION_CHANGED", message: "This problem changed since you opened it. Refresh and check again." };
    }
    const s = e.suggestion;
    if (s.action !== c.action || (s.action === "void" && s.punchId !== c.punchId)) {
      return bad("This fix does not match the suggested fix for the problem.");
    }
  }
  return { ok: true };
}
