// Real HTTP router and registered Convex functions via t.fetch. Synthetic inputs only.
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { C } from "../domain/constants";
import { canonicalJson } from "../domain/digest";
import { api, internal } from "./_generated/api";
import { addKiosk, addMember, kioskFetch, setup, type T, unit } from "./test.helpers";

const site = "https://some.convex.site"; // convex-test's in-memory request origin
const prefix = "/kiosk/v1/bench/";
const fixture = {
  negative: "561ccdc0a2b0602ed810f6a52bc15a25348d59f02b9f59f67f8917824656af22",
  enrolled: "6c008d3ad0725a65f643113164349dd1dc560b39037ed509de7162c0b10ec634",
  sequence: 53, employee: "SIM-FACE-17",
};
const templateSha = "c71873f6f3105b15ca6cd4b1db85011b4339558a0e0d912527da8a7011988b40";
const steps = ["open", "snapshot", "confirm_cache", "rejection", "finish"];
const health = { ntp: true, v1: true };
const owner = "a".repeat(32);
const other = "b".repeat(32);
const attemptKey = "c".repeat(32);
const hash = (s: Uint8Array | string) => createHash("sha256").update(s).digest("hex");
const start = 1800000000000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

async function signer() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const point = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey));
  const observer = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const rawKey = Buffer.from(await crypto.subtle.exportKey("raw", observer.publicKey));
  return {
    monitor: hash(rawKey),
    device: hash(point),
    async sign(path: string, raw: string, origin = site, at = Date.now(), target = hash(point)) {
      const data = Buffer.from(`fwg-bench-v2\nPOST\n${origin}\n${path}\n${raw}`);
      const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, data);
      const digest = hash(data);
      const text = ["fwg-v1-observer-v1", target, digest, at, digest].join("\n");
      const proof = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, observer.privateKey, Buffer.from(text));
      const header = [rawKey.toString("base64"), at, digest, Buffer.from(proof).toString("base64")].join(".");
      return { "x-bench-monitor": header, "content-type": "application/json", "x-bench-key": point.toString("base64"),
        "x-bench-signature": Buffer.from(sig).toString("base64") };
    },
  };
}

async function seed() {
  const t = setup({ transactionLimits: true });
  const device = await signer();
  const { kioskId, token } = await addKiosk(t);
  const { memberId } = await addMember(t, "admin");
  const rows = await t.run(async ctx => {
    await ctx.db.patch(kioskId, { rosterAppliedSequence: 7 });
    await ctx.db.insert("rosterCounter", { key: "roster", value: 53, lastPurgeSequence: 12 });
    const rows = [];
    for (let i = 1; i <= 52; i++) {
      const ref = i === 52;
      const active = i <= 49 || ref;
      const worker = {
        name: "Simulation", employeeId: ref ? fixture.employee : null, department: "Fixture", active,
        rosterSequence: ref ? 53 : i, joinedAt: 0, deactivatedAt: active ? null : 1, biometricsPurgedAt: null,
        enrollRequestKey: null, legacyId: null, template: ref ? { embedding: unit(0), modelVersion: C.face.modelVersion,
          updatedAt: 0, via: "dashboard" as const, consentAt: 0, consentBy: memberId, kioskId: null } : null,
      };
      const id = await ctx.db.insert("workers", worker);
      rows.push({ id, name: worker.name, employeeId: worker.employeeId, department: worker.department,
        active, sequence: worker.rosterSequence, template: ref ? { modelVersion: C.face.modelVersion,
          embedding: Buffer.from(Float32Array.from(unit(0)).buffer).toString("base64") } : null });
    }
    return rows;
  });
  const manifestSha = hash(canonicalJson({ fixture, rows, policy: C.recognition }));
  const pins = { origin: site, device: device.device, kioskId, workerId: rows[51].id, templateSha, manifestSha };
  function enable() {
    vi.stubEnv("FWG_BENCH_MONITOR_SHA256", device.monitor);
    vi.stubEnv("CONVEX_SITE_URL", site);
    vi.stubEnv("FWG_BENCH_STAGING_ORIGIN", site);
    vi.stubEnv("FWG_BENCH_DEVICE_SHA256", device.device);
    vi.stubEnv("FWG_BENCH_KIOSK_ID", kioskId);
    vi.stubEnv("FWG_BENCH_ENABLED", "synthetic-only-v2");
  }
  const authorize = () => t.mutation(internal.bench.authorize, { pins });
  return { t, device, kioskId, token, memberId, rows, pins, enable, authorize };
}

async function unreserved() {
  const r = await seed();
  r.enable();
  const grant = await r.authorize();
  if (!grant) throw new Error("setup refused");
  const makeBody = (payload = {}, cache = owner) => ({ at: Date.now(), kioskId: r.kioskId, grant, owner: cache, payload });
  async function post(op: string, payload = {}, cache = owner, t = r.t) {
    const path = prefix + op;
    const body = canonicalJson(makeBody(payload, cache));
    const headers = await r.device.sign(path, body);
    const res = await t.fetch(path, { method: "POST", headers, body });
    return { status: res.status, data: await res.json() };
  }
  async function ok(op: string, payload = {}, cache = owner, t = r.t) {
    const res = await post(op, payload, cache, t);
    expect(res.status, op).toBe(200);
    return res.data;
  }
  const evidence = (t = r.t) => t.query(internal.bench.reconcile, { grant });
  const record = () => r.t.run(ctx => ctx.db.get(grant));
  const before = await ordinary(r.t);
  return { ...r, makeBody, post, ok, evidence, record, before, grant };
}

