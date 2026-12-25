// Kiosk devices, credentials, settings, status materialization and attempt stats (CONTRACT 5.5). Owner: builder A.
import { v } from "convex/values";
import type { AttemptRow, AttemptsView, IssuedCredential, KioskRow } from "../domain/api";
import { C } from "../domain/constants";
import { bytesToBase64Url, sha256HexSync } from "../domain/digest";
import { contactNeedsWrite, kioskState } from "../domain/kiosk";
import type { AttemptDecision } from "../domain/types";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalMutation, mutation, query, type MutationCtx } from "./_generated/server";
import { A, ALL, AS, audit, fail, memberActor, requireDate, requireMember, requireText, purgePending, rosterCounter, rosterEvidence } from "./lib";
import { kioskDirection } from "./schema";

export function kioskRow(k: Doc<"kiosks">, head: number, lastPurgeSequence: number | null): KioskRow {
  return {
    kioskId: k._id, name: k.name, location: k.location, direction: k.direction, active: k.active, status: k.status, warnings: k.warnings,
    lastSeenAt: k.lastSeenAt,
    credential: k.credentialHash ? "active" : k.credentialRevokedAt !== null ? "revoked" : "none",
    credentialIssuedAt: k.credentialIssuedAt, health: k.health, clock: k.clock,
    ...rosterEvidence(k, head),
    purgePending: k.active && purgePending(k, head, lastPurgeSequence),
    settings: k.settings,
  };
}

/** Recompute materialized status/warnings (R-KIOSK-*). Writes only when they change. */
export async function refreshKiosk(ctx: MutationCtx, k: Doc<"kiosks">, now: number, extra: Partial<Doc<"kiosks">> = {}) {
  const merged = { ...k, ...extra };
  const s = kioskState(merged, now);
  const changed = s.status !== k.status || s.warnings.join() !== k.warnings.join();
  if (changed || Object.keys(extra).length) {
    // Covers ordinary clock/health updates and receipt transactions, even
    // when a second request restores the same fields in the same millisecond.
    merged.registrationRevision = (k.registrationRevision ?? 0) + 1;
    await ctx.db.patch(k._id, { ...extra, ...s, registrationRevision: merged.registrationRevision });
  }
  return { ...merged, ...s };
}

/**
 * A kiosk request's contact (R-CLOCK-01, CONTRACT 6.1): clock reading, and from a heartbeat also last contact and
 * health. Writes only when the dashboard would show something new (R-KIOSK-04, `contactNeedsWrite`).
 * Returns the kiosk as of this request, written or not.
 */
export async function recordContact(ctx: MutationCtx, k: Doc<"kiosks">, now: number, contact: Partial<Pick<Doc<"kiosks">, "clock" | "lastSeenAt" | "health">>) {
  const merged = { ...k, ...contact };
  const s = kioskState(merged, now);
  const next = { ...merged, ...s };
  if (contactNeedsWrite(k, next, now)) await ctx.db.patch(k._id, { ...contact, ...s });
  return next;
}

export function newToken(): { token: string; hash: string } {
  const token = C.kioskProtocol.credentialPrefix + bytesToBase64Url(crypto.getRandomValues(new Uint8Array(C.kioskProtocol.credentialRandomBytes)));
  return { token, hash: sha256HexSync(token) };
}

export const list = query({
  args: {},
  handler: async (ctx): Promise<KioskRow[]> => {
    await requireMember(ctx, ALL);
    const { value, lastPurgeSequence } = await rosterCounter(ctx);
    return (await ctx.db.query("kiosks").collect()).map((k) => kioskRow(k, value, lastPurgeSequence))
      .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  },
});

export async function insertKiosk(ctx: MutationCtx, a: { name: string; location: string; direction: Doc<"kiosks">["direction"] }) {
  return await ctx.db.insert("kiosks", {
    name: requireText(a.name, "Name"), location: a.location.trim(), direction: a.direction, active: true,
    credentialHash: null, credentialIssuedAt: null, credentialRevokedAt: null,
    settings: { livenessRequired: false, matchThreshold: null, minMargin: null },
    status: "never", warnings: ["never"], lastSeenAt: null, health: null, clock: null, rosterAppliedSequence: null, pendingReceipt: null, legacyId: null,
  });
}

