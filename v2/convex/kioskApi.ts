// Kiosk HTTP API bodies (CONTRACT 6). Each route is one internal mutation that authenticates the device
// credential, records the clock reading, and returns { status, body } for http.ts. Owner: builder A.
import { normalizeDepartment } from "../domain/workerFields";
import { v } from "convex/values";
import { C } from "../domain/constants";
import { canonicalJson, sha256HexSync } from "../domain/digest";
import { attemptException } from "../domain/engine";
import { isClockSkewed, judgePunchTime } from "../domain/kiosk";
import { addDays, factoryDateOf } from "../domain/time";
import type { AttemptDecision, DegradedReason } from "../domain/types";
import { embeddingToBase64 } from "../face/web/math";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { reconcileExceptions, recomputeWorker } from "./engine";
import { refreshKiosk } from "./kiosks";
import { audit, getSettings, normalizeEmployeeId, requireText, rosterCounter, validSequence } from "./lib";
import { assertEmployeeIdFree, buildTemplate, requireActiveForEnroll } from "./workers";

/* eslint-disable @typescript-eslint/no-explicit-any */
export type HttpResult = { status: number; body: any };
const err = (status: number, code: string, message: string, details?: unknown): HttpResult =>
  ({ status, body: { error: details ? { code, message, details } : { code, message } } });
const ok = (body: unknown): HttpResult => ({ status: 200, body });
const UNAUTHORIZED = err(401, "UNAUTHORIZED", "Kiosk not authorized.");
const INVALID = (message: string) => err(400, "INVALID_REQUEST", message);
const routeArgs = { tokenHash: v.string(), clockMs: v.number(), body: v.any() };

const isStr = (x: unknown, max = 200): x is string => typeof x === "string" && x.length > 0 && x.length <= max;
const isNum = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const isNumOrNull = (x: unknown) => x === null || isNum(x);
const isBool = (x: unknown): x is boolean => typeof x === "boolean";

/** Authenticate the credential and record the clock reading (R-CLOCK-01). */
async function begin(
  ctx: MutationCtx, a: { tokenHash: string; clockMs: number }, extra?: (now: number, offsetMs: number) => Partial<Doc<"kiosks">>,
) {
  const k = await ctx.db.query("kiosks").withIndex("by_credential_hash", (q) => q.eq("credentialHash", a.tokenHash)).unique();
  if (!k || !k.active || !k.credentialHash) return null;
  const now = Date.now();
  const offsetMs = a.clockMs - now;
  const kiosk = await refreshKiosk(ctx, k, now, {
    clock: { offsetMs, ntpSynced: k.clock?.ntpSynced ?? false, observedAt: now }, ...extra?.(now, offsetMs),
  });
  return { kiosk, now, offsetMs };
}

export async function supervisorsPayload(ctx: QueryCtx) {
  const supervisors = [];
  for (const role of ["admin", "supervisor"] as const) {
    for (const m of await ctx.db.query("members").withIndex("by_active_and_role", (q) => q.eq("active", true).eq("role", role)).collect()) {
      if (!m.kioskPin) continue;
      const { algorithm, iterations, salt, hash } = m.kioskPin;
      supervisors.push({ memberId: m._id, name: m.name, role: m.role, pin: { algorithm, iterations, salt, hash } });
    }
  }
  supervisors.sort((a, b) => (a.memberId < b.memberId ? -1 : 1));
  return { digest: sha256HexSync(canonicalJson(supervisors)), supervisors };
}

// ------------------------------------------------------------------ 6.1 heartbeat

const DEGRADED: DegradedReason[] = ["camera_error", "model_error", "no_roster", "model_version_mismatch", "liveness_required_unavailable", "clock_unsynced", "upload_quarantine"];