async function rig(delay = 0) {
  const r = await unreserved();
  if (delay) vi.setSystemTime(start + delay);
  const proof = await r.ok("preflight", health);
  const payloads: Record<string, unknown>[] = [
    { ...health, ticket: proof.ticket },
    { ...health, full: true },
    { ...health, receipt: "", sequence: 53, manifestSha: r.pins.manifestSha },
    { ...health, key: attemptKey, occurredAt: start, bestScore: 0.05, candidateWorkerId: r.pins.workerId,
      decision: "rejected_unknown", modelVersion: C.face.modelVersion, punchKey: null,
      liveness: "not_checked", negative: fixture.negative },
    { ...health, attemptKey },
  ];
  async function through(n: number) {
    for (let i = 0; i < n; i++) {
      const reply = await r.ok(steps[i], payloads[i]);
      expect(reply).toMatchObject({ grant: r.grant, owner, step: steps[i], observedAt: Date.now(), deadline: proof.deadline });
      if (i < 4) payloads[i + 1].ticket = reply.nextTicket;
      else expect(reply.nextTicket).toBeNull();
      if (i === 1) {
        expect(reply.result).toMatchObject({ full: true, done: true, sequence: 53, rows: r.rows });
        payloads[2].receipt = reply.result.receipt;
      }
    }
  }
  return { ...r, proof, payloads, through };
}

async function ordinary(t: T) {
  return t.run(async ctx => {
    const result: Record<string, unknown> = {};
    for (const table of ["kiosks", "workers", "members", "rosterCounter", "punches", "recognitionAttempts",
      "alertEpisodes", "alertEmails", "auditLog", "pendingEnrollments", "shifts", "exceptions"] as const) {
      result[table] = await ctx.db.query(table).take(100);
    }
    result.jobs = await ctx.db.system.query("_scheduled_functions").take(10);
    return result;
  });
}

test("disabled by default, including internal authorization", async () => {
  const r = await seed();
  expect(await r.authorize()).toBeNull();
  expect((await r.t.fetch(prefix + "open", { method: "POST" })).status).toBe(404);
  expect(await r.t.run(ctx => ctx.db.query("benchGrants").first())).toBeNull();
});

test("the five private commits leave all ordinary rows, jobs and purge evidence untouched", async () => {
  const r = await rig();
  const initial = await r.record();
  const { proof } = r;
  expect((await r.post("preflight", health)).status).toBe(403);
  expect(proof).toMatchObject({ grant: r.grant, kioskId: r.kioskId, workerId: r.pins.workerId, templateSha, owner, device: r.pins.device });
  expect(await r.record()).toEqual(initial);
  await r.through(5);
  const status = await r.ok("status");
  expect(status).toEqual(await r.evidence());
  expect(status).toMatchObject({ commits: Array(5).fill(start), acknowledged: true, finished: true,
    attemptKey, owner, receipt: r.payloads[2].receipt, ordinaryUnchanged: true, pendingNow: false,
    appliedBefore: 7, appliedNow: 7, purgeBefore: 12, purgeNow: 12, deadline: start + 60000 });
  expect(status).not.toHaveProperty("ticketSalt");
  expect(status).not.toHaveProperty("rows");
  expect(await ordinary(r.t)).toEqual(r.before);
  expect((await r.post("preflight")).status).toBe(403);
  expect(await r.authorize()).toBeNull();
});

test.each(["FWG_BENCH_STAGING_ORIGIN", "CONVEX_SITE_URL", "FWG_BENCH_KIOSK_ID",
  "FWG_BENCH_DEVICE_SHA256", "FWG_BENCH_ENABLED"])("missing or rotated %s closes both gates", async name => {
  const r = await rig();
  const grant = await r.record();
  vi.stubEnv(name, "other");
  const status = ["FWG_BENCH_KIOSK_ID", "FWG_BENCH_DEVICE_SHA256"].includes(name) ? 403 : 404;
  for (const op of ["preflight", "open", "status"]) {
    expect((await r.post(op, op === "open" ? r.payloads[0] : {})).status).toBe(status);
  }
  r.enable();
  expect((await r.post("open", r.payloads[0])).status).toBe(403);
  expect(await r.record()).toEqual({ ...grant, stop: { reason: "binding", observedAt: start } });
  expect(await ordinary(r.t)).toEqual(r.before);
});

test("invalid identity, path, signature, owner, grant or request cannot cause first effect", async () => {
  const r = await rig();
  const before = await r.record();
  const path = prefix + "open";
  const data = r.makeBody(r.payloads[0]);
  const raw = canonicalJson(data);
  const signed = await r.device.sign(path, raw);
  const invalid = [
    { headers: await (await signer()).sign(path, raw) },
    { headers: await r.device.sign(path, raw, "https://elsewhere.convex.site") },
    { headers: await r.device.sign(prefix + "preflight", raw) },
    { headers: { ...signed, "x-bench-signature": "bad" } },
    { headers: { ...signed, authorization: "Bearer " + r.token } },
    { headers: { ...signed, "content-type": "text/plain" } },
    { headers: signed, body: canonicalJson({ ...data, owner: other }) },
    { headers: signed, body: "x".repeat(4097) },
    { headers: signed, body: "{" },
  ];
  for (const { headers, body } of invalid) {
    expect((await r.t.fetch(path, { method: "POST", body: body ?? raw, headers })).status).toBe(403);
  }
  for (const patch of [{ owner: other }, { kioskId: "foreign" }, { grant: "foreign" },
    { payload: health }, { payload: { ...health, ticket: "wrong" } },
    { extra: {} }]) {
    const body = canonicalJson({ ...data, ...patch });
    const headers = await r.device.sign(path, body);
    expect((await r.t.fetch(path, { method: "POST", body, headers })).status).toBe(403);
  }
  expect(await r.record()).toEqual(before);
  expect(await ordinary(r.t)).toEqual(r.before);
});

