// Kiosk alert episodes and email (R-ALERT-01..03). Email via Resend when configured; otherwise log only. Owner: builder A.
import { v } from "convex/values";
import { C } from "../domain/constants";
import { alertConditions, type AlertCondition } from "../domain/kiosk";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, type MutationCtx } from "./_generated/server";

const TEXT: Record<AlertCondition, string> = {
  offline: "is offline", never_synced: "has never connected", device_fault: "cannot scan faces", stale: "has not checked in recently",
  queue_backlog: `has ${C.kioskHealth.alertQueueBacklog} or more punches waiting to upload`, clock_skew: "has the wrong time",
};

// R-ALERT-03 outbox: retry network errors, 429 and 5xx at 1, 2, 4 … 60 min (about two hours over 8 attempts).
export const MAX_ATTEMPTS = 8;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 3_600_000;
const SEND_TIMEOUT_MS = 10_000;
/** A claimed attempt keeps its row not due this long, so an overlapping run cannot send it again (well over SEND_TIMEOUT_MS). */
const CLAIM_MS = 60_000;
/** A pending row this far past its due time lost its scheduled run (e.g. the action crashed); the cron reschedules it. */
const STUCK_MS = 5 * 60_000;
/** Delivered and failed rows are deleted after this long, a bounded batch per cron run. */
export const KEEP_MS = 30 * 86_400_000;
const CLEANUP_BATCH = 100;

export const retryDelayMs = (attempts: number) => Math.min(RETRY_BASE_MS * 2 ** (attempts - 1), RETRY_MAX_MS);
/** Stable per outbox row, so Resend sends a retried request once. */
export const idempotencyKey = (id: Id<"alertEmails">) => `fw-gatekeeper-v2-alert-${id}`;

function emailConfig() {
  const key = process.env.RESEND_API_KEY?.trim();
  const from = process.env.ALERT_EMAIL_FROM?.trim();
  const to = (process.env.ALERT_EMAIL_TO ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return key && from && to.length ? { key, from, to } : null;
}

export const check = internalMutation({
  args: {},
  handler: async (ctx) => {
    const now = Date.now();
    const messages: string[] = [];
    const unresolved = await ctx.db.query("alertEpisodes").withIndex("by_resolved", (q) => q.eq("resolvedAt", null)).collect();
    for (const k of await ctx.db.query("kiosks").withIndex("by_active", (q) => q.eq("active", true)).collect()) {
      const active = new Set(alertConditions(k, now));
      const offline = active.has("offline");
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
          // A longer silence escalates stale to offline; no check-in proved recovery.
          if (!(e.condition === "stale" && offline)) {
            messages.push(`Back to normal: ${k.name} (it ${TEXT[e.condition]} earlier).`);
          }
        }
      }
      for (const condition of active) {
        await ctx.db.insert("alertEpisodes", { kioskId: k._id, condition, firstSeenAt: now, lastNotifiedAt: now, resolvedAt: null });
        messages.push(`Problem: ${k.name} ${TEXT[condition]}.`);
      }
    }
    if (messages.length) {
      const site = process.env.SITE_URL?.trim().replace(/\/+$/, "");
      const text = `${messages.join("\n")}\n${site ? `\nOpen the Kiosks page: ${site}/kiosks\n` : ""}`;
      if (emailConfig()) {
        const id = await ctx.db.insert("alertEmails", {
          subject: `Gatekeeper kiosk alert (${messages.length})`, text, status: "pending", attempts: 0, nextAttemptAt: now,
          lastError: null, createdAt: now, finishedAt: null,
        });
        await ctx.scheduler.runAfter(0, internal.alerts.deliver, { id });
      } else {
        console.log(`[alerts] email not configured; would send:\n${text}`);
      }
    }
    await tendOutbox(ctx, now);
    return null;
  },
});

/** Reschedule pending rows whose run was lost, and delete old finished rows. Bounded per call. */
async function tendOutbox(ctx: MutationCtx, now: number) {
  const stuck = await ctx.db.query("alertEmails")
    .withIndex("by_status_next", (q) => q.eq("status", "pending").lt("nextAttemptAt", now - STUCK_MS)).take(CLEANUP_BATCH);
  for (const e of stuck) {
    await ctx.db.patch(e._id, { nextAttemptAt: now });
    await ctx.scheduler.runAfter(0, internal.alerts.deliver, { id: e._id });
  }
  for (const status of ["delivered", "failed"] as const) {
    const old = await ctx.db.query("alertEmails")
      .withIndex("by_status_created", (q) => q.eq("status", status).lt("createdAt", now - KEEP_MS)).take(CLEANUP_BATCH);
    for (const e of old) await ctx.db.delete(e._id);
  }
}

