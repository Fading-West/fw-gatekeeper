// PROVISIONAL — synthetic integration only, fwg-bench-v2 pending independent review. No URL adapter, CLI, credential reader or service control.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync,
  writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

import type { Monitor } from "./bench-monitor";
import type { Id } from "../convex/_generated/dataModel";
import type { T } from "../convex/test.helpers";
import type { signer } from "../convex/bench.helpers";
import { C } from "../domain/constants";
import { canonicalJson } from "../domain/digest";

const fixture = {
  negative: "561ccdc0a2b0602ed810f6a52bc15a25348d59f02b9f59f67f8917824656af22",
  enrolled: "6c008d3ad0725a65f643113164349dd1dc560b39037ed509de7162c0b10ec634",
  sequence: 53, employee: "SIM-FACE-17",
};
// Independent pins for the deterministic convex-test fixture. Never discover pins from preflight.
const fixed = {
  origin: "https://some.convex.site", kioskId: "00000000000000000000010000kiosks",
  workerId: "0000000000000000000010056workers", grant: "000000000000000010057benchGrants",
  templateSha: "c71873f6f3105b15ca6cd4b1db85011b4339558a0e0d912527da8a7011988b40",
  manifestSha: "4be8ea596ce2255c9ffa3c8629a2975cbf4133bb78f39a452663295bab125776",
};
const rowsSha = "3b772588fc93bc496571580ee8e7bc97d50872e2540b044d3196b46135b601c2";
const specSha = "863d4da93f1bb78629675dca98a71e99bdc883e2fe5113e6105d7aeb2b6783f2";
const sequence = ["open", "snapshot", "confirm_cache", "rejection", "finish"];
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hex = (s: unknown): s is string => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const uuid = (s: unknown): s is string => typeof s === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s);
type Json = Record<string, unknown>;
function requireSafe(ok: unknown): asserts ok {
  if (!ok) throw new Error("isolated bench hold");
}
function object(v: unknown): Json {
  requireSafe(v && typeof v === "object" && !Array.isArray(v));
  return v as Json;
}
function equal(actual: unknown, expected: unknown) {
  requireSafe(canonicalJson(actual) === canonicalJson(expected));
}

// These challenges exercise freshness in a trusted simulation. Both callbacks
// are in-process. The separate signed monitor also runs on synthetic inputs.
type ClockReading = {
  challenge: string; at: number; source: "uncached-fixture"; synced: boolean; errorMs: number;
};
export type Sample = {
  challenge: string; clock: ClockReading;
  queues: { source: "direct-fixture"; at: number; queuedLogs: number; retryableLogs: number;
    rejectedLogs: number; queuedAttempts: number; rejectedAttempts: number };
  device: string; grant: string; at: number; boot: string; pid: number; started: number; restarts: number;
  healthy: boolean; watchdog: boolean; resources: boolean; v2Off: boolean; settingsOff: boolean;
};
// Require the monitor-enabled simulator explicitly. No legacy or connected fallback.
const profile = "synthetic-monitor-v2";
export type LocalRun = {
  profile: typeof profile;
  monitor: Monitor; t: T; signer: Awaited<ReturnType<typeof signer>>; root: string;
  pins: { [K in keyof typeof fixed]: string } & { device: string; grant: Id<"benchGrants"> };
  issuedAt: number;
  // Separate test operator, never a device credential. Query after quiescence.
  operator: (owner: string, reserveSeal: () => void) => Promise<unknown>;
  observe: (challenge: string) => Sample; ntp: (challenge: string) => ClockReading;
};

function fixtureOnly(r: LocalRun) {
  requireSafe(r.profile === profile && process.env.VITEST === "true" &&
    process.env.FWG_OFFLINE_TEST === "seccomp-v2" && hex(r.monitor?.fingerprint) && r.monitor.fingerprint === process.env.FWG_BENCH_MONITOR_SHA256);
  equal(Object.keys(r).sort(), ["issuedAt", "monitor", "ntp", "observe", "operator", "pins", "profile", "root", "signer", "t"]);
}

function checkRoot(r: LocalRun) {
  fixtureOnly(r);
  const dir = lstatSync(r.root);
  requireSafe(realpathSync(r.root) === r.root && dir.isDirectory() && !(dir.mode & 0o077) && dir.uid === process.getuid!());
  time(r.issuedAt);
  requireSafe(hex(r.signer.device) && hex(r.monitor.fingerprint) && r.monitor.fingerprint !== r.signer.device);
  equal(r.pins, { ...fixed, device: r.signer.device });
  return join(r.root, fixed.grant);
}