test.each(["enroll", "enroll/verified"])("retired %s rejects bench and mixed requests without ordinary writes", async op => {
  const r = await rig();
  const path = "/kiosk/v1/" + op;
  const signed = await r.device.sign(path, "{}");
  const ordinaryHeaders = { authorization: "Bearer " + r.token, [C.kioskProtocol.clockHeader]: String(start) };
  for (const headers of [signed, { ...signed, ...ordinaryHeaders }, { ...ordinaryHeaders, "x-bench-key": "" },
    { ...ordinaryHeaders, "x-bench-signature": "" }]) {
    const result = await r.t.fetch(path, { method: "POST", headers, body: "{}" });
    expect(result.status).toBe(409);
    expect(await result.json()).toMatchObject({ error: { code: "UPDATE_REQUIRED" } });
  }
  expect(await ordinary(r.t)).toEqual(r.before);
});

test("bench and ordinary authentication cannot cross routes, ordinary receipt remains usable", async () => {
  const r = await rig();
  const post = kioskFetch(r.t, r.token);
  const grant = await r.record();
  expect((await post("/bench/open", r.makeBody(r.payloads[0]))).status).toBe(403);
  for (const op of ["heartbeat", "roster", "roster/ack", "supervisors", "attempts", "punches", "enroll/revision"]) {
    const path = "/kiosk/v1/" + op;
    const headers = await r.device.sign(path, "{}");
    expect((await r.t.fetch(path, { method: "POST", headers, body: "{}" })).status).toBe(401);
    const mixed = { ...headers, authorization: "Bearer " + r.token, [C.kioskProtocol.clockHeader]: String(start) };
    expect((await r.t.fetch(path, { method: "POST", headers: mixed, body: "{}" })).status).toBe(401);
    expect((await r.t.fetch(prefix + op, { method: "POST", headers, body: "{}" })).status).toBe(404);
  }
  expect(await ordinary(r.t)).toEqual(r.before);
  const ordinarySnapshot = await post("/roster", { full: true });
  expect(ordinarySnapshot.status).toBe(200);
  const pending = await ordinary(r.t);
  expect((await r.post("open", r.payloads[0])).status).toBe(403);
  expect(await ordinary(r.t)).toEqual(pending);
  expect(await r.record()).toEqual({ ...grant, stop: { reason: "binding", observedAt: start } });
  expect((await post("/roster/ack", { receiptId: ordinarySnapshot.body.receipt.id })).status).toBe(200);
  expect((await r.post("open", r.payloads[0])).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ ordinaryUnchanged: false, pendingNow: false, appliedNow: 53 });
});

test.each(["roster", "workerId", "templateSha", "device", "kioskId", "origin", "pending", "supervisor", "inactive",
  "zero", "nonfinite", "second-template", "wrong-model", "settings", "duplicate-credential", "conflict", "ahead"])(
  "authorization refuses missing or invalid evidence for %s", async fault => {
    const r = await seed();
    r.enable();
    const p = { ...r.pins };
    if (fault === "roster") p.manifestSha = "f".repeat(64);
    if (fault === "workerId") p.workerId = r.rows[0].id;
    if (fault === "templateSha") p.templateSha = "f".repeat(64);
    if (fault === "device") p.device = "f".repeat(64);
    if (fault === "origin") p.origin = "https://elsewhere.convex.site";
    if (fault === "kioskId") p.kioskId = (await addKiosk(r.t)).kioskId;
    await r.t.run(async ctx => {
      const k = (await ctx.db.get(r.kioskId))!;
      const template = (await ctx.db.get(p.workerId))!.template!;
      if (fault === "pending") await ctx.db.patch(k._id, { pendingReceipt: { id: "other", sequence: 53, sinceSequence: 7, issuedAt: start } });
      if (fault === "supervisor") await ctx.db.patch(r.memberId, { kioskPin: {
        algorithm: "pbkdf2-sha256", iterations: 1, hash: "synthetic", salt: "synthetic", setAt: start } });
      if (fault === "inactive") await ctx.db.patch(k._id, { active: false });
      if (fault === "zero" || fault === "nonfinite") await ctx.db.patch(p.workerId,
        { template: { ...template, embedding: new Array(512).fill(fault === "zero" ? 0 : NaN) } });
      if (fault === "second-template") await ctx.db.patch(r.rows[0].id, { template });
      if (fault === "wrong-model") await ctx.db.patch(p.workerId, { template: { ...template, modelVersion: "wrong" } });
      if (fault === "conflict") await ctx.db.patch(k._id, { rosterConflict: { head: 6, detectedAt: start } });
      if (fault === "ahead") await ctx.db.patch(k._id, { rosterAppliedSequence: 54 });
      if (fault === "settings") await ctx.db.patch(k._id, { settings: { ...k.settings, livenessRequired: true } });
      if (fault === "duplicate-credential") {
        await ctx.db.insert("kiosks", fields(k));
      }
    });
    const before = await ordinary(r.t);
    expect(await r.t.mutation(internal.bench.authorize, { pins: p })).toBeNull();
    expect(await r.t.run(ctx => ctx.db.query("benchGrants").first())).toBeNull();
    expect(await ordinary(r.t)).toEqual(before);
  });

test("two authorizations, then simultaneous private caches contend for one permanent slot", async () => {
  const seeded = await seed();
  seeded.enable();
  const ids = await Promise.all([seeded.authorize(), seeded.authorize()]);
  expect(ids.filter(Boolean)).toHaveLength(1);
  const r = await unreserved();
  const outcomes = await Promise.all([r.post("preflight", health), r.post("preflight", health, other)]);
  expect(outcomes.map(x => x.status).sort()).toEqual([200, 403]);
  const winner = outcomes[0].status === 200 ? owner : other;
  const loser = winner === owner ? other : owner;
  const payload = { ...health, ticket: outcomes.find(x => x.status === 200)!.data.ticket };
  expect((await r.post("open", payload, loser)).status).toBe(403);
  await r.ok("open", payload, winner);
  expect((await r.post("status", {}, loser)).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ owner: winner, commits: [start] });
});

