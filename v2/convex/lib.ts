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

/** Signed-in member with a current session, or null. Privileged operations can check the deadline before cron cleanup. */
export async function currentMember(ctx: QueryCtx | MutationCtx, checkExpiry = false): Promise<Doc<"members"> | null> {
  const userId = await getAuthUserId(ctx);
  if (!userId) return null;
  const member = await ctx.db.query("members").withIndex("by_user", (q) => q.eq("userId", userId)).unique();
  if (!member || !member.active) return null;
  const sessionId = await getAuthSessionId(ctx);
  if (!sessionId) return null;
  const session = await ctx.db.get(sessionId);
  if (!session || session.userId !== userId) return null;
  if (checkExpiry && (!Number.isFinite(session.expirationTime) || session.expirationTime <= Date.now())) return null;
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

export function purgePending(applied: number | null, head: number, purge: number | null) {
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
