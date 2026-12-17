// Kiosk HTTP API bodies (CONTRACT 6). Each route is one internal mutation that authenticates the device
// credential, records the clock reading, and returns { status, body } for http.ts. Owner: builder A.
import { normalizeDepartment } from "../domain/workerFields";
import { ConvexError, v } from "convex/values";
import { C } from "../domain/constants";
import { canonicalJson, sha256HexSync } from "../domain/digest";
import { sealBinding } from "../domain/sealing";
import { attemptException } from "../domain/engine";
import { isClockSkewed, judgePunchTime } from "../domain/kiosk";
import { addDays, factoryDateOf } from "../domain/time";
import type { AttemptDecision, DegradedReason } from "../domain/types";
import { embeddingToBase64 } from "../face/web/math";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { reconcileExceptions, recomputeWorker } from "./engine";
import { recordContact, refreshKiosk } from "./kiosks";
import { sealingKey } from "./pinSealing";
import { audit, getSettings, normalizeEmployeeId, requireText, rosterCounter, markRosterConflict, trustedApplied } from "./lib";
import { assertEmployeeIdFree, buildTemplate, requireActiveForEnroll } from "./workers";

/* eslint-disable @typescript-eslint/no-explicit-any */
export type HttpResult = { status: number; body: any };
const err = (status: number, code: string, message: string, details?: unknown): HttpResult =>
  ({ status, body: { error: details ? { code, message, details } : { code, message } } });
const ok = (body: unknown): HttpResult => ({ status: 200, body });
const UNAUTHORIZED = err(401, "UNAUTHORIZED", "Kiosk not authorized.");
const INVALID = (message: string) => err(400, "INVALID_REQUEST", message);
const routeArgs = { tokenHash: v.string(), clockMs: v.number(), body: v.any() };

const ERROR_STATUS: Record<string, number> = {
  MODEL_VERSION_MISMATCH: 409, EMPLOYEE_ID_TAKEN: 409, QUALITY_REJECTED: 422, CONSENT_STALE: 422, INVALID_ARGUMENT: 400, NOT_FOUND: 400,
};

/** A ConvexError thrown by shared worker/template code, as the kiosk API's error body; null for anything else. */
export function convexErrorResult(e: unknown): HttpResult | null {
  if (!(e instanceof ConvexError) || typeof e.data?.code !== "string" || !ERROR_STATUS[e.data.code]) return null;
  const { code, message, details } = e.data;
  const status = ERROR_STATUS[code];
  return { status, body: { error: status === 400 ? { code: "INVALID_REQUEST", message } : details ? { code, message, details } : { code, message } } };
}

const isStr = (x: unknown, max = 200): x is string => typeof x === "string" && x.length > 0 && x.length <= max;
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isNumOrNull = (x: unknown) => x === null || isNum(x);
const isBool = (x: unknown): x is boolean => typeof x === "boolean";

/** Authenticate the credential and record the clock reading (R-CLOCK-01). */
async function begin(
  ctx: MutationCtx, a: { tokenHash: string; clockMs: number },
  extra?: (now: number, offsetMs: number) => Partial<Pick<Doc<"kiosks">, "clock" | "lastSeenAt" | "health">>,
) {
  const k = await ctx.db.query("kiosks").withIndex("by_credential_hash", (q) => q.eq("credentialHash", a.tokenHash)).unique();
  if (!k || !k.active || !k.credentialHash) return null;
  const now = Date.now();
  const offsetMs = a.clockMs - now;
  const contact = { clock: { offsetMs, ntpSynced: k.clock?.ntpSynced ?? false, observedAt: now }, ...extra?.(now, offsetMs) };
  // Written only when the dashboard would show something new (R-KIOSK-04): this runs on every kiosk request.
  // The bench fixture's kiosk keeps the always-advancing registration revision, so any ordinary contact after a
  // grant still invalidates that grant's baseline (bench.ts `ordinary`).
  const bench = await ctx.db.query("benchGrants").withIndex("by_slot", (q) => q.eq("slot", "kiosk3")).first();
  const kiosk = bench?.kioskId === k._id ? await refreshKiosk(ctx, k, now, contact) : await recordContact(ctx, k, now, contact);
  return { kiosk, now, offsetMs };
}

/**
 * CONTRACT 6.3: each active admin/supervisor's lossy PIN verifier (never the hash) and the public key that
 * manual-punch PINs are sealed to. A PIN set before verifiers existed is left out until it is set again.
 */
export async function supervisorsPayload(ctx: QueryCtx) {
  const supervisors = [];
  for (const role of ["admin", "supervisor"] as const) {
    for (const m of await ctx.db.query("members").withIndex("by_active_and_role", (q) => q.eq("active", true).eq("role", role)).collect()) {
      if (!m.kioskPin?.verifier) continue;
      const { algorithm, iterations, salt, bits, value } = m.kioskPin.verifier;
      supervisors.push({ memberId: m._id, name: m.name, role: m.role, pin: { algorithm, iterations, salt, bits, verifier: value } });
    }
  }
  supervisors.sort((a, b) => (a.memberId < b.memberId ? -1 : 1));
  const key = sealingKey();
  const sealingKeyPublic = key.ok ? key.publicKey : null;
  return { digest: sha256HexSync(canonicalJson({ sealingKey: sealingKeyPublic, supervisors })), sealingKey: sealingKeyPublic, supervisors };
}

// ------------------------------------------------------------------ 6.1 heartbeat

const DEGRADED: DegradedReason[] = ["camera_error", "model_error", "no_roster", "model_version_mismatch", "liveness_required_unavailable", "clock_unsynced", "upload_quarantine"];

