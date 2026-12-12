// Alert email outbox (R-ALERT-02/03): delivery, retries with backoff, permanent failures, not configured, cleanup.
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import { KEEP_MS, MAX_ATTEMPTS, retryDelayMs } from "./alerts";
import { addKiosk, setup, type T } from "./test.helpers";

const NOW = Date.parse("2026-12-09T15:00:00Z");
type Reply = number | "network";

let sends: Request[];
/** Resend stub: answers each call with the next status (or a network error); the last reply repeats. */
function resend(...replies: Reply[]) {
  sends = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    sends.push(new Request(url, init));
    const r = replies[Math.min(sends.length - 1, replies.length - 1)];
    if (r === "network") throw new TypeError("fetch failed");
    return new Response(JSON.stringify(r < 300 ? { id: "email_1" } : { message: "no" }), { status: r });
  }));
}

function configure() {
  vi.stubEnv("RESEND_API_KEY", "re_test");
  vi.stubEnv("ALERT_EMAIL_FROM", "alerts@example.com");
  vi.stubEnv("ALERT_EMAIL_TO", "a@example.com, b@example.com");
  vi.stubEnv("SITE_URL", "https://gate.example.com/");
}

/** A never-connected kiosk raises one alert; run the check and every scheduled delivery to completion. */
async function alertOnce(t: T) {
  await addKiosk(t);
  await t.mutation(internal.alerts.check, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}
const outbox = (t: T) => t.run((ctx) => ctx.db.query("alertEmails").collect());

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("alert email outbox (R-ALERT-03)", () => {
  test("a 2xx marks the row delivered", async () => {
    const t = setup();
    configure();
    resend(200);
    await alertOnce(t);
    expect(sends).toHaveLength(1);
    const req = sends[0];
    expect(req.url).toBe("https://api.resend.com/emails");
    expect(req.headers.get("Authorization")).toBe("Bearer re_test");
    const body = await req.json();
    expect(body).toMatchObject({ from: "alerts@example.com", to: ["a@example.com", "b@example.com"], subject: "Gatekeeper kiosk alert (1)" });
    expect(body.text).toContain("has never connected");
    expect(body.text).toContain("https://gate.example.com/kiosks");
    const [row] = await outbox(t);
    expect(row).toMatchObject({ status: "delivered", attempts: 1, lastError: null });
    expect(req.headers.get("Idempotency-Key")).toBe(`fw-gatekeeper-v2-alert-${row._id}`);
    expect(errors).not.toHaveBeenCalled();
  });

  test("5xx, 429 and network errors are retried with backoff and the same idempotency key, then delivered", async () => {
    const t = setup();
    configure();
    resend(503, 429, "network", 200);
    await addKiosk(t);
    await t.mutation(internal.alerts.check, {});
    vi.runOnlyPendingTimers(); // first attempt only
    await t.finishInProgressScheduledFunctions();
    let [row] = await outbox(t);
    expect(row).toMatchObject({ status: "pending", attempts: 1, lastError: "Resend responded 503", nextAttemptAt: expect.any(Number) });
    expect(row.nextAttemptAt - Date.now()).toBe(retryDelayMs(1));
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    [row] = await outbox(t);
    expect(row).toMatchObject({ status: "delivered", attempts: 4, lastError: null });
    expect(sends).toHaveLength(4);
    expect(new Set(sends.map((r) => r.headers.get("Idempotency-Key")))).toEqual(new Set([`fw-gatekeeper-v2-alert-${row._id}`]));
    expect(retryDelayMs(1)).toBeLessThan(retryDelayMs(2));
    expect(errors).not.toHaveBeenCalled();
  });

  test("a 4xx other than 429 is permanent: one attempt, failed, logged", async () => {
    const t = setup();
    configure();
    resend(422);
    await alertOnce(t);
    expect(sends).toHaveLength(1);
    expect((await outbox(t))[0]).toMatchObject({ status: "failed", attempts: 1, lastError: "Resend responded 422" });
    expect(String(errors.mock.calls[0][0])).toContain("has never connected");
  });

  test("gives up after a bounded number of attempts and logs the alert", async () => {
    const t = setup();
    configure();
    resend(500);
    await alertOnce(t);
    expect(sends).toHaveLength(MAX_ATTEMPTS);
    expect((await outbox(t))[0]).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS, lastError: "Resend responded 500" });
    expect(errors).toHaveBeenCalledTimes(1);
  });

  test("a last attempt that crashed before reporting is not retried: the cron recovery fails the row and logs the alert", async () => {
    const t = setup();
    configure();
    resend(500);
    // Attempt MAX_ATTEMPTS was claimed, then its run crashed before recordAttempt; the claim hold ran out long ago.
    const id = await t.run((ctx) => ctx.db.insert("alertEmails", {
      subject: "s", text: "Problem: Gate has never connected.", status: "pending", attempts: MAX_ATTEMPTS, nextAttemptAt: NOW - 3_600_000,
      lastError: "Resend responded 500", createdAt: NOW - 7_200_000, finishedAt: null,
    }));
    await t.mutation(internal.alerts.check, {}); // the cron sees a stuck row and schedules a recovery run
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(sends).toHaveLength(0);
    expect(await t.run((ctx) => ctx.db.get(id))).toMatchObject({
      status: "failed", attempts: MAX_ATTEMPTS, lastError: `attempt ${MAX_ATTEMPTS} did not finish`, finishedAt: NOW,
    });
    expect(errors).toHaveBeenCalledTimes(1);
    expect(String(errors.mock.calls[0][0])).toContain("Problem: Gate has never connected.");
  });

  test("not configured: logs the alert, sends nothing, stores no rows", async () => {
    const t = setup();
    vi.stubEnv("RESEND_API_KEY", "");
    resend(200);
    const logs = vi.spyOn(console, "log").mockImplementation(() => {});
    await alertOnce(t);
    expect(sends).toHaveLength(0);
    expect(await outbox(t)).toEqual([]);
    expect(String(logs.mock.calls[0][0])).toContain("email not configured");
  });

  test("a row whose email settings were removed before delivery is logged and closed, not kept pending", async () => {
    const t = setup();
    configure();
    resend(200);
    await addKiosk(t);
    await t.mutation(internal.alerts.check, {});
    vi.stubEnv("ALERT_EMAIL_TO", "");
    vi.spyOn(console, "log").mockImplementation(() => {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(sends).toHaveLength(0);
    expect((await outbox(t))[0]).toMatchObject({ status: "failed", lastError: "email not configured" });
  });

  test("the cron reschedules a pending row whose run was lost and deletes old finished rows", async () => {
    const t = setup();
    configure();
    resend(200);
    const old = NOW - KEEP_MS - 1;
    const base = { subject: "s", text: "t", lastError: null, attempts: 1, nextAttemptAt: old };
    await t.run(async (ctx) => {
      await ctx.db.insert("alertEmails", { ...base, status: "delivered", createdAt: old, finishedAt: old });
      await ctx.db.insert("alertEmails", { ...base, status: "failed", createdAt: old, finishedAt: old });
      await ctx.db.insert("alertEmails", { ...base, status: "delivered", createdAt: NOW - 1000, finishedAt: NOW });
      await ctx.db.insert("alertEmails", { ...base, status: "pending", attempts: 0, nextAttemptAt: NOW - 3_600_000, createdAt: NOW - 3_600_000, finishedAt: null });
    });
    await t.mutation(internal.alerts.check, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const rows = await outbox(t);
    expect(rows.map((r) => [r.status, r.createdAt])).toEqual([["delivered", NOW - 1000], ["delivered", NOW - 3_600_000]]);
    expect(sends).toHaveLength(1);
  });

  test("a delayed original run racing its recovery run sends once and counts one attempt", async () => {
    const t = setup();
    configure();
    resend(503);
    const id = await t.run((ctx) => ctx.db.insert("alertEmails", {
      subject: "s", text: "t", status: "pending", attempts: 0, nextAttemptAt: NOW - 3_600_000, lastError: null, createdAt: NOW - 3_600_000, finishedAt: null,
    }));
    await t.mutation(internal.alerts.check, {}); // the cron sees a stuck row and schedules a recovery run
    vi.runOnlyPendingTimers();
    await Promise.all([t.action(internal.alerts.deliver, { id }), t.finishInProgressScheduledFunctions()]); // the original run arrives late
    await t.action(internal.alerts.deliver, { id }); // and once more, before the retry is due
    expect(sends).toHaveLength(1);
    const row = (await t.run((ctx) => ctx.db.get(id)))!;
    expect(row).toMatchObject({ status: "pending", attempts: 1, nextAttemptAt: NOW + retryDelayMs(1) });
    const jobs = await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect());
    expect(jobs.filter((j) => j.state.kind === "pending")).toHaveLength(1);
  });
});

test('stale silence escalating to offline does not announce recovery', async () => {
  const t = setup();
  configure();
  resend(200);
  const { kioskId } = await addKiosk(t);
  await t.run(ctx => ctx.db.patch(kioskId, { lastSeenAt: NOW - 30 * 60_000 }));
  await t.mutation(internal.alerts.check, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  vi.setSystemTime(NOW + 40 * 60_000);
  await t.mutation(internal.alerts.check, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const second = await sends[1].json();
  expect(second.text).toContain('is offline');
  expect(second.text).not.toContain('Back to normal');
  const episodes = await t.run(ctx => ctx.db.query('alertEpisodes').collect());
  expect(episodes.find(e => e.condition === 'stale')!.resolvedAt).not.toBeNull();
  expect(episodes.find(e => e.condition === 'offline')!.resolvedAt).toBeNull();
});