for (const [i, op] of steps.entries()) {
  test.each(["pending", "rotation", "purge", "supervisor", "roster"])(
    `rechecks %s between preflight and ${op}`, async fault => {
      const r = await rig();
      await r.through(i);
      const previous = await r.record();
      await r.t.run(async ctx => {
        if (fault === "pending") await ctx.db.patch(r.kioskId,
          { pendingReceipt: { id: "foreign", sequence: 53, sinceSequence: 7, issuedAt: start } });
        if (fault === "rotation") await ctx.db.patch(r.kioskId, { credentialHash: hash("rotated") });
        if (fault === "purge") {
          const counter = await ctx.db.query("rosterCounter").first();
          await ctx.db.patch(counter!._id, { lastPurgeSequence: 53 });
        }
        if (fault === "supervisor") await ctx.db.patch(r.memberId, { kioskPin: {
          algorithm: "pbkdf2-sha256", iterations: 1, hash: "synthetic", salt: "synthetic", setAt: start } });
        if (fault === "roster") await ctx.db.patch(r.rows[0].id, { name: "substituted" });
      });
      const changed = await ordinary(r.t);
      expect((await r.post(op, r.payloads[i])).status).toBe(403);
      expect(await r.record()).toEqual({ ...previous, stop: { reason: "binding", observedAt: start } });
      expect(await ordinary(r.t)).toEqual(changed);
      const state = await r.ok("status");
      expect(state.commits).toHaveLength(i);
      expect(state.snapshotMatchesNow).toBe(false);
    });

  test(`two concurrent ${op} requests commit only once`, async () => {
    const r = await rig();
    await r.through(i);
    const outcomes = await Promise.all([r.post(op, r.payloads[i]), r.post(op, r.payloads[i])]);
    expect(outcomes.map(x => x.status).sort()).toEqual([200, 403]);
    expect((await r.evidence())!.commits).toHaveLength(i + 1);
    expect(await ordinary(r.t)).toEqual(r.before);
  });
}

function fields<D extends { _id: string; _creationTime: number }>({ _id, _creationTime, ...rest }: D) {
  return rest;
}

// Simulate restart by reconstructing a new convex-test store solely from
// committed documents in insertion order. Its ID allocator is deterministic.
async function restart(t: T) {
  const docs = await t.run(async ctx => {
    const entries = [];
    for (const table of ["kiosks", "users", "authSessions", "members", "rosterCounter", "workers", "auditLog", "benchGrants"] as const) {
      for (const doc of await ctx.db.query(table).take(100)) entries.push({ table, doc });
    }
    return entries.sort((a, b) => a.doc._creationTime - b.doc._creationTime);
  });
  const fresh = setup({ transactionLimits: true });
  await fresh.run(async ctx => {
    for (const { table, doc } of docs) {
      const id = await ctx.db.insert(table, fields(doc));
      expect(id).toBe(doc._id);
      expect((await ctx.db.get(id))!._creationTime).toBe(doc._creationTime);
    }
  });
  return fresh;
}

for (const [i, op] of steps.entries()) {
  test(`lost ${op} response, restart, authoritative evidence and no replay`, async () => {
    const r = await rig();
    await r.through(i);
    // Discard the entire HTTP reply before the local client can record it.
    const send = async () => {
      const path = prefix + op;
      const body = canonicalJson(r.makeBody(r.payloads[i]));
      await r.t.fetch(path, { method: "POST", headers: await r.device.sign(path, body), body });
      throw new Error("lost response");
    };
    await expect(send()).rejects.toThrow("lost response");
    const fresh = await restart(r.t);
    const prior = await r.evidence(fresh);
    expect(prior?.stop).toBeNull();
    expect((await r.post(op, r.payloads[i], owner, fresh)).status).toBe(403);
    if (i < 4) {
      const next = { ...r.payloads[i + 1], ticket: r.payloads[i].ticket };
      if (i === 1) Object.assign(next, { receipt: prior!.receipt });
      expect((await r.post(steps[i + 1], next, owner, fresh)).status).toBe(403);
    }
    expect(await r.evidence(fresh)).toEqual(prior);
    const state = await r.ok("status", {}, owner, fresh);
    expect(state.stop).toEqual(i === 4 ? null : { reason: "reconcile", observedAt: start });
    expect(state).toEqual(await r.evidence(fresh));
    expect(state).not.toHaveProperty("nextTicket");
    expect(state).not.toHaveProperty("ticket");
    expect(state).toMatchObject({ grant: r.grant, owner, commits: Array(i + 1).fill(start), ordinaryUnchanged: true,
      signedCommits: Array(i + 1).fill(start), acknowledged: i >= 2, finished: i === 4, attemptKey: i >= 3 ? attemptKey : null });
    if (i >= 1) expect(state.receipt).toBeTruthy();
    if (i >= 2) expect(state.receipt).toBe(r.payloads[2].receipt);
    expect((await r.post(op, r.payloads[i], owner, fresh)).status).toBe(403);
    expect((await r.post("preflight", {}, other, fresh)).status).toBe(403);
    expect(await fresh.mutation(internal.bench.authorize, { pins: r.pins })).toBeNull();
    expect(await r.evidence(fresh)).toEqual(state);
    expect(await ordinary(fresh)).toEqual(r.before);
  });
}

test("expiry, disabling and subsequent re-enabling never clear an ambiguous run", async () => {
  const r = await rig();
  await r.through(2);
  vi.setSystemTime(start + 60_000);
  expect((await r.post("confirm_cache", r.payloads[2])).status).toBe(403);
  const evidence = await r.ok("status");
  expect(evidence).toMatchObject({ stop: { reason: "expired" }, acknowledged: false, receipt: r.payloads[2].receipt });
  vi.stubEnv("FWG_BENCH_ENABLED", "");
  expect((await r.post("status")).status).toBe(404);
  expect(await r.evidence()).toEqual(evidence);
  r.enable();
  expect(await r.authorize()).toBeNull();
  expect((await r.post("open", r.payloads[0])).status).toBe(403);
  expect(await r.evidence()).toEqual(evidence);
});