/** Optional `rejectedPunches` (CONTRACT 6.1): undefined when absent (older kiosks), null when malformed. */
function parseRejected(x: unknown) {
  if (x === undefined) return undefined;
  if (!Array.isArray(x) || x.length > C.kioskProtocol.healthRejectedGroups) return null;
  const ok = x.every((g) => g && typeof g === "object" && isStr(g.code, 64) && (g.source === "face" || g.source === "manual") &&
    isNum(g.count) && g.count >= 0 && isNumOrNull(g.lastAt));
  return ok ? x.map((g) => ({ code: g.code as string, source: g.source as "face" | "manual", count: g.count as number, lastAt: g.lastAt as number | null })) : null;
}

function parseHealth(h: any) {
  if (!h || typeof h !== "object") return null;
  const rejectedPunches = parseRejected(h.rejectedPunches);
  if (rejectedPunches === null) return null;
  const bools = ["cameraOk", "modelOk", "livenessAvailable"].every((k) => isBool(h[k]));
  const nums = ["rosterSize", "queuedPunches", "queuedAttempts", "quarantinedPunches"].every((k) => isNum(h[k]) && h[k] >= 0);
  if (!bools || !nums || !isNumOrNull(h.lastScanAt) || !Array.isArray(h.degraded) || !h.degraded.every((d: string) => DEGRADED.includes(d as DegradedReason))) return null;
  if (!isStr(h.softwareVersion) || !isStr(h.modelVersion)) return null;
  return {
    cameraOk: h.cameraOk, modelOk: h.modelOk, livenessAvailable: h.livenessAvailable, rosterSize: h.rosterSize,
    queuedPunches: h.queuedPunches, queuedAttempts: h.queuedAttempts, quarantinedPunches: h.quarantinedPunches,
    lastScanAt: h.lastScanAt, degraded: h.degraded as DegradedReason[], softwareVersion: h.softwareVersion, modelVersion: h.modelVersion,
    ...(rejectedPunches ? { rejectedPunches } : {}),
  };
}

export const heartbeat = internalMutation({
  args: routeArgs,
  handler: async (ctx, a): Promise<HttpResult> => {
    const health = parseHealth(a.body?.health);
    const valid = health !== null && isBool(a.body?.ntpSynced);
    const s = await begin(ctx, a, (now, offsetMs) => valid ? {
      lastSeenAt: now, health: { ...health, reportedAt: now }, clock: { offsetMs, ntpSynced: a.body.ntpSynced, observedAt: now },
    } : {});
    if (!s) return UNAUTHORIZED;
    if (!valid) return INVALID("heartbeat needs ntpSynced and health");
    const k = s.kiosk;
    const counter = (await rosterCounter(ctx)).value;
    await markRosterConflict(ctx, k, counter);
    const { timezone } = await getSettings(ctx);
    return ok({
      serverTimeMs: s.now, clockOffsetMs: s.offsetMs, clockStatus: isClockSkewed(s.offsetMs) ? "skewed" : "ok",
      kiosk: {
        id: k._id, name: k.name, direction: k.direction, livenessRequired: k.settings.livenessRequired,
        matchThreshold: k.settings.matchThreshold ?? C.recognition.matchThreshold, minMargin: k.settings.minMargin ?? C.recognition.minMargin,
      },
      factory: { timezone },
      modelVersion: C.face.modelVersion,
      rosterSequence: counter,
      // A cache ahead of a restored target cannot count as synchronized. Keep the stored evidence.
      rosterAppliedSequence: trustedApplied(k, counter),
      supervisorsDigest: (await supervisorsPayload(ctx)).digest,
    });
  },
});

// ------------------------------------------------------------------ 6.2 roster

export function rosterWorker(w: Doc<"workers">) {
  const t = w.active && w.template && w.template.modelVersion === C.face.modelVersion ? w.template : null;
  return {
    id: w._id, name: w.name, employeeId: w.employeeId, department: w.department, active: w.active, sequence: w.rosterSequence,
    template: t ? { modelVersion: t.modelVersion, embedding: embeddingToBase64(t.embedding) } : null,
  };
}

export const roster = internalMutation({
  args: routeArgs,
  handler: async (ctx, a): Promise<HttpResult> => {
    const s = await begin(ctx, a);
    if (!s) return UNAUTHORIZED;
    const k = s.kiosk;
    const cursor = a.body?.cursor;
    const counter = (await rosterCounter(ctx)).value;
    if (await markRosterConflict(ctx, k, counter)) {
      return err(409, "RECEIPT_UNKNOWN", "Reconcile the device and target before syncing.");
    }
    let receipt: NonNullable<typeof k.pendingReceipt>;
    let after: number | null;
    if (cursor == null) {
      receipt = {
        id: `r_${crypto.randomUUID()}`, sequence: counter,
        sinceSequence: a.body?.full === true ? null : trustedApplied(k, counter), issuedAt: s.now,
      };
      after = receipt.sinceSequence;
    } else {
      const pending = k.pendingReceipt;
      if (k.rosterRestartRequired || !pending?.continuation || pending.sequence !== counter || pending.id !== a.body?.receiptId
          || pending.continuation.cursor !== cursor) {
        return err(409, "RECEIPT_UNKNOWN", "Roster page is not current. Start again.");
      }
      receipt = pending;
      after = pending.continuation.after;
    }
    const upTo = receipt.sequence;
    const rows = await ctx.db.query("workers")
      .withIndex("by_roster_sequence", (q) => (after === null ? q.lte("rosterSequence", upTo) : q.gt("rosterSequence", after).lte("rosterSequence", upTo)))
      .take(C.kioskProtocol.rosterPageSize + 1);
    const page = rows.slice(0, C.kioskProtocol.rosterPageSize);
    const done = rows.length <= C.kioskProtocol.rosterPageSize;
    // Rotate an opaque token on every page. The client never chooses the index position.
    const nextCursor = `c_${crypto.randomUUID()}`;
    const continuation = done ? null : { cursor: nextCursor, after: page[page.length - 1].rosterSequence };
    await ctx.db.patch(k._id, { rosterRestartRequired: false, pendingReceipt: { ...receipt, continuation } });
    return ok({
      receipt: { id: receipt.id, sequence: receipt.sequence }, mode: receipt.sinceSequence === null ? "full" : "delta",
      workers: page.map(rosterWorker), cursor: nextCursor, done,
    });
  },
});

