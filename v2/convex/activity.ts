// Command Center activity feed (CONTRACT 6.8): port of v1 convex/activityFeed.ts to v2 audit rows. Owner: builder A.
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { internalQuery } from "./_generated/server";

// v1 contract limits (docs/activity-feed.md at the repo root).
export const MAX_ITEMS = 100;
export const MAX_BYTES = 256_000;
export const WINDOW_MS = 30 * 86_400_000;
const ACTOR_ACTION_MAX = 160;
const SUBJECT_MAX = 240;

/** v2 audit action on `workers` → the v1 display action. Biometric and privacy actions are never listed. */
export const ACTIONS = new Map<string, string>([
  ["workers.update", "updated worker record"],
  ["workers.deactivate", "deactivated worker"],
]);

export type ActivityItem = {
  id: Id<"auditLog">; occurredAt: string; actor: string; action: string; subject: string; outcome: "succeeded"; url: string;
};
export type ActivityFeed = { version: 1; asOf: string; hasMore: boolean; items: ActivityItem[] };
export type ActivityResult =
  | { ok: true; feed: ActivityFeed }
  | { ok: false; status: 403 | 503; code: "FORBIDDEN" | "PASSWORD_CHANGE_REQUIRED" | "NOT_CONFIGURED"; message: string };

/** Cap at `max` UTF-16 code units without splitting a surrogate pair. */
export function capText(value: string, max: number): string {
  if (value.length <= max) return value;
  const high = value.charCodeAt(max - 1);
  return value.slice(0, high >= 0xd800 && high <= 0xdbff ? max - 1 : max);
}

/**
 * Internal: the only caller is the bearer-checked HTTP action. The bound member is re-read here on every
 * request, so disabling, demoting or forcing a password change revokes the feed at once.
 */
export const feed = internalQuery({
  args: { memberEmail: v.string(), now: v.number(), workersUrl: v.string() },
  handler: async (ctx, { memberEmail, now, workersUrl }): Promise<ActivityResult> => {
    const m = await ctx.db.query("members").withIndex("by_email", (q) => q.eq("email", memberEmail)).first();
    if (!m) return { ok: false, status: 503, code: "NOT_CONFIGURED", message: "The activity feed account does not exist." };
    if (!m.active || m.role !== "admin") return { ok: false, status: 403, code: "FORBIDDEN", message: "The activity feed account is not an active admin." };
    if (m.mustChangePassword) return { ok: false, status: 403, code: "PASSWORD_CHANGE_REQUIRED", message: "The activity feed account must change its password." };

    // One bounded index scan per allowlisted action; excluded actions are never read.
    const scans = await Promise.all([...ACTIONS.keys()].map((action) => ctx.db.query("auditLog")
      .withIndex("by_table_action", (q) => q.eq("targetTable", "workers").eq("action", action).gte("at", now - WINDOW_MS).lte("at", now))
      .order("desc").take(MAX_ITEMS + 1)));
    const rows = scans.flat().sort((a, b) => b.at - a.at || b._creationTime - a._creationTime).slice(0, MAX_ITEMS + 1);

    const actors = new Map<string, string>();
    const subjects = new Map<string, string>();
    const items: ActivityItem[] = [];
    for (const row of rows.slice(0, MAX_ITEMS)) {
      const actorKey = row.actorMemberId ?? "";
      let actor = actors.get(actorKey);
      if (actor === undefined) {
        const member = row.actorMemberId ? await ctx.db.get(row.actorMemberId) : null;
        const label = member?.name.trim() || member?.email.trim();
        actor = label ? capText(label, ACTOR_ACTION_MAX) : "Actor not recorded";
        actors.set(actorKey, actor);
      }
      // Only the name is read from the worker: no employee ID, department, template, consent or attendance.
      let subject = subjects.get(row.targetId);
      if (subject === undefined) {
        const workerId = ctx.db.normalizeId("workers", row.targetId);
        const name = workerId ? (await ctx.db.get(workerId))?.name.trim() : undefined;
        subject = name ? capText(name, SUBJECT_MAX) : "Worker record";
        subjects.set(row.targetId, subject);
      }
      items.push({
        id: row._id, occurredAt: new Date(row.at).toISOString(), actor, action: capText(ACTIONS.get(row.action)!, ACTOR_ACTION_MAX),
        subject, outcome: "succeeded", url: workersUrl,
      });
    }

    const body: ActivityFeed = { version: 1, asOf: new Date(now).toISOString(), hasMore: rows.length > MAX_ITEMS, items };
    while (body.items.length > 0 && new TextEncoder().encode(JSON.stringify(body)).byteLength > MAX_BYTES) {
      body.items.pop();
      body.hasMore = true;
    }
    return { ok: true, feed: body };
  },
});
