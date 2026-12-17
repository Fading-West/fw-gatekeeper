// Isolated negative-fixture protocol. No call to begin(), refreshKiosk(), the
// ordinary roster/ack, attendance, enrollment, alert or scheduler paths.
import { v, type Infer } from "convex/values";
import { C } from "../domain/constants";
import { base64ToBytes, canonicalJson, sha256BytesHexSync, sha256HexSync } from "../domain/digest";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { rosterWorker } from "./kioskApi";
import { rosterCounter, validSequence } from "./lib";

const fixture = {
  negative: "561ccdc0a2b0602ed810f6a52bc15a25348d59f02b9f59f67f8917824656af22",
  enrolled: "6c008d3ad0725a65f643113164349dd1dc560b39037ed509de7162c0b10ec634",
  sequence: 53, employee: "SIM-FACE-17",
};
const effects = ["open", "snapshot", "confirm_cache", "rejection", "finish"] as const;
export const operations = ["preflight", "status", ...effects] as const;
const pins = v.object({
  origin: v.string(), device: v.string(), kioskId: v.id("kiosks"),
  workerId: v.id("workers"), templateSha: v.string(), manifestSha: v.string(),
});
type Pins = Infer<typeof pins>;
type Grant = Doc<"benchGrants">;
const digest = (o: unknown) => sha256HexSync(canonicalJson(o));
const hex = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const key = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{32}$/.test(s);
const object = (s: unknown): s is Record<string, unknown> => !!s && typeof s === "object" && !Array.isArray(s);
const exact = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);

// Outside the offline simulator even the cancellation path is unavailable.
export function syntheticRuntime(origin: string) {
  return process.env.VITEST === "true" && origin === "https://some.convex.site";
}

export function enabled(origin: string) {
  return syntheticRuntime(origin) &&
    process.env.FWG_BENCH_ENABLED === "synthetic-only-v2" &&
    origin === process.env.CONVEX_SITE_URL && origin === process.env.FWG_BENCH_STAGING_ORIGIN;
}

function bound(p: Pins) {
  return enabled(p.origin) && p.kioskId === process.env.FWG_BENCH_KIOSK_ID &&
    hex(p.device) && p.device === process.env.FWG_BENCH_DEVICE_SHA256;
}

async function onlyGrant(ctx: QueryCtx) {
  return ctx.db.query("benchGrants").withIndex("by_slot", q => q.eq("slot", "kiosk3")).unique();
}

// Re-read all inputs in the transaction that commits each effect. The registration
// digest includes its credential generation, settings, pending receipt and health.
async function ordinary(ctx: QueryCtx, p: Pins) {
  const k = await ctx.db.get(p.kioskId);
  const counter = await rosterCounter(ctx);
  // All ordinary role/activation and PIN changes append a member audit row.
  // Read the head by creation order, even if two writes have identical "at".
  const memberHead = await ctx.db.query("auditLog")
    .withIndex("by_table", q => q.eq("targetTable", "members")).order("desc").first();
  return { k, counter, baseline: digest([k, counter.value, counter.lastPurgeSequence, memberHead?._id ?? null]) };
}