export const rosterAck = internalMutation({
  args: routeArgs,
  handler: async (ctx, a): Promise<HttpResult> => {
    const s = await begin(ctx, a);
    if (!s) return UNAUTHORIZED;
    const r = s.kiosk.pendingReceipt;
    const head = (await rosterCounter(ctx)).value;
    if (await markRosterConflict(ctx, s.kiosk, head)) {
      return err(409, "RECEIPT_UNKNOWN", "Reconcile the device and target before syncing.");
    }
    if (s.kiosk.rosterRestartRequired || !r || a.body?.receiptId !== r.id || r.sequence !== head || r.continuation !== null) {
      return err(409, "RECEIPT_UNKNOWN", "Roster receipt is incomplete or stale. Start again.");
    }
    const appliedSequence = r.sequence;
    await ctx.db.patch(s.kiosk._id, { rosterAppliedSequence: appliedSequence, pendingReceipt: null });
    return ok({ appliedSequence });
  },
});

// ------------------------------------------------------------------ 6.3 supervisors

export const supervisors = internalMutation({
  args: routeArgs,
  handler: async (ctx, a): Promise<HttpResult> => {
    if (!(await begin(ctx, a))) return UNAUTHORIZED;
    return ok(await supervisorsPayload(ctx));
  },
});

// ------------------------------------------------------------------ 6.4 punches

type RowResult = { key: string; status: "created" | "duplicate"; punchId?: Id<"punches">; clockTrust?: string } |
  { key: string; status: "rejected" | "retry"; code: string; message: string; retryAfterMs?: number };
const reject = (key: string, code: string, message: string): RowResult => ({ key, status: "rejected", code, message });
/** CONTRACT 6.4: the kiosk keeps the row and sends it again later (not before `retryAfterMs`); never quarantined. */
const retry = (key: string, code: string, message: string, retryAfterMs?: number): RowResult =>
  ({ key, status: "retry", code, message, ...(retryAfterMs && retryAfterMs > 0 ? { retryAfterMs: Math.ceil(retryAfterMs) } : {}) });

async function activeSupervisor(ctx: QueryCtx, id: unknown) {
  const sid = typeof id === "string" ? ctx.db.normalizeId("members", id) : null;
  const m = sid ? await ctx.db.get(sid) : null;
  return m && m.active && (m.role === "admin" || m.role === "supervisor") ? m : null;
}

/** Read-only twin of begin()'s credential check, for the PIN steps that run before the writing mutation. */
async function kioskForToken(ctx: QueryCtx, tokenHash: string) {
  const k = await ctx.db.query("kiosks").withIndex("by_credential_hash", (q) => q.eq("credentialHash", tokenHash)).unique();
  return k && k.active && k.credentialHash ? k : null;
}

const GRACE_MS = C.pin.previousPinGraceDays * 86_400_000;

/**
 * R-PUNCH-04: an admin/supervisor at `occurredAt`. Now one: since their rights last began (a punch dated while
 * they were a viewer or deactivated never counts). Their last period of rights (an offline punch made before
 * they were deactivated or made a viewer) counts for pin.previousPinGraceDays after it ended. Earlier
 * periods are not kept and fail closed.
 */
export function mayManualPunch(m: Doc<"members">, occurredAt: number, now: number): boolean {
  if (m.active && (m.role === "admin" || m.role === "supervisor") && occurredAt >= (m.kioskRightsSince ?? -Infinity)) return true;
  const end = m.kioskRightsEndedAt;
  return typeof end === "number" && occurredAt < end && occurredAt >= (m.kioskRightsEndedFrom ?? -Infinity) && now - end <= GRACE_MS;
}

const previousPinUsable = (p: Doc<"members">["kioskPinPrevious"], now: number): p is NonNullable<Doc<"members">["kioskPinPrevious"]> =>
  !!p && now - p.replacedAt <= GRACE_MS;

export const isSeal = (x: any): x is { keyId: string; ciphertext: string } =>
  !!x && typeof x === "object" && isStr(x.keyId, 128) && isStr(x.ciphertext, 4096);

/** CONTRACT 6.4 row shape, shared by the PIN steps and the writing mutation so they agree on which rows count. */
const punchRowOk = (r: any) => !!r && typeof r === "object" && isStr(r.key) && isStr(r.workerId) && (r.type === "in" || r.type === "out") &&
  isNum(r.occurredAt) && (r.source === "face" || r.source === "manual") && isNumOrNull(r.score) && isNumOrNull(r.margin) &&
  (r.liveness === "passed" || r.liveness === "not_checked") && isBool(r.clockSynced) &&
  (r.modelVersion === null || isStr(r.modelVersion)) && (r.pinSeal === undefined || r.pinSeal === null || isSeal(r.pinSeal)) &&
  (r.source === "face" ? isNum(r.score) && r.supervisorId === null : isStr(r.supervisorId));

const rowBinding = (kioskId: Id<"kiosks">, r: any) => sealBinding({
  kioskId, key: r.key, workerId: r.workerId, type: r.type, occurredAt: r.occurredAt, supervisorId: r.supervisorId, clockSynced: r.clockSynced,
});

