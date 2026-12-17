// Shared backend helpers: errors, access control (R-AUTH-*), audit, settings, roster counter. Owner: builder A.
import { getAuthSessionId, getAuthUserId } from "@convex-dev/auth/server";
import { ConvexError, v, type Value } from "convex/values";
import type { ApiError, ApiErrorCode, QualityRejection } from "../domain/api";
import { C } from "../domain/constants";
import { isFactoryDate } from "../domain/time";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";

export function fail(code: ApiErrorCode, message: string, details?: QualityRejection): never {
  const data: ApiError = details ? { code, message, details } : { code, message };
  throw new ConvexError(data as unknown as Record<string, Value>);
}

export type Role = Doc<"members">["role"];
export const ALL: Role[] = ["admin", "supervisor", "viewer"];
export const AS: Role[] = ["admin", "supervisor"];
export const A: Role[] = ["admin"];

/** Mutations always check the deadline. Sensitive queries can also opt in before cron cleanup. */
export async function currentMember(ctx: QueryCtx | MutationCtx, checkExpiry = false): Promise<Doc<"members"> | null> {
  const userId = await getAuthUserId(ctx);
  if (!userId) return null;
  const member = await ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
  if (!member || !member.active) return null;
  const sessionId = await getAuthSessionId(ctx);
  if (!sessionId) return null;
  const session = await ctx.db.get(sessionId);
  if (!session || session.userId !== userId) return null;
  if ((checkExpiry || "insert" in ctx.db) && (!Number.isFinite(session.expirationTime) || session.expirationTime <= Date.now())) return null;
  if (member.sessionRevokedAt !== null && session._creationTime <= member.sessionRevokedAt) return null;
  return member;
}

/** Role gate + mustChangePassword gate (CONTRACT 5). */
export async function requireMember(
  ctx: QueryCtx | MutationCtx, roles: Role[], opts: { allowPasswordChange?: boolean; checkExpiry?: boolean } = {},
): Promise<Doc<"members">> {
  const member = await currentMember(ctx, opts.checkExpiry);
  if (!member) fail("UNAUTHENTICATED", "Please sign in again.");
  if (member.mustChangePassword && !opts.allowPasswordChange) fail("PASSWORD_CHANGE_REQUIRED", "Change your password to continue.");
  if (!roles.includes(member.role)) fail("FORBIDDEN", "Your account cannot do this.");
  return member;
}

export async function audit(ctx: MutationCtx, row: {
  actor: { kind: "member"; id: Id<"members"> } | { kind: "kiosk"; id: Id<"kiosks"> } | { kind: "system" };
  action: string; targetTable: string; targetId: string; reason?: string | null; details?: unknown;
}) {
  await ctx.db.insert("auditLog", {
    actorKind: row.actor.kind,
    actorMemberId: row.actor.kind === "member" ? row.actor.id : null,
    actorKioskId: row.actor.kind === "kiosk" ? row.actor.id : null,
    action: row.action, targetTable: row.targetTable, targetId: row.targetId,
    reason: row.reason ?? null,
    details: row.details === undefined ? null : JSON.stringify(row.details),
    at: Date.now(),
  });
}

export const memberActor = (m: Doc<"members">) => ({ kind: "member" as const, id: m._id });

export async function getSettings(ctx: QueryCtx | MutationCtx): Promise<{ factoryName: string; timezone: string; doc: Doc<"settings"> | null }> {
  const doc = await ctx.db.query("settings").withIndex("by_key", (q) => q.eq("key", "factory")).unique();
  return { factoryName: doc?.factoryName ?? "", timezone: doc?.timezone ?? C.factory.defaultTimezone, doc };
}

export const validSequence = (value: number, head: number) =>
  Number.isSafeInteger(head) && head >= 0 && Number.isSafeInteger(value) && value >= 0 && value <= head;

type Kiosk = Doc<"kiosks">;

function hasRosterConflict(k: Kiosk, head: number) {
  const r = k.pendingReceipt;
  return !!k.rosterConflict || !validSequence(k.rosterAppliedSequence ?? 0, head)
    || (r !== null && (!validSequence(r.sequence, head) || !validSequence(r.sinceSequence ?? 0, r.sequence)));
}