async function inspect(ctx: QueryCtx, p: Pins) {
  const { k, counter, baseline } = await ordinary(ctx, p);
  if (!k?.active || k.rosterConflict || !validSequence(k.rosterAppliedSequence ?? 0, counter.value) ||
      !Number.isSafeInteger(k.registrationRevision ?? 0) || !k.credentialHash ||
      k.credentialIssuedAt === null || k.credentialRevokedAt !== null ||
      k.pendingReceipt !== null || counter.value !== fixture.sequence || k.settings.livenessRequired ||
      (k.settings.matchThreshold ?? C.recognition.matchThreshold) !== C.recognition.matchThreshold ||
      (k.settings.minMargin ?? C.recognition.minMargin) !== C.recognition.minMargin) return null;
  const registrations = await ctx.db.query("kiosks")
    .withIndex("by_credential_hash", q => q.eq("credentialHash", k.credentialHash)).take(2);
  if (registrations.length !== 1 || registrations[0]._id !== p.kioskId) return null;
  for (const role of ["admin", "supervisor"] as const) {
    const members = await ctx.db.query("members")
      .withIndex("by_active_and_role", q => q.eq("active", true).eq("role", role)).take(101);
    if (members.length > 100 || members.some(m => m.kioskPin !== null)) return null;
  }
  const workers = await ctx.db.query("workers").withIndex("by_roster_sequence").take(53);
  if (workers.length !== 52 || workers.filter(w => w.active).length !== 50 ||
      workers.some((w, i) => !Number.isSafeInteger(w.rosterSequence) ||
        w.rosterSequence <= (workers[i - 1]?.rosterSequence ?? 0)) ||
      workers.filter(w => w.template !== null).length !== 1) return null;
  const ref = workers[51];
  if (ref._id !== p.workerId || !ref.active || ref.employeeId !== fixture.employee ||
      ref.rosterSequence !== fixture.sequence || ref.template?.modelVersion !== C.face.modelVersion) return null;
  const embedding = ref.template.embedding;
  if (embedding.length !== C.face.recognizer.embeddingDim || !embedding.every(Number.isFinite) ||
      Math.abs(Math.hypot(...embedding) - 1) >= 0.001) return null;
  const rows = workers.map(rosterWorker);
  const templateSha = sha256BytesHexSync(base64ToBytes(rows[51].template!.embedding));
  const manifestSha = digest({ fixture, rows, policy: C.recognition });
  if (templateSha !== p.templateSha || manifestSha !== p.manifestSha) return null;
  return { rows, baseline, applied: k.rosterAppliedSequence, purge: counter.lastPurgeSequence };
}

// No public provisioning, renewal or reset. A consumed or expired row still
// occupies the sole indexed slot. A competing insert conflicts on that read.
export const authorize = internalMutation({
  args: { pins }, returns: v.union(v.null(), v.id("benchGrants")),
  handler: async (ctx, { pins: p }) => {
    const monitor = process.env.FWG_BENCH_MONITOR_SHA256;
    if (!hex(monitor) || monitor === p.device || !bound(p) || await onlyGrant(ctx)) return null;
    const checked = await inspect(ctx, p);
    if (!checked) return null;
    const { baseline, applied, purge } = checked;
    const issuedAt = Date.now();
    return ctx.db.insert("benchGrants", {
      slot: "kiosk3", ...p, monitor, observations: [], baseline, applied, purge, issuedAt, expiresAt: issuedAt + 300_000,
      ticketSalt: crypto.randomUUID(), owner: null, reservedAt: null, lastSignedAt: null, stop: null,
      deadline: null, commits: [], signedCommits: [], receipt: null, attempt: null,
    });
  },
});

// A closed HTTP gate can only restrict the transaction. Never trust an open
// observation in place of rechecking the binding inside the mutation.
const proof = v.object({ monitor: v.string(), at: v.number(), digest: v.string() });
const request = { gateClosed: v.boolean(), origin: v.string(), device: v.string(), raw: v.string(),
  proof: v.union(v.null(), proof) };

function currentEvidence(g: Grant, p: Infer<typeof proof> | null, now: number) {
  const last = g.observations[g.observations.length - 1];
  if (!p || p.monitor !== g.monitor || g.monitor !== process.env.FWG_BENCH_MONITOR_SHA256 ||
      p.monitor === g.device || !Number.isSafeInteger(p.at) || p.at > now || now - p.at >= 2000 ||
      g.observations.length !== (g.owner === null ? 0 : g.commits.length + 1) ||
      (last && p.at < last.at) || !hex(p.digest) || g.observations.some(x => x.digest === p.digest)) return null;
  return [...g.observations, { at: p.at, digest: p.digest }];
}

// Bound silent abandonment separately from freshness of each new proof.
function leaseUntil(g: Grant) {
  const last = g.observations[g.observations.length - 1];
  return last ? Math.min(last.at + 12000, g.deadline ?? g.expiresAt) : g.expiresAt;
}

// Bind continuation to the previous response. No status or recovery query
// exposes a continuation. A lost reply blocks both replay and the next step.
const ticket = (g: Grant, owner: string, ordinal: number) =>
  digest([g.ticketSalt, g._id, owner, g.device, g.manifestSha, ordinal]);