/**
 * A sealed manual row whose fate the PIN decides: well formed, new, a known worker, and a supervisor with a PIN
 * who may punch then. Any other row is answered by the writing mutation without a PIN check, so it never
 * reserves one (R-PIN-02) and the server never opens its seal.
 */
async function pinCandidate(ctx: QueryCtx, kioskId: Id<"kiosks">, r: any, now: number) {
  if (!punchRowOk(r) || r.source !== "manual" || !isSeal(r.pinSeal)) return null;
  if (await ctx.db.query("punches").withIndex("by_kiosk_key", (q) => q.eq("kioskId", kioskId).eq("idempotencyKey", r.key)).unique()) return null;
  const workerId = ctx.db.normalizeId("workers", r.workerId);
  if (!workerId || !(await ctx.db.get(workerId))) return null;
  const sid = ctx.db.normalizeId("members", r.supervisorId);
  const member = sid ? await ctx.db.get(sid) : null;
  if (!member || !member.kioskPin || !mayManualPunch(member, r.occurredAt, now)) return null;
  return { member, bind: rowBinding(kioskId, r) };
}

// ---- per (kiosk, supervisor) PIN lockout (R-PIN-02); used by manual punches and enrollment

const lockMs = (lockouts: number) => Math.min(C.pin.lockoutSeconds * 2 ** lockouts, C.pin.maxLockoutSeconds) * 1000;
const pinFailureRow = (ctx: QueryCtx, kioskId: Id<"kiosks">, memberId: Id<"members">) =>
  ctx.db.query("kioskPinFailures").withIndex("by_kiosk_member", (q) => q.eq("kioskId", kioskId).eq("memberId", memberId)).unique();
const lockedErr = (until: number, now: number) =>
  err(429, "PIN_LOCKED", `Too many wrong PINs at this kiosk. Try again in ${Math.max(1, Math.ceil((until - now) / 60_000))} minutes.`);

/**
 * Reserves up to `want` server-side PIN checks for one supervisor at one kiosk. Each reserved check counts
 * as a failure until it is settled (settlePinCheck), so parallel requests can't exceed the limit; reaching it
 * starts a lockout that doubles each time in a row (pin.lockoutSeconds .. pin.maxLockoutSeconds).
 * `startedLock` is the lockout this call started, if any, so a settled check can take it back.
 */
async function reservePinChecks(ctx: MutationCtx, kioskId: Id<"kiosks">, memberId: Id<"members">, want: number, now: number) {
  const row = await pinFailureRow(ctx, kioskId, memberId);
  if (row && (row.lockedUntil ?? 0) > now) return { allowed: 0, lockedUntil: row.lockedUntil!, startedLock: null };
  const count = row?.count ?? 0;
  const allowed = Math.max(0, Math.min(want, C.pin.maxFailedAttempts - count));
  const lockouts = row?.lockouts ?? 0;
  const next = count + allowed >= C.pin.maxFailedAttempts
    ? { count: 0, lockedUntil: now + lockMs(lockouts), lockouts: lockouts + 1, updatedAt: now }
    : { count: count + allowed, lockedUntil: null, lockouts, updatedAt: now };
  if (row) await ctx.db.patch(row._id, next);
  else await ctx.db.insert("kioskPinFailures", { kioskId, memberId, ...next });
  return { allowed, lockedUntil: next.lockedUntil, startedLock: allowed > 0 ? next.lockedUntil : null };
}

async function clearPinFailures(ctx: MutationCtx, kioskId: Id<"kiosks">, memberId: Id<"members">) {
  const row = await pinFailureRow(ctx, kioskId, memberId);
  if (row) await ctx.db.delete(row._id);
}

/**
 * Settles one reserved check whose PIN proved right. The current PIN clears the row (R-PIN-02). The replaced
 * one (proving an older punch) only gives its own check back: it never ends a lockout it did not start, so a
 * leaked old PIN cannot reset the count for guessing the new one.
 */
async function settlePinCheck(ctx: MutationCtx, kioskId: Id<"kiosks">, member: Doc<"members">, salt: string, startedLock: number | null, now: number) {
  if (member.kioskPin?.salt === salt) return clearPinFailures(ctx, kioskId, member._id);
  const row = await pinFailureRow(ctx, kioskId, member._id);
  if (!row) return;
  if (startedLock !== null && row.lockedUntil === startedLock) {
    // This request's reservations started the lockout, and one of them was right after all: undo it.
    await ctx.db.patch(row._id, { count: C.pin.maxFailedAttempts - 1, lockedUntil: null, lockouts: Math.max(0, row.lockouts - 1), updatedAt: now });
  } else if (!row.lockedUntil || row.lockedUntil <= now) {
    const count = Math.max(0, row.count - 1);
    if (count === 0 && row.lockouts === 0) await ctx.db.delete(row._id); // back to a clean slate
    else await ctx.db.patch(row._id, { count, updatedAt: now });
  }
}

/** A stored PIN hash the PIN step checks a guess against; `salt` identifies it when the result comes back. */
export type PinRecord = { iterations: number; salt: string; hash: string };
export type PinCheck = { index: number; result: "ok"; salt: string } |
  { index: number; result: "wrong" | "locked" | "unreadable" | "unavailable" | "deferred" };
export const pinCheck = v.union(
  v.object({ index: v.number(), result: v.literal("ok"), salt: v.string() }),
  v.object({ index: v.number(), result: v.union(v.literal("wrong"), v.literal("locked"), v.literal("unreadable"), v.literal("unavailable"), v.literal("deferred")) }),
);
/** A reserved check whose guess matched a stored PIN (`salt`); the writing mutation settles it. */
export type PinSettle = { memberId: Id<"members">; salt: string; startedLock: number | null };
const pinSettle = v.object({ memberId: v.id("members"), salt: v.string(), startedLock: v.union(v.number(), v.null()) });

