// Portal accounts, passwords and kiosk PINs (CONTRACT 5.1, R-AUTH-*, R-PIN-01). Owner: builder A.
import { v } from "convex/values";
import type { MemberRow, MeView } from "../domain/api";
import { C } from "../domain/constants";
import { hashPin, isValidPin } from "../domain/digest";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query, type ActionCtx, type MutationCtx } from "./_generated/server";
import { A, AS, audit, currentMember, fail, memberActor, requireMember, requireText, type Role } from "./lib";
import { role } from "./schema";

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
    return { memberId: m._id, email: m.email, name: m.name, role: m.role, mustChangePassword: m.mustChangePassword, hasKioskPin: m.kioskPin !== null };
  },
});

export const list = query({
  args: {},
  handler: async (ctx): Promise<MemberRow[]> => {
    await requireMember(ctx, A);
    const rows = await ctx.db.query("members").collect();
    return rows
      .map((m) => ({ memberId: m._id, email: m.email, name: m.name, role: m.role, active: m.active, hasKioskPin: m.kioskPin !== null, createdAt: m.createdAt }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
});

/** Used by actions (which have no db) to run the same access checks. */
export const authorize = internalQuery({
  args: { roles: v.array(role), allowPasswordChange: v.optional(v.boolean()) },
  handler: async (ctx, { roles, allowPasswordChange }) => {
    const m = await requireMember(ctx, roles, { allowPasswordChange });
    return { memberId: m._id, email: m.email, role: m.role };
  },
});

const authorizeAction = (ctx: ActionCtx, roles: Role[], allowPasswordChange = false) =>
  ctx.runQuery(internal.members.authorize, { roles, allowPasswordChange });

export const emailTaken = internalQuery({
  args: { email: v.string() },
  handler: async (ctx, { email }) => (await ctx.db.query("members").withIndex("by_email", (q) => q.eq("email", email)).first()) !== null,
});

export const insertMember = internalMutation({
  args: { userId: v.id("users"), email: v.string(), name: v.string(), role, mustChangePassword: v.boolean(), actorId: v.union(v.id("members"), v.null()) },
  handler: async (ctx, a): Promise<Id<"members">> => {
    const memberId = await ctx.db.insert("members", {
      userId: a.userId, email: a.email, name: a.name, role: a.role, active: true, mustChangePassword: a.mustChangePassword,
      sessionRevokedAt: null, kioskPin: null, pinFailures: null, createdAt: Date.now(),
    });
    await audit(ctx, {
      actor: a.actorId ? { kind: "member", id: a.actorId } : { kind: "system" },
      action: "members.create", targetTable: "members", targetId: memberId, details: { email: a.email, role: a.role },
    });
    return memberId;
  },
});

/** Shared by members.create and devtools.bootstrapAdmin. */
export async function createMemberAccount(
  ctx: ActionCtx, a: { email: string; name: string; role: Role; password: string; mustChangePassword: boolean; actorId: Id<"members"> | null },
): Promise<Id<"members">> {
  const email = normalizeEmail(a.email);
  const name = requireText(a.name, "Name");
  checkPassword(a.password);
  if (await ctx.runQuery(internal.members.emailTaken, { email })) fail("INVALID_ARGUMENT", "An account with this email already exists.");
  return await ctx.runMutation(internal.members.createAccountAtomic, { email, name, role: a.role, password: a.password, mustChangePassword: a.mustChangePassword, actorId: a.actorId });
}

/** Commit authorization, account, membership and audit together. */
export const createAccountAtomic = internalMutation({
  args: { email: v.string(), name: v.string(), role, password: v.string(), mustChangePassword: v.boolean(), actorId: v.union(v.id("members"), v.null()) },
  handler: async (ctx, a): Promise<Id<"members">> => {
    if (a.actorId !== null) {
      const actor = await requireMember(ctx, A);
      if (actor._id !== a.actorId) fail("FORBIDDEN", "Your account cannot do this.");
    } else {
      if (process.env.FWG_DEV_TOOLS !== "1") fail("FORBIDDEN", "Dev tools are off.");
      if (await ctx.db.query("members").withIndex("by_active_and_role", q => q.eq("active", true).eq("role", "admin")).first()) fail("INVALID_ARGUMENT", "An administrator already exists.");
    }
    const email = normalizeEmail(a.email);
    checkPassword(a.password);
    if (await ctx.db.query("members").withIndex("by_email", q => q.eq("email", email)).first()) fail("INVALID_ARGUMENT", "An account with this email already exists.");
    const created = await ctx.runMutation(internal.auth.store, { args: {
      type: "createAccountFromCredentials", provider: "password", account: { id: email, secret: a.password }, profile: { email, name: a.name },
    } });
    if (!created || typeof created !== "object" || !("user" in created)) throw new Error("Account creation failed");
    return await ctx.runMutation(internal.members.insertMember, {
      userId: created.user._id, email, name: a.name, role: a.role, mustChangePassword: a.mustChangePassword, actorId: a.actorId,
    });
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
    await ctx.db.patch(target._id, next);
    if (target.active && !next.active) await revokeSessions(ctx, target._id);
    await audit(ctx, {
      actor: memberActor(actor), action: "members.update", targetTable: "members", targetId: target._id,
      details: { before: { name: target.name, role: target.role, active: target.active }, after: next },
    });
    return null;
  },
});

export const memberEmail = internalQuery({
  args: { memberId: v.id("members") },
  handler: async (ctx, { memberId }) => (await ctx.db.get(memberId))?.email ?? null,
});

/** Password verification and all writes share one transaction. Failures are returned
 * so the auth provider's failed-attempt accounting is committed. */
export const writePassword = internalMutation({
  args: { memberId: v.optional(v.id("members")), currentPassword: v.optional(v.string()), password: v.string() },
  handler: async (ctx, a): Promise<string | null> => {
    const reset = a.memberId !== undefined;
    const actor = await requireMember(ctx, reset ? A : ["admin", "supervisor", "viewer"], { allowPasswordChange: !reset });
    const target = reset ? await ctx.db.get(a.memberId!) : actor;
    if (!target) fail("NOT_FOUND", "Account not found.");
    checkPassword(a.password);
    if (!reset) {
      if (typeof a.currentPassword !== "string") fail("INVALID_ARGUMENT", "Your current password is required.");
      const result = await ctx.runMutation(internal.auth.store, { args: {
        type: "retrieveAccountWithCredentials", provider: "password",
        account: { id: target.email, secret: a.currentPassword },
      } });
      if (typeof result === "string") return result;
      if (a.password === a.currentPassword) fail("INVALID_ARGUMENT", "Choose a new password that differs from the current one.");
    }
    await ctx.runMutation(internal.auth.store, { args: {
      type: "modifyAccount", provider: "password", account: { id: target.email, secret: a.password },
    } });
    await ctx.db.patch(target._id, { mustChangePassword: reset });
    await revokeSessions(ctx, target._id);
    await audit(ctx, { actor: memberActor(actor), action: reset ? "members.resetPassword" : "members.changePassword", targetTable: "members", targetId: target._id });
    return null;
  },
});

export const resetPassword = action({
  args: { memberId: v.id("members"), temporaryPassword: v.string() },
  handler: async (ctx, a): Promise<null> => {
    await ctx.runMutation(internal.members.writePassword, { memberId: a.memberId, password: a.temporaryPassword });
    return null;
  },
});

export const changePassword = action({
  args: { currentPassword: v.string(), newPassword: v.string() },
  handler: async (ctx, a): Promise<null> => {
    const result = await ctx.runMutation(internal.members.writePassword, { currentPassword: a.currentPassword, password: a.newPassword });
    if (result === "TooManyFailedAttempts") fail("RATE_LIMITED", "Too many wrong passwords. Try again in an hour.");
    if (result !== null) fail("INVALID_ARGUMENT", "Your current password is not correct.");
    return null;
  },
});

export const storeKioskPin = internalMutation({
  args: { memberId: v.id("members"), salt: v.string(), hash: v.string(), iterations: v.number() },
  handler: async (ctx, a) => {
    const actor = await requireMember(ctx, AS);
    if (actor._id !== a.memberId) fail("FORBIDDEN", "Your account cannot do this.");
    await ctx.db.patch(a.memberId, {
      kioskPin: { algorithm: "pbkdf2-sha256", iterations: a.iterations, salt: a.salt, hash: a.hash, setAt: Date.now() },
      pinFailures: null,
    });
    await audit(ctx, { actor: { kind: "member", id: a.memberId }, action: "members.setKioskPin", targetTable: "members", targetId: a.memberId });
    return null;
  },
});

export const setKioskPin = action({
  args: { pin: v.string() },
  handler: async (ctx, { pin }): Promise<null> => {
    const self = await authorizeAction(ctx, AS);
    if (!isValidPin(pin)) fail("INVALID_ARGUMENT", `Use ${C.pin.minLength} to ${C.pin.maxLength} digits.`);
    const h = await hashPin(pin);
    await ctx.runMutation(internal.members.storeKioskPin, { memberId: self.memberId, salt: h.salt, hash: h.hash, iterations: h.iterations });
    return null;
  },
});

export const clearKioskPin = mutation({
  args: { memberId: v.id("members") },
  handler: async (ctx, { memberId }): Promise<null> => {
    const actor = await requireMember(ctx, ["admin", "supervisor", "viewer"]);
    if (actor.role !== "admin" && actor._id !== memberId) fail("FORBIDDEN", "Your account cannot do this.");
    if (!(await ctx.db.get(memberId))) fail("NOT_FOUND", "Account not found.");
    await ctx.db.patch(memberId, { kioskPin: null, pinFailures: null });
    await audit(ctx, { actor: memberActor(actor), action: "members.clearKioskPin", targetTable: "members", targetId: memberId });
    return null;
  },
});