function parseHealth(h: any) {
  if (!h || typeof h !== "object") return null;
  const bools = ["cameraOk", "modelOk", "livenessAvailable"].every((k) => isBool(h[k]));
  const nums = ["rosterSize", "queuedPunches", "queuedAttempts", "quarantinedPunches"].every((k) => isNum(h[k]) && h[k] >= 0);
  if (!bools || !nums || !isNumOrNull(h.lastScanAt) || !Array.isArray(h.degraded) || !h.degraded.every((d: string) => DEGRADED.includes(d as DegradedReason))) return null;
  if (!isStr(h.softwareVersion) || !isStr(h.modelVersion)) return null;
  return {
    cameraOk: h.cameraOk, modelOk: h.modelOk, livenessAvailable: h.livenessAvailable, rosterSize: h.rosterSize,
    queuedPunches: h.queuedPunches, queuedAttempts: h.queuedAttempts, quarantinedPunches: h.quarantinedPunches,
    lastScanAt: h.lastScanAt, degraded: h.degraded as DegradedReason[], softwareVersion: h.softwareVersion, modelVersion: h.modelVersion,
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
      rosterAppliedSequence: validSequence(k.rosterAppliedSequence ?? 0, counter) ? k.rosterAppliedSequence : null,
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
    if (!validSequence(k.rosterAppliedSequence ?? 0, counter)) {
      return err(409, "RECEIPT_UNKNOWN", "Device sequence exceeds the roster. Reconcile the target before syncing.");
    }
    let receipt = k.pendingReceipt;
    let after: number | null;
    if (cursor === null || cursor === undefined) {
      // New receipt: sequence is read before the roster read; the server owns the cursor.
      // `full: true` = the kiosk holds no roster (new data dir, replaced device): send everything.
      receipt = {
        id: `r_${crypto.randomUUID()}`, sequence: counter,
        sinceSequence: a.body?.full === true ? null : k.rosterAppliedSequence, issuedAt: s.now,
      };
      await ctx.db.patch(k._id, { pendingReceipt: receipt });
      after = receipt.sinceSequence;
    } else {
      const m = typeof cursor === "string" ? /^c_(\d+)$/.exec(cursor) : null;
      if (!m) return INVALID("cursor is not valid");
      if (!receipt || a.body?.receiptId !== receipt.id) return err(409, "RECEIPT_UNKNOWN", "Roster receipt is not current; start again.");
      after = Number(m[1]);
    }
    if (receipt!.sequence !== counter) return err(409, "RECEIPT_UNKNOWN", "The roster changed. Start again.");
    const upTo = receipt!.sequence;
    const rows = await ctx.db.query("workers")
      .withIndex("by_roster_sequence", (q) => (after === null ? q.lte("rosterSequence", upTo) : q.gt("rosterSequence", after).lte("rosterSequence", upTo)))
      .take(C.kioskProtocol.rosterPageSize + 1);
    const page = rows.slice(0, C.kioskProtocol.rosterPageSize);
    const done = rows.length <= C.kioskProtocol.rosterPageSize;
    const last = page.length ? page[page.length - 1].rosterSequence : after ?? 0;
    return ok({
      receipt: { id: receipt!.id, sequence: receipt!.sequence }, mode: receipt!.sinceSequence === null ? "full" : "delta",
      workers: page.map(rosterWorker), cursor: `c_${last}`, done,
    });
  },
});

