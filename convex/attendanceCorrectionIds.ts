import { v } from "convex/values";
import { query } from "./_generated/server";
import { assertPortalRole } from "./access";

/**
 * Attendance stores workerId as a plain string, so legacy rows can carry IDs
 * that are not Convex IDs. attendanceCorrections.create/list validate
 * v.id(...) arguments, and production Convex redacts that validator failure
 * to "Server Error". The API route asks here after a failed call so it can
 * answer a definitive 400 (nothing could have been saved) instead of 500.
 */
export const classify = query({
  args: { workerId: v.string(), originalAttendanceId: v.optional(v.string()) },
  returns: v.object({ workerId: v.boolean(), originalAttendanceId: v.boolean() }),
  handler: async (ctx, args) => {
    await assertPortalRole(ctx, ["admin", "enrollment", "viewer"]);
    return {
      workerId: ctx.db.normalizeId("workers", args.workerId) !== null,
      originalAttendanceId: args.originalAttendanceId === undefined ||
        ctx.db.normalizeId("attendance", args.originalAttendanceId) !== null,
    };
  },
});