/**
 * Manual-punch PIN step 0 (before any seal is opened): authenticate the kiosk and list the sealed rows whose
 * fate the PIN decides, each with the binding its seal must carry. Rows for a supervisor locked at this kiosk
 * are "locked" without opening anything. Null when the credential is not valid (nothing is decrypted).
 */
export const punchPinCandidates = internalQuery({
  args: { tokenHash: v.string(), body: v.any() },
  handler: async (ctx, a) => {
    const k = await kioskForToken(ctx, a.tokenHash);
    const rows = a.body?.punches;
    if (!k || !Array.isArray(rows) || rows.length > C.kioskProtocol.maxBatch) return null;
    const now = Date.now();
    const candidates: { index: number; bind: string }[] = [];
    const locked: number[] = [];
    const lockedFor = new Map<Id<"members">, boolean>();
    for (const [index, r] of rows.entries()) {
      const c = await pinCandidate(ctx, k._id, r, now);
      if (!c) continue;
      let isLocked = lockedFor.get(c.member._id);
      if (isLocked === undefined) {
        const f = await pinFailureRow(ctx, k._id, c.member._id);
        lockedFor.set(c.member._id, (isLocked = (f?.lockedUntil ?? 0) > now));
      }
      if (isLocked) locked.push(index);
      else candidates.push({ index, bind: c.bind });
    }
    return { candidates, locked };
  },
});

/**
 * Manual-punch PIN step 1 (http.ts opened the candidates' seals). For each row that is still a candidate and
 * whose seal is bound to it: reserve one check per distinct PIN guess per supervisor and return the hashes
 * to check. Rows whose guess got no reservation are "locked".
 */
export const punchPinBegin = internalMutation({
  args: { tokenHash: v.string(), body: v.any(), seals: v.array(v.object({ index: v.number(), guess: v.number(), bind: v.string() })) },
  handler: async (ctx, a) => {
    const k = await kioskForToken(ctx, a.tokenHash);
    const rows = a.body?.punches;
    if (!k || !Array.isArray(rows)) return null;
    const now = Date.now();
    const out: { index: number; status: "verify" | "locked" | "unreadable"; guess: number }[] = [];
    const bySupervisor = new Map<Id<"members">, { member: Doc<"members">; guesses: number[]; seals: typeof a.seals }>();
    for (const s of a.seals) {
      const c = await pinCandidate(ctx, k._id, rows[s.index], now);
      if (!c) continue; // the writing mutation answers the row
      if (s.bind !== c.bind) {
        out.push({ index: s.index, status: "unreadable", guess: s.guess });
        continue;
      }
      const e = bySupervisor.get(c.member._id) ?? { member: c.member, guesses: [], seals: [] };
      if (!e.guesses.includes(s.guess)) e.guesses.push(s.guess);
      e.seals.push(s);
      bySupervisor.set(c.member._id, e);
    }
    const verify: { guess: number; memberId: Id<"members">; startedLock: number | null; pins: PinRecord[] }[] = [];
    for (const [sid, e] of bySupervisor) {
      const { allowed, startedLock } = await reservePinChecks(ctx, k._id, sid, e.guesses.length, now);
      const granted = new Set(e.guesses.slice(0, allowed));
      for (const s of e.seals) out.push({ index: s.index, status: granted.has(s.guess) ? "verify" : "locked", guess: s.guess });
      const cur = e.member.kioskPin!;
      const prev = e.member.kioskPinPrevious;
      const pins: PinRecord[] = [{ iterations: cur.iterations, salt: cur.salt, hash: cur.hash }];
      if (previousPinUsable(prev, now)) pins.push({ iterations: prev.iterations, salt: prev.salt, hash: prev.hash });
      for (const g of granted) verify.push({ guess: g, memberId: sid, startedLock, pins });
    }
    return { rows: out, verify };
  },
});

const PIN_REJECTIONS = {
  unreadable: ["PIN_SEAL_INVALID", "The sealed PIN could not be opened or belongs to another punch."],
  wrong: ["PIN_INVALID", "Supervisor PIN is not correct."],
} as const;
const PIN_RETRIES = {
  unavailable: ["PIN_CHECK_UNAVAILABLE", "The server has no usable PIN sealing key, so it cannot check manual punches yet."],
  locked: ["PIN_LOCKED", "Too many wrong PINs for this supervisor at this kiosk."],
  deferred: ["PIN_CHECK_DEFERRED", "Too many sealed PINs in one upload; the rest are checked on the next one."],
} as const;

/** R-PUNCH-04 for one manual row: "current"/"previous" PIN accepted, or the rejection / retry. */
async function manualPin(ctx: QueryCtx, kioskId: Id<"kiosks">, m: Doc<"members">, r: any, check: PinCheck | undefined, now: number): Promise<"current" | "previous" | RowResult> {
  const key: string = r.key;
  if (!mayManualPunch(m, r.occurredAt, now)) {
    return reject(key, "SUPERVISOR_NOT_ALLOWED", "Only an admin or supervisor who was active at that time can record a manual punch.");
  }
  if (!check) {
    if (r.pinSeal == null) return reject(key, "PIN_REQUIRED", "A manual punch needs the supervisor's sealed PIN (update the kiosk).");
    if (!m.kioskPin) return reject(key, "PIN_INVALID", "This supervisor has no kiosk PIN.");
    // A candidate the PIN step did not reach (it changed while the request ran): check it next time.
    return retry(key, ...PIN_RETRIES.deferred);
  }
  if (check.result === "locked") {
    const f = await pinFailureRow(ctx, kioskId, m._id);
    return retry(key, ...PIN_RETRIES.locked, (f?.lockedUntil ?? now) - now);
  }
  if (check.result === "unavailable" || check.result === "deferred") {
    const [code, message] = PIN_RETRIES[check.result];
    return retry(key, code, message);
  }
  if (check.result !== "ok") {
    const [code, message] = PIN_REJECTIONS[check.result];
    return reject(key, code, message);
  }
  if (m.kioskPin?.salt === check.salt) return "current";
  const p = m.kioskPinPrevious;
  if (previousPinUsable(p, now) && p.salt === check.salt && r.occurredAt < p.replacedAt) return "previous";
  return reject(key, "PIN_INVALID", "That PIN had already been replaced when this punch was made.");
}