type RequestArgs = { origin: string; device: string; raw: string };
async function authenticated(ctx: QueryCtx, a: RequestArgs) {
  const g = await onlyGrant(ctx);
  if (!g || g.origin !== a.origin || g.device !== a.device) return null;
  let body: unknown;
  try { body = JSON.parse(a.raw); } catch { return null; }
  if (!object(body) || !object(body.payload) || !key(body.owner) ||
      typeof body.at !== "number" || !Number.isSafeInteger(body.at) ||
      a.raw !== canonicalJson({ at: body.at, grant: g._id, kioskId: g.kioskId, owner: body.owner, payload: body.payload }) ||
      (g.owner !== null && g.owner !== body.owner)) return null;
  return { g, owner: body.owner, at: body.at, payload: body.payload };
}

// Only an authenticated, current request can seal an unfinished grant.
// An observed fault is terminal, even after restart, restoration or clock rollback.
async function stop(ctx: MutationCtx, g: Grant, reason: string, observedAt: number) {
  if (!g.stop && g.commits.length < effects.length) {
    await ctx.db.patch(g._id, { stop: { reason, observedAt } });
  }
  return null;
}

function windowFault(g: Grant, now: number) {
  if (now < (g.commits[g.commits.length - 1] ?? g.reservedAt ?? g.issuedAt)) return "rollback";
  if (now >= g.expiresAt || (g.deadline !== null && now >= g.deadline)) return "expired";
  if (now >= leaseUntil(g)) return "monitor-expired";
  return null;
}

// This janitor is not the enforcement boundary. Admission checks the lease
// transactionally even when background work is late or the host has died.
export const expire = internalMutation({
  args: {}, returns: v.null(),
  handler: async ctx => {
    const g = await onlyGrant(ctx);
    if (!g || !syntheticRuntime(g.origin) || g.stop || g.commits.length === effects.length) return null;
    const now = Date.now();
    const reason = windowFault(g, now);
    return reason ? stop(ctx, g, reason, now) : null;
  },
});

function clockFault(g: Grant, now: number, at: number) {
  const fault = windowFault(g, now);
  if (fault) return fault;
  if (g.lastSignedAt !== null && at < g.lastSignedAt) return "rollback";
  if (Math.abs(now - at) > 5000) return "skew";
  if (at >= Math.min(g.expiresAt, g.deadline ?? g.expiresAt)) return "signed-deadline";
  return null;
}

const nullableString = v.union(v.null(), v.string());
const nullableNumber = v.union(v.null(), v.number());
const evidence = v.object({
  monitor: v.string(), observations: v.array(v.object({ at: v.number(), digest: v.string() })),
  leaseUntil: v.number(),
  grant: v.id("benchGrants"), kioskId: v.id("kiosks"), owner: nullableString, manifestSha: v.string(),
  sequence: v.number(), commits: v.array(v.number()), signedCommits: v.array(v.number()),
  receipt: nullableString, acknowledged: v.boolean(),
  attemptKey: nullableString, finished: v.boolean(), expiresAt: v.number(), deadline: nullableNumber,
  issuedAt: v.number(), reservedAt: nullableNumber, lastSignedAt: nullableNumber,
  stop: v.union(v.null(), v.object({ reason: v.string(), observedAt: v.number() })),
  occurredAt: nullableNumber, bestScore: nullableNumber,
  snapshotMatchesNow: v.boolean(), ordinaryUnchanged: v.boolean(), appliedBefore: nullableNumber, appliedNow: nullableNumber,
  purgeBefore: nullableNumber, purgeNow: nullableNumber, pendingNow: v.boolean(),
});

async function status(ctx: QueryCtx, g: Grant) {
  const { k, counter, baseline } = await ordinary(ctx, g);
  return {
    monitor: g.monitor, observations: g.observations, leaseUntil: leaseUntil(g),
    grant: g._id, kioskId: g.kioskId, owner: g.owner, manifestSha: g.manifestSha, sequence: fixture.sequence,
    commits: g.commits, signedCommits: g.signedCommits, receipt: g.receipt, acknowledged: g.commits.length >= 3,
    attemptKey: g.attempt?.key ?? null, finished: g.commits.length === effects.length,
    issuedAt: g.issuedAt, reservedAt: g.reservedAt, lastSignedAt: g.lastSignedAt,
    expiresAt: g.expiresAt, deadline: g.deadline, stop: g.stop,
    occurredAt: g.attempt?.occurredAt ?? null, bestScore: g.attempt?.bestScore ?? null,
    snapshotMatchesNow: (await inspect(ctx, g))?.baseline === g.baseline,
    ordinaryUnchanged: baseline === g.baseline, appliedBefore: g.applied, appliedNow: k?.rosterAppliedSequence ?? null,
    purgeBefore: g.purge, purgeNow: counter.lastPurgeSequence, pendingNow: k?.pendingReceipt != null,
  };
}