/** Give up on a row: mark it failed and log the alert text, so it is not lost (R-ALERT-03). */
async function giveUp(ctx: MutationCtx, e: Doc<"alertEmails">, attempts: number, error: string | null, now: number) {
  await ctx.db.patch(e._id, { status: "failed", attempts, lastError: error, finishedAt: now });
  console.error(`[alerts] email not delivered after ${attempts} attempt(s) (${error}):\n${e.text}`);
}

/**
 * Claim the due attempt: only a pending row whose next attempt is due may be claimed. The claim counts the attempt
 * (its number is the new `attempts`) and holds the row for CLAIM_MS; a claim that never reports is due again after
 * that and the cron recovers it once it is STUCK_MS late. A row whose last allowed attempt never reported is given up.
 */
export const claim = internalMutation({
  args: { id: v.id("alertEmails") },
  handler: async (ctx, { id }) => {
    const e = await ctx.db.get(id);
    const now = Date.now();
    if (e?.status !== "pending" || e.nextAttemptAt > now) return null;
    if (e.attempts >= MAX_ATTEMPTS) {
      await giveUp(ctx, e, e.attempts, `attempt ${e.attempts} did not finish`, now);
      return null;
    }
    const attempt = e.attempts + 1;
    await ctx.db.patch(id, { attempts: attempt, nextAttemptAt: now + CLAIM_MS });
    return { subject: e.subject, text: e.text, attempt };
  },
});

export const deliver = internalAction({
  args: { id: v.id("alertEmails") },
  handler: async (ctx, { id }) => {
    const e = await ctx.runMutation(internal.alerts.claim, { id });
    if (!e) return null;
    const attempt = e.attempt;
    const config = emailConfig();
    if (!config) {
      console.log(`[alerts] email not configured; would send:\n${e.text}`);
      await ctx.runMutation(internal.alerts.recordAttempt, { id, attempt, outcome: "failed", error: "email not configured" });
      return null;
    }
    let outcome: "delivered" | "retry" | "failed";
    let error: string | null = null;
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST", signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${config.key}`, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey(id) },
        body: JSON.stringify({ from: config.from, to: config.to, subject: e.subject, text: e.text }),
      });
      if (res.ok) outcome = "delivered";
      else {
        error = `Resend responded ${res.status}`;
        outcome = res.status === 429 || res.status >= 500 ? "retry" : "failed";
      }
    } catch (err) {
      error = `network error: ${String(err)}`;
      outcome = "retry";
    }
    await ctx.runMutation(internal.alerts.recordAttempt, { id, attempt, outcome, error });
    return null;
  },
});

export const recordAttempt = internalMutation({
  args: { id: v.id("alertEmails"), attempt: v.number(), outcome: v.union(v.literal("delivered"), v.literal("retry"), v.literal("failed")), error: v.union(v.string(), v.null()) },
  handler: async (ctx, { id, attempt, outcome, error }) => {
    const e = await ctx.db.get(id);
    if (!e || e.status === "delivered") return null;
    const now = Date.now();
    // Delivered wins even over a later claim or a row already given up on: the email went out.
    if (outcome === "delivered") {
      await ctx.db.patch(id, { status: "delivered", lastError: null, finishedAt: now });
      return null;
    }
    // Any other result counts only for the current claim; a stale run must not reschedule or fail the row.
    if (e.status !== "pending" || e.attempts !== attempt) return null;
    const attempts = attempt;
    if (outcome === "retry" && attempts < MAX_ATTEMPTS) {
      const delay = retryDelayMs(attempts);
      await ctx.db.patch(id, { attempts, lastError: error, nextAttemptAt: now + delay });
      await ctx.scheduler.runAfter(delay, internal.alerts.deliver, { id });
      return null;
    }
    await giveUp(ctx, e, attempts, error, now);
    return null;
  },
});