export const punches = internalMutation({
  args: { ...routeArgs, pinChecks: v.optional(v.array(pinCheck)), pinSettle: v.optional(v.array(pinSettle)) },
  handler: async (ctx, a): Promise<HttpResult> => {
    const s = await begin(ctx, a);
    if (!s) return UNAUTHORIZED;
    // Every reserved check whose PIN proved right is settled here, whatever its rows' outcome (R-PIN-02).
    for (const st of a.pinSettle ?? []) {
      const m = await ctx.db.get(st.memberId);
      if (m) await settlePinCheck(ctx, s.kiosk._id, m, st.salt, st.startedLock, s.now);
    }
    const rows = a.body?.punches;
    if (!Array.isArray(rows)) return INVALID("punches must be a list");
    if (rows.length > C.kioskProtocol.maxBatch) return err(413, "TOO_LARGE", "Send at most 100 rows.");
    const { timezone } = await getSettings(ctx);
    const checks = new Map((a.pinChecks ?? []).map((c) => [c.index, c]));
    const touched = new Map<Id<"workers">, Set<string>>();
    const results: RowResult[] = [];
    for (const [i, r] of rows.entries()) {
      const key = typeof r?.key === "string" ? r.key : "";
      if (!punchRowOk(r)) { results.push(reject(key, "INVALID_ROW", "Punch row is not valid.")); continue; }
      const existing = await ctx.db.query("punches").withIndex("by_kiosk_key", (q) => q.eq("kioskId", s.kiosk._id).eq("idempotencyKey", key)).unique();
      if (existing) {
        const same = existing.workerId === r.workerId && existing.type === r.type && existing.occurredAt === r.occurredAt && existing.source === r.source;
        results.push(same ? { key, status: "duplicate", punchId: existing._id, clockTrust: existing.clockTrust }
          : reject(key, "KEY_CONFLICT", "This key was already used for a different punch."));
        continue;
      }
      const workerId = ctx.db.normalizeId("workers", r.workerId);
      if (!workerId || !(await ctx.db.get(workerId))) { results.push(reject(key, "UNKNOWN_WORKER", "Worker is not known.")); continue; }
      let supervisorId: Id<"members"> | null = null;
      const manual = r.source === "manual";
      if (manual) {
        // The supervisor must have been allowed to punch at occurredAt and the server checks their PIN:
        // an offline punch stays valid if they were deactivated (or the PIN changed) before it uploaded.
        supervisorId = ctx.db.normalizeId("members", r.supervisorId);
        const m = supervisorId ? await ctx.db.get(supervisorId) : null;
        if (!m) { results.push(reject(key, "UNKNOWN_SUPERVISOR", "Supervisor is not known.")); continue; }
        const pin = await manualPin(ctx, s.kiosk._id, m, r, checks.get(i), s.now);
        if (typeof pin !== "string") { results.push(pin); continue; }
      }
      const verdict = judgePunchTime(r.occurredAt, s.now, s.offsetMs, r.clockSynced);
      if (!verdict.ok) { results.push(reject(key, "IMPLAUSIBLE_TIME", "Punch time is impossible.")); continue; }
      const factoryDate = factoryDateOf(r.occurredAt, timezone);
      // A manual row has no recognition evidence, whatever the kiosk sent (its seal does not cover these fields).
      const punchId = await ctx.db.insert("punches", {
        workerId, kioskId: s.kiosk._id, type: r.type, source: r.source, occurredAt: r.occurredAt, receivedAt: s.now, factoryDate,
        idempotencyKey: key, score: manual ? null : r.score, margin: manual ? null : r.margin,
        liveness: manual ? "not_checked" : r.liveness, supervisorId, clockTrust: verdict.clockTrust,
        modelVersion: manual ? null : r.modelVersion, legacyId: null,
      });
      results.push({ key, status: "created", punchId, clockTrust: verdict.clockTrust });
      const dates = touched.get(workerId) ?? new Set<string>();
      for (const d of [addDays(factoryDate, -1), factoryDate, addDays(factoryDate, 1)]) dates.add(d);
      touched.set(workerId, dates);
    }
    for (const [workerId, dates] of touched) await recomputeWorker(ctx, workerId, [...dates], s.now);
    return ok({ results });
  },
});

// ------------------------------------------------------------------ 6.5 attempts

const DECISIONS: AttemptDecision[] = ["accepted", "near_miss", "rejected_unknown", "rejected_ambiguous", "rejected_liveness", "rejected_quality"];