// Privileged, read-only evidence remains available after disabling the HTTP gate.
export const reconcile = internalQuery({
  args: { grant: v.id("benchGrants") }, returns: v.union(v.null(), evidence),
  handler: async (ctx, { grant }) => {
    const g = await ctx.db.get(grant);
    return g ? status(ctx, g) : null;
  },
});

// Privileged cancellation covers key loss and a request still in flight.
// Unlike reconcile this operation deliberately writes a terminal marker.
export const seal = internalMutation({
  args: { grant: v.id("benchGrants") }, returns: v.null(),
  handler: async (ctx, { grant }) => {
    const g = await ctx.db.get(grant);
    return g ? stop(ctx, g, "operator", Date.now()) : null;
  },
});

// Private operator adapter for observer EOF or timeout. A delayed notification
// must never cancel a different owner or a grant pinned to another observer.
export const monitorLost = internalMutation({
  args: { grant: v.id("benchGrants"), owner: v.string(), monitor: v.string() }, returns: v.null(),
  handler: async (ctx, a) => {
    const g = await ctx.db.get(a.grant);
    if (!g || !syntheticRuntime(g.origin) || a.monitor !== g.monitor || a.owner !== g.owner) return null;
    return stop(ctx, g, "monitor-lost", Date.now());
  },
});

export const observe = internalMutation({
  args: { ...request, op: v.union(v.literal("preflight"), v.literal("status")) },
  returns: v.union(v.null(), evidence, v.object({
    grant: v.id("benchGrants"), kioskId: v.id("kiosks"), owner: v.string(), device: v.string(),
    ticket: v.string(), reservedAt: v.number(), deadline: v.number(), expiresAt: v.number(), manifestSha: v.string(), workerId: v.id("workers"),
    templateSha: v.string(), sequence: v.number(), negative: v.string(), enrolled: v.string(),
  })),
  handler: async (ctx, a) => {
    const auth = await authenticated(ctx, a);
    if (!auth) return null;
    const { g, owner, at, payload } = auth;
    const now = Date.now();
    if (a.op === "status") {
      if (!exact(payload, {})) return null;
      if (a.gateClosed) return stop(ctx, g, "binding", now);
      // Reconciliation is a stop, never a way to resume a partial run.
      await stop(ctx, g, clockFault(g, now, at) ?? (bound(g) ? "reconcile" : "binding"), now);
      if (!bound(g) || Math.abs(now - at) > 5000) return null;
      return status(ctx, (await ctx.db.get(g._id))!);
    }
    if (g.owner !== null || g.stop) return null;
    if (a.gateClosed) return stop(ctx, g, "binding", now);
    const fault = clockFault(g, now, at);
    if (fault) return stop(ctx, g, fault, now);
    if (!bound(g) || (await inspect(ctx, g))?.baseline !== g.baseline) return stop(ctx, g, "binding", now);
    if (!exact(payload, { ntp: true, v1: true })) return stop(ctx, g, "health", now);
    const observations = currentEvidence(g, a.proof, now);
    if (!observations) return stop(ctx, g, "monitor", now);
    const deadline = Math.min(g.expiresAt, now + 60_000);
    await ctx.db.patch(g._id, { observations, owner, reservedAt: now, deadline, lastSignedAt: at });
    return {
      grant: g._id, kioskId: g.kioskId, owner, device: g.device, reservedAt: now, deadline,
      ticket: ticket(g, owner, 0), expiresAt: g.expiresAt,
      manifestSha: g.manifestSha, workerId: g.workerId, templateSha: g.templateSha,
      sequence: fixture.sequence, negative: fixture.negative, enrolled: fixture.enrolled,
    };
  },
});

const row = v.object({
  id: v.id("workers"), name: v.string(), employeeId: nullableString, department: v.string(),
  active: v.boolean(), sequence: v.number(),
  template: v.union(v.null(), v.object({ modelVersion: v.string(), embedding: v.string() })),
});
const result = v.union(
  v.object({}),
  v.object({ receipt: v.string(), sequence: v.number(), rows: v.array(row), full: v.literal(true), done: v.literal(true) }),
  v.object({ receipt: v.string(), sequence: v.number() }),
  v.object({ key: v.string(), status: v.literal("created") }),
);