/** Only a trusted acknowledgment at the current revision confirms roster delivery. */
export function rosterEvidence(k: Kiosk, head: number) {
  const rosterAppliedSequence = trustedApplied(k, head);
  const rosterStatus: import("../domain/api").RosterStatus = hasRosterConflict(k, head) ? "conflict"
    : !k.active || !k.credentialHash || k.credentialRevokedAt !== null ? "unauthorized"
    : rosterAppliedSequence === head ? "current" : "pending";
  return { rosterSequence: head, rosterAppliedSequence, rosterStatus };
}

export function trustedApplied(k: Kiosk, head: number) {
  // Keep an older delta baseline, but never let a previous ack stand in for an
  // unfinished refresh. Null also makes the next heartbeat trigger a retry.
  if (hasRosterConflict(k, head) || k.rosterRestartRequired || k.pendingReceipt?.sinceSequence === null
      || (k.pendingReceipt !== null && k.rosterAppliedSequence === head)) return null;
  return k.rosterAppliedSequence;
}

// Return an error response (never throw) on device routes so the marker commits.
// Keep both original sequences and the pending receipt for independent reconciliation.
export async function markRosterConflict(ctx: MutationCtx, k: Kiosk, head: number) {
  if (!hasRosterConflict(k, head)) return false;
  if (!k.rosterConflict) await ctx.db.patch(k._id, { rosterConflict: { head, detectedAt: Date.now() } });
  return true;
}

export function purgePending(k: Kiosk, head: number, purge: number | null) {
  const applied = trustedApplied(k, head);
  return purge !== null && (!validSequence(purge, head) || applied === null || !validSequence(applied, head) || applied < purge);
}

export async function rosterCounter(ctx: QueryCtx | MutationCtx) {
  const doc = await ctx.db.query("rosterCounter").withIndex("by_key", (q) => q.eq("key", "roster")).unique();
  return { value: doc?.value ?? 0, lastPurgeSequence: doc?.lastPurgeSequence ?? null, doc };
}

/** R-BIO-03: +1 in the same mutation as every worker write. Returns the new value. */
export async function bumpRoster(ctx: MutationCtx, purge = false): Promise<number> {
  const { value, doc } = await rosterCounter(ctx);
  const next = value + 1;
  if (!validSequence(value, value) || !Number.isSafeInteger(next)) fail("INVALID_ARGUMENT", "Reconcile the roster counter.");
  // Every increment crosses exactly one integer. Even a device that never reconnects
  // must not gain a valid ack (or receipt) by coincidence. Read both index ranges
  // before advancing, in the same transaction, including when a batch spans many steps.
  const applied = await ctx.db.query("kiosks").withIndex("by_applied_sequence", q => q.eq("rosterAppliedSequence", next)).collect();
  const pending = await ctx.db.query("kiosks").withIndex("by_pending_sequence", q => q.eq("pendingReceipt.sequence", next)).collect();
  for (const k of new Map([...applied, ...pending].map(k => [k._id, k])).values()) {
    await markRosterConflict(ctx, k, value);
  }
  if (doc) await ctx.db.patch(doc._id, { value: next, ...(purge ? { lastPurgeSequence: next } : {}) });
  else await ctx.db.insert("rosterCounter", { key: "roster", value: next, lastPurgeSequence: purge ? next : null });
  return next;
}

export function requireDate(date: string, name = "date"): string {
  if (!isFactoryDate(date)) fail("INVALID_ARGUMENT", `${name} must be a date like 2026-12-09.`);
  return date;
}

export function requireText(value: string, label: string, max = 200): string {
  const t = value.trim();
  if (!t) fail("INVALID_ARGUMENT", `${label} is required.`);
  if (t.length > max) fail("INVALID_ARGUMENT", `${label} is too long.`);
  return t;
}

export const normalizeEmployeeId = (id: string | null | undefined) => {
  const t = (id ?? "").trim().toUpperCase();
  return t ? t : null;
};

export async function memberName(ctx: QueryCtx, id: Id<"members"> | null): Promise<string | null> {
  if (!id) return null;
  return (await ctx.db.get(id))?.name ?? null;
}

export const dateArg = v.string();