test("unreserved grant expires without a ticket", async () => {
  const r = await unreserved();
  vi.setSystemTime(start + 300_000);
  expect((await r.post("preflight", health)).status).toBe(403);
  expect(await r.authorize()).toBeNull();
  expect(await r.ok("status")).toMatchObject({ stop: { reason: "expired" }, owner: null, commits: [] });
});

test("skip and over-budget requests cannot change the current step", async () => {
  const r = await rig();
  const before = await r.record();
  expect((await r.post("snapshot", { ...health, full: true, ticket: r.proof.ticket })).status).toBe(403);
  expect(await r.record()).toEqual(before);
  await r.through(5);
  const finished = await r.record();
  for (const [i, step] of steps.entries()) expect((await r.post(step, r.payloads[i])).status).toBe(403);
  expect(await r.record()).toEqual(finished);
  expect(await ordinary(r.t)).toEqual(r.before);
});

async function terminal(i: number, patch: Record<string, unknown>, reason: string) {
  const r = await rig();
  await r.through(i);
  const before = await r.record();
  expect((await r.post(steps[i], { ...r.payloads[i], ...patch })).status).toBe(403);
  expect((await r.post(steps[i], r.payloads[i])).status).toBe(403);
  expect(await r.record()).toEqual({ ...before, stop: { reason, observedAt: start } });
  expect(await ordinary(r.t)).toEqual(r.before);
}

test.each([{ receipt: "foreign" }, { sequence: 54 }, { manifestSha: "wrong" }, { supervisors: [] }])(
  "invalid cache confirmation seals the grant %j", patch => terminal(2, patch, "payload"));

test.each([{ punchKey: "p" }, { decision: "accepted" }, { bestScore: 0.4 }, { bestScore: 1 },
  { bestScore: C.recognition.matchThreshold - C.recognition.nearMissMargin },
  { bestScore: null }, { bestScore: -2 }, { negative: fixture.enrolled }, { occurredAt: start - 5001 },
  { occurredAt: start - 1 }, { occurredAt: start + 1 }, { candidateWorkerId: "foreign" },
  { modelVersion: "different" }, { enroll: true }, { key: "" }])(
  "invalid private attempt seals the grant %j", patch => terminal(3, patch, "payload"));

test("wrong finish key permanently stops", () => terminal(4, { attemptKey: other }, "payload"));
for (const [i, op] of steps.entries()) {
  test.each([{ ntp: false }, { v1: false }, { ntp: undefined }, { v1: undefined }])(
    `missing or failing observer at ${op} seals the grant %j`, patch => terminal(i, patch, "health"));
}

test("concurrent ordinary snapshot wins its own receipt regardless of private ack ordering", async () => {
  const r = await rig();
  await r.through(2);
  const post = kioskFetch(r.t, r.token);
  const [shared, privateAck] = await Promise.all([
    post("/roster", { full: true }), r.post("confirm_cache", r.payloads[2]),
  ]);
  expect(shared.status).toBe(200);
  expect([200, 403]).toContain(privateAck.status);
  const k = await r.t.run(ctx => ctx.db.get(r.kioskId));
  expect(k?.pendingReceipt?.id).toBe(shared.body.receipt.id);
  expect(k?.pendingReceipt?.id).not.toBe(r.payloads[2].receipt);
  expect(await r.evidence()).toMatchObject({ acknowledged: privateAck.status === 200,
    pendingNow: true, appliedNow: 7, purgeNow: 12, receipt: r.payloads[2].receipt });
  expect((await post("/roster/ack", { receiptId: r.payloads[2].receipt })).status).toBe(409);
  expect((await post("/roster/ack", { receiptId: shared.body.receipt.id })).status).toBe(200);
});

test("a preflight ticket cannot be used after claim, even on the expected next route", async () => {
  const r = await rig();
  await r.through(1);
  expect((await r.post("snapshot", { ...health, full: true, ticket: r.payloads[0].ticket })).status).toBe(403);
  expect((await r.post("snapshot", { ...health, full: true })).status).toBe(403);
  expect((await r.evidence())!.commits).toHaveLength(1);
  await r.ok("snapshot", r.payloads[1]);
});

test("the review build refuses the old switch and a non-test runtime", async () => {
  const r = await seed();
  r.enable();
  vi.stubEnv("FWG_BENCH_ENABLED", "staging-only-v1");
  expect(await r.authorize()).toBeNull();
  r.enable();
  vi.stubEnv("VITEST", "");
  expect(await r.authorize()).toBeNull();
  expect((await r.t.fetch(prefix + "preflight", { method: "POST" })).status).toBe(404);
});

test("all tickets include the private salt and persist the exact attempt independently of status", async () => {
  const r = await rig();
  const g = (await r.record())!;
  expect(g.ticketSalt).toMatch(/^[a-f0-9-]{36}$/);
  await r.through(5);
  for (const [i, p] of r.payloads.entries()) {
    expect(p.ticket).toBe(hash(JSON.stringify([g.ticketSalt, g._id, owner, g.device, g.manifestSha, i])));
  }
  expect((await r.record())!.attempt).toEqual({ key: attemptKey, occurredAt: start, bestScore: 0.05 });
  const expected = { attemptKey, occurredAt: start, bestScore: 0.05 };
  expect(await r.ok("status")).toMatchObject(expected);
  expect(await r.evidence()).toMatchObject(expected);
});

