import { ConvexError, v } from "convex/values";
import { query } from "./_generated/server";
import { assertPortalRole } from "./access";

/**
 * Attendance stores workerId as a plain string, so legacy rows can carry IDs
 * that are not Convex IDs. attendanceCorrections.create/list validate
 * v.id(...) arguments, and production Convex redacts that validator failure
 * to "Server Error". The API route asks here after a failed call so it can
 * answer definitively (nothing could have been saved) instead of 500.
 *
 * Corrections saved before worker references were validated may be stored
 * under such a key, so also report whether this request's receipt exists and
 * whether any correction is stored under the exact key on the date.
 */
export const classify = query({
  args: {
    workerId: v.string(),
    originalAttendanceId: v.optional(v.string()),
    requestId: v.optional(v.string()),
    date: v.optional(v.string()),
  },
  returns: v.object({
    workerId: v.boolean(),
    originalAttendanceId: v.boolean(),
    receiptExists: v.boolean(),
    storedForDate: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const member = await assertPortalRole(ctx, ["admin", "enrollment", "viewer"]);
    const { requestId, date } = args;
    // Receipt lookups serve correction writes only; viewers cannot write and
    // must not learn which request IDs were saved.
    if (requestId !== undefined && member.role === "viewer") {
      throw new ConvexError("Insufficient permissions");
    }
    const receipt = requestId === undefined ? null : await ctx.db.query("attendanceCorrections")
      .withIndex("by_requestId", (q) => q.eq("requestId", requestId)).first();
    const stored = date === undefined ? null : await ctx.db.query("attendanceCorrections")
      .withIndex("by_worker_date", (q) => q.eq("workerId", args.workerId).eq("date", date)).first();
    return {
      workerId: ctx.db.normalizeId("workers", args.workerId) !== null,
      originalAttendanceId: args.originalAttendanceId === undefined ||
        ctx.db.normalizeId("attendance", args.originalAttendanceId) !== null,
      receiptExists: receipt !== null,
      storedForDate: stored !== null,
    };
  },
});
