// Session expiry (R-AUTH-03). Deleting the session row invalidates every query that checks it, so queries never read the clock. Owner: builder A.
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";

const BATCH = 100;

export const expireSessions = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const expired = await ctx.db.query("authSessions").withIndex("by_expirationTime", (q) => q.lte("expirationTime", Date.now())).take(BATCH);
    for (const s of expired) {
      for (const t of await ctx.db.query("authRefreshTokens").withIndex("sessionId", (q) => q.eq("sessionId", s._id)).take(BATCH)) await ctx.db.delete(t._id);
      await ctx.db.delete(s._id);
    }
    if (expired.length === BATCH) await ctx.scheduler.runAfter(0, internal.access.expireSessions, {});
    return expired.length;
  },
});