export const create = mutation({
  args: { name: v.string(), location: v.string(), direction: kioskDirection },
  handler: async (ctx, a): Promise<{ kioskId: Id<"kiosks"> }> => {
    const actor = await requireMember(ctx, A);
    const kioskId = await insertKiosk(ctx, a);
    await audit(ctx, { actor: memberActor(actor), action: "kiosks.create", targetTable: "kiosks", targetId: kioskId, details: a });
    return { kioskId };
  },
});

const inBounds = (x: number | null | undefined, [lo, hi]: number[]) => x === undefined || x === null || (x >= lo && x <= hi);

export const update = mutation({
  args: {
    kioskId: v.id("kiosks"), name: v.optional(v.string()), location: v.optional(v.string()), direction: v.optional(kioskDirection),
    livenessRequired: v.optional(v.boolean()), matchThreshold: v.optional(v.union(v.number(), v.null())), minMargin: v.optional(v.union(v.number(), v.null())),
  },
  handler: async (ctx, a): Promise<null> => {
    const actor = await requireMember(ctx, A);
    const k = await ctx.db.get(a.kioskId);
    if (!k) fail("NOT_FOUND", "Kiosk not found.");
    if (!inBounds(a.matchThreshold, C.recognition.thresholdBounds)) fail("INVALID_ARGUMENT", `Match threshold must be between ${C.recognition.thresholdBounds.join(" and ")}.`);
    if (!inBounds(a.minMargin, C.recognition.marginBounds)) fail("INVALID_ARGUMENT", `Margin must be between ${C.recognition.marginBounds.join(" and ")}.`);
    const next = {
      name: a.name === undefined ? k.name : requireText(a.name, "Name"),
      location: a.location === undefined ? k.location : a.location.trim(),
      direction: a.direction ?? k.direction,
      settings: {
        livenessRequired: a.livenessRequired ?? k.settings.livenessRequired,
        matchThreshold: a.matchThreshold === undefined ? k.settings.matchThreshold : a.matchThreshold,
        minMargin: a.minMargin === undefined ? k.settings.minMargin : a.minMargin,
      },
    };
    await refreshKiosk(ctx, k, Date.now(), next);
    await audit(ctx, { actor: memberActor(actor), action: "kiosks.update", targetTable: "kiosks", targetId: k._id, details: { before: { name: k.name, location: k.location, direction: k.direction, settings: k.settings }, after: next } });
    return null;
  },
});

export const storeCredential = internalMutation({
  args: { kioskId: v.id("kiosks"), hash: v.string(), actorId: v.id("members") },
  handler: async (ctx, a): Promise<number> => {
    // The action may have yielded after authorization; recheck the live session
    // and role in the same transaction that replaces the device credential.
    const actor = await requireMember(ctx, A);
    if (actor._id !== a.actorId) fail("FORBIDDEN", "Your account cannot do this.");
    const k = await ctx.db.get(a.kioskId);
    if (!k || !k.active) fail("NOT_FOUND", "Kiosk not found.");
    const now = Date.now();
    await ctx.db.patch(k._id, {
      registrationRevision: (k.registrationRevision ?? 0) + 1,
      rosterRestartRequired: k.rosterAppliedSequence !== null || k.pendingReceipt !== null,
      credentialHash: a.hash, credentialIssuedAt: now, credentialRevokedAt: null,
    });
    await audit(ctx, { actor: { kind: "member", id: a.actorId }, action: "kiosks.issueCredential", targetTable: "kiosks", targetId: k._id });
    return now;
  },
});

export const issueCredential = action({
  args: { kioskId: v.id("kiosks") },
  handler: async (ctx, { kioskId }): Promise<IssuedCredential> => {
    const actor = await ctx.runQuery(internal.members.authorize, { roles: A });
    const { token, hash } = newToken();
    const issuedAt: number = await ctx.runMutation(internal.kiosks.storeCredential, { kioskId, hash, actorId: actor.memberId });
    return { kioskId, token, issuedAt };
  },
});

async function revoke(ctx: MutationCtx, k: Doc<"kiosks">, extra: Partial<Doc<"kiosks">> = {}) {
  await ctx.db.patch(k._id, {
    ...extra, registrationRevision: (k.registrationRevision ?? 0) + 1,
    credentialHash: null, credentialRevokedAt: k.credentialHash ? Date.now() : k.credentialRevokedAt,
  });
}

