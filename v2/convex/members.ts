// Portal accounts, passwords and kiosk PINs (CONTRACT 5.1, R-AUTH-*, R-PIN-01). Owner: builder A.
import { createAccount, modifyAccountCredentials, retrieveAccount } from "@convex-dev/auth/server";
import { v } from "convex/values";
import type { MemberRow, MeView } from "../domain/api";
import { C } from "../domain/constants";
import { isValidPin, makeKioskPin } from "../domain/digest";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalAction, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx } from "./_generated/server";
import { A, AS, audit, currentMember, fail, memberActor, requireMember, requireText, type Role } from "./lib";
import { pinVerifier, role } from "./schema";

/** A PIN set before kiosks got verifiers: still checked by the server, but no kiosk accepts it until it is set again. */
const pinMustBeReset = (m: Doc<"members">) => m.kioskPin !== null && !m.kioskPin.verifier;
const hasKioskRights = (m: { active: boolean; role: Role }) => m.active && (m.role === "admin" || m.role === "supervisor");

/** Ends every per-kiosk PIN lockout of a member (a new PIN starts clean). */
async function clearKioskPinFailures(ctx: MutationCtx, memberId: Id<"members">) {
  for (const r of await ctx.db.query("kioskPinFailures").withIndex("by_member", (q) => q.eq("memberId", memberId)).collect()) await ctx.db.delete(r._id);
}

export function checkPassword(password: string) {
  const ok = password.length >= C.accounts.minPasswordLength && /[A-Z]/.test(password) && /[a-z]/.test(password) && /[^A-Za-z]/.test(password);
  if (!ok) fail("INVALID_ARGUMENT", `Use at least ${C.accounts.minPasswordLength} characters with ${C.accounts.passwordRule}.`);
}

const normalizeEmail = (email: string) => {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) fail("INVALID_ARGUMENT", "Enter a valid email address.");
  return e;
};

/** Ends every session of a member now (R-AUTH-03). */
export async function revokeSessions(ctx: MutationCtx, memberId: Id<"members">) {
  const member = (await ctx.db.get(memberId))!;
  const now = Date.now();
  const sessions = await ctx.db.query("authSessions").withIndex("userId", (q) => q.eq("userId", member.userId)).collect();
  const cutoff = Math.max(now, ...sessions.map((s) => s._creationTime), member.sessionRevokedAt ?? 0);
  await ctx.db.patch(memberId, { sessionRevokedAt: cutoff });
  for (const s of sessions) {
    for (const t of await ctx.db.query("authRefreshTokens").withIndex("sessionId", (q) => q.eq("sessionId", s._id)).collect()) await ctx.db.delete(t._id);
    await ctx.db.delete(s._id);
  }
}

export const me = query({
  args: {},
  handler: async (ctx): Promise<MeView | null> => {
    const m = await currentMember(ctx);
    if (!m) return null;
    return { memberId: m._id, email: m.email, name: m.name, role: m.role, mustChangePassword: m.mustChangePassword, hasKioskPin: m.kioskPin !== null,
      kioskPinMustBeReset: pinMustBeReset(m) };
  },
});

export const list = query({
  args: {},
  handler: async (ctx): Promise<MemberRow[]> => {
    await requireMember(ctx, A);
    const rows = await ctx.db.query("members").collect();
    return rows
      .map((m) => ({ memberId: m._id, email: m.email, name: m.name, role: m.role, active: m.active, hasKioskPin: m.kioskPin !== null,
        kioskPinMustBeReset: pinMustBeReset(m), createdAt: m.createdAt }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
});

/** Used by actions (which have no db) to run the same access checks. */
export const authorize = internalQuery({
  args: { roles: v.array(role), allowPasswordChange: v.optional(v.boolean()) },
  handler: async (ctx, { roles, allowPasswordChange }) => {
    const m = await requireMember(ctx, roles, { allowPasswordChange, checkExpiry: true });
    return { memberId: m._id, email: m.email, role: m.role };
  },
});

const authorizeAction = (ctx: ActionCtx, roles: Role[], allowPasswordChange = false) =>
  ctx.runQuery(internal.members.authorize, { roles, allowPasswordChange });

export const emailTaken = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, { email }) => (await ctx.db.query("members").withIndex("by_email", (q) => q.eq("email", email)).first()) !== null,
});

const NOT_FIRST = "Accounts already exist. Sign in as an administrator and add accounts in Settings.";

export const anyMember = internalQuery({ args: {}, handler: async (ctx) => (await ctx.db.query("members").first()) !== null });

