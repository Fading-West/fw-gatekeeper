// Command Center activity feed over HTTP (CONTRACT 6.8; v1 docs/activity-feed.md contract).
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { MAX_BYTES, WINDOW_MS } from "./activity";
import { addMember, addWorker, setup, type T } from "./test.helpers";

const TOKEN = "activity-test-token-that-is-long-enough-12345";
const NOW = Date.parse("2026-12-09T18:00:00.000Z");
const SITE = "https://gate.example.com";
const URL_ = `${SITE}/people`;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** A feed bound to an admin named "Source Admin"; returns the test world. */
async function world(opts: Parameters<typeof addMember>[2] = {}, role: "admin" | "supervisor" | "viewer" = "admin") {
  const t = setup();
  const source = await addMember(t, role, { email: "feed@example.com", name: "Source Admin", ...opts });
  const actor = await addMember(t, "admin", { email: "avery@example.com", name: "Avery Operator" });
  const workerId = await addWorker(t, { name: "Sample Worker", department: "Private Department" });
  vi.stubEnv("ACTIVITY_FEED_TOKEN", TOKEN);
  vi.stubEnv("ACTIVITY_FEED_MEMBER_EMAIL", "Feed@Example.com ");
  vi.stubEnv("SITE_URL", `${SITE}/`);
  return { t, source, actor, workerId };
}

const get = (t: T, token: string | null = TOKEN) =>
  t.fetch("/activity/v1", { method: "GET", headers: token === null ? {} : { Authorization: `Bearer ${token}` } });
const feed = async (t: T) => {
  const r = await get(t);
  expect(r.status).toBe(200);
  return r.json();
};

function audit(t: T, a: { action: string; targetId: string; at: number; actorMemberId?: Id<"members"> | null; targetTable?: string; reason?: string; details?: string }) {
  return t.run((ctx) => ctx.db.insert("auditLog", {
    actorKind: "member", actorMemberId: a.actorMemberId ?? null, actorKioskId: null, action: a.action, targetTable: a.targetTable ?? "workers",
    targetId: a.targetId, reason: a.reason ?? null, details: a.details ?? null, at: a.at,
  }));
}

const patchMember = (t: T, id: Id<"members">, p: Partial<{ active: boolean; role: "admin" | "viewer"; mustChangePassword: boolean; name: string }>) =>
  t.run((ctx) => ctx.db.patch(id, p));

describe("activity feed auth (fail closed)", () => {
  test("missing and wrong tokens are 401; no-store on every response", async () => {
    const { t } = await world();
    for (const r of [await get(t, null), await get(t, "not-the-right-activity-token-1234567890"), await get(t, `${TOKEN}x`)]) {
      expect(r.status).toBe(401);
      expect(r.headers.get("Cache-Control")).toBe("no-store");
      expect(await r.json()).toEqual({ error: { code: "UNAUTHORIZED", message: "Not authorized." } });
    }
    const ok = await get(t);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Cache-Control")).toBe("no-store");
    expect(ok.headers.get("Content-Type")).toBe("application/json");
  });

  test("a rotated or removed token revokes the old one; missing config is 503", async () => {
    const { t } = await world();
    expect((await get(t)).status).toBe(200);
    vi.stubEnv("ACTIVITY_FEED_TOKEN", "a-brand-new-rotated-activity-token-000000");
    expect((await get(t)).status).toBe(401);
    for (const [name, value] of [["ACTIVITY_FEED_TOKEN", ""], ["ACTIVITY_FEED_TOKEN", "short-token"], ["ACTIVITY_FEED_MEMBER_EMAIL", ""], ["SITE_URL", ""]]) {
      vi.stubEnv("ACTIVITY_FEED_TOKEN", TOKEN);
      vi.stubEnv("ACTIVITY_FEED_MEMBER_EMAIL", "feed@example.com");
      vi.stubEnv("SITE_URL", SITE);
      vi.stubEnv(name, value);
      const r = await get(t);
      expect(r.status, `${name}=${value}`).toBe(503);
      expect((await r.json()).error.code).toBe("NOT_CONFIGURED");
    }
  });

  test("a binding to an unknown member is 503", async () => {
    const { t } = await world();
    vi.stubEnv("ACTIVITY_FEED_MEMBER_EMAIL", "nobody@example.com");
    expect((await get(t)).status).toBe(503);
  });

  test.each(["supervisor", "viewer"] as const)("a %s binding is 403", async (role) => {
    const { t } = await world({}, role);
    const r = await get(t);
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe("FORBIDDEN");
  });

  test("disabling, demoting or forcing a password change revokes on the next request", async () => {
    const { t, source } = await world();
    expect((await get(t)).status).toBe(200);
    await patchMember(t, source.memberId, { active: false });
    expect((await get(t)).status).toBe(403);
    await patchMember(t, source.memberId, { active: true, role: "viewer" });
    expect((await get(t)).status).toBe(403);
    await patchMember(t, source.memberId, { role: "admin", mustChangePassword: true });
    const r = await get(t);
    expect(r.status).toBe(403);
    expect((await r.json()).error.code).toBe("PASSWORD_CHANGE_REQUIRED");
    await patchMember(t, source.memberId, { mustChangePassword: false });
    expect((await get(t)).status).toBe(200);
  });
});