export const revokeCredential = mutation({
  args: { kioskId: v.id("kiosks") },
  handler: async (ctx, { kioskId }): Promise<null> => {
    const actor = await requireMember(ctx, A);
    const k = await ctx.db.get(kioskId);
    if (!k) fail("NOT_FOUND", "Kiosk not found.");
    await revoke(ctx, k);
    await audit(ctx, { actor: memberActor(actor), action: "kiosks.revokeCredential", targetTable: "kiosks", targetId: k._id });
    return null;
  },
});

export const retire = mutation({
  args: { kioskId: v.id("kiosks") },
  handler: async (ctx, { kioskId }): Promise<null> => {
    const actor = await requireMember(ctx, A);
    const k = await ctx.db.get(kioskId);
    if (!k) fail("NOT_FOUND", "Kiosk not found.");
    await revoke(ctx, k, { active: false });
    await audit(ctx, { actor: memberActor(actor), action: "kiosks.retire", targetTable: "kiosks", targetId: k._id });
    return null;
  },
});

const DECISIONS: AttemptDecision[] = ["accepted", "near_miss", "rejected_unknown", "rejected_ambiguous", "rejected_liveness", "rejected_quality"];

export const attempts = query({
  args: { date: v.string(), kioskId: v.optional(v.id("kiosks")) },
  handler: async (ctx, { date, kioskId }): Promise<AttemptsView> => {
    await requireMember(ctx, AS);
    requireDate(date);
    // Bounded: the newest records.maxDayRows attempts of the day (a busy door records every face it sees).
    const read = kioskId
      ? await ctx.db.query("recognitionAttempts").withIndex("by_kiosk_date", (q) => q.eq("kioskId", kioskId).eq("factoryDate", date)).order("desc").take(C.records.maxDayRows + 1)
      : await ctx.db.query("recognitionAttempts").withIndex("by_date", (q) => q.eq("factoryDate", date)).order("desc").take(C.records.maxDayRows + 1);
    const truncated = read.length > C.records.maxDayRows;
    const rows = read.slice(0, C.records.maxDayRows);
    const names = new Map<string, string | null>();
    const nameOf = async (id: Id<"kiosks"> | Id<"workers"> | null) => {
      if (!id) return null;
      if (!names.has(id)) names.set(id, ((await ctx.db.get(id)) as { name?: string } | null)?.name ?? null);
      return names.get(id)!;
    };
    const attempts: AttemptRow[] = [];
    for (const r of rows) {
      attempts.push({
        attemptId: r._id, kioskId: r.kioskId, kioskName: (await nameOf(r.kioskId)) ?? "", occurredAt: r.occurredAt, decision: r.decision,
        candidateWorkerId: r.candidateWorkerId, candidateName: await nameOf(r.candidateWorkerId), bestScore: r.bestScore, secondScore: r.secondScore,
        margin: r.margin, threshold: r.threshold, minMargin: r.minMargin, liveness: r.liveness, punchId: r.punchId,
      });
    }
    const byDecision = Object.fromEntries(DECISIONS.map((d) => [d, 0])) as Record<AttemptDecision, number>;
    const scoreBuckets = new Array<number>(20).fill(0);
    let lowMarginAccepted = 0;
    for (const r of rows) {
      byDecision[r.decision]++;
      if ((r.decision === "accepted" || r.decision === "near_miss") && r.bestScore !== null) {
        scoreBuckets[Math.min(19, Math.max(0, Math.floor(r.bestScore * 20)))]++;
      }
      if (r.decision === "accepted" && r.margin !== null && r.margin <= C.recognition.lowMarginReview) lowMarginAccepted++;
    }
    return { date, attempts, stats: { total: rows.length, byDecision, scoreBuckets, lowMarginAccepted }, truncated };
  },
});

/** Cron: materialize status/warnings for every active kiosk (R-KIOSK-01/03). */
export const refreshStatus = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    for (const k of await ctx.db.query("kiosks").withIndex("by_active", (q) => q.eq("active", true)).collect()) await refreshKiosk(ctx, k, now);
    return null;
  },
});