test.each(["x-bench-key", "x-bench-signature", "x-bench-monitor"])("single %s prevents ordinary authentication effects", async h => {
  const r = await rig();
  for (const op of ["heartbeat", "roster", "roster/ack", "supervisors", "punches", "attempts", "enroll/revision"]) {
    const headers = { [h]: "", authorization: "Bearer " + r.token, [C.kioskProtocol.clockHeader]: String(start) };
    expect((await r.t.fetch("/kiosk/v1/" + op, { method: "POST", headers, body: "{}" })).status).toBe(401);
  }
  expect(await ordinary(r.t)).toEqual(r.before);
});

test("late reservation clamps the persisted deadline and both replies to grant expiry", async () => {
  const r = await unreserved();
  vi.setSystemTime(start + 299999);
  const proof = await r.ok("preflight", health);
  expect(proof.deadline).toBe(start + 300000);
  const opened = await r.ok("open", { ...health, ticket: proof.ticket });
  expect(opened.deadline).toBe(start + 300000);
  expect((await r.record())!.deadline).toBe(start + 300000);
  vi.setSystemTime(start + 300000);
  expect((await r.post("snapshot", { ...health, full: true, ticket: opened.nextTicket })).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ commits: [start + 299999], stop: { reason: "expired" } });
});

test("a future event beyond the deadline cannot be recorded at the last millisecond", async () => {
  const r = await rig(298000);
  await r.through(3);
  vi.setSystemTime(start + 299999);
  expect((await r.post("rejection", { ...r.payloads[3], occurredAt: start + 304999 })).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ stop: { reason: "payload" }, attemptKey: null,
    occurredAt: null, bestScore: null, finished: false });
});

test("in-window event evidence survives a denied finish exactly at the deadline", async () => {
  const r = await rig(298000);
  await r.through(2);
  vi.setSystemTime(start + 299000);
  const confirm = await r.ok("confirm_cache", r.payloads[2]);
  vi.setSystemTime(start + 299999);
  const reply = await r.ok("rejection", { ...r.payloads[3], ticket: confirm.nextTicket, occurredAt: start + 299998 });
  vi.setSystemTime(start + 300000);
  expect((await r.post("finish", { ...r.payloads[4], ticket: reply.nextTicket })).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ commits: [start + 298000, start + 298000, start + 299000, start + 299999],
    occurredAt: start + 299998, finished: false, stop: { reason: "expired" } });
});

test("an event inside the reservation but before cache confirmation is refused", async () => {
  const r = await rig();
  await r.through(2);
  vi.setSystemTime(start + 1000);
  const confirm = await r.ok("confirm_cache", r.payloads[2]);
  expect((await r.post("rejection", { ...r.payloads[3], ticket: confirm.nextTicket, occurredAt: start + 999 })).status).toBe(403);
  expect((await r.record())!.attempt).toBeNull();
});

test.each([-5001, 5001, -1])("signed time discontinuity of %i ms is terminal", async offset => {
  const r = await rig();
  const path = prefix + "open";
  const body = canonicalJson({ ...r.makeBody(r.payloads[0]), at: start + offset });
  const headers = await r.device.sign(path, body);
  expect((await r.t.fetch(path, { method: "POST", headers, body })).status).toBe(403);
  expect((await r.post("open", r.payloads[0])).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ commits: [], stop: { reason: offset < 0 ? "rollback" : "skew" } });
});

test("server time rolling back behind a committed step seals even if the client clock advanced", async () => {
  const r = await rig();
  vi.setSystemTime(start + 100);
  await r.through(1);
  vi.setSystemTime(start + 99);
  const path = prefix + "snapshot";
  const body = canonicalJson({ ...r.makeBody(r.payloads[1]), at: start + 101 });
  expect((await r.t.fetch(path, { method: "POST", headers: await r.device.sign(path, body), body })).status).toBe(403);
  vi.setSystemTime(start + 200);
  expect((await r.post("snapshot", r.payloads[1])).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ stop: { reason: "rollback", observedAt: start + 99 } });
});

test("expiry observed by signed status survives restart and rollback, query is timeless", async () => {
  const r = await rig();
  await r.through(1);
  const before = await r.evidence();
  vi.setSystemTime(start + 61000);
  expect(await r.evidence()).toEqual(before);
  expect(before).not.toHaveProperty("expired");
  const state = await r.ok("status");
  expect(state.stop).toEqual({ reason: "expired", observedAt: start + 61000 });
  vi.setSystemTime(start);
  const fresh = await restart(r.t);
  vi.setSystemTime(start + 59000);
  expect((await r.post("snapshot", r.payloads[1], owner, fresh)).status).toBe(403);
  expect(await r.evidence(fresh)).toEqual(state);
});

test("lost reservation reply cannot be reissued to any cache after restart", async () => {
  const r = await unreserved();
  const path = prefix + "preflight";
  const body = canonicalJson(r.makeBody(health));
  await r.t.fetch(path, { method: "POST", headers: await r.device.sign(path, body), body });
  const fresh = await restart(r.t);
  for (const who of [owner, other]) expect((await r.post("preflight", health, who, fresh)).status).toBe(403);
  const state = await r.ok("status", {}, owner, fresh);
  expect(state).toMatchObject({ owner, reservedAt: start, commits: [], stop: { reason: "reconcile" } });
  expect(JSON.stringify(state)).not.toMatch(/ticket/i);
});

test("unhealthy preflight leaves a sealed slot without an owner or a ticket", async () => {
  const r = await unreserved();
  expect((await r.post("preflight", { ...health, ntp: false })).status).toBe(403);
  expect((await r.post("preflight", health, other)).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ owner: null, reservedAt: null, stop: { reason: "health" } });
});