export const attempts = internalMutation({
  args: routeArgs,
  handler: async (ctx, a): Promise<HttpResult> => {
    const s = await begin(ctx, a);
    if (!s) return UNAUTHORIZED;
    const rows = a.body?.attempts;
    if (!Array.isArray(rows)) return INVALID("attempts must be a list");
    if (rows.length > C.kioskProtocol.maxBatch) return err(413, "TOO_LARGE", "Send at most 100 rows.");
    const { timezone } = await getSettings(ctx);
    const results: Omit<RowResult, "punchId">[] = [];
    for (const r of rows) {
      const key = typeof r?.key === "string" ? r.key : "";
      const shapeOk = isStr(key) && isNum(r.occurredAt) && DECISIONS.includes(r.decision) &&
        (r.candidateWorkerId === null || isStr(r.candidateWorkerId)) && isNumOrNull(r.bestScore) && isNumOrNull(r.secondScore) &&
        isNumOrNull(r.margin) && isNum(r.threshold) && isNum(r.minMargin) && isStr(r.modelVersion) &&
        ["passed", "failed", "not_checked"].includes(r.liveness) && (r.punchKey === null || isStr(r.punchKey));
      if (!shapeOk) { results.push(reject(key, "INVALID_ROW", "Attempt row is not valid.")); continue; }
      const existing = await ctx.db.query("recognitionAttempts").withIndex("by_kiosk_key", (q) => q.eq("kioskId", s.kiosk._id).eq("idempotencyKey", key)).unique();
      if (existing) {
        const same = existing.occurredAt === r.occurredAt && existing.decision === r.decision && (existing.candidateWorkerId ?? null) === r.candidateWorkerId;
        results.push(same ? { key, status: "duplicate" } : reject(key, "KEY_CONFLICT", "This key was already used for a different attempt."));
        continue;
      }
      const candidateWorkerId = r.candidateWorkerId === null ? null : ctx.db.normalizeId("workers", r.candidateWorkerId);
      if (r.candidateWorkerId !== null && (!candidateWorkerId || !(await ctx.db.get(candidateWorkerId)))) {
        results.push(reject(key, "UNKNOWN_WORKER", "Worker is not known."));
        continue;
      }
      if (!judgePunchTime(r.occurredAt, s.now, s.offsetMs, true).ok) { results.push(reject(key, "IMPLAUSIBLE_TIME", "Attempt time is impossible.")); continue; }
      const punch = r.punchKey === null ? null
        : await ctx.db.query("punches").withIndex("by_kiosk_key", (q) => q.eq("kioskId", s.kiosk._id).eq("idempotencyKey", r.punchKey)).unique();
      const row = {
        kioskId: s.kiosk._id, idempotencyKey: key, occurredAt: r.occurredAt, factoryDate: factoryDateOf(r.occurredAt, timezone),
        decision: r.decision as AttemptDecision, candidateWorkerId, bestScore: r.bestScore, secondScore: r.secondScore, margin: r.margin,
        threshold: r.threshold, minMargin: r.minMargin, modelVersion: r.modelVersion, liveness: r.liveness, punchKey: r.punchKey, punchId: punch?._id ?? null,
      };
      const attemptId = await ctx.db.insert("recognitionAttempts", row);
      const exception = attemptException({ _id: attemptId, ...row });
      if (exception) await reconcileExceptions(ctx, [], [exception], { factoryDate: row.factoryDate, workerId: candidateWorkerId }, s.now);
      results.push({ key, status: "created" });
    }
    return ok({ results });
  },
});

// ------------------------------------------------------------------ 6.6 enroll (two steps around the PIN check in http.ts)

/** Step 1: auth, supervisor, and one reserved PIN check for this kiosk (R-PIN-02). Returns the stored PIN hash to verify. */
export const enrollBegin = internalMutation({
  args: routeArgs,
  handler: async (ctx, a): Promise<HttpResult | { status: 0; pin: { iterations: number; salt: string; hash: string } }> => {
    const s = await begin(ctx, a);
    if (!s) return UNAUTHORIZED;
    const b = a.body;
    if (b?.kioskId !== s.kiosk._id) return INVALID("refresh kiosk settings before enrollment");
    if (!isStr(b?.requestKey) || !isStr(b?.supervisorPin, 16) || (b.recover !== true && (!b.worker || typeof b.worker !== "object"))) return INVALID("enroll request is not valid");
    const sup = await activeSupervisor(ctx, b.supervisorId);
    if (!sup || !sup.kioskPin) return err(403, "PIN_INVALID", "Supervisor PIN is not correct.");
    const r = await reservePinChecks(ctx, s.kiosk._id, sup._id, 1, s.now);
    if (!r.allowed) return lockedErr(r.lockedUntil!, s.now);
    return { status: 0, pin: { iterations: sup.kioskPin.iterations, salt: sup.kioskPin.salt, hash: sup.kioskPin.hash } };
  },
});

const APPROVAL_MESSAGE = `Saved. It waits for approval in the dashboard by another supervisor or an admin (within ${C.enrollment.kioskApprovalDays} days).`;
const pendingBody = (p: Doc<"pendingEnrollments">) =>
  ({ status: p.status === "awaiting_review" ? "pending" : p.status, pendingId: p._id, workerId: p.workerId, expiresAt: p.expiresAt, message: APPROVAL_MESSAGE });

/**
 * Step 2: record the PIN result (R-PIN-02/04); on success replay, or check the scans and store a pending enrollment.
 * Nothing changes on the worker or the roster until another member approves it (kioskEnrollments.approve).
 * Template errors come back as error results (not thrown), so the right PIN's lockout reset is kept.
 */