export const insertMember = internalMutation({
  args: {
    userId: v.id("users"), email: v.string(), name: v.string(), role, mustChangePassword: v.boolean(), actorId: v.union(v.id("members"), v.null()),
    onlyIfFirst: v.optional(v.boolean()),
  },
  handler: async (ctx, a): Promise<Id<"members">> => {
    // Re-checked here, in the transaction that inserts, so two concurrent first-admin runs cannot both succeed.
    if (a.onlyIfFirst && (await ctx.db.query("members").first())) fail("INVALID_ARGUMENT", NOT_FIRST);
    const memberId = await ctx.db.insert("members", {
      userId: a.userId, email: a.email, name: a.name, role: a.role, active: true, mustChangePassword: a.mustChangePassword,
      sessionRevokedAt: null, kioskPin: null, pinFailures: null, createdAt: Date.now(),
    });
    await audit(ctx, {
      actor: a.actorId ? { kind: "member", id: a.actorId } : { kind: "system" },
      action: a.onlyIfFirst ? "members.createFirstAdmin" : "members.create", targetTable: "members", targetId: memberId, details: { email: a.email, role: a.role },
    });
    return memberId;
  },
});

/** Shared by members.create, members.createFirstAdmin and devtools.bootstrapAdmin. */
export async function createMemberAccount(
  ctx: ActionCtx,
  a: { email: string; name: string; role: Role; password: string; mustChangePassword: boolean; actorId: Id<"members"> | null; onlyIfFirst?: boolean },
): Promise<Id<"members">> {
  const email = normalizeEmail(a.email);
  const name = requireText(a.name, "Name");
  checkPassword(a.password);
  if (await ctx.runQuery(internal.members.emailTaken, { email })) fail("INVALID_ARGUMENT", "An account with this email already exists.");
  const { user } = await createAccount(ctx, {
    provider: "password", account: { id: email, secret: a.password }, profile: { email, name },
  });
  return await ctx.runMutation(internal.members.insertMember, {
    userId: user._id as Id<"users">, email, name, role: a.role, mustChangePassword: a.mustChangePassword, actorId: a.actorId,
    onlyIfFirst: a.onlyIfFirst,
  });
}

/**
 * First administrator on a fresh production deployment (docs/CUTOVER.md), run by someone with deploy access:
 * `npx convex run members:createFirstAdmin '{"email":...,"name":...,"temporaryPassword":...}'`.
 * Refused once any account exists; the password must be changed at first sign-in.
 */
export const createFirstAdmin = internalAction({
  args: { email: v.string(), name: v.string(), temporaryPassword: v.string() },
  handler: async (ctx, a): Promise<{ memberId: Id<"members"> }> => {
    if (await ctx.runQuery(internal.members.anyMember, {})) fail("INVALID_ARGUMENT", NOT_FIRST);
    const memberId = await createMemberAccount(ctx, {
      email: a.email, name: a.name, password: a.temporaryPassword, role: "admin", mustChangePassword: true, actorId: null, onlyIfFirst: true,
    });
    return { memberId };
  },
});

export const create = action({
  args: { email: v.string(), name: v.string(), role, temporaryPassword: v.string() },
  handler: async (ctx, a): Promise<{ memberId: Id<"members"> }> => {
    const actor = await authorizeAction(ctx, A);
    const memberId = await createMemberAccount(ctx, { ...a, password: a.temporaryPassword, mustChangePassword: true, actorId: actor.memberId });
    return { memberId };
  },
});

export const update = mutation({
  args: { memberId: v.id("members"), name: v.optional(v.string()), role: v.optional(role), active: v.optional(v.boolean()) },
  handler: async (ctx, a): Promise<null> => {
    const actor = await requireMember(ctx, A);
    const target = await ctx.db.get(a.memberId);
    if (!target) fail("NOT_FOUND", "Account not found.");
    const next = { name: a.name === undefined ? target.name : requireText(a.name, "Name"), role: a.role ?? target.role, active: a.active ?? target.active };
    if (target.role === "admin" && target.active && (next.role !== "admin" || !next.active)) {
      const admins = await ctx.db.query("members").withIndex("by_active_and_role", (q) => q.eq("active", true).eq("role", "admin")).take(2);
      if (admins.length < 2) fail("LAST_ADMIN", "At least one active administrator is required.");
    }
    // R-PUNCH-04: manual punches made in the period that ends now stay provable for a while after it; a
    // new period starts now, so punches dated while the member had no rights never count.
    const now = Date.now();
    const rights = hasKioskRights(target) === hasKioskRights(next) ? {}
      : hasKioskRights(next) ? { kioskRightsSince: now }
      : { kioskRightsSince: null, kioskRightsEndedFrom: target.kioskRightsSince ?? null, kioskRightsEndedAt: now };
    await ctx.db.patch(target._id, { ...next, ...rights });
    if (target.active && !next.active) await revokeSessions(ctx, target._id);
    await audit(ctx, {
      actor: memberActor(actor), action: "members.update", targetTable: "members", targetId: target._id,
      details: { before: { name: target.name, role: target.role, active: target.active }, after: next },
    });
    return null;
  },
});