test("a health stop after rejection survives restart with full evidence", async () => {
  const r = await rig();
  await r.through(4);
  expect((await r.post("finish", { ...r.payloads[4], v1: false })).status).toBe(403);
  const fresh = await restart(r.t);
  expect((await r.post("finish", r.payloads[4], owner, fresh)).status).toBe(403);
  expect(await r.evidence(fresh)).toMatchObject({ attemptKey, occurredAt: start, bestScore: 0.05,
    stop: { reason: "health" }, finished: false });
  expect(await ordinary(fresh)).toEqual(r.before);
});

test.each(["settings", "pin"])("an intervening %s change and restoration between calls fences confirmation", async change => {
  const r = await rig();
  await r.through(2);
  const admin = await addMember(r.t, "admin");
  if (change === "settings") {
    for (const livenessRequired of [true, false]) {
      await admin.as.mutation(api.kiosks.update, { kioskId: r.kioskId, livenessRequired });
    }
  } else {
    await r.t.mutation(internal.members.storeKioskPin, {
      memberId: r.memberId, salt: "fake", hash: "fake", iterations: 1,
      verifier: { algorithm: "pbkdf2-sha256-trunc", iterations: 1, salt: "fake", bits: 1, value: 0 },
    });
    await admin.as.mutation(api.members.clearKioskPin, { memberId: r.memberId });
  }
  const before = await ordinary(r.t);
  expect((await r.post("confirm_cache", r.payloads[2])).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ ordinaryUnchanged: false, stop: { reason: "binding" }, acknowledged: false });
  expect(await ordinary(r.t)).toEqual(before);
});

test("an observed registration fault remains sealed after exact restoration", async () => {
  const r = await rig();
  const k = (await r.t.run(ctx => ctx.db.get(r.kioskId)))!;
  await r.t.run(ctx => ctx.db.patch(k._id, { active: false }));
  expect((await r.post("open", r.payloads[0])).status).toBe(403);
  await r.t.run(ctx => ctx.db.patch(k._id, { active: true }));
  expect((await r.post("open", r.payloads[0])).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ snapshotMatchesNow: true, stop: { reason: "binding" }, commits: [] });
});

test("an ordinary purge after snapshot remains pending and blocks private confirmation", async () => {
  const r = await rig();
  await r.through(2);
  const admin = await addMember(r.t, "admin");
  await admin.as.mutation(api.workers.purgeBiometrics, { workerId: r.pins.workerId, reason: "Synthetic purge" });
  const before = await ordinary(r.t);
  expect((await r.post("confirm_cache", r.payloads[2])).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ purgeNow: 54, appliedNow: 7, acknowledged: false, stop: { reason: "binding" } });
  expect((await admin.as.query(api.kiosks.list, {}))[0].purgePending).toBe(true);
  expect(await ordinary(r.t)).toEqual(before);
});

test("operator seal racing a claim prevents subsequent effects and cannot overwrite a prior stop", async () => {
  const r = await rig();
  const [opened] = await Promise.all([r.post("open", r.payloads[0]), r.t.mutation(internal.bench.seal, { grant: r.grant })]);
  expect([200, 403]).toContain(opened.status);
  const state = await r.evidence();
  expect(state).toMatchObject({ commits: opened.status === 200 ? [start] : [], stop: { reason: "operator" } });
  if (opened.status === 200) {
    expect((await r.post("snapshot", { ...health, full: true, ticket: opened.data.nextTicket })).status).toBe(403);
  }
  vi.setSystemTime(start + 1000);
  await r.t.mutation(internal.bench.seal, { grant: r.grant });
  expect(await r.evidence()).toEqual(state);
});

test("signed deadline and server deadline are both exclusive", async () => {
  const r = await rig(298000);
  vi.setSystemTime(start + 299999);
  const path = prefix + "open";
  const body = canonicalJson({ ...r.makeBody(r.payloads[0]), at: start + 300000 });
  expect((await r.t.fetch(path, { method: "POST", headers: await r.device.sign(path, body), body })).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ stop: { reason: "signed-deadline" }, commits: [] });
});

test("reconciliation racing a snapshot seals both possible orderings", async () => {
  const r = await rig();
  await r.through(1);
  const [snapshot, state] = await Promise.all([r.post("snapshot", r.payloads[1]), r.ok("status")]);
  expect([403, 200]).toContain(snapshot.status);
  expect(state.stop.reason).toBe("reconcile");
  expect(state.commits).toHaveLength(snapshot.status === 200 ? 2 : 1);
  expect(state.receipt).toBe(snapshot.status === 200 ? snapshot.data.result.receipt : null);
  expect(await r.evidence()).toEqual(state);
  expect((await r.post("snapshot", r.payloads[1])).status).toBe(403);
  expect(await ordinary(r.t)).toEqual(r.before);
});

test("an ordinary round trip with identical clock, applied sequence and receipt state still invalidates", async () => {
  const r = await seed();
  const post = kioskFetch(r.t, r.token);
  async function sync() {
    const page = await post("/roster", { full: true });
    expect((await post("/roster/ack", { receiptId: page.body.receipt.id })).status).toBe(200);
    return r.t.run(ctx => ctx.db.get(r.kioskId));
  }
  const before = (await sync())!;
  r.enable();
  const grant = (await r.authorize())!;
  expect(grant).toBeTruthy();
  const after = (await sync())!;
  // Before the grant, contact writes only what the dashboard would show (no revision yet); after it, both requests advance it.
  expect(after).toEqual({ ...before, registrationRevision: (before.registrationRevision ?? 0) + 2 });
  const path = prefix + "preflight";
  const body = canonicalJson({ at: start, kioskId: r.kioskId, grant, owner, payload: health });
  expect((await r.t.fetch(path, { method: "POST", headers: await r.device.sign(path, body), body })).status).toBe(403);
  expect(await r.t.query(internal.bench.reconcile, { grant })).toMatchObject({
    stop: { reason: "binding" }, owner: null, appliedBefore: 53, appliedNow: 53, pendingNow: false,
  });
});

