// Only the static pin check can run outside the socket-denied integration launcher.
import { createHash } from "node:crypto";
import { mkdirSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, test, vi } from "vitest";
import { internal } from "./_generated/api";
import { seed, ordinary, restart } from "./bench.helpers";
import { type LocalRun, recover, runLocal, type Sample } from "../scripts/bench-client";

import { offlineMonitor, type Monitor } from "../scripts/bench-monitor";
const monitors: Monitor[] = [];
const roots: string[] = [];
// Node cpSync can create 0755 directories even from a private source.
function crashCopy(source: string, dest: string) {
  mkdirSync(dest, { mode: 0o700 });
  cpSync(source, dest, { recursive: true });
}
const steps = ["open", "snapshot", "confirm_cache", "rejection", "finish"];
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), "synthetic-client-"));
  roots.push(dir);
  return dir;
};

function clock(challenge: string) {
  return { challenge, at: performance.now(), source: "uncached-fixture" as const, synced: true, errorMs: 25 };
}

async function rig(age = 0, scenario?: Parameters<typeof offlineMonitor>[0]) {
  const monitor = await offlineMonitor(scenario);
  monitors.push(monitor);
  const instant = Date.now() - age;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(instant);
  const r = await seed();
  r.enable();
  vi.stubEnv("FWG_BENCH_MONITOR_SHA256", monitor.fingerprint);
  const grant = await r.authorize();
  vi.useRealTimers();
  if (!grant) throw new Error("grant denied");
  const sample = { grant, device: r.device.device, at: performance.now(), pid: 12, started: 123, boot: "test",
    restarts: 0, healthy: true, resources: true, watchdog: true, v2Off: true, settingsOff: true };
  monitor.bindOperator(owner => r.t.mutation(internal.bench.monitorLost, { grant, owner, monitor: monitor.fingerprint }));
  const run: LocalRun = { profile: "synthetic-monitor-v2", monitor, root: root(), issuedAt: instant, pins: { ...r.pins, grant }, signer: r.device, t: r.t,
    observe: challenge => ({ ...sample, challenge, clock: clock(challenge),
      queues: { source: "direct-fixture", at: performance.now(), queuedLogs: 0, retryableLogs: 0,
        rejectedLogs: 0, queuedAttempts: 0, rejectedAttempts: 0 }, at: performance.now() }), ntp: clock,
    async operator(owner, reserveSeal) {
      const status = () => this.t.query(internal.bench.reconcile, { grant });
      const evidence = await status();
      if (evidence?.owner === owner && !evidence.finished && !evidence.stop) {
        reserveSeal();
        await this.t.mutation(internal.bench.seal, { grant });
        return status();
      }
      return evidence;
    } };
  const path = join(run.root, grant);
  const before = await ordinary(r.t);
  const read = (name: string) => JSON.parse(readFileSync(join(path, name), "utf8"));
  const calls: string[] = [];
  const fetch = r.t.fetch.bind(r.t);
  const hooks = {
    before: async (_op: string) => {},
    after: async (_op: string, res: Response) => res,
  };
  r.t.fetch = async (url, init) => {
    const op = url.slice(url.lastIndexOf("/") + 1);
    calls.push(op);
    await hooks.before(op);
    return hooks.after(op, await fetch(url, init));
  };
  const status = () => r.t.query(internal.bench.reconcile, { grant });
  return { ...r, instant, grant, run, sample, before, read, calls, hooks, status, path };
}

const guarded = process.env.FWG_OFFLINE_TEST === "seccomp-v2";
test("both independent bench pins match the exact configuration bytes", () => {
  if (!guarded) {
    console.warn("Guarded client integration SKIPPED. See docs/BENCH-CLIENT.md for the socket-denied test command and synthetic inputs.");
    expect(process.env.FWG_OFFLINE_TEST).toBeUndefined();
  }
  const digest = createHash("sha256").update(readFileSync(new URL("../spec/constants.json", import.meta.url))).digest("hex");
  const client = readFileSync(new URL("../scripts/bench-client.ts", import.meta.url), "utf8");
  const worker = readFileSync(new URL("../kiosk/bench/isolation.py", import.meta.url), "utf8");
  expect(client.match(/^const specSha = "([a-f0-9]{64})";$/m)?.[1]).toBe(digest);
  expect(worker.match(/^SPEC_SHA = "([a-f0-9]{64})"$/m)?.[1]).toBe(digest);
});

