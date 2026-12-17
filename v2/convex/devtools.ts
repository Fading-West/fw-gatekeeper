// Local development and E2E helpers (CONTRACT 10/11). Every function refuses unless FWG_DEV_TOOLS=1. Owner: builder A.
import { v } from "convex/values";
import type { TodayView } from "../domain/api";
import { C } from "../domain/constants";
import { isValidPin, makeKioskPin } from "../domain/digest";
import { l2normalize } from "../face/web/math";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { audit, bumpRoster, fail } from "./lib";
import { insertKiosk, newToken } from "./kiosks";
import { createMemberAccount } from "./members";
import { buildToday } from "./today";
import { pinVerifier } from "./schema";
import { insertWorker, recomputeWorkerForward } from "./workers";

function guard() {
  if (process.env.FWG_DEV_TOOLS !== "1") fail("FORBIDDEN", "Dev tools are off. Run: npx convex env set FWG_DEV_TOOLS 1");
}

export const adminExists = internalQuery({
  args: {},
  handler: async (ctx) => (await ctx.db.query("members").withIndex("by_active_and_role", (q) => q.eq("active", true).eq("role", "admin")).first()) !== null,
});

/** First admin for a fresh local backend. Refuses when an active admin already exists. */
export const bootstrapAdmin = internalAction({
  args: { email: v.string(), password: v.string(), name: v.string() },
  handler: async (ctx, a): Promise<{ memberId: Id<"members"> }> => {
    guard();
    if (await ctx.runQuery(internal.devtools.adminExists, {})) fail("INVALID_ARGUMENT", "An administrator already exists.");
    const memberId = await createMemberAccount(ctx, { ...a, role: "admin", mustChangePassword: false, actorId: null });
    return { memberId };
  },
});

const E2E_KIOSK = "E2E Kiosk";

/** E2E seed: one enrolled worker (given template), one "in" kiosk and its credential token. */
export const seedE2E = internalMutation({
  args: { workerName: v.string(), embedding: v.array(v.float64()) },
  handler: async (ctx, a): Promise<{ workerId: Id<"workers">; kioskId: Id<"kiosks">; token: string }> => {
    guard();
    if (a.embedding.length !== C.face.recognizer.embeddingDim) fail("INVALID_ARGUMENT", "embedding must have 512 values");
    const email = "e2e-seed@example.invalid";
    let member = await ctx.db.query("members").withIndex("by_email", (q) => q.eq("email", email)).first();
    if (!member) {
      const userId = await ctx.db.insert("users", { email, name: "E2E seed" });
      const id = await ctx.db.insert("members", {
        userId, email, name: "E2E seed", role: "supervisor", active: false, mustChangePassword: true,
        sessionRevokedAt: null, kioskPin: null, pinFailures: null, createdAt: Date.now(),
      });
      member = (await ctx.db.get(id))!;
    }
    const now = Date.now();
    // A reused local backend keeps earlier runs' seeds: retire them, or the same face enrolled twice
    // makes every scan ambiguous (R-MATCH-02) and the old kiosk keeps counting as a device.
    for (const w of await ctx.db.query("workers").collect()) {
      if (!w.active || w.name !== a.workerName) continue;
      await ctx.db.patch(w._id, { active: false, deactivatedAt: now, rosterSequence: await bumpRoster(ctx) });
      await recomputeWorkerForward(ctx, w._id, { activeChanged: true });
    }
    for (const k of await ctx.db.query("kiosks").collect()) {
      if (k.active && k.name === E2E_KIOSK) await ctx.db.patch(k._id, { active: false, credentialRevokedAt: now, pendingReceipt: null });
    }
    const workerId = await insertWorker(ctx, { name: a.workerName, department: "" }, now - 86_400_000);
    await ctx.db.patch(workerId, {
      rosterSequence: await bumpRoster(ctx),
      template: {
        embedding: Array.from(l2normalize(a.embedding)), modelVersion: C.face.modelVersion, updatedAt: now, via: "dashboard",
        consentAt: now, consentBy: member._id, kioskId: null,
      },
    });
    const kioskId = await insertKiosk(ctx, { name: E2E_KIOSK, location: "Test bench", direction: "in" });
    const { token, hash } = newToken();
    await ctx.db.patch(kioskId, { credentialHash: hash, credentialIssuedAt: now });
    await audit(ctx, { actor: { kind: "system" }, action: "devtools.seedE2E", targetTable: "workers", targetId: workerId, details: { kioskId } });
    return { workerId, kioskId, token };
  },
});

/** TodayView without a signed-in member, for `npx convex run --watch devtools:todaySnapshot`. */
export const todaySnapshot = internalQuery({
  args: { date: v.string() },
  handler: async (ctx, { date }): Promise<TodayView> => {
    guard();
    return buildToday(ctx, date);
  },
});

const E2E_SUPERVISOR = "e2e-supervisor@example.invalid";

export const storeE2ESupervisorPin = internalMutation({
  args: { salt: v.string(), hash: v.string(), iterations: v.number(), verifier: pinVerifier },
  handler: async (ctx, a): Promise<{ memberId: Id<"members"> }> => {
    guard();
    let member = await ctx.db.query("members").withIndex("by_email", (q) => q.eq("email", E2E_SUPERVISOR)).first();
    if (!member) {
      const userId = await ctx.db.insert("users", { email: E2E_SUPERVISOR, name: "E2E Supervisor" });
      const id = await ctx.db.insert("members", {
        userId, email: E2E_SUPERVISOR, name: "E2E Supervisor", role: "supervisor", active: true, mustChangePassword: true,
        sessionRevokedAt: null, kioskPin: null, pinFailures: null, createdAt: Date.now(),
      });
      member = (await ctx.db.get(id))!;
    }
    await ctx.db.patch(member._id, {
      active: true, role: "supervisor", kioskPinPrevious: null,
      kioskPin: { algorithm: "pbkdf2-sha256", iterations: a.iterations, salt: a.salt, hash: a.hash, setAt: Date.now(), verifier: a.verifier },
    });
    for (const r of await ctx.db.query("kioskPinFailures").withIndex("by_member", (q) => q.eq("memberId", member._id)).collect()) await ctx.db.delete(r._id);
    return { memberId: member._id };
  },
});

/** E2E: an active supervisor (no sign-in) with this kiosk PIN, for the manual-punch check. */
export const seedE2ESupervisor = internalAction({
  args: { pin: v.string() },
  handler: async (ctx, { pin }): Promise<{ memberId: Id<"members"> }> => {
    guard();
    if (!isValidPin(pin)) fail("INVALID_ARGUMENT", "PIN must be 6 to 8 digits.");
    const h = await makeKioskPin(pin);
    return await ctx.runMutation(internal.devtools.storeE2ESupervisorPin, { salt: h.salt, hash: h.hash, iterations: h.iterations, verifier: h.verifier });
  },
});