export const advance = internalMutation({
  args: { ...request, op: v.union(v.literal("open"), v.literal("snapshot"), v.literal("confirm_cache"),
    v.literal("rejection"), v.literal("finish")) },
  returns: v.union(v.null(), v.object({
    observedAt: v.number(), deadline: v.number(),
    grant: v.id("benchGrants"), owner: v.string(), step: v.string(), result, nextTicket: nullableString,
  })),
  handler: async (ctx, a) => {
    const auth = await authenticated(ctx, a);
    if (!auth) return null;
    const { g, owner, payload, at } = auth;
    const { ticket: presented, ntp, v1, ...p } = payload;
    if (g.stop || g.owner !== owner || g.deadline === null || g.reservedAt === null ||
        effects[g.commits.length] !== a.op || presented !== ticket(g, owner, g.commits.length)) return null;
    const now = Date.now();
    if (a.gateClosed) return stop(ctx, g, "binding", now);
    const fault = clockFault(g, now, at);
    if (fault) return stop(ctx, g, fault, now);
    if (g.signedCommits.length !== g.commits.length ||
        (g.commits.length > 0 && g.signedCommits[g.commits.length - 1] !== g.lastSignedAt)) return stop(ctx, g, "binding", now);
    const checked = bound(g) && await inspect(ctx, g);
    if (!checked || checked.baseline !== g.baseline) return stop(ctx, g, "binding", now);
    if (ntp !== true || v1 !== true) return stop(ctx, g, "health", now);
    const observations = currentEvidence(g, a.proof, now);
    if (!observations) return stop(ctx, g, "monitor", now);
    let { receipt, attempt } = g;
    let reply: Infer<typeof result> = {};
    switch (a.op) {
      case "open":
        if (!exact(p, {})) return stop(ctx, g, "payload", now);
        break;
      case "snapshot":
        if (receipt !== null || !exact(p, { full: true })) return stop(ctx, g, "payload", now);
        receipt = crypto.randomUUID();
        reply = { receipt, rows: checked.rows, sequence: fixture.sequence, full: true, done: true };
        break;
      case "confirm_cache":
        if (!receipt || !exact(p, { receipt, sequence: fixture.sequence, manifestSha: g.manifestSha })) return stop(ctx, g, "payload", now);
        reply = { receipt, sequence: fixture.sequence };
        break;
      case "rejection": {
        const { key: id, occurredAt, bestScore } = p;
        const { matchThreshold, nearMissMargin } = C.recognition;
        if (!receipt || attempt !== null || !key(id) || typeof occurredAt !== "number" ||
            !Number.isSafeInteger(occurredAt) ||
            !Number.isSafeInteger(g.commits[2]) || !Number.isSafeInteger(g.signedCommits[2]) ||
            occurredAt < g.commits[2] || occurredAt > now || now - occurredAt > 5000 ||
            occurredAt < g.signedCommits[2] || occurredAt > at || at - occurredAt > 5000 ||
            typeof bestScore !== "number" || !Number.isFinite(bestScore) ||
            bestScore < -1 || bestScore >= matchThreshold - nearMissMargin ||
            !exact(p, { key: id, occurredAt, bestScore, decision: "rejected_unknown",
              candidateWorkerId: g.workerId, modelVersion: C.face.modelVersion, punchKey: null,
              liveness: "not_checked", negative: fixture.negative })) return stop(ctx, g, "payload", now);
        attempt = { key: id, occurredAt, bestScore };
        reply = { key: id, status: "created" };
        break;
      }
      case "finish":
        if (!attempt || !exact(p, { attemptKey: attempt.key })) return stop(ctx, g, "payload", now);
        break;
    }
    // Sole successful effect, including on open. OCC revalidates the grant and every read
    // above if a concurrent request changes any binding or ordinary receipt.
    await ctx.db.patch(g._id, {
      observations, lastSignedAt: at, receipt, attempt, commits: [...g.commits, now], signedCommits: [...g.signedCommits, at],
    });
    const nextTicket = a.op === "finish" ? null : ticket(g, owner, g.commits.length + 1);
    return { observedAt: now, deadline: g.deadline, grant: g._id, owner, step: a.op, result: reply, nextTicket };
  },
});
