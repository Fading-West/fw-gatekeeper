// Retention (R-RETAIN-01): recognition attempts older than retention.recognitionAttemptDays are deleted by a daily cron,
// retention.pruneBatch per transaction. Punches, corrections, exceptions and the audit log are never pruned. Owner: builder A.
import { v } from "convex/values";
import { C } from "../domain/constants";
import { addDays, factoryDateOf } from "../domain/time";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { getSettings } from "./lib";

/** Delete attempts whose factory date is before `before` (default: today minus the retention days). */
export const pruneAttempts = internalMutation({
  args: { before: v.optional(v.string()) },
  returns: v.number(),
  handler: async (ctx, a) => {
    const before = a.before ?? addDays(factoryDateOf(Date.now(), (await getSettings(ctx)).timezone), -C.retention.recognitionAttemptDays);
    const old = await ctx.db.query("recognitionAttempts").withIndex("by_date", (q) => q.lt("factoryDate", before)).take(C.retention.pruneBatch);
    for (const r of old) await ctx.db.delete(r._id);
    if (old.length === C.retention.pruneBatch) await ctx.scheduler.runAfter(0, internal.retention.pruneAttempts, { before });
    return old.length;
  },
});