describe.skipIf(!guarded)("isolated client and actual Convex HTTP routes", () => {
  afterEach(async () => {
    await Promise.all(monitors.splice(0).map(m => m.close()));
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test.each(["missing", "connected", "monitor", "extra"])("handoff blocks %s profile before claim or recovery", async fault => {
    const r = await rig();
    const observe = vi.spyOn(r.run, "observe");
    const sign = vi.spyOn(r.run.signer, "sign");
    const operator = vi.spyOn(r.run, "operator");
    if (fault === "monitor") vi.stubEnv("FWG_BENCH_MONITOR_SHA256", "1".repeat(64));
    else if (fault === "extra") Object.assign(r.run, { extra: {} });
    else Object.assign(r.run, { profile: fault === "missing" ? undefined : "connected" });
    expect(await runLocal(r.run)).toBe("blocked");
    expect(await recover(r.run)).toBe("blocked");
    expect(r.calls).toEqual([]);
    expect([observe, sign, operator].every(spy => spy.mock.calls.length === 0)).toBe(true);
    expect(existsSync(r.path)).toBe(false);
  });

  test("handoff rejects an unnegotiated proof header before reservation", async () => {
    const r = await rig();
    const sign = r.device.sign;
    r.run.signer = { ...r.device, async sign(path, body, origin) {
      return { ...await sign(path, body, origin), "x-bench-monitor": "unexpected" };
    } };
    expect(await runLocal(r.run)).toMatch(/^hold-/);
    expect(r.calls).toEqual([]);
    expect((await r.status())!.reservedAt).toBeNull();
  });

  test.each(["stale", "future", "duplicate", "replaced"] as const)(
    "handoff blocks a %s observation before dispatch", async fault => {
      const r = await rig();
      const monitor = r.run.monitor;
      const attest = monitor.attest.bind(monitor);
      monitor.attest = async (...args) => {
        const proof = await attest(...args);
        if (args[2] !== "open") return proof;
        if (fault === "stale") proof.at = Date.now() - 2000;
        if (fault === "future") proof.at = Date.now() + 10000;
        if (fault === "duplicate") proof.digest = r.read("preflight.proof").digest;
        if (fault === "replaced") r.run.monitor = { ...monitor };
        return proof;
      };
      expect(await runLocal(r.run)).toBe("hold-incomplete");
      expect(r.calls).toEqual(["preflight", "status"]);
      expect((await r.status())!.commits).toEqual([]);
      expect(await recover(r.run)).toBe("claimed");
    });

  test("handoff consumes the prior lease while waiting for the next response", async () => {
    const r = await rig();
    r.hooks.after = async (op, res) => {
      if (op === "open") {
        const clock = performance.now.bind(performance);
        const delta = r.read("preflight.proof").at + 12001 - Date.now();
        vi.spyOn(performance, "now").mockImplementation(() => clock() + delta);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + delta);
      }
      return res;
    };
    expect(await runLocal(r.run)).toBe("hold-lost-reply");
    expect(r.calls).toEqual(["preflight", "open", "status"]);
    expect(existsSync(join(r.path, "open.ack"))).toBe(false);
    expect((await r.status())!.commits).toHaveLength(1);
  });

  test("one negative encounter, one private rejection, clean final evidence", async () => {
    const r = await rig();
    const tickets: string[] = [];
    r.hooks.after = async (_, res) => {
      const reply = await res.clone().json();
      if (reply.ticket || reply.nextTicket) tickets.push(reply.ticket || reply.nextTicket);
      return res;
    };
    const result = await runLocal(r.run);
    expect(new Set(tickets).size).toBe(5);
    for (const file of readdirSync(r.path)) {
      const bytes = readFileSync(join(r.path, file));
      expect(tickets.some(t => bytes.includes(t))).toBe(false);
    }
    expect(r.calls).toEqual(["preflight", ...steps, "status"]);
    expect(result).toBe("provisional-synthetic-pass");
    const state = (await r.status())!;
    expect(state.stop).toBeNull();
    expect(state.reservedAt).toBe(r.read("preflight.ack").reservedAt);
    expect(state.signedCommits).toEqual(steps.map(step => r.read(step + ".intent").at));
    expect(state.lastSignedAt).toBe(r.read("finish.intent").at);
    expect(state.commits).toEqual(steps.map(step => r.read(step + ".ack").observedAt));
    expect(r.read("rejection.intent").event).toEqual({
      attemptKey: state.attemptKey, occurredAt: state.occurredAt, bestScore: state.bestScore,
    });
    expect(r.read("outcome")).toMatchObject({ protocol: "fwg-bench-v2", signedStatus: true, scope: "provisional-synthetic-only",
      profile: "synthetic-monitor-v2", healthSource: "signed-synthetic-monitor", independentMonitorAuthenticated: true, connectedEligible: false,
      outcome: result, count: 5 });
    expect(r.read("worker")).toBe(4);
    expect(await r.status()).toMatchObject({ finished: true, acknowledged: true, ordinaryUnchanged: true });
    expect(await ordinary(r.t)).toEqual(r.before);
  });

  for (const [i, step] of steps.entries()) {
    test(`interruption before ${step} leaves a held claim and reconciles`, async () => {
      const r = await rig();
      r.hooks.before = async op => { if (op === step) throw new Error("interrupt"); };
      expect(await runLocal(r.run)).toBe("hold-incomplete");
      expect(r.calls).toEqual(["preflight", ...steps.slice(0, i + 1), "status"]);
      expect((await r.status())!.commits).toHaveLength(i);
      expect((await r.status())!.stop?.reason).toBe("reconcile");
      expect(await runLocal(r.run)).toBe("claimed");
      expect(r.calls).toHaveLength(i + 3);
      expect(await ordinary(r.t)).toEqual(r.before);
    });

    test(`lost ${step} reply cannot replay on restart or release the next ticket`, async () => {
      const r = await rig();
      r.hooks.after = async (op, res) => {
        if (op === step) throw new Error("lost reply");
        return res;
      };
      const result = await runLocal(r.run);
      expect(result).toBe(step === "rejection" ? "hold-committed-pending" : "hold-lost-reply");
      expect(r.calls).toEqual(["preflight", ...steps.slice(0, i + 1), "status"]);
      const ledger = await r.status();
      expect(ledger!.commits).toHaveLength(i + 1);
      expect(ledger!.stop?.reason ?? null).toBe(i === 4 ? null : "reconcile");
      expect(existsSync(join(r.path, step + ".ack"))).toBe(false);
      if (step === "rejection") {
        const db = new DatabaseSync(join(r.path, "kiosk.db"), { readOnly: true });
        try {
          expect(db.prepare("SELECT status FROM outbox_attempts").all()).toEqual([{ status: "pending" }]);
          expect(db.prepare("SELECT 1 FROM outbox_punches").all()).toEqual([]);
          expect(r.read("rejection.intent").event.attemptKey).toBe(ledger!.attemptKey);
        } finally { db.close(); }
      }
      expect(await runLocal(r.run)).toBe("claimed");
      expect(await recover(r.run)).toBe("claimed");
      expect(r.calls).toHaveLength(i + 3);
      expect(await ordinary(r.t)).toEqual(r.before);
    });
  }

  test("cold restart with only the journal prefix and persisted backend documents performs terminal recovery only", async () => {
    const r = await rig();
    const orphan = root();
    r.hooks.after = async (op, res) => {
      if (op === "finish") {
        // Process-loss boundary after commit and worker close, before reply or status.
        crashCopy(r.path, join(orphan, r.grant));
        throw new Error("interrupted");
      }
      return res;
    };
    expect(await runLocal(r.run)).toBe("hold-lost-reply");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(r.instant);
    const t = await restart(r.t);
    vi.useRealTimers();
    const spy = vi.spyOn(t, "fetch");
    const cold = { ...r.run, t, root: orphan };
    expect(await runLocal(cold)).toBe("hold-lost-reply");
    expect(await runLocal(cold)).toBe("claimed");
    expect(spy.mock.calls.map(args => args[0])).toEqual(["/kiosk/v1/bench/status"]);
    expect(await ordinary(t)).toEqual(r.before);
  });

  test("two invocations and a concurrent recovery share one private claim", async () => {
    const r = await rig();
    let concurrent;
    r.hooks.before = async op => {
      if (op === "snapshot") concurrent = await recover(r.run);
    };
    const results = await Promise.all([runLocal(r.run), runLocal(r.run)]);
    expect(results.sort()).toEqual(["claimed", "provisional-synthetic-pass"]);
    expect(concurrent).toBe("claimed");
    expect(r.calls).toEqual(["preflight", ...steps, "status"]);
  });

  test("different caches compete for one durable backend grant", async () => {
    const r = await rig();
    const results = await Promise.all([runLocal(r.run), runLocal({ ...r.run, root: root() })]);
    expect(results.sort()).toEqual(["hold-incomplete", "provisional-synthetic-pass"]);
    expect((await r.status())!.commits).toHaveLength(5);
    expect(r.calls.filter(op => op === "rejection")).toHaveLength(1);
    expect(await ordinary(r.t)).toEqual(r.before);
  });

  test.each(["device", "kioskId", "origin", "grant", "templateSha", "manifestSha", "workerId"])(
    "local %s pin mismatch blocks before requests", async field => {
      const r = await rig();
      const pins = { ...r.run.pins, [field]: "foreign" };
      expect(await runLocal({ ...r.run, pins })).toBe("blocked");
      expect(r.calls).toEqual([]);
      expect(readdirSync(r.run.root)).toEqual([]);
    });

  test.each(["device", "grant", "kioskId", "owner", "workerId", "manifestSha", "negative", "enrolled", "templateSha"])(
    "untrusted preflight %s mismatch spends no effect", async field => {
      const r = await rig();
      r.hooks.after = async (op, res) => op === "preflight"
        ? new Response(JSON.stringify({ ...await res.json(), [field]: "foreign" }), { headers: res.headers }) : res;
      expect(await runLocal(r.run)).toBe("hold-lost-reply");
      expect(r.calls).toEqual(["preflight", "status"]);
      expect((await r.status())!.commits).toHaveLength(0);
    });

  test("wrong synthetic file fails before preflight or cache creation", async () => {
    const r = await rig();
    const bad = join(root(), "unregistered-test.png");
    writeFileSync(bad, "not the approved bytes");
    vi.stubEnv("FWG_NEGATIVE_PNG", bad);
    expect(await runLocal(r.run)).toBe("hold-incomplete");
    expect(r.calls).toEqual([]);
    expect(existsSync(join(r.path, "kiosk.db"))).toBe(false);
  });

  test.each(["supervisor", "worker", "receipt", "partial", "ticket", "redirect"])(
    "rejects unsafe snapshot %s before cache application", async fault => {
      const r = await rig();
      r.hooks.after = async (op, res) => {
        if (op !== "snapshot") return res;
        if (fault === "redirect") return new Response("", { status: 307, headers: { location: "https://invalid.invalid" } });
        const body = await res.json();
        if (fault === "supervisor") body.result.supervisors = [{}];
        if (fault === "worker") body.result.rows[0].name = "changed";
        if (fault === "receipt") body.result.receipt = null;
        if (fault === "partial") body.result.done = false;
        if (fault === "ticket") body.nextTicket = null;
        return new Response(JSON.stringify(body), { headers: res.headers });
      };
      expect(await runLocal(r.run)).toBe("hold-lost-reply");
      expect(r.calls).toEqual(["preflight", "open", "snapshot", "status"]);
      expect(existsSync(join(r.path, "kiosk.db"))).toBe(false);
    });

  test.each(["pid", "boot", "restarts", "started", "healthy", "watchdog", "v2Off", "settingsOff",
    "staleQueue", "unknownClock", "resources", "stale", "unavailable"])("synthetic observer latches %s during a blocked reply", async fault => {
    const r = await rig();
    let failed = false;
    const observe = r.run.observe;
    r.run.observe = challenge => {
      if (failed && fault === "unavailable") throw new Error("monitor lost");
      const s = observe(challenge);
      if (failed) {
        if (fault === "stale") s.at -= 2100;
        else if (fault === "staleQueue") s.queues.at -= 1;
        else if (fault === "unknownClock") Object.assign(s.clock, { synced: null });
        else Object.assign(s, { [fault]: ["pid", "started", "restarts"].includes(fault) ? 42 : fault === "boot" ? "other" : false });
      }
      return s;
    };
    r.hooks.after = async (op, res) => {
      if (op === "open") {
        failed = true;
        await new Promise(done => setTimeout(done, 220));
        failed = false; // A transient failure must remain latched.
      }
      return res;
    };
    expect(await runLocal(r.run)).toMatch(/^hold-/);
    expect(r.calls).toEqual(["preflight", "open", "status"]);
    expect((await r.status())!.commits).toHaveLength(1);
  });

  test.each(["OK alone", "cached queues", "initial zero", "future queues", "missing counter", "old clock",
    "unknown clock", "boot marker", "unbounded error", "clock replay", "envelope replay",
    "queuedLogs", "retryableLogs", "rejectedLogs", "queuedAttempts", "rejectedAttempts"])(
    "green V1 with %s cannot reserve even when the signing clock is good", async fault => {
      const r = await rig();
      const observe = r.run.observe;
      const old = observe("previous");
      r.run.observe = challenge => {
        const s = observe(challenge);
        switch (fault) {
          case "OK alone": return { ...r.sample, at: s.at, challenge, queuesClear: true } as unknown as Sample;
          case "cached queues": s.queues = old.queues; break;
          case "initial zero": Object.assign(s.queues, { source: "ui" }); break;
          case "future queues": s.queues.at += 1; break;
          case "missing counter": Reflect.deleteProperty(s.queues, "rejectedAttempts"); break;
          case "old clock": s.clock.at = old.clock.at; break;
          case "unknown clock": Object.assign(s.clock, { synced: null }); break;
          case "boot marker": Object.assign(s.clock, { source: "boot-marker" }); break;
          case "unbounded error": s.clock.errorMs = 101; break;
          case "clock replay": s.clock.challenge = old.challenge; break;
          case "envelope replay": s.challenge = old.challenge; break;
          default: Object.assign(s.queues, { [fault]: 1 });
        }
        return s;
      };
      expect(await runLocal(r.run)).toBe("blocked");
      expect(r.calls).toEqual([]);
      expect((await r.status())!.reservedAt).toBeNull();
      expect(existsSync(r.path)).toBe(false);
    });

  test("refreshing the envelope cannot reuse a prior queue acquisition after signing", async () => {
    const r = await rig();
    const observe = r.run.observe;
    const original = r.device.sign;
    let stale: Sample["queues"] | undefined;
    r.run.signer = { ...r.device, async sign(path, raw, origin) {
      if (path.endsWith("/open")) stale = observe("old").queues;
      return original(path, raw, origin);
    } };
    r.run.observe = challenge => {
      const s = observe(challenge);
      if (stale) s.queues = stale;
      return s;
    };
    expect(await runLocal(r.run)).toMatch(/^hold-/);
    expect(r.calls).toEqual(["preflight", "status"]);
    expect((await r.status())!.commits).toEqual([]);
    expect(r.read("outcome").independentMonitorAuthenticated).toBe(false);
  });

  test("unknown V1 clock during terminal inspection prevents a pass even on finished records", async () => {
    const r = await rig();
    const observe = r.run.observe;
    r.hooks.before = async op => {
      if (op === "status") r.run.observe = challenge => {
        const s = observe(challenge);
        Object.assign(s.clock, { synced: null });
        return s;
      };
    };
    expect(await runLocal(r.run)).toBe("hold-incomplete");
    expect(r.calls).toEqual(["preflight", ...steps, "status"]);
    expect((await r.status())!.finished).toBe(true);
  });

  test.each(["cached", "replaced"])("a %s signing clock cannot authorize terminal status", async fault => {
    const r = await rig();
    let cached = false;
    r.run.ntp = challenge => cached ? Object.assign(clock(challenge), { source: "cached" }) : clock(challenge);
    r.hooks.after = async (op, reply) => {
      if (op === "open" && fault === "cached") cached = true;
      if (op === "open" && fault === "replaced") r.run.ntp = clock;
      return reply;
    };
    expect(await runLocal(r.run)).toMatch(/^hold-/);
    expect(r.calls).toEqual(["preflight", "open"]);
    expect(r.read("outcome").signedStatus).toBe(false);
  });

  test("the backend rejects device booleans without an independent monitor proof", async () => {
    const r = await rig();
    const observe = vi.spyOn(r.run, "observe");
    const owner = "a".repeat(32);
    const url = "/kiosk/v1/bench/preflight";
    const body = JSON.stringify({ at: Date.now(), grant: r.grant, kioskId: r.kioskId, owner,
      payload: { ntp: true, v1: true } });
    const headers = await r.device.sign(url, body);
    expect((await r.t.fetch(url, { method: "POST", body, headers })).status).toBe(403);
    expect(await r.status()).toMatchObject({ owner: null, commits: [], stop: { reason: "monitor" } });
    expect(observe).not.toHaveBeenCalled();
  });

  test.each(["initial", "rejection", "finish"])("fresh clock failure at %s prevents completion", async fault => {
    const r = await rig();
    let synced = fault !== "initial";
    r.run.ntp = challenge => ({ ...clock(challenge), synced });
    r.hooks.after = async (op, res) => {
      if (op === fault) synced = false;
      return res;
    };
    const expected = fault === "initial" ? "blocked" : fault === "rejection" ? "hold-committed-pending" : "hold-lost-reply";
    expect(await runLocal(r.run)).toBe(expected);
    if (fault === "rejection") {
      expect(await runLocal(r.run)).toBe("claimed");
      expect(r.calls.filter(op => op === "rejection")).toHaveLength(1);
      expect(r.read("rejection.intent").event.attemptKey).toBe((await r.status())!.attemptKey);
    }
    expect((await r.status())!.commits).toHaveLength(fault === "initial" ? 0 : fault === "rejection" ? 4 : 5);
    if (fault !== "initial") expect(r.read("operator.intent")).toBe(true);
    expect(r.calls).not.toContain("status");
  });

  test("status loss uses one bounded operator query and never declares success", async () => {
    const r = await rig();
    r.hooks.after = async (op, res) => {
      if (op === "status") throw new Error("response lost");
      return res;
    };
    expect(await runLocal(r.run)).toBe("hold-incomplete");
    expect(r.read("operator.intent")).toBe(true);
    expect(await runLocal(r.run)).toBe("claimed");
    expect(r.calls).toHaveLength(7);
  });

  test("lost status and unavailable operator evidence remain unresolved across restart", async () => {
    const r = await rig();
    r.hooks.before = async op => { if (op === "status") throw new Error("no report"); };
    const query = r.t.query;
    r.t.query = async () => { throw new Error("operator unavailable"); };
    try {
      expect(await runLocal(r.run)).toBe("hold-unresolved");
      expect(await runLocal(r.run)).toBe("hold-unresolved");
      expect(r.calls.filter(op => op === "status")).toHaveLength(1);
    } finally { r.t.query = query; }
  });

  test("drifting ordinary receipt holds the private ack without replacing the ordinary one", async () => {
    const r = await rig();
    r.hooks.before = async op => {
      if (op === "confirm_cache") await r.t.run(ctx => ctx.db.patch(r.kioskId, {
        pendingReceipt: { id: "ordinary", sequence: 53, issuedAt: Date.now(), sinceSequence: 7 },
      }));
    };
    expect(await runLocal(r.run)).toBe("hold-divergent");
    expect(await r.status()).toMatchObject({ pendingNow: true, acknowledged: false, appliedNow: 7, purgeNow: 12 });
    expect((await r.t.run(ctx => ctx.db.get(r.kioskId)))!.pendingReceipt!.id).toBe("ordinary");
  });

  test.each(["key", "receipt", "sequence", "count", "local-journal", "deadline", "future", "changed-schema"])("divergent %s cannot pass reconciliation", async fault => {
    const r = await rig();
    r.hooks.after = async (op, res) => {
      if (op !== "status") return res;
      const state = await res.json();
      if (fault === "key") state.attemptKey = "a".repeat(32);
      if (fault === "receipt") state.receipt = "abbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      if (fault === "sequence") state.appliedNow = 53;
      if (fault === "count") state.commits.pop();
      if (fault === "deadline") delete state.deadline;
      if (fault === "future") state.commits[4] = Date.now() + 10000;
      if (fault === "changed-schema") state.unreviewedEvidence = true;
      if (fault === "local-journal") writeFileSync(join(r.path, "snapshot.ack"), "{");
      return new Response(JSON.stringify(state), { headers: res.headers });
    };
    expect(await runLocal(r.run)).toBe("hold-divergent");
    expect(await runLocal(r.run)).toBe("claimed");
    expect(r.calls).toHaveLength(7);
  });

  test("a changed local binding stops effects and reconciles only the original claim", async () => {
    const r = await rig();
    const original = r.run.pins.workerId;
    r.hooks.after = async (op, res) => {
      if (op === "open") r.run.pins.workerId = "foreign";
      return res;
    };
    expect(await runLocal(r.run)).toBe("hold-lost-reply");
    expect((await r.status())!.stop?.reason).toBe("reconcile");
    r.run.pins.workerId = original;
    expect(await runLocal(r.run)).toBe("claimed");
    expect(r.calls).toEqual(["preflight", "open", "status"]);
    expect((await r.status())!.commits).toHaveLength(1);
  });

  test("expiry during signing prevents dispatch even when the ticket was obtained", async () => {
    const r = await rig();
    const attest = vi.spyOn(r.run.monitor, "attest");
    const original = r.run.signer.sign;
    r.run.signer = { ...r.run.signer, async sign(path, raw, origin) {
      const headers = await original(path, raw, origin);
      if (path.endsWith("/open")) {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(r.instant + 300000);
      }
      return headers;
    } };
    expect(await runLocal(r.run)).toBe("hold-incomplete");
    expect(r.calls).toEqual(["preflight", "status"]);
    expect(attest.mock.calls.some(args => args[2] === "open")).toBe(false);
    expect((await r.status())!.commits).toHaveLength(0);
  });

  test("preflight loss ends the run and uses only the status reservation", async () => {
    const r = await rig();
    r.hooks.after = async (op, res) => {
      if (op === "preflight") throw new Error("interrupted");
      return res;
    };
    expect(await runLocal(r.run)).toBe("hold-lost-reply");
    expect(r.calls).toEqual(["preflight", "status"]);
    const ledger = (await r.status())!;
    expect(ledger.owner).toBe(r.read("claim").owner);
    expect(ledger.commits).toEqual([]);
    expect(ledger.stop?.reason).toBe("reconcile");
    expect(await runLocal(r.run)).toBe("claimed");
  });

  test("one fresh signed assertion per operation, empty terminal status, durable intent precedes dispatch", async () => {
    const r = await rig(285000);
    let samples = 0;
    let previous = 0;
    r.run.ntp = challenge => { samples++; return clock(challenge); };
    const sign = r.device.sign;
    const assertions: boolean[] = [];
    r.run.signer = { ...r.device, async sign(path, body, origin) {
      const op = path.slice(path.lastIndexOf("/") + 1);
      const { payload, owner, at } = JSON.parse(body);
      const intent = r.read(op + ".intent");
      assertions.push(samples > previous && owner === r.read("claim").owner && at === intent.at &&
        (op === "status" ? Object.keys(payload).length === 0 :
          payload.ntp === true && payload.v1 === true && intent.ntp === true && intent.v1 === true));
      previous = samples;
      return sign(path, body, origin);
    } };
    expect(await runLocal(r.run)).toBe("provisional-synthetic-pass");
    expect(assertions).toEqual(Array(7).fill(true));
    const deadline = r.instant + 300000;
    expect(r.read("preflight.ack").deadline).toBe(deadline);
    for (const op of steps) expect(r.read(op + ".ack").deadline).toBe(deadline);
  });

  test("a short grant consumes time during reply wait even if the wall clock still looks valid", async () => {
    const r = await rig(290000);
    r.hooks.after = async (op, res) => {
      if (op === "open") {
        const remaining = r.instant + 300000 - Date.now();
        const clock = performance.now.bind(performance);
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(r.instant + 299600);
        vi.spyOn(performance, "now").mockImplementation(() => clock() + remaining + 200);
      }
      return res;
    };
    expect(await runLocal(r.run)).toBe("hold-lost-reply");
    expect(r.calls).toEqual(["preflight", "open", "status"]);
    expect((await r.status())!.stop?.reason).toBe("reconcile");
  });

  test.each(["reservedAt", "expiresAt", "deadline", "observedAt", "extend"])(
    "refuses changed transaction proof %s", async fault => {
      const r = await rig();
      const step = fault === "observedAt" || fault === "extend" ? "open" : "preflight";
      r.hooks.after = async (op, res) => {
        if (op !== step) return res;
        const proof = await res.json();
        if (fault === "observedAt") proof.observedAt = 0;
        else proof[fault === "extend" ? "deadline" : fault] += 1;
        return new Response(JSON.stringify(proof), { headers: res.headers });
      };
      expect(await runLocal(r.run)).toBe("hold-lost-reply");
      expect((await r.status())!.stop?.reason).toBe("reconcile");
      expect(r.calls).toEqual(step === "open" ? ["preflight", "open", "status"] : ["preflight", "status"]);
    });

  test.each(["bestScore", "occurredAt", "lastSignedAt", "reservedAt", "stop", "commits", "signedCommits", "missingSigned", "shortSigned", "signedConfirmation", "monitor", "leaseUntil", "observations"])(
    "rejects matching but wrong status and operator evidence for %s", async field => {
      const r = await rig();
      const change = (value: unknown) => {
        const state = structuredClone(value) as Record<string, unknown>;
        if (field === "commits" || field === "signedCommits") (state[field] as number[])[4]--;
        else if (field === "missingSigned") delete state.signedCommits;
        else if (field === "shortSigned") (state.signedCommits as number[]).pop();
        else if (field === "signedConfirmation") (state.signedCommits as number[])[2]--;
        else if (field === "monitor") state.monitor = "d".repeat(64);
        else if (field === "observations") (state.observations as { digest: string }[])[1].digest = "e".repeat(64);
        else if (field === "stop") state.stop = { reason: "health", observedAt: Date.now() };
        else state[field] = Number(state[field]) + (field === "bestScore" ? 1e-10 : 1);
        return state;
      };
      r.hooks.after = async (op, res) => op === "status" ?
        new Response(JSON.stringify(change(await res.json())), { headers: res.headers }) : res;
      const operator = r.run.operator.bind(r.run);
      r.run.operator = async (...args) => change(await operator(...args));
      expect(await runLocal(r.run)).toBe("hold-divergent");
      expect(r.calls).toHaveLength(7);
    });

  test.each(["preflight", "open", "snapshot", "confirm_cache", "rejection", "finish"])(
    "current signed health failure at %s seals and preserves earlier evidence", async step => {
      const r = await rig();
      // Simulate a faulty signer producing a valid signature over a failed assertion.
      const fetch = r.t.fetch;
      r.t.fetch = async (path, init) => {
        if (!path.endsWith("/" + step)) return fetch(path, init);
        const body = String(init!.body).replace('"ntp":true', '"ntp":false');
        return fetch(path, { ...init, body, headers: await r.device.sign(path, body) });
      };
      expect(await runLocal(r.run)).toMatch(/^hold-/);
      const state = (await r.status())!;
      expect(state.stop?.reason).toBe("health");
      expect(state.commits).toHaveLength(Math.max(0, steps.indexOf(step)));
      expect(r.calls[r.calls.length - 1]).toBe("status");
      expect(await runLocal(r.run)).toBe("claimed");
      expect(await ordinary(r.t)).toEqual(r.before);
    });

  test("disabled gate after reservation seals binding even behind a 404", async () => {
    const r = await rig();
    r.hooks.after = async (op, res) => {
      if (op === "preflight") vi.stubEnv("FWG_BENCH_ENABLED", "");
      return res;
    };
    expect(await runLocal(r.run)).toBe("hold-incomplete");
    expect(existsSync(join(r.path, "seal.intent"))).toBe(false);
    expect(r.read("operator.intent")).toBe(true);
    expect(r.read("outcome").signedStatus).toBe(false);
    expect((await r.status())!.stop?.reason).toBe("binding");
    r.enable();
    expect(await runLocal(r.run)).toBe("claimed");
    expect(r.calls).toEqual(["preflight", "open", "status"]);
  });

  test("handoff never infers sealing from a 404 without an authoritative stop", async () => {
    const r = await rig();
    const request = r.run.t.fetch;
    r.run.t.fetch = async (path, init) => {
      if (path.endsWith("/preflight")) return request(path, init);
      r.calls.push(path.slice(path.lastIndexOf("/") + 1));
      return new Response(null, { status: 404 });
    };
    expect(await runLocal(r.run)).toBe("hold-incomplete");
    expect(r.calls).toEqual(["preflight", "open", "status"]);
    expect(r.read("seal.intent")).toBe(true);
    expect((await r.status())!.stop?.reason).toBe("operator");
    expect(await recover(r.run)).toBe("claimed");
  });

  test("lost signed stop cannot be repeated or overwritten by operator", async () => {
    const r = await rig();
    r.hooks.before = async op => { if (op === "snapshot") throw new Error("interrupted"); };
    r.hooks.after = async (op, res) => {
      if (op === "status") throw new Error("lost terminal response");
      return res;
    };
    expect(await runLocal(r.run)).toBe("hold-incomplete");
    expect((await r.status())!.stop?.reason).toBe("reconcile");
    expect(existsSync(join(r.path, "seal.intent"))).toBe(false);
    expect(await recover(r.run)).toBe("claimed");
    expect(r.calls).toEqual(["preflight", "open", "snapshot", "status"]);
  });

  test("quiescence precedes signed status even when a transaction outlasts the request timeout", async () => {
    const r = await rig();
    let live = false;
    let overlapped = false;
    r.hooks.before = async op => {
      if (op === "open") {
        live = true;
        await new Promise(done => setTimeout(done, 3150));
      }
      if (op === "status" && live) overlapped = true;
    };
    r.hooks.after = async (op, res) => { if (op === "open") live = false; return res; };
    expect(await runLocal(r.run)).toBe("hold-incomplete");
    expect(overlapped).toBe(false);
    expect(r.calls).toEqual(["preflight", "open", "status"]);
    expect((await r.status())!.stop?.reason).toBe("monitor");
  });

  test("restart after a lost reservation reply seals once and never advances", async () => {
    const r = await rig();
    const orphan = root();
    r.hooks.after = async (op, res) => {
      if (op === "preflight") {
        crashCopy(r.path, join(orphan, r.grant));
        throw new Error("lost reservation");
      }
      return res;
    };
    // Preserve the backend at the loss boundary by dropping status before
    // dispatch and making the independent operator unavailable.
    r.hooks.before = async op => { if (op === "status") throw new Error("no dispatch"); };
    const operator = r.run.operator;
    r.run.operator = async () => { throw new Error("operator unavailable"); };
    expect(await runLocal(r.run)).toBe("hold-unresolved");
    expect((await r.status())!.stop).toBeNull();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(r.instant);
    const t = await restart(r.t);
    vi.useRealTimers();
    const spy = vi.spyOn(t, "fetch");
    const cold = { ...r.run, t, operator, root: orphan };
    const lock = new DatabaseSync(join(orphan, r.grant, "worker.db"));
    try {
      lock.exec("BEGIN EXCLUSIVE");
      expect(await recover(cold)).toBe("claimed");
      expect(spy).not.toHaveBeenCalled();
    } finally { lock.close(); }
    expect(await runLocal(cold)).toBe("hold-lost-reply");
    expect(await recover(cold)).toBe("claimed");
    expect(spy.mock.calls.map(args => args[0])).toEqual(["/kiosk/v1/bench/status"]);
    const state = await t.query(internal.bench.reconcile, { grant: r.grant });
    expect(state!.stop?.reason).toBe("reconcile");
    expect(state!.commits).toHaveLength(0);
  });

  test("expired local grant cannot sign even the first reservation", async () => {
    const r = await rig(300000);
    expect(await runLocal(r.run)).toBe("blocked");
    expect(r.calls).toEqual([]);
    expect((await r.status())!.reservedAt).toBeNull();
  });

  test("a lost reservation cannot be recovered by a fresh cache or cancel a competing owner", async () => {
    const r = await rig();
    const owner = "d".repeat(32);
    const url = "/kiosk/v1/bench/preflight";
    const body = JSON.stringify({ at: Date.now(), grant: r.grant, kioskId: r.kioskId, owner,
      payload: { ntp: true, v1: true } });
    const headers = await r.device.sign(url, body);
    await r.run.monitor.attest(r.run.pins, owner, "baseline");
    const proof = await r.run.monitor.attest(r.run.pins, owner, "preflight", body);
    Object.assign(headers, { "x-bench-monitor": proof.header });
    expect((await r.t.fetch(url, { method: "POST", body, headers })).status).toBe(200);
    const reserved = await r.status();
    expect(await runLocal(r.run)).toBe("hold-incomplete");
    expect(await r.status()).toEqual(reserved);
    expect(existsSync(join(r.path, "seal.intent"))).toBe(false);
  });

  test.each(["bestScore", "occurredAt"])("a changed cached %s cannot pass with the original rejection key", async field => {
    const r = await rig();
    r.hooks.before = async op => {
      if (op !== "status") return;
      const db = new DatabaseSync(join(r.path, "kiosk.db"));
      try {
        const row = db.prepare("SELECT payload FROM outbox_attempts").get()!;
        const payload = JSON.parse(String(row.payload));
        payload[field] += field === "bestScore" ? 1e-9 : 1;
        db.prepare("UPDATE outbox_attempts SET payload=?").run(JSON.stringify(payload));
      } finally { db.close(); }
    };
    expect(await runLocal(r.run)).toBe("hold-divergent");
    expect(r.calls.filter(op => op === "rejection")).toHaveLength(1);
  });

  test("a crash after journaling terminal status spends that reservation permanently", async () => {
    const r = await rig();
    const copy = root();
    r.hooks.before = async op => {
      if (op === "status") crashCopy(r.path, join(copy, r.grant));
    };
    expect(await runLocal(r.run)).toBe("provisional-synthetic-pass");
    const orphan = { ...r.run, root: copy };
    expect(await runLocal(orphan)).toBe("hold-incomplete");
    expect(await recover(orphan)).toBe("claimed");
    expect(r.calls.filter(op => op === "status")).toHaveLength(1);
  });

  test.each(["queue", "camera", "clock", "stall", "idle", "late"] as const)(
    "independent %s fault overrides all green client callbacks", async scenario => {
      const r = await rig(0, scenario);
      if (scenario === "idle") r.hooks.after = async (op, res) => {
        if (op === "preflight") await new Promise(done => setTimeout(done, 550));
        return res;
      };
      const outcome = await runLocal(r.run);
      expect(["hold-incomplete", "hold-lost-reply"]).toContain(outcome);
      const state = (await r.status())!;
      const n = scenario === "camera" ? 1 : scenario === "late" ? 5 : 0;
      expect(state.commits).toHaveLength(n);
      expect(state.observations).toHaveLength(n + 1);
      expect(state.finished).toBe(scenario === "late");
      if (scenario !== "late") expect(["monitor-lost", "reconcile"]).toContain(state.stop?.reason);
      expect(await recover(r.run)).toBe("claimed");
      expect(await ordinary(r.t)).toEqual(r.before);
    });

  test("queue appears after snapshot before the first cache write", async () => {
    const r = await rig(0, "local");
    expect(await runLocal(r.run)).toBe("hold-incomplete");
    expect(r.calls).toEqual(["preflight", "open", "snapshot", "status"]);
    expect(existsSync(join(r.path, "kiosk.db"))).toBe(false);
    expect((await r.status())!.acknowledged).toBe(false);
  });

  test.each(["interrupt", "close"] as const)(
    "%s seals via the operator while the signed client call is still suspended", async mode => {
    const r = await rig();
    let beforeStatus: unknown;
    r.hooks.after = async (op, res) => {
      if (op === "open") {
        await r.run.monitor[mode]();
        await new Promise(done => setTimeout(done, 300));
        beforeStatus = await r.status();
      }
      return res;
    };
    expect(await runLocal(r.run)).toBe("hold-lost-reply");
    expect(beforeStatus).toMatchObject({ stop: { reason: "monitor-lost" }, finished: false });
    expect(r.calls).toEqual(["preflight", "open", "status"]);
  });

  test.each(["observations", "monitor", "timestamp", "signedCommits"])(
    "matching terminal responses cannot hide journal divergence in %s", async field => {
      const r = await rig();
      r.hooks.before = async op => {
        if (op !== "status") return;
        const name = field === "monitor" ? "claim" : field === "signedCommits" ? "open.intent" : "open.proof";
        const record = r.read(name);
        if (field === "monitor") record.monitor = "a".repeat(64);
        else if (field === "observations") record.digest = "a".repeat(64);
        else record.at--;
        writeFileSync(join(r.path, name), JSON.stringify(record));
      };
      expect(await runLocal(r.run)).toBe("hold-divergent");
    });

  test("a clock replacing itself at startup blocks before creating the claim", async () => {
    const r = await rig();
    r.run.ntp = challenge => {
      r.run.ntp = clock;
      return clock(challenge);
    };
    expect(await runLocal(r.run)).toBe("blocked");
    expect(existsSync(r.path)).toBe(false);
    expect(r.calls).toEqual([]);
    expect((await r.status())!.reservedAt).toBeNull();
  });

  test("restoring a detected clock swap before reconciliation never unlocks status", async () => {
    const r = await rig();
    const observe = r.run.observe;
    const original = r.run.ntp;
    let restored = false;
    r.run.observe = challenge => {
      if (existsSync(join(r.path, "open.proof"))) {
        r.run.ntp = c => clock(c);
        queueMicrotask(() => { r.run.ntp = original; restored = true; });
      }
      return observe(challenge);
    };
    expect(await runLocal(r.run)).toBe("hold-incomplete");
    expect(restored).toBe(true);
    expect(r.calls).toEqual(["preflight"]);
    expect(r.read("outcome").signedStatus).toBe(false);
    expect(r.read("seal.intent")).toBe(true);
    expect(await r.status()).toMatchObject({ commits: [], stop: { reason: "operator" } });
    expect(await recover(r.run)).toBe("claimed");
    expect(r.calls).toEqual(["preflight"]);
  });

  test.each(["signing", "observation"])("a clock swap inside the final %s callback vetoes open", async fault => {
    const r = await rig();
    const observe = r.run.observe;
    let swapped = false;
    const change = () => {
      if (!swapped && existsSync(join(r.path, "open.proof"))) {
        swapped = true;
        r.run.ntp = challenge => clock(challenge);
      }
    };
    r.run.ntp = challenge => {
      if (fault === "signing") change();
      return clock(challenge);
    };
    r.run.observe = challenge => {
      if (fault === "observation") change();
      return observe(challenge);
    };
    expect(await runLocal(r.run)).toMatch(/^hold-/);
    expect(swapped).toBe(true);
    expect(r.calls).toEqual(["preflight"]);
    expect(await r.status()).toMatchObject({ commits: [], stop: { reason: "operator" } });
  });

  test("a signing clock replacing itself after terminal signing cannot authorize status", async () => {
    const r = await rig();
    let signed = false;
    const sign = r.device.sign;
    r.run.signer = { ...r.device, async sign(path, body, origin) {
      const headers = await sign(path, body, origin);
      if (path.endsWith("/status")) signed = true;
      return headers;
    } };
    r.run.ntp = challenge => {
      if (signed) r.run.ntp = clock;
      return clock(challenge);
    };
    r.hooks.after = async (op, res) => {
      if (op === "preflight") throw Error("lost");
      return res;
    };
    expect(await runLocal(r.run)).toBe("hold-lost-reply");
    expect(signed).toBe(true);
    expect(r.calls).toEqual(["preflight"]);
    expect(await r.status()).toMatchObject({ commits: [], stop: { reason: "operator" } });
  });

  test("cold recovery pins the signing clock across asynchronous signing", async () => {
    const r = await rig();
    const backup = root();
    r.hooks.after = async (op, res) => {
      if (op === "preflight") {
        crashCopy(r.path, join(backup, r.grant));
        throw Error("lost");
      }
      return res;
    };
    r.hooks.before = async op => { if (op === "status") throw Error("offline"); };
    const operator = r.run.operator;
    r.run.operator = async () => { throw Error("offline"); };
    expect(await runLocal(r.run)).toBe("hold-unresolved");
    const cold = { ...r.run, root: backup, operator };
    const sign = r.device.sign;
    const signedPaths: string[] = [];
    const replacement: LocalRun["ntp"] = challenge => clock(challenge);
    cold.signer = { ...r.device, async sign(path, body, origin) {
      const headers = await sign(path, body, origin);
      signedPaths.push(path);
      cold.ntp = replacement;
      return headers;
    } };
    r.calls.length = 0;
    r.hooks.before = async () => {};
    expect(await recover(cold)).toBe("hold-lost-reply");
    expect(signedPaths).toEqual(["/kiosk/v1/bench/status"]);
    expect(cold.ntp).toBe(replacement);
    expect(r.calls).toEqual([]);
    expect(await r.status()).toMatchObject({ commits: [], stop: { reason: "operator" } });
  });
});