// Each record is create-only, including read budget reservations. A torn or
// missing marker is a hold. No ticket, signed request, image or vector is logged.
function mark(path: string, name: string, value: unknown = true) {
  const fd = openSync(join(path, name), "wx", 0o600);
  try {
    writeFileSync(fd, canonicalJson(value));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  flush(path);
}
function flush(path: string) {
  const dir = openSync(path, "r");
  try { fsyncSync(dir); } finally { closeSync(dir); }
}
function read(path: string, name: string) {
  const file = join(path, name);
  requireSafe(lstatSync(file).isFile());
  return JSON.parse(readFileSync(file, "utf8")) as unknown;
}

const assurance = {
  profile, scope: "provisional-synthetic-only", healthSource: "signed-synthetic-monitor",
  connectedEligible: false,
} as const;

function checkClock(clock: ClockReading, challenge: string, after: number, through: number) {
  requireSafe(clock.challenge === challenge && clock.source === "uncached-fixture" &&
    clock.synced === true && Number.isSafeInteger(clock.errorMs) && clock.errorMs >= 0 && clock.errorMs <= 100 &&
    Number.isFinite(clock.at) && clock.at > after && clock.at <= through);
}

// Pin once per invocation, including recovery. The original run remains the
// authority for callback identity even when terminal device pins are copied.
// A V1 failure can still allow status. A clock substitution permanently vetoes it.
class SigningClock {
  private readonly source: LocalRun["ntp"];
  private replaced = false;

  constructor(private readonly run: LocalRun) {
    this.source = run.ntp;
    requireSafe(typeof this.source === "function");
  }

  assertPinned() {
    if (this.run.ntp !== this.source) this.replaced = true;
    requireSafe(!this.replaced);
  }

  sample() {
    fixtureOnly(this.run);
    this.assertPinned();
    const challenge = randomBytes(16).toString("hex");
    const after = performance.now();
    try {
      const clock = this.source.call(this.run, challenge);
      const now = performance.now();
      requireSafe(now - after < 1000);
      checkClock(clock, challenge, after, now);
    } finally {
      this.assertPinned();
    }
  }
}

class Watch {
  private baseline?: string;
  private last = -Infinity;
  private started = performance.now();
  private wall = Date.now();
  failed = false;
  private expiresAt = Infinity;
  private until = this.started + 60000;
  private previousWall = this.wall;
  private previousMono = this.started;
  private readonly binding: string;
  private readonly monitor: Monitor;
  private readonly fingerprint: string;
  private readonly attestSource: Monitor["attest"];
  private leaseWall = Infinity;
  private leaseMono = Infinity;
  private lastProof = 0;
  private digests = new Set<string>();
  constructor(private r: LocalRun, readonly clock: SigningClock) {
    this.binding = canonicalJson(r.pins);
    this.monitor = r.monitor;
    this.fingerprint = r.monitor.fingerprint;
    this.attestSource = r.monitor.attest;
    this.limitTo(r.issuedAt + 300000, this.started, this.wall);
  }
  limitTo(deadline: number, mono: number, signedAt: number) {
    // Convert once, from the intent *before* dispatch. Network wait consumes the budget.
    this.expiresAt = Math.min(this.expiresAt, deadline);
    this.until = Math.min(this.until, mono + deadline - signedAt);
  }
  // Use the verified observation time, never the time a reply arrives.
  // Check the previous lease before installing the next one. No renewal on
  // a lost reply and no extension of the absolute encounter budget.
  acceptObservation(at: number, observedAt: number) {
    this.check();
    requireSafe(at >= this.lastProof && at <= observedAt && observedAt - at < 2000 &&
      observedAt < this.leaseWall);
    this.lastProof = at;
    this.leaseWall = at + 12000;
    this.leaseMono = this.started + this.leaseWall - this.wall;
    this.check();
  }
  beforeDispatch(at: number, digest: string) {
    time(at);
    const now = Date.now();
    requireSafe(at >= this.lastProof && at <= now && now - at < 2000 &&
      performance.now() - this.started < at + 2000 - this.wall &&
      hex(digest) && !this.digests.has(digest));
    this.digests.add(digest);
  }
  remaining(ms: number) {
    this.check();
    const left = Math.min(ms, Math.min(this.until, this.leaseMono) - performance.now(),
      Math.min(this.expiresAt, this.leaseWall) - Date.now());
    requireSafe(left > 0);
    return left;
  }
  check() {
    try {
      fixtureOnly(this.r);
      requireSafe(!this.failed && this.r.monitor === this.monitor && this.monitor.failed === false &&
        this.monitor.fingerprint === this.fingerprint && this.monitor.attest === this.attestSource);
      const challenge = randomBytes(16).toString("hex");
      const after = performance.now();
      this.clock.sample();
      const s = this.r.observe(challenge);
      this.clock.assertPinned();
      const now = performance.now();
      const wall = Date.now();
      // A fresh envelope around cached queue counts or an unknown V1 clock
      // cannot establish source freshness, even if the UI reports OK.
      requireSafe(s.challenge === challenge && Number.isFinite(s.at) && now - after < 1000);
      checkClock(s.clock, challenge, after, s.at);
      const q = s.queues;
      requireSafe(q.source === "direct-fixture" && Number.isFinite(q.at) && q.at > after && q.at <= s.at);
      equal(q, { source: "direct-fixture", at: q.at, queuedLogs: 0, retryableLogs: 0,
        rejectedLogs: 0, queuedAttempts: 0, rejectedAttempts: 0 });
      requireSafe(wall < this.leaseWall && now < this.leaseMono &&
        wall >= this.previousWall && now >= this.previousMono &&
        canonicalJson(this.r.pins) === this.binding && this.r.signer.device === this.r.pins.device &&
        wall >= this.r.issuedAt && wall < this.expiresAt && now < this.until && Math.abs(wall - this.wall - (now - this.started)) < 2000 &&
        s.device === this.r.pins.device && s.grant === fixed.grant && s.at > this.last && s.at <= now &&
        s.boot && Number.isSafeInteger(s.pid) && s.pid > 0 && Number.isSafeInteger(s.restarts) && s.restarts >= 0 &&
        Number.isSafeInteger(s.started) && s.started > 0 &&
        [s.healthy, s.watchdog, s.resources, s.v2Off, s.settingsOff].every(v => v === true));
      const identity = canonicalJson([s.boot, s.pid, s.started, s.restarts]);
      this.baseline ??= identity;
      requireSafe(identity === this.baseline);
      this.last = s.at;
      this.previousWall = wall;
      this.previousMono = now;
      this.clock.assertPinned();
      return { ntp: true, v1: true } as const;
    } catch (e) { this.failed = true; throw e; }
  }
}

// A time limit stops the client, not a transaction already dispatched.
// Refuse concurrent terminal work while an outstanding handler or child is active.
const pending = new Map<string, Set<Promise<unknown>>>();
function track<A>(owner: string, work: Promise<A>) {
  const set = pending.get(owner) ?? new Set<Promise<unknown>>();
  pending.set(owner, set);
  set.add(work);
  return work.finally(() => {
    set.delete(work);
    if (!set.size) pending.delete(owner);
  });
}

async function bounded<A>(promise: Promise<A>, ms = 3000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("deadline")), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// Only the in-process convex-test router receives signed bytes. No global fetch.
async function wire(r: LocalRun, owner: string, op: string, payload: Json, at: number, guard: Watch | SigningClock) {
  const watch = guard instanceof Watch ? guard : undefined;
  const clock = guard instanceof Watch ? guard.clock : guard;
  fixtureOnly(r);
  requireSafe([...sequence, "status", "preflight"].includes(op));
  const path = "/kiosk/v1/bench/" + op;
  const body = canonicalJson({ at, grant: fixed.grant, kioskId: fixed.kioskId, owner, payload });
  requireSafe(Buffer.byteLength(body) <= 4096);
  const signing = watch?.remaining(3000);
  clock.assertPinned();
  const headers = await bounded(r.signer.sign(path, body, fixed.origin), signing);
  clock.assertPinned();
  // Neither a new proof header nor bearer fallback may silently change this protocol.
  equal(Object.keys(headers).sort(), ["content-type", "x-bench-key", "x-bench-signature"]);
  requireSafe(headers["content-type"] === "application/json" &&
    sha(Buffer.from(headers["x-bench-key"], "base64")) === r.pins.device);
  let observation: { at: number; digest: string } | undefined;
  if (op !== "status") {
    requireSafe(watch);
    const budget = watch.remaining(1200);
    const proof = await bounded(r.monitor.attest(r.pins, owner, op, body), budget);
    observation = { at: proof.at, digest: proof.digest };
    const root = join(r.root, fixed.grant);
    mark(root, op + ".proof", observation);
    equal(read(root, op + ".proof"), observation);
    Object.assign(headers, { "x-bench-monitor": proof.header });
  }
  // Signing, monitor IPC and durable journal writes all consume freshness.
  const budget = watch?.remaining(3000);
  if (observation) watch!.beforeDispatch(observation.at, observation.digest);
  if (!watch) clock.sample();
  requireSafe(Date.now() >= at && Date.now() - at <= 5000);
  fixtureOnly(r);
  // Nothing that samples health or awaits work between this veto and dispatch.
  const router = r.t;
  const dispatch = router.fetch.bind(router);
  clock.assertPinned();
  const call = dispatch(path, { method: "POST", headers, body, redirect: "error" });
  const reply = await bounded(track(owner, call), budget);
  requireSafe(reply.status === 200 && !reply.redirected && !reply.headers.has("location") &&
    reply.headers.get("content-type") === "application/json" && reply.headers.get("cache-control") === "no-store");
  const bodyBudget = watch?.remaining(3000);
  const raw = await bounded(reply.text(), bodyBudget);
  requireSafe(Buffer.byteLength(raw) <= 65536);
  const result = object(JSON.parse(raw));
  if (observation) {
    const observedAt = op === "preflight" ? result.reservedAt : result.observedAt;
    time(observedAt);
    watch!.acceptObservation(observation.at, observedAt);
  }
  return result;
}

function validateRows(rows: unknown) {
  requireSafe(Array.isArray(rows) && rows.length === 52 && sha(canonicalJson(rows)) === rowsSha &&
    sha(canonicalJson({ fixture, rows, policy: C.recognition })) === fixed.manifestSha);
  const ref = rows[51];
  requireSafe(ref.id === fixed.workerId && ref.template.modelVersion === C.face.modelVersion &&
    sha(Buffer.from(ref.template.embedding, "base64")) === fixed.templateSha);
}

function rejection(row: Json) {
  const { key, bestScore, occurredAt } = row;
  requireSafe(uuid(key) && typeof occurredAt === "number" && Number.isSafeInteger(occurredAt) &&
    typeof bestScore === "number" && Number.isFinite(bestScore) && bestScore >= -1 &&
    bestScore < C.recognition.matchThreshold - C.recognition.nearMissMargin);
  const core = { occurredAt, bestScore, candidateWorkerId: fixed.workerId, modelVersion: C.face.modelVersion,
    decision: "rejected_unknown", liveness: "not_checked", punchKey: null };
  equal(row, { ...core, key, threshold: C.recognition.matchThreshold, minMargin: C.recognition.minMargin,
    secondScore: null, margin: null });
  return { ...core, key: key.replaceAll("-", ""), negative: fixture.negative };
}

type Intent = { at: number; mono: number; ntp: true; v1: true; event: Json | null };
function eventOf(row: Json) {
  return { attemptKey: row.key, occurredAt: row.occurredAt, bestScore: row.bestScore };
}
function time(value: unknown): asserts value is number {
  requireSafe(typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}
function serverSample(value: unknown, sent: number, deadline: number): asserts value is number {
  time(value);
  // The client and simulator share a wall clock. Never widen this for a remote service.
  requireSafe(value >= sent && value <= Date.now() && value - sent <= 5000 && value < deadline);
}

class Session {
  private ticket?: string;
  private ordinal = 0;
  private lastObserved = 0;
  private lastSigned = 0;
  private deadline = 0;
  private readonly seen = new Set<string>();
  constructor(private r: LocalRun, private path: string, private owner: string, private watch: Watch) {}

  private intent(op: string, payload: Json = {}): Intent {
    const health = this.watch.check();
    equal(read(this.path, "claim"), claimFor(this.r, this.owner));
    const at = Date.now();
    const mono = performance.now();
    requireSafe(at >= this.lastSigned && at >= this.lastObserved);
    const event = op === "rejection" ? eventOf(payload) : null;
    if (event) {
      time(event.occurredAt);
      requireSafe(event.occurredAt >= Math.max(this.lastObserved, this.lastSigned) &&
        event.occurredAt <= at && at - event.occurredAt <= 5000);
    }
    const intent = { at, mono, ...health, event };
    mark(this.path, op + ".intent", intent);
    equal(read(this.path, op + ".intent"), intent);
    this.lastSigned = at;
    return intent;
  }

  async begin() {
    const intent = this.intent("preflight");
    const { at, mono, ntp, v1 } = intent;
    const proof = await wire(this.r, this.owner, "preflight", { ntp, v1 }, at, this.watch);
    const { ticket, reservedAt, expiresAt, deadline } = proof;
    time(expiresAt);
    time(deadline);
    serverSample(reservedAt, at, expiresAt);
    requireSafe(hex(ticket) && expiresAt === this.r.issuedAt + 300000 && at >= this.r.issuedAt &&
      deadline === Math.min(expiresAt, reservedAt + 60000));
    const { origin, ...identity } = this.r.pins;
    requireSafe(origin === fixed.origin);
    equal(proof, { ...identity, ticket, reservedAt, deadline, expiresAt, owner: this.owner,
      negative: fixture.negative, enrolled: fixture.enrolled, sequence: 53 });
    this.watch.limitTo(deadline, mono, at);
    this.watch.check();
    this.lastObserved = reservedAt;
    this.deadline = deadline;
    mark(this.path, "preflight.ack", { reservedAt, expiresAt, deadline });
    this.seen.add(ticket);
    this.ticket = ticket;
  }

  async effect(op: string, payload: Json) {
    const ticket = this.ticket;
    this.ticket = undefined;
    requireSafe(ticket && op === sequence[this.ordinal]);
    const { at, ntp, v1 } = this.intent(op, payload);
    const response = await wire(this.r, this.owner, op, { ...payload, ntp, v1, ticket }, at, this.watch);
    const { nextTicket, observedAt, deadline } = response;
    this.watch.check();
    requireSafe(deadline === this.deadline);
    serverSample(observedAt, at, deadline);
    requireSafe(observedAt >= this.lastObserved);
    requireSafe(op === "finish" ? nextTicket === null : hex(nextTicket) && !this.seen.has(nextTicket));
    const result = object(response.result);
    equal(response, { owner: this.owner, grant: fixed.grant, step: op, nextTicket, result, deadline, observedAt });
    if (op === "snapshot") {
      requireSafe(uuid(result.receipt));
      equal(result, { receipt: result.receipt, sequence: 53, rows: result.rows, full: true, done: true });
      validateRows(result.rows);
    } else if (op === "confirm_cache") {
      equal(result, { receipt: payload.receipt, sequence: 53 });
    } else if (op === "rejection") {
      time(payload.occurredAt);
      requireSafe(observedAt - payload.occurredAt <= 5000);
      equal(result, { key: payload.key, status: "created" });
    } else equal(result, {});
    mark(this.path, op + ".ack", { observedAt, deadline, receipt: result.receipt ?? null });
    this.watch.check();
    this.lastObserved = observedAt;
    this.ordinal++;
    if (hex(nextTicket)) {
      this.seen.add(nextTicket);
      this.ticket = nextTicket;
    }
    return result;
  }
}

// The observer lives outside the fixture process. It can terminate a stalled
// worker without waiting for another frame or protocol callback.
async function supervise(r: LocalRun, path: string, owner: string, watch: Watch) {
  watch.check();
  const baselineBudget = watch.remaining(1200);
  await bounded(r.monitor.attest(r.pins, owner, "baseline"), baselineBudget);
  watch.check();
  const spec = readFileSync("spec/constants.json");
  requireSafe(sha(spec) === specSha);
  equal(C, JSON.parse(spec.toString()));
  const env = { HOME: "/nonexistent", PATH: "/usr/bin:/bin", OPENBLAS_NUM_THREADS: "1",
    FWG_NEGATIVE_PNG: process.env.FWG_NEGATIVE_PNG!, FWG_FIXTURE_CHILD: "offline-v2", FWG_PARENT_PID: String(process.pid) };
  const child = spawn(process.env.KIOSK_DEV_PYTHON!, ["-I", "-B", resolve("kiosk/bench/worker.py")],
    { env, cwd: path, stdio: ["pipe", "pipe", "ignore"] });
  const exit = track(owner, new Promise<number | null>(done => {
    child.on("error", () => done(null));
    child.on("close", code => done(code));
  }));
  child.stdin.on("error", () => child.kill("SIGKILL"));
  const timer = setInterval(() => {
    try { watch.check(); } catch { child.kill("SIGKILL"); }
  }, 100);
  const reader = createInterface({ input: child.stdout });
  const input = reader[Symbol.asyncIterator]();
  const send = async (v: unknown) => {
    const budget = watch.remaining(1200);
    // Include a one-use challenge and digest, never roster contents or outcomes.
    const challenge = randomBytes(16).toString("hex") + sha(canonicalJson(v));
    await bounded(r.monitor.attest(r.pins, owner, "worker", challenge), budget);
    watch.check();
    requireSafe(child.stdin.writable);
    child.stdin.write(canonicalJson(v) + "\n");
  };
  let frames = 0;
  let polls = 0;
  async function expectWorker(kind: string) {
    for (;;) {
      const lineBudget = watch.remaining(5000);
      const line = await bounded(input.next(), lineBudget);
      requireSafe(!line.done && line.value.length < 4096);
      const message = object(JSON.parse(line.value));
      watch.check();
      if (message.kind === kind) return message;
      requireSafe(++polls <= 32 && (message.kind === "check" || message.kind === "frame"));
      if (message.kind === "frame") requireSafe(kind === "attempt" && ++frames <= 4);
      await send({ ok: true });
    }
  }
  try {
    const s = new Session(r, path, owner, watch);
    equal(await expectWorker("ready"), { kind: "ready", digest: fixture.negative, model: C.face.modelVersion });
    await s.begin();
    await s.effect("open", {});
    const snapshot = await s.effect("snapshot", { full: true });
    await send(snapshot.rows);
    equal(await expectWorker("cached"), { kind: "cached", digest: rowsSha });
    await s.effect("confirm_cache", { receipt: snapshot.receipt, sequence: 53, manifestSha: fixed.manifestSha });
    await send({ confirmed: true });
    const row = object((await expectWorker("attempt")).row);
    requireSafe(frames > 0 && frames <= 4);
    const attempt = rejection(row);
    requireSafe(Math.abs(Date.now() - attempt.occurredAt) <= 5000);
    await send(await s.effect("rejection", attempt));
    equal(await expectWorker("complete"), { kind: "complete", frames });
    child.stdin.end();
    requireSafe(await bounded(exit, watch.remaining(3000)) === 0);
    watch.check();
    requireSafe(!cacheEvidence(path, 4, 4, eventOf(attempt)));
    mark(path, "worker", frames);
    await s.effect("finish", { attemptKey: attempt.key });
    watch.check();
    const postBudget = watch.remaining(1200);
    await bounded(r.monitor.attest(r.pins, owner, "after_finish"), postBudget);
    watch.check();
    mark(path, "finished");
  } finally {
    clearInterval(timer);
    reader.close();
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await bounded(exit);
  }
}

function cacheEvidence(path: string, count: number, local: number, event: Json) {
  const file = join(path, "kiosk.db");
  if (!existsSync(file)) {
    requireSafe(count <= 2 && local <= 2);
    return false;
  }
  requireSafe(lstatSync(file).isFile());
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    for (const table of ["supervisors", "outbox_punches"]) requireSafe(!db.prepare("SELECT 1 FROM " + table).get());
    const rows = db.prepare("SELECT * FROM roster ORDER BY sequence LIMIT 53").all();
    requireSafe(rows.every(w => (w.active === 0 || w.active === 1) &&
      (w.embedding === null) === (w.model_version === null)));
    if (rows.length || count >= 3) validateRows(rows.map(w => ({
      id: w.worker_id, name: w.name, employeeId: w.employee_id, department: w.department, sequence: w.sequence,
      active: w.active === 1, template: w.embedding === null ? null :
        { modelVersion: w.model_version, embedding: Buffer.from(w.embedding as Uint8Array).toString("base64") },
    })));
    const attempts = db.prepare("SELECT key, payload, status FROM outbox_attempts LIMIT 2").all();
    requireSafe(attempts.length <= 1);
    if (!attempts.length) {
      requireSafe(count < 4 && !existsSync(join(path, "rejection.intent")));
      return false;
    }
    const [a] = attempts;
    const payload = object(JSON.parse(String(a.payload)));
    const rejected = rejection(payload);
    requireSafe(a.key === payload.key && count >= 3 && (a.status === "pending" || a.status === "synced"));
    if (existsSync(join(path, "rejection.intent"))) equal(object(read(path, "rejection.intent")).event, eventOf(rejected));
    if (count >= 4) equal(event, eventOf(rejected));
    if (a.status === "synced") requireSafe(local >= 4 && count >= 4);
    if (count === 5) requireSafe(a.status === "synced");
    return a.status === "pending";
  } finally { db.close(); }
}

export type Outcome = "provisional-synthetic-pass" | "blocked" | "claimed" | "hold-incomplete" | "hold-lost-reply" |
  "hold-committed-pending" | "hold-divergent" | "hold-unresolved";

const protocol = "fwg-bench-v2";
const reasons = ["monitor-lost", "monitor", "monitor-expired", "health", "binding", "payload", "rollback", "expired", "signed-deadline", "skew", "reconcile", "operator"];
function claimFor(r: LocalRun, owner: string) {
  return { owner, protocol, profile, monitor: r.monitor.fingerprint, issuedAt: r.issuedAt, binding: sha(canonicalJson(r.pins)) };
}

function classify(path: string, owner: string, state: Json, healthy: boolean, issuedAt: number): Outcome {
  const { commits, receipt, attemptKey, occurredAt, bestScore, expiresAt, deadline, reservedAt, stop } = state;
  const now = Date.now();
  time(expiresAt);
  requireSafe(expiresAt === issuedAt + 300000 && Array.isArray(commits) && commits.length <= 5);
  const count = commits.length;
  // HOLD evidence is mandatory, including the empty prefix after reservation.
  requireSafe(Array.isArray(state.signedCommits) && state.signedCommits.length === count);
  const reserved = reservedAt !== null;
  const finished = count === sequence.length;
  if (reserved) {
    time(reservedAt);
    requireSafe(reservedAt >= issuedAt && reservedAt < expiresAt &&
      deadline === Math.min(expiresAt, reservedAt + 60000));
  } else requireSafe(!count && deadline === null);
  if (!finished) {
    const terminal = object(stop);
    time(terminal.observedAt);
    requireSafe(typeof terminal.reason === "string" && reasons.includes(terminal.reason));
    equal(stop, { reason: terminal.reason, observedAt: terminal.observedAt });
  } else requireSafe(stop === null);
  requireSafe(count >= 2 ? uuid(receipt) : receipt === null);
  const event = { attemptKey, occurredAt, bestScore };
  if (count < 4) equal(event, { attemptKey: null, occurredAt: null, bestScore: null });
  else {
    time(occurredAt);
    requireSafe(typeof attemptKey === "string" && /^[0-9a-f]{32}$/.test(attemptKey) &&
      typeof bestScore === "number" && Number.isFinite(bestScore) && occurredAt >= commits[2] &&
      occurredAt <= commits[3] && commits[3] - occurredAt <= 5000);
  }
  // Compare the signed-intent prefix with terminal evidence. A lost preflight
  // can leave a reserved owner with zero steps. A stop never counts as a step.
  const ops = ["preflight", ...sequence];
  let lastSignedAt: number | null = null;
  let lastMono = -Infinity;
  let lastObserved = issuedAt;
  let acks = 0;
  let intents = 0;
  let confirmation = 0;
  const observations: { at: number; digest: string }[] = [];
  const signedCommits: number[] = [];
  let leaseUntil = expiresAt;
  const monitor = object(read(path, "claim")).monitor;
  const accepted = reserved ? count + 1 : 0;
  for (const [i, op] of ops.entries()) {
    const hasAck = existsSync(join(path, op + ".ack"));
    if (!existsSync(join(path, op + ".intent"))) {
      requireSafe(!hasAck && i >= accepted);
      continue;
    }
    requireSafe(acks === i);
    const intent = object(read(path, op + ".intent"));
    const { at, mono } = intent;
    time(at);
    requireSafe(typeof mono === "number" && Number.isFinite(mono) && mono >= lastMono);
    lastMono = mono;
    equal(intent, { at, mono, ntp: true, v1: true, event: op === "rejection" ? intent.event : null });
    intents++;
    if (i >= accepted) {
      requireSafe(!hasAck);
      continue;
    }
    const observedAt = i === 0 ? reservedAt : commits[i - 1];
    time(observedAt);
    requireSafe(at >= lastObserved && observedAt >= at && observedAt - at <= 5000 &&
      observedAt < Number(deadline) && observedAt <= now);
    const proof = object(read(path, op + ".proof"));
    time(proof.at);
    requireSafe(hex(proof.digest) && observedAt < leaseUntil && proof.at <= observedAt &&
      observedAt - proof.at < 2000 && proof.at >= (observations[observations.length - 1]?.at ?? 0) &&
      !observations.some(p => p.digest === proof.digest));
    observations.push({ at: proof.at, digest: proof.digest });
    leaseUntil = Math.min(Number(deadline), proof.at + 12000);
    lastObserved = observedAt;
    if (i > 0) {
      requireSafe(state.signedCommits[i - 1] === at);
      signedCommits.push(at);
    }
    lastSignedAt = at;
    if (op === "confirm_cache") confirmation = at;
    if (op === "rejection") {
      equal(intent.event, event);
      time(occurredAt);
      requireSafe(occurredAt >= confirmation && occurredAt <= at && at - occurredAt <= 5000);
    }
    if (hasAck) {
      equal(read(path, op + ".ack"), i === 0 ? { reservedAt, expiresAt, deadline } :
        { observedAt, deadline, receipt: i === 2 || i === 3 ? receipt : null });
      acks++;
    }
  }
  if (reserved) {
    const first = object(read(path, "preflight.intent"));
    requireSafe(typeof first.mono === "number" && typeof first.at === "number" &&
      lastMono - first.mono < Math.min(60000, Number(deadline) - first.at));
  }
  requireSafe(acks <= accepted && accepted <= intents && intents <= acks + 1);
  equal(state, { monitor, observations, leaseUntil, signedCommits, grant: fixed.grant, kioskId: fixed.kioskId, owner: reserved ? owner : null,
    manifestSha: fixed.manifestSha, sequence: 53, commits, receipt, acknowledged: count >= 3,
    ...event, finished, issuedAt, reservedAt, lastSignedAt, stop, expiresAt, deadline, snapshotMatchesNow: true,
    ordinaryUnchanged: true, appliedBefore: 7, appliedNow: 7, purgeBefore: 12, purgeNow: 12, pendingNow: false });
  const pendingAttempt = cacheEvidence(path, count, Math.max(0, acks - 1), event);
  if (pendingAttempt && count >= 4) return "hold-committed-pending";
  if (accepted > acks) return "hold-lost-reply";
  if (!finished || !healthy || now >= leaseUntil || now >= Number(deadline) || !existsSync(join(path, "finished"))) return "hold-incomplete";
  equal(read(path, "finished"), true);
  const frames = read(path, "worker");
  requireSafe(typeof frames === "number" && Number.isInteger(frames) && frames > 0 && frames <= 4);
  return "provisional-synthetic-pass";
}

async function quiet(owner: string) {
  const work = pending.get(owner);
  if (work) await bounded(Promise.allSettled([...work]));
  requireSafe(!pending.has(owner));
}

// Terminal-only. The device signs status once. A distinct synthetic operator
// independently checks persisted evidence and can seal only this owner's run.
async function reconcile(r: LocalRun, path: string, clock: SigningClock, watch?: Watch): Promise<Outcome> {
  try {
    const claim = object(read(path, "claim"));
    const { owner } = claim;
    requireSafe(typeof owner === "string" && /^[a-f0-9]{32}$/.test(owner));
    equal(claim, claimFor(r, owner));
    if (existsSync(join(path, "outcome"))) return "claimed";
    await quiet(owner);
    if (!existsSync(join(path, "preflight.intent"))) {
      // A local failure before reservation must never seal an unused grant.
      mark(path, "outcome", { ...assurance, protocol, independentMonitorAuthenticated: false, outcome: "hold-incomplete" });
      return "hold-incomplete";
    }
    let signed: Json | undefined;
    if (!existsSync(join(path, "status.intent"))) {
      const at = Date.now();
      mark(path, "status.intent", { at });
      try {
        clock.sample();
        signed = await wire(r, owner, "status", {}, at, clock);
      } catch { /* Lost terminal reply. No second signed status. */ }
    }
    await quiet(owner);
    mark(path, "operator.intent");
    const state = object(await bounded(track(owner, r.operator(owner, () => mark(path, "seal.intent")))));
    let outcome: Outcome;
    try {
      if (signed) equal(signed, state);
      let healthy = false;
      if (signed && watch && !existsSync(join(path, "seal.intent"))) {
        try {
          watch.check();
          if (state.finished === true && existsSync(join(path, "finished"))) {
            const restoredBudget = watch.remaining(1200);
            await bounded(r.monitor.attest(r.pins, owner, "restored"), restoredBudget);
            watch.check();
            healthy = true;
          }
        } catch { /* hold */ }
      }
      outcome = classify(path, owner, state, healthy, r.issuedAt);
      if (outcome === "provisional-synthetic-pass") {
        requireSafe(watch);
        watch.check();
      }
    } catch { outcome = "hold-divergent"; }
    mark(path, "outcome", { ...assurance, protocol, outcome,
      independentMonitorAuthenticated: outcome === "provisional-synthetic-pass",
      count: Array.isArray(state.commits) ? state.commits.length : null,
      signedStatus: !!signed, evidenceSha: sha(canonicalJson(state)), stop: state.stop ?? null });
    return outcome;
  } catch { return "hold-unresolved"; }
}

// SQLite releases the exclusive process lock on exit. The grant directory and
// all budget markers outlive that lock. A racing invocation cannot spend the
// reconciliation reservation while a supervisor is still making requests.
async function locked(path: string, run: () => Promise<Outcome>, file = "supervisor.db"): Promise<Outcome> {
  let db: DatabaseSync | undefined;
  try {
    const dir = lstatSync(path);
    requireSafe(dir.isDirectory() && !(dir.mode & 0o077) && dir.uid === process.getuid!());
    const lock = join(path, file);
    if (existsSync(lock)) requireSafe(lstatSync(lock).isFile());
    db = new DatabaseSync(lock);
    db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    return await run();
  } catch (e) {
    return (e as { errcode?: number }).errcode === 5 ? "claimed" : "hold-unresolved";
  } finally { db?.close(); }
}

export async function recover(r: LocalRun): Promise<Outcome> {
  let path: string;
  let clock: SigningClock;
  try {
    clock = new SigningClock(r);
    path = checkRoot(r);
  } catch { return "blocked"; }
  return locked(path, () => locked(path, () => reconcile(r, path, clock), "worker.db"));
}

export async function runLocal(r: LocalRun): Promise<Outcome> {
  let path: string;
  let watch: Watch;
  try {
    path = checkRoot(r);
    if (existsSync(path)) return recover(r);
    watch = new Watch(r, new SigningClock(r));
    watch.check();
    mkdirSync(path, { mode: 0o700 });
  } catch (error) { return (error as NodeJS.ErrnoException).code === "EEXIST" ? "claimed" : "blocked"; }
  // If a caller changes the binding mid-run, freeze effects and use the original
  // local authority for terminal reconciliation. Never adopt the new identity.
  const evidence: LocalRun = { ...r, pins: { ...r.pins } };
  return locked(path, async () => {
    const owner = randomBytes(16).toString("hex");
    try {
      flush(r.root);
      mark(path, "claim", claimFor(r, owner));
      await supervise(r, path, owner, watch);
    } catch {
      watch.failed = true;
    }
    return reconcile(evidence, path, watch.clock, watch);
  });
}
