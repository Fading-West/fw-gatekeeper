// Kiosk status, warnings and alert conditions (R-KIOSK-*, R-ALERT-01, R-CLOCK-*). Pure. Owner: builder A.
import { C } from "./constants";
import type { ClockTrust, DegradedReason, EpochMs, KioskHealth, KioskStatus, KioskWarning } from "./types";

export function kioskStatusAt(lastSeenAt: EpochMs | null, now: EpochMs): KioskStatus {
  if (lastSeenAt === null) return "never";
  const age = now - lastSeenAt;
  return age <= C.kioskHealth.onlineMs ? "online" : age <= C.kioskHealth.staleMs ? "stale" : "offline";
}

export interface KioskHealthInput {
  lastSeenAt: EpochMs | null;
  health: Pick<KioskHealth, "cameraOk" | "modelOk" | "livenessAvailable" | "queuedPunches" | "degraded"> | null;
  clock: { offsetMs: number } | null;
  settings: { livenessRequired: boolean };
}

const BLOCKING = new Set<string>(C.kioskHealth.scanBlockingReasons);

/** R-KIOSK-02. */
export function hasDeviceFault(k: KioskHealthInput): boolean {
  const h = k.health;
  if (!h) return false;
  return !h.cameraOk || !h.modelOk || h.degraded.some((d: DegradedReason) => BLOCKING.has(d)) ||
    (k.settings.livenessRequired && !h.livenessAvailable);
}

export const isClockSkewed = (offsetMs: number) => Math.abs(offsetMs) > C.clock.maxSkewMs;

/** R-KIOSK-01/03. */
export function kioskState(k: KioskHealthInput, now: EpochMs): { status: KioskStatus; warnings: KioskWarning[] } {
  const status = kioskStatusAt(k.lastSeenAt, now);
  const warnings: KioskWarning[] = [];
  if (status !== "online") warnings.push(status);
  if (hasDeviceFault(k)) warnings.push("device_fault");
  if ((k.health?.queuedPunches ?? 0) > 0) warnings.push("queued_punches");
  if (k.clock && isClockSkewed(k.clock.offsetMs)) warnings.push("clock_skew");
  return { status, warnings };
}

/** What a kiosk request may change on the stored kiosk row. */
export interface KioskContact {
  status: KioskStatus;
  warnings: KioskWarning[];
  lastSeenAt: EpochMs | null;
  health: (KioskHealth & { reportedAt: EpochMs }) | null;
  clock: { offsetMs: number; ntpSynced: boolean; observedAt: EpochMs } | null;
}

/** Health fields that change with every scan or upload; they are only refreshed with last contact (R-KIOSK-04). */
const BUSY_HEALTH = new Set(["reportedAt", "lastScanAt", "queuedAttempts"]);

/**
 * R-KIOSK-04: whether a kiosk request has to write the kiosk row. Every write re-runs the dashboard's live queries, so a
 * request that only moves timestamps writes at most once per `kioskHealth.contactWriteMs`. Status, warnings, sync
 * state, a clock offset change of `kioskHealth.clockWriteDeltaMs` or more, and any other health change write at once.
 */
export function contactNeedsWrite(stored: KioskContact, next: KioskContact, now: EpochMs): boolean {
  const coarse = (at: EpochMs | null | undefined) => at == null || now - at >= C.kioskHealth.contactWriteMs;
  if (next.status !== stored.status || next.warnings.join() !== stored.warnings.join()) return true;
  if (next.lastSeenAt !== stored.lastSeenAt && coarse(stored.lastSeenAt)) return true;
  if (next.clock && (!stored.clock || next.clock.ntpSynced !== stored.clock.ntpSynced ||
    Math.abs(next.clock.offsetMs - stored.clock.offsetMs) >= C.kioskHealth.clockWriteDeltaMs || coarse(stored.clock.observedAt))) return true;
  if (next.health) {
    if (!stored.health) return true;
    const h = next.health as unknown as Record<string, unknown>;
    const o = stored.health as unknown as Record<string, unknown>;
    const keys = new Set([...Object.keys(h), ...Object.keys(o)]);
    const changed = [...keys].filter((k) => JSON.stringify(h[k]) !== JSON.stringify(o[k]));
    if (changed.some((k) => !BUSY_HEALTH.has(k))) return true;
    if (changed.length && coarse(stored.health.reportedAt)) return true;
  }
  return false;
}

export type AlertCondition = "offline" | "never_synced" | "device_fault" | "stale" | "queue_backlog" | "clock_skew";

/** R-ALERT-01 conditions for one active kiosk. Offline and stale never fire together. */
export function alertConditions(k: KioskHealthInput, now: EpochMs): AlertCondition[] {
  const status = kioskStatusAt(k.lastSeenAt, now);
  const out: AlertCondition[] = [];
  if (status === "never") out.push("never_synced");
  else if (status === "offline") out.push("offline");
  else if (status === "stale") out.push("stale");
  if (hasDeviceFault(k)) out.push("device_fault");
  if ((k.health?.queuedPunches ?? 0) >= C.kioskHealth.alertQueueBacklog) out.push("queue_backlog");
  if (k.clock && isClockSkewed(k.clock.offsetMs)) out.push("clock_skew");
  return out;
}

export type PunchTimeVerdict = { ok: false } | { ok: true; clockTrust: ClockTrust };

/** R-CLOCK-02/03 for one punch row. */
export function judgePunchTime(occurredAt: EpochMs, serverNow: EpochMs, requestOffsetMs: number, clockSynced: boolean): PunchTimeVerdict {
  if (occurredAt < C.clock.minPlausibleEpochMs || occurredAt - serverNow > C.clock.rejectFutureMs) return { ok: false };
  const suspect = !clockSynced || isClockSkewed(requestOffsetMs) ||
    occurredAt - serverNow > C.clock.maxFutureMs || serverNow - occurredAt > C.clock.staleEvidenceMs;
  return { ok: true, clockTrust: suspect ? "suspect" : "ok" };
}