export const rosterAck = internalMutation({
  args: routeArgs,
  handler: async (ctx, a): Promise<HttpResult> => {
    const s = await begin(ctx, a);
    if (!s) return UNAUTHORIZED;
    const r = s.kiosk.pendingReceipt;
    if (!r || a.body?.receiptId !== r.id) return err(409, "RECEIPT_UNKNOWN", "Roster receipt is not current; start again.");
    // A worker edited during paging moves past receipt.sequence and may have been skipped: never certify that roster.
    if ((await rosterCounter(ctx)).value !== r.sequence || !validSequence(s.kiosk.rosterAppliedSequence ?? 0, r.sequence)) {
      return err(409, "RECEIPT_UNKNOWN", "The roster changed while it was sent; start again.");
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
  { key: string; status: "rejected"; code: string; message: string };
const reject = (key: string, code: string, message: string): RowResult => ({ key, status: "rejected", code, message });

async function activeSupervisor(ctx: QueryCtx, id: unknown) {
  const sid = typeof id === "string" ? ctx.db.normalizeId("members", id) : null;
  const m = sid ? await ctx.db.get(sid) : null;
  return m && m.active && (m.role === "admin" || m.role === "supervisor") ? m : null;
}

export const punches = internalMutation({
  args: routeArgs,
  handler: async (ctx, a): Promise<HttpResult> => {
    const s = await begin(ctx, a);
    if (!s) return UNAUTHORIZED;
    const rows = a.body?.punches;
    if (!Array.isArray(rows)) return INVALID("punches must be a list");
    if (rows.length > C.kioskProtocol.maxBatch) return err(413, "TOO_LARGE", "Send at most 100 rows.");
    const { timezone } = await getSettings(ctx);
    const touched = new Map<Id<"workers">, Set<string>>();
    const results: RowResult[] = [];
    for (const r of rows) {
      const key = typeof r?.key === "string" ? r.key : "";
      const shapeOk = isStr(key) && isStr(r.workerId) && (r.type === "in" || r.type === "out") && isNum(r.occurredAt) &&
        (r.source === "face" || r.source === "manual") && isNumOrNull(r.score) && isNumOrNull(r.margin) &&
        (r.liveness === "passed" || r.liveness === "not_checked") && isBool(r.clockSynced) &&
        (r.modelVersion === null || isStr(r.modelVersion)) && (r.supervisorId === null || isStr(r.supervisorId)) &&
        (r.source === "face" ? isNum(r.score) : r.supervisorId !== null);
      if (!shapeOk) { results.push(reject(key, "INVALID_ROW", "Punch row is not valid.")); continue; }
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
      if (r.source === "manual" || r.supervisorId !== null) {
        // Any known member: an offline manual punch stays valid if its supervisor was deactivated before upload.
        supervisorId = ctx.db.normalizeId("members", r.supervisorId);
        if (!supervisorId || !(await ctx.db.get(supervisorId))) { results.push(reject(key, "UNKNOWN_SUPERVISOR", "Supervisor is not known.")); continue; }
      }
      const verdict = judgePunchTime(r.occurredAt, s.now, s.offsetMs, r.clockSynced);
      if (!verdict.ok) { results.push(reject(key, "IMPLAUSIBLE_TIME", "Punch time is impossible.")); continue; }
      const factoryDate = factoryDateOf(r.occurredAt, timezone);
      const punchId = await ctx.db.insert("punches", {
        workerId, kioskId: s.kiosk._id, type: r.type, source: r.source, occurredAt: r.occurredAt, receivedAt: s.now, factoryDate,
        idempotencyKey: key, score: r.source === "manual" ? null : r.score, margin: r.source === "manual" ? null : r.margin,
        liveness: r.liveness, supervisorId, clockTrust: verdict.clockTrust, modelVersion: r.modelVersion, legacyId: null,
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

/** Step 1: auth, supervisor + lockout check. Returns the stored PIN hash to verify. */
export const enrollBegin = internalMutation({
  args: routeArgs,
  handler: async (ctx, a): Promise<HttpResult | { status: 0; pin: { iterations: number; salt: string; hash: string } }> => {
    const s = await begin(ctx, a);
    if (!s) return UNAUTHORIZED;
    const b = a.body;
    if (!isStr(b?.requestKey) || !isStr(b?.supervisorPin, 16) || !b?.worker || typeof b.worker !== "object") return INVALID("enroll request is not valid");
    const sup = await activeSupervisor(ctx, b.supervisorId);
    if (!sup || !sup.kioskPin) return err(403, "PIN_INVALID", "Supervisor PIN is not correct.");
    if ((sup.pinFailures?.lockedUntil ?? 0) > s.now) return err(429, "PIN_LOCKED", "Too many wrong PINs. Try again in 5 minutes.");
    return { status: 0, pin: { iterations: sup.kioskPin.iterations, salt: sup.kioskPin.salt, hash: sup.kioskPin.hash } };
  },
});

const APPROVAL_MESSAGE = `Saved. It waits for approval in the dashboard by another supervisor or an admin (within ${C.enrollment.kioskApprovalDays} days).`;
const pendingBody = (p: Doc<"pendingEnrollments">) =>
  ({ status: p.status, pendingId: p._id, workerId: p.workerId, expiresAt: p.expiresAt, message: APPROVAL_MESSAGE });

/**
 * Step 2: record the PIN result (R-PIN-02/04); on success replay, or check the scans and store a pending enrollment.
 * Nothing changes on the worker or the roster until another member approves it (kioskEnrollments.approve).
 * Throws ConvexError on template errors.
 */
export const enrollFinish = internalMutation({
  args: { ...routeArgs, pinOk: v.boolean(), embeddings: v.array(v.array(v.float64())) },
  handler: async (ctx, a): Promise<HttpResult> => {
    const s = await begin(ctx, a);
    if (!s) return UNAUTHORIZED;
    const b = a.body;
    const sup = await activeSupervisor(ctx, b.supervisorId);
    if (!sup) return err(403, "PIN_INVALID", "Supervisor PIN is not correct.");
    if ((sup.pinFailures?.lockedUntil ?? 0) > s.now) return err(429, "PIN_LOCKED", "Too many wrong PINs. Try again in 5 minutes.");
    if (!a.pinOk) {
      const count = (sup.pinFailures?.lockedUntil ? 0 : sup.pinFailures?.count ?? 0) + 1;
      const locked = count >= C.pin.maxFailedAttempts;
      await ctx.db.patch(sup._id, { pinFailures: { count: locked ? 0 : count, lockedUntil: locked ? s.now + C.pin.lockoutSeconds * 1000 : null } });
      return locked ? err(429, "PIN_LOCKED", "Too many wrong PINs. Try again in 5 minutes.") : err(403, "PIN_INVALID", "Supervisor PIN is not correct.");
    }
    if (sup.pinFailures) await ctx.db.patch(sup._id, { pinFailures: null });
    const target = b.worker;
    if (!target || typeof target !== "object" || Object.keys(target).length !== 1 ||
        !("id" in target || "new" in target)) return INVALID("choose exactly one enrollment target");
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
    const prior = await ctx.db.query("pendingEnrollments")
      .withIndex("by_kiosk_request_key", (q) => q.eq("kioskId", s.kiosk._id).eq("requestKey", b.requestKey)).unique();
    if (prior) {
      if (prior.supervisorId !== sup._id || canonicalJson(prior.newWorker) !== canonicalJson(newWorker) ||
          (!newWorker && prior.workerId !== target.id)) return INVALID("enrollment target changed on retry");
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
      targetSequence = worker.rosterSequence;
    }
    const t = buildTemplate({ modelVersion: b.modelVersion, embeddings: a.embeddings, consentAgeMs: b.consentAgeMs });
    const pendingId = await ctx.db.insert("pendingEnrollments", {
      kioskId: s.kiosk._id, requestKey: b.requestKey, supervisorId: sup._id, workerId, newWorker, targetSequence,
      template: { ...t, consentAt: s.now - b.consentAgeMs }, status: "pending", submittedAt: s.now,
      expiresAt: s.now + C.enrollment.kioskApprovalDays * 86_400_000, decidedAt: null, decidedBy: null,
    });
    await audit(ctx, {
      actor: { kind: "kiosk", id: s.kiosk._id }, action: "kioskEnrollments.submit", targetTable: "pendingEnrollments", targetId: pendingId,
      details: { supervisorId: sup._id, consentBy: sup._id, workerId, newWorker, kept: t.kept, modelVersion: t.modelVersion },
    });
    return ok(pendingBody((await ctx.db.get(pendingId))!));
  },
});