export const enrollFinish = internalMutation({
  args: { ...routeArgs, pinOk: v.boolean(), checkedPinHash: v.string(), embeddings: v.array(v.array(v.float64())) },
  handler: async (ctx, a): Promise<HttpResult> => {
    const s = await begin(ctx, a);
    if (!s) return UNAUTHORIZED;
    const b = a.body;
    const sup = await activeSupervisor(ctx, b.supervisorId);
    if (!sup) return err(403, "PIN_INVALID", "Supervisor PIN is not correct.");
    if (b.kioskId !== s.kiosk._id) return INVALID("kiosk changed during enrollment");
    if (!sup.kioskPin || sup.kioskPin.hash !== a.checkedPinHash) return err(403, "PIN_INVALID", "Supervisor PIN changed.");
    if (!a.pinOk) {
      // enrollBegin already counted this check; say "locked" once it used the last try.
      const row = await pinFailureRow(ctx, s.kiosk._id, sup._id);
      return row?.lockedUntil && row.lockedUntil > s.now ? lockedErr(row.lockedUntil, s.now) : err(403, "PIN_INVALID", "Supervisor PIN is not correct.");
    }
    await clearPinFailures(ctx, s.kiosk._id, sup._id);
    try {
      return await submitEnrollment(ctx, s, sup, b, a.embeddings);
    } catch (e) {
      const r = convexErrorResult(e);
      if (r) return r; // nothing was written yet but the reset above
      throw e;
    }
  },
});

async function submitEnrollment(
  ctx: MutationCtx, s: NonNullable<Awaited<ReturnType<typeof begin>>>, sup: Doc<"members">, b: any, embeddings: number[][],
): Promise<HttpResult> {
  // Idempotent replay and recovery, checked after the PIN and in the writing mutation, for this kiosk only.
  const prior = await ctx.db.query("pendingEnrollments")
    .withIndex("by_kiosk_request_key", q => q.eq("kioskId", s.kiosk._id).eq("requestKey", b.requestKey)).unique();
  const cancelled = await ctx.db.query("cancelledEnrollmentKeys")
    .withIndex("by_kiosk_request_key", q => q.eq("kioskId", s.kiosk._id).eq("requestKey", b.requestKey)).unique();
  if ((prior && prior.supervisorId !== sup._id) || (cancelled && cancelled.supervisorId !== sup._id)) {
    return INVALID("enrollment supervisor changed");
  }
  if (b.recover === true) {
    if (b.worker !== undefined || b.embeddings !== undefined) return INVALID("recovery takes no capture");
    if (prior) return ok(pendingBody(prior));
    // Both reads and the cancellation share the submission transaction's conflict set.
    if (!cancelled) await ctx.db.insert("cancelledEnrollmentKeys", {
      kioskId: s.kiosk._id, supervisorId: sup._id, requestKey: b.requestKey, cancelledAt: s.now,
    });
    return ok({ status: "cancelled" });
  }
  if (cancelled) return err(409, "CANCELLED", "Request was cancelled during recovery.");
  const target = b.worker;
  if (!target || typeof target !== "object" || Array.isArray(target) ||
      !("new" in target ? Object.keys(target).length === 1 :
        Object.keys(target).length === 2 && typeof target.id === "string" &&
        Number.isSafeInteger(target.sequence) && target.sequence > 0)) {
    return INVALID("choose a new worker or one existing worker and its revision");
  }
  let newWorker: Doc<"pendingEnrollments">["newWorker"] = null;
  if ("new" in target) {
    const n = target.new;
    if (!n || !isStr(n.name) || !n.name.trim() || (n.department != null && typeof n.department !== "string")
        || (n.employeeId != null && typeof n.employeeId !== "string")
        || Object.keys(n).some(k => !["name", "department", "employeeId"].includes(k))) {
      return INVALID("new worker needs a name and optional text fields");
    }
    newWorker = { name: requireText(n.name, "Name"), employeeId: normalizeEmployeeId(n.employeeId), department: normalizeDepartment(n.department) };
  }
  // A replay must identify the same target even after a new worker has been approved.
  if (prior) {
    if (prior.supervisorId !== sup._id || canonicalJson(prior.newWorker) !== canonicalJson(newWorker) ||
        (!newWorker && (prior.workerId !== target.id || prior.targetSequence !== target.sequence))) return INVALID("enrollment target changed on retry");
    return ok(pendingBody(prior));
  }
  if (!isNum(b.consentAgeMs) || typeof b.modelVersion !== "string") return INVALID("consentAgeMs and modelVersion are required");
  let workerId: Id<"workers"> | null = null;
  let targetSequence: number | null = null;
  if (newWorker) {
    await assertEmployeeIdFree(ctx, newWorker.employeeId);
  } else {
    const id = typeof target.id === "string" ? ctx.db.normalizeId("workers", target.id) : null;
    const worker = id ? await ctx.db.get(id) : null;
    if (!worker) return INVALID("worker is not known");
    requireActiveForEnroll(worker);
    workerId = worker._id;
    if (worker.rosterSequence !== target.sequence) return err(409, "STALE_TARGET", "Refresh the roster and confirm consent again.");
    targetSequence = worker.rosterSequence;
  }
  const t = buildTemplate({ modelVersion: b.modelVersion, embeddings: embeddings, consentAgeMs: b.consentAgeMs });
  const pendingId = await ctx.db.insert("pendingEnrollments", {
    kioskId: s.kiosk._id, requestKey: b.requestKey, supervisorId: sup._id, workerId, newWorker, targetSequence,
    template: { ...t, consentAt: s.now - b.consentAgeMs }, status: "awaiting_review", submittedAt: s.now,
    expiresAt: s.now + C.enrollment.kioskApprovalDays * 86_400_000, decidedAt: null, decidedBy: null,
  });
  await audit(ctx, {
    actor: { kind: "kiosk", id: s.kiosk._id }, action: "kioskEnrollments.submit", targetTable: "pendingEnrollments", targetId: pendingId,
    details: { supervisorId: sup._id, consentBy: sup._id, workerId, newWorker, kept: t.kept, modelVersion: t.modelVersion },
  });
  return ok(pendingBody((await ctx.db.get(pendingId))!));
}