test.each(["missing", "bad signature", "body", "route", "future", "stale", "rotation", "wrong key"])(
  "device alone cannot authorize an effect with %s monitor evidence", async fault => {
    const r = await rig();
    const path = prefix + "open";
    const body = canonicalJson(r.makeBody(r.payloads[0]));
    const headers = new Headers(await r.device.sign(path, body));
    const field = "x-bench-monitor";
    if (fault === "missing") headers.delete(field);
    if (fault === "bad signature") headers.set(field, headers.get(field)!.slice(0, -9) + "AAAAAAAA=");
    if (fault === "body") headers.set(field, (await r.device.sign(path, body + " "))[field]);
    if (fault === "route") headers.set(field, (await r.device.sign(prefix + "finish", body))[field]);
    if (fault === "wrong key") headers.set(field, (await (await signer()).sign(path, body, site, start, r.device.device))[field]);
    if (fault === "rotation") vi.stubEnv("FWG_BENCH_MONITOR_SHA256", "d".repeat(64));
    if (fault === "future") headers.set(field, (await r.device.sign(path, body, site, start + 1))[field]);
    if (fault === "stale") vi.setSystemTime(start + 2000);
    expect((await r.t.fetch(path, { method: "POST", body, headers })).status).toBe(403);
    expect(await r.evidence()).toMatchObject({ stop: { reason: "monitor" }, commits: [] });
    r.enable();
    vi.setSystemTime(start);
    const fresh = await restart(r.t);
    expect((await r.post("open", r.payloads[0], owner, fresh)).status).toBe(403);
    expect(await r.evidence(fresh)).toEqual(await r.evidence());
    expect(await ordinary(r.t)).toEqual(r.before);
  });

test.each(["", "device"])("grant requires a separately pinned monitor (%s)", async pin => {
  const r = await seed();
  r.enable();
  vi.stubEnv("FWG_BENCH_MONITOR_SHA256", pin ? r.device.device : "");
  expect(await r.authorize()).toBeNull();
});

test.each(["admission", "sweep", "race"])("host disappears after snapshot, expiry via %s survives restart", async mode => {
  const r = await rig();
  await r.through(2);
  const t = await restart(r.t);
  const sweep = () => t.mutation(internal.bench.expire, {});
  const next = () => r.post("confirm_cache", r.payloads[2], owner, t);
  vi.setSystemTime(start + 11999);
  await sweep();
  expect((await r.evidence(t))!.stop).toBeNull();
  vi.setSystemTime(start + 12000);
  if (mode === "race") expect((await Promise.all([next(), sweep()]))[0].status).toBe(403);
  else if (mode === "admission") expect((await next()).status).toBe(403);
  else await sweep();
  const state = await r.evidence(t);
  expect(state).toMatchObject({ stop: { reason: "monitor-expired", observedAt: start + 12000 },
    leaseUntil: start + 12000, commits: [start, start], acknowledged: false });
  vi.setSystemTime(start);
  expect((await next()).status).toBe(403);
  await sweep();
  expect(await r.evidence(t)).toEqual(state);
});

test("monitor loss is owner-bound and races the actual current effect", async () => {
  const r = await rig();
  const trip = (cache: string, monitor: string) => r.t.mutation(internal.bench.monitorLost,
    { owner: cache, grant: r.grant, monitor });
  await trip(other, r.device.monitor);
  await trip(owner, r.device.device);
  expect((await r.evidence())!.stop).toBeNull();
  const [opened] = await Promise.all([r.post("open", r.payloads[0]), trip(owner, r.device.monitor)]);
  expect([200, 403]).toContain(opened.status);
  expect(await r.evidence()).toMatchObject({ stop: { reason: "monitor-lost" }, commits: opened.status === 200 ? [start] : [] });
  expect((await r.post("open", r.payloads[0])).status).toBe(403);
  expect(await ordinary(r.t)).toEqual(r.before);
});

test("a monitor pin restored during device verification still fences the current effect", async () => {
  const r = await rig();
  const path = prefix + "open";
  const body = canonicalJson(r.makeBody(r.payloads[0]));
  const headers = await r.device.sign(path, body);
  const verify = crypto.subtle.verify.bind(crypto.subtle);
  vi.stubEnv("FWG_BENCH_MONITOR_SHA256", "");
  const spy = vi.spyOn(crypto.subtle, "verify").mockImplementationOnce(async (...args) => {
    vi.stubEnv("FWG_BENCH_MONITOR_SHA256", r.device.monitor);
    return verify(...args);
  });
  try {
    expect((await r.t.fetch(path, { method: "POST", body, headers })).status).toBe(403);
    expect(await r.evidence()).toMatchObject({ commits: [], stop: { reason: "monitor" } });
  } finally { spy.mockRestore(); }
});

for (const [i, op] of steps.entries()) {
  test("device signature and ticket alone cannot authorize " + op, async () => {
    const r = await rig();
    await r.through(i);
    const previous = await r.record();
    const path = prefix + op;
    const body = canonicalJson(r.makeBody(r.payloads[i]));
    const headers = new Headers(await r.device.sign(path, body));
    headers.delete("x-bench-monitor");
    expect((await r.t.fetch(path, { method: "POST", body, headers })).status).toBe(403);
    expect(await r.record()).toEqual({ ...previous, stop: { reason: "monitor", observedAt: start } });
    expect((await r.post(op, r.payloads[i])).status).toBe(403);
    expect(await ordinary(r.t)).toEqual(r.before);
  });
}

test("the offline cron registers the same private expiry mutation tested on restart", async () => {
  const { default: jobs } = await import("./crons");
  const definitions = JSON.parse((jobs as unknown as { export(): string }).export());
  expect(definitions["expire isolated bench"]).toMatchObject({
    name: "bench:expire", schedule: { type: "interval", seconds: 5 },
  });
});
