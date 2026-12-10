// Kiosk alert episodes and email (R-ALERT-01/02). Email via Resend when configured; otherwise log only. Owner: builder A.
import { v } from "convex/values";
import { C } from "../domain/constants";
import { alertConditions, type AlertCondition } from "../domain/kiosk";
import { internal } from "./_generated/api";
import { internalAction, internalMutation } from "./_generated/server";

const TEXT: Record<AlertCondition, string> = {
  offline: "is offline", never_synced: "has never connected", device_fault: "cannot scan faces", stale: "has not checked in recently",
  queue_backlog: `has ${C.kioskHealth.alertQueueBacklog} or more punches waiting to upload`, clock_skew: "has the wrong time",
};

export const check = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const messages: string[] = [];
    const unresolved = await ctx.db.query("alertEpisodes").withIndex("by_resolved", (q) => q.eq("resolvedAt", null)).collect();
    for (const k of await ctx.db.query("kiosks").withIndex("by_active", (q) => q.eq("active", true)).collect()) {
      const active = new Set(alertConditions(k, now));
      const open = unresolved.filter((e) => e.kioskId === k._id);
      for (const e of open) {
        if (active.has(e.condition)) {
          if (e.lastNotifiedAt === null || now - e.lastNotifiedAt >= C.kioskHealth.alertRenotifyMs) {
            await ctx.db.patch(e._id, { lastNotifiedAt: now });
            messages.push(`Still a problem: ${k.name} ${TEXT[e.condition]}.`);
          }
          active.delete(e.condition);
        } else {
          await ctx.db.patch(e._id, { resolvedAt: now });
          messages.push(`Back to normal: ${k.name} (it ${TEXT[e.condition]} earlier).`);
        }
      }
      for (const condition of active) {
        await ctx.db.insert("alertEpisodes", { kioskId: k._id, condition, firstSeenAt: now, lastNotifiedAt: now, resolvedAt: null });
        messages.push(`Problem: ${k.name} ${TEXT[condition]}.`);
      }
    }
    if (messages.length) await ctx.scheduler.runAfter(0, internal.alerts.send, { lines: messages });
    return null;
  },
});

export const send = internalAction({
  args: { lines: v.array(v.string()) },
  handler: async (_ctx, { lines }) => {
    const { RESEND_API_KEY: key, ALERT_EMAIL_FROM: from, ALERT_EMAIL_TO: to, SITE_URL: site } = process.env;
    const text = `${lines.join("\n")}\n${site ? `\nOpen the Kiosks page: ${site}/kiosks\n` : ""}`;
    if (!key || !from || !to) {
      console.log(`[alerts] email not configured; would send:\n${text}`);
      return null;
    }
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: to.split(",").map((s) => s.trim()), subject: `Gatekeeper kiosk alert (${lines.length})`, text }),
    });
    if (!res.ok) console.error(`[alerts] email failed: ${res.status}`);
    return null;
  },
});