describe("activity feed content", () => {
  test("lists only worker updates and deactivations from the real mutations, newest first, with no private data", async () => {
    const { t, actor, workerId } = await world();
    await actor.as.mutation(api.workers.update, { expectedSequence: 1, workerId, employeeId: "PRIVATE-77", department: "Secret Dept" });
    vi.setSystemTime(NOW + 60_000);
    await actor.as.mutation(api.workers.setActive, { workerId, active: false });
    vi.setSystemTime(NOW + 120_000);
    await actor.as.mutation(api.workers.setActive, { workerId, active: true }); // reactivation: not in the allowlist
    for (const action of ["workers.saveTemplate", "workers.purgeBiometrics", "workers.create", "devtools.seedE2E"]) {
      await audit(t, { action, targetId: workerId, at: NOW + 90_000, actorMemberId: actor.memberId, reason: "PRIVATE PURGE", details: "FACE TEMPLATE consent" });
    }
    await audit(t, { action: "workers.deactivate", targetTable: "members", targetId: workerId, at: NOW + 90_000 });
    await audit(t, { action: "corrections.create", targetTable: "corrections", targetId: "x", at: NOW + 90_000, reason: "late punch" });
    vi.setSystemTime(NOW + 180_000);

    const body = await feed(t);
    const rows = await t.run((ctx) => ctx.db.query("auditLog").collect());
    const idOf = (action: string) => rows.find((r) => r.action === action && r.targetTable === "workers")!._id;
    expect(body).toEqual({
      version: 1, asOf: new Date(NOW + 180_000).toISOString(), hasMore: false,
      items: [
        { id: idOf("workers.deactivate"), occurredAt: new Date(NOW + 60_000).toISOString(), actor: "Avery Operator", action: "deactivated worker", subject: "Sample Worker", outcome: "succeeded", url: URL_ },
        { id: idOf("workers.update"), occurredAt: new Date(NOW).toISOString(), actor: "Avery Operator", action: "updated worker record", subject: "Sample Worker", outcome: "succeeded", url: URL_ },
      ],
    });
    const text = JSON.stringify(body);
    for (const bad of ["PRIVATE", "Secret Dept", "Private Department", "FACE", "consent", "reason", "details", "late punch", "employeeId"]) expect(text).not.toContain(bad);
  });

  test("an unchanged worker save writes no feed item and does not move the roster", async () => {
    const { t, actor, workerId } = await world();
    const seq = async () => (await t.run((ctx) => ctx.db.get(workerId)))!.rosterSequence;
    const before = await seq();
    await actor.as.mutation(api.workers.update, { expectedSequence: 1, workerId, name: " Sample Worker ", department: "Private Department", employeeId: null });
    expect(await seq()).toBe(before);
    expect((await feed(t)).items).toEqual([]);
  });

  test("100 items at most, hasMore, 30-day window, nothing from the future", async () => {
    const { t, actor, workerId } = await world();
    const ids: string[] = [];
    for (let i = 0; i < 101; i++) ids.push(await audit(t, { action: i % 2 ? "workers.update" : "workers.deactivate", targetId: workerId, at: NOW - i * 60_000, actorMemberId: actor.memberId }));
    await audit(t, { action: "workers.update", targetId: workerId, at: NOW - WINDOW_MS - 1 });
    await audit(t, { action: "workers.update", targetId: workerId, at: NOW + 1 });
    const body = await feed(t);
    expect(body.items).toHaveLength(100);
    expect(body.hasMore).toBe(true);
    expect(body.items.map((i: { id: string }) => i.id)).toEqual(ids.slice(0, 100));
  });

  test("exactly 100 eligible rows is not hasMore; old and excluded rows do not count", async () => {
    const { t, workerId } = await world();
    for (let i = 0; i < 100; i++) await audit(t, { action: "workers.update", targetId: workerId, at: NOW - i * 1000 });
    for (let i = 0; i < 150; i++) await audit(t, { action: "workers.saveTemplate", targetId: workerId, at: NOW });
    await audit(t, { action: "workers.update", targetId: workerId, at: NOW - WINDOW_MS - 1 });
    const body = await feed(t);
    expect(body.items).toHaveLength(100);
    expect(body.hasMore).toBe(false);
  });

  test("caps actor at 160 and subject at 240 UTF-16 units without splitting surrogate pairs", async () => {
    const { t, actor, workerId } = await world();
    const cases: Array<[string, string, string, string]> = [
      ["a".repeat(160), "s".repeat(240), "a".repeat(160), "s".repeat(240)],
      ["a".repeat(161), "s".repeat(241), "a".repeat(160), "s".repeat(240)],
      [`${"a".repeat(158)}😀`, `${"s".repeat(238)}🚪`, `${"a".repeat(158)}😀`, `${"s".repeat(238)}🚪`],
      [`${"a".repeat(159)}😀 after`, `${"s".repeat(239)}🛠️ after`, "a".repeat(159), "s".repeat(239)],
    ];
    for (const [actorName, workerName, wantActor, wantSubject] of cases) {
      await t.run(async (ctx) => {
        for (const r of await ctx.db.query("auditLog").collect()) await ctx.db.delete(r._id);
        await ctx.db.patch(actor.memberId, { name: actorName });
        await ctx.db.patch(workerId, { name: workerName });
      });
      const id = await audit(t, { action: "workers.update", targetId: workerId, at: NOW - 1000, actorMemberId: actor.memberId });
      const [item] = (await feed(t)).items;
      expect(item).toMatchObject({ id, actor: wantActor, subject: wantSubject, occurredAt: new Date(NOW - 1000).toISOString() });
      expect(item.actor.isWellFormed() && item.subject.isWellFormed()).toBe(true);
    }
  });

  test("falls back to the actor's email, then to generic labels when records are gone", async () => {
    const { t, actor, workerId } = await world();
    await patchMember(t, actor.memberId, { name: " " });
    await audit(t, { action: "workers.update", targetId: workerId, at: NOW - 2000, actorMemberId: actor.memberId });
    await audit(t, { action: "workers.deactivate", targetId: "not-an-id", at: NOW - 1000 });
    const [missing, byEmail] = (await feed(t)).items;
    expect(byEmail).toMatchObject({ actor: "avery@example.com", subject: "Sample Worker" });
    expect(missing).toMatchObject({ actor: "Actor not recorded", subject: "Worker record" });
  });

  test("never returns more than 256,000 bytes; trimming sets hasMore", async () => {
    const { t, actor, workerId } = await world();
    await t.run(async (ctx) => {
      await ctx.db.patch(actor.memberId, { name: "\u0000".repeat(160) });
      await ctx.db.patch(workerId, { name: `x${"\u0000".repeat(239)}` });
    });
    for (let i = 0; i < 100; i++) await audit(t, { action: "workers.update", targetId: workerId, at: NOW - i * 1000, actorMemberId: actor.memberId });
    const r = await get(t);
    const text = await r.text();
    expect(new TextEncoder().encode(text).byteLength).toBeLessThanOrEqual(MAX_BYTES);
    const body = JSON.parse(text);
    expect(body.hasMore).toBe(true);
    expect(body.items.length).toBeGreaterThan(0);
    expect(body.items.length).toBeLessThan(100);
  });
});