export const afterPasswordWrite = internalMutation({
  args: { memberId: v.id("members"), actorId: v.id("members"), mustChangePassword: v.boolean(), action: v.string() },
  handler: async (ctx, a) => {
    await ctx.db.patch(a.memberId, { mustChangePassword: a.mustChangePassword });
    await revokeSessions(ctx, a.memberId);
    await audit(ctx, { actor: { kind: "member", id: a.actorId }, action: a.action, targetTable: "members", targetId: a.memberId });
    return null;
  },
});

export const memberEmail = internalQuery({
  args: { memberId: v.id("members") },
  handler: async (ctx, { memberId }) => (await ctx.db.get(memberId))?.email ?? null,
});

export const resetPassword = action({
  args: { memberId: v.id("members"), temporaryPassword: v.string() },
  handler: async (ctx, a): Promise<null> => {
    const actor = await authorizeAction(ctx, A);
    checkPassword(a.temporaryPassword);
    const email = await ctx.runQuery(internal.members.memberEmail, { memberId: a.memberId });
    if (!email) fail("NOT_FOUND", "Account not found.");
    try {
      await modifyAccountCredentials(ctx, { provider: "password", account: { id: email, secret: a.temporaryPassword } });
    } catch {
      fail("NOT_FOUND", "This account has no password sign-in.");
    }
    await ctx.runMutation(internal.members.afterPasswordWrite, {
      memberId: a.memberId, actorId: actor.memberId, mustChangePassword: true, action: "members.resetPassword",
    });
    return null;
  },
});

export const changePassword = action({
  args: { currentPassword: v.string(), newPassword: v.string() },
  handler: async (ctx, a): Promise<null> => {
    const self = await authorizeAction(ctx, ["admin", "supervisor", "viewer"], true);
    checkPassword(a.newPassword);
    if (a.newPassword === a.currentPassword) fail("INVALID_ARGUMENT", "Choose a new password that differs from the current one.");
    try {
      await retrieveAccount(ctx, { provider: "password", account: { id: self.email, secret: a.currentPassword } });
    } catch (e) {
      if (String((e as Error).message).includes("TooManyFailedAttempts")) fail("RATE_LIMITED", "Too many wrong passwords. Try again in an hour.");
      fail("INVALID_ARGUMENT", "Your current password is not correct.");
    }
    await modifyAccountCredentials(ctx, { provider: "password", account: { id: self.email, secret: a.newPassword } });
    await ctx.runMutation(internal.members.afterPasswordWrite, {
      memberId: self.memberId, actorId: self.memberId, mustChangePassword: false, action: "members.changePassword",
    });
    return null;
  },
});

export const storeKioskPin = internalMutation({
  args: { memberId: v.id("members"), salt: v.string(), hash: v.string(), iterations: v.number(), verifier: pinVerifier },
  handler: async (ctx, a) => {
    const now = Date.now();
    // The replaced PIN keeps proving offline manual punches made before now (R-PUNCH-04, pin.previousPinGraceDays).
    const old = (await ctx.db.get(a.memberId))?.kioskPin;
    await ctx.db.patch(a.memberId, {
      kioskPin: { algorithm: "pbkdf2-sha256", iterations: a.iterations, salt: a.salt, hash: a.hash, setAt: now, verifier: a.verifier },
      kioskPinPrevious: old ? { algorithm: old.algorithm, iterations: old.iterations, salt: old.salt, hash: old.hash, setAt: old.setAt, replacedAt: now } : null,
      pinFailures: null,
    });
    await clearKioskPinFailures(ctx, a.memberId);
    await audit(ctx, { actor: { kind: "member", id: a.memberId }, action: "members.setKioskPin", targetTable: "members", targetId: a.memberId });
    return null;
  },
});

export const setKioskPin = action({
  args: { pin: v.string() },
  handler: async (ctx, { pin }): Promise<null> => {
    const self = await authorizeAction(ctx, AS);
    if (!isValidPin(pin)) fail("INVALID_ARGUMENT", `Use ${C.pin.minLength} to ${C.pin.maxLength} digits.`);
    const h = await makeKioskPin(pin);
    await ctx.runMutation(internal.members.storeKioskPin, {
      memberId: self.memberId, salt: h.salt, hash: h.hash, iterations: h.iterations, verifier: h.verifier,
    });
    return null;
  },
});

export const clearKioskPin = mutation({
  args: { memberId: v.id("members") },
  handler: async (ctx, { memberId }): Promise<null> => {
    const actor = await requireMember(ctx, ["admin", "supervisor", "viewer"]);
    if (actor.role !== "admin" && actor._id !== memberId) fail("FORBIDDEN", "Your account cannot do this.");
    if (!(await ctx.db.get(memberId))) fail("NOT_FOUND", "Account not found.");
    // Removing a PIN also revokes the one it replaced.
    await ctx.db.patch(memberId, { kioskPin: null, kioskPinPrevious: null, pinFailures: null });
    await clearKioskPinFailures(ctx, memberId);
    await audit(ctx, { actor: memberActor(actor), action: "members.clearKioskPin", targetTable: "members", targetId: memberId });
    return null;
  },
});
