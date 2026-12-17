// Independent HTTP regression driver adapted from the 0754fed review. Node P1363
// signatures, sorted JSON, a distinct roster and no production ticket/digest helpers.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { C } from "../domain/constants";
import { internal } from "./_generated/api";
import schema from "./schema";
import { addKiosk, addMember, setup, type T } from "./test.helpers";

const origin = "https://some.convex.site";
const epoch = 1812345678000;
const owner = "1234567890abcdef".repeat(2);
const key = "12".repeat(16);
const score = -0.12345678901234566;
const fixture = {
  employee: "SIM-FACE-17", sequence: 53,
  negative: "561ccdc0a2b0602ed810f6a52bc15a25348d59f02b9f59f67f8917824656af22",
  enrolled: "6c008d3ad0725a65f643113164349dd1dc560b39037ed509de7162c0b10ec634",
};
const steps = ["preflight", "open", "snapshot", "confirm_cache", "rejection", "finish"] as const;
type Operation = typeof steps[number] | "status";
const hash = (x: Buffer | string) => createHash("sha256").update(x).digest("hex");
const json = (x: unknown) => JSON.stringify(x, (_k, v) => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
const set = (ms: number) => vi.setSystemTime(epoch + ms);
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); set(0); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

// Compare complete documents, including auth tables and jobs, starting before authorization.
function ordinary(t: T) {
  return t.run(async ctx => {
    const all: Record<string, unknown> = {};
    for (const table of Object.keys(schema.tables) as (keyof typeof schema.tables)[]) {
      if (table !== "benchGrants") all[table] = await ctx.db.query(table).collect();
    }
    all.jobs = await ctx.db.system.query("_scheduled_functions").collect();
    return all;
  });
}

async function start() {
  let t = setup({ transactionLimits: true });
  const { kioskId, token } = await addKiosk(t, "out");
  const { memberId } = await addMember(t, "admin");
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const point = publicKey.export({ type: "spki", format: "der" }).subarray(-65);
  const device = hash(point);
  const witness = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const monitor = witness.publicKey.export({ type: "spki", format: "der" }).subarray(-65);
  const bytes = Buffer.alloc(2048);
  bytes.writeFloatLE(-1, 28);
  const modelVersion = C.face.modelVersion;
  const rows = await t.run(async ctx => {
    await ctx.db.insert("rosterCounter", { key: "roster", value: 53, lastPurgeSequence: null });
    const rows = [];
    for (let i = 2; i <= 53; ++i) {
      const ref = i === 53, active = i !== 4 && i !== 25;
      const info = { name: "Test " + i, employeeId: ref ? fixture.employee : "T-" + i, department: "Lab", active };
      const id = await ctx.db.insert("workers", {
        ...info, rosterSequence: i, joinedAt: 0, deactivatedAt: active ? null : 1,
        biometricsPurgedAt: null, enrollRequestKey: null, legacyId: null, template: ref ? {
          embedding: Array.from({ length: 512 }, (_, j) => j === 7 ? -1 : 0), modelVersion, updatedAt: 0,
          via: "dashboard", consentAt: 0, consentBy: memberId, kioskId: null,
        } : null,
      });
      rows.push({ ...info, id, sequence: i, template: ref ? { modelVersion, embedding: bytes.toString("base64") } : null });
    }
    return rows;
  });
  const before = await ordinary(t);
  const unchanged = async () => expect(await ordinary(t)).toStrictEqual(before);
  const workerId = rows[51].id, manifestSha = hash(json({ fixture, rows, policy: C.recognition }));
  const pins = { origin, device, workerId, manifestSha, kioskId, templateSha: hash(bytes) };
  const env = {
    FWG_BENCH_MONITOR_SHA256: hash(monitor), CONVEX_SITE_URL: origin, FWG_BENCH_STAGING_ORIGIN: origin, FWG_BENCH_DEVICE_SHA256: device,
    FWG_BENCH_KIOSK_ID: kioskId, FWG_BENCH_ENABLED: "synthetic-only-v2",
  };
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  const issue = () => t.mutation(internal.bench.authorize, { pins });
  const grant = await issue();
  if (!grant) throw Error("Synthetic authorization refused");
  const evidence = () => t.query(internal.bench.reconcile, { grant });
  const seal = () => t.mutation(internal.bench.seal, { grant });
  const read = () => t.run(ctx => ctx.db.get(grant));

  // Rebuild from persisted rows only. Preserve deterministic IDs and creation times.
  async function restart() {
    const docs = await t.run(async ctx => {
      const entries = [];
      for (const table of Object.keys(schema.tables) as (keyof typeof schema.tables)[]) {
        for (const doc of await ctx.db.query(table).collect()) entries.push({ table, doc });
      }
      return entries.sort((a, b) => a.doc._creationTime - b.doc._creationTime);
    });
    const now = Date.now();
    set(0);
    t = setup({ transactionLimits: true });
    await t.run(async ctx => {
      for (const { table, doc } of docs) {
        const { _id, _creationTime, ...fields } = doc;
        const id = await ctx.db.insert(table, fields);
        expect(id).toBe(_id);
        expect((await ctx.db.get(id))!._creationTime).toBe(_creationTime);
      }
    });
    vi.setSystemTime(now);
  }

  let ticket: string | undefined, receipt: string | undefined;
  function request(op: Operation, patch = {}, at = Date.now(), cache = owner) {
    const path = "/kiosk/v1/bench/" + op;
    const extra = {
      preflight: {}, open: {}, snapshot: { full: true }, confirm_cache: { receipt, sequence: 53, manifestSha },
      rejection: { key, occurredAt: Date.now(), bestScore: score, candidateWorkerId: workerId, negative: fixture.negative,
        modelVersion, decision: "rejected_unknown", punchKey: null, liveness: "not_checked" },
      finish: { attemptKey: key },
    };
    const payload = op === "status" ? patch :
      { ntp: true, v1: true, ticket: op === "preflight" ? undefined : ticket, ...extra[op], ...patch };
    const body = json({ grant, kioskId, owner: cache, payload, at });
    const signature = sign("sha256", Buffer.from(["fwg-bench-v2", "POST", origin, path, body].join("\n")),
      { key: privateKey, dsaEncoding: "ieee-p1363" });
    const digest = hash(["fwg-bench-v2", "POST", origin, path, body].join("\n"));
    const stamp = Date.now();
    const message = ["fwg-v1-observer-v1", device, digest, stamp, digest].join("\n");
    const proof = sign("sha256", Buffer.from(message), { key: witness.privateKey, dsaEncoding: "ieee-p1363" });
    const header = [monitor.toString("base64"), stamp, digest, proof.toString("base64")].join(".");
    const headers = { "x-bench-monitor": header, "content-type": "application/json", "x-bench-key": point.toString("base64"),
      "x-bench-signature": signature.toString("base64") };
    return (overrides = {}) => t.fetch(path, { method: "POST", body, headers: { ...headers, ...overrides } });
  }
  async function step(op: Operation, patch = {}, at = Date.now()) {
    const res = await request(op, patch, at)();
    expect(res.status, op).toBe(200);
    const data = await res.json();
    if (op === "snapshot") receipt = data.result.receipt;
    if (op !== "status") ticket = op === "preflight" ? data.ticket : data.nextTicket;
    return data;
  }
  async function until(next: Operation) {
    for (const op of steps) {
      if (op === next) break;
      await step(op);
    }
  }
  return { token, env, issue, evidence, seal, read, restart, unchanged, request, step, until };
}

const event = { occurredAt: epoch + 100 };
for (const [server, signed] of [
  [5100, 5101], [5100, 10100], [5101, 5100], [10100, 5100], // stale
  [99, 100], [100, 99], // event after one rejection sample
]) {
  test(`rejection bounds at server +${server}, signed +${signed} survive loss, restart and rollback`, async () => {
    const r = await start();
    await r.until("rejection");
    const prior = await r.read();
    set(server);
    const stale = r.request("rejection", event, epoch + signed);
    await stale(); // discard reply
    const stopped = { ...prior, stop: { reason: "payload", observedAt: epoch + server } };
    expect(await r.read()).toEqual(stopped);
    await r.restart();
    set(100);
    expect((await stale()).status).toBe(403);
    expect((await r.request("rejection", event)()).status).toBe(403);
    expect((await r.request("finish")()).status).toBe(403);
    await r.seal();
    expect(await r.step("status")).toEqual(await r.evidence());
    expect(await r.read()).toEqual(stopped);
    await r.unchanged();
  });
}

for (const [server, signed] of [[5100, 5100], [5099, 5100], [5100, 5099], [100, 5100], [5100, 100]]) {
  test(`inclusive age and skew at +${server}/+${signed}, lost finish and status`, async () => {
    const r = await start();
    await r.until("confirm_cache");
    set(80);
    await r.step("confirm_cache", {}, epoch + 100);
    set(server);
    await r.step("rejection", event, epoch + signed);
    set(5200);
    const finish = r.request("finish", {}, epoch + 5201);
    await finish();
    await r.restart();
    expect((await finish()).status).toBe(403);
    set(5300);
    await r.request("status")();
    await r.seal();
    const e = await r.step("status");
    expect(e).toEqual(await r.evidence());
    expect(e).toMatchObject({ ...event, attemptKey: key, bestScore: score, stop: null, finished: true,
      commits: [epoch, epoch, epoch + 80, epoch + server, epoch + 5200],
      signedCommits: [epoch, epoch, epoch + 100, epoch + signed, epoch + 5201], lastSignedAt: epoch + 5201 });
    expect(json(e)).not.toMatch(/ticket/i);
    await r.unchanged();
  });
}

for (const [server, signed] of [[100, 5101], [5101, 100]]) {
  test(`skew beyond 5000 at +${server}/+${signed} stops before payload`, async () => {
    const r = await start();
    await r.until("rejection");
    set(server);
    expect((await r.request("rejection", event, epoch + signed)()).status).toBe(403);
    expect(await r.evidence()).toMatchObject({ stop: { reason: "skew" }, attemptKey: null });
    await r.unchanged();
  });
}

const gates = ["FWG_BENCH_ENABLED", "FWG_BENCH_STAGING_ORIGIN", "CONVEX_SITE_URL"] as const;
const missing = { error: { code: "NOT_FOUND", message: "Not found." } };
for (const gate of gates) {
  for (const op of [...steps, "status"] as const) {
    test(`${gate} off at ${op} permanently fences the current request`, async () => {
      const r = await start();
      const current = op === "status" ? "finish" : op;
      await r.until(current);
      const prior = await r.read();
      const blocked = r.request(op), retry = r.request(current);
      vi.stubEnv(gate, "off");
      const res = await blocked();
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual(missing);
      const stopped = { ...prior, stop: { reason: "binding", observedAt: epoch } };
      expect(await r.read()).toEqual(stopped);
      await r.restart();
      vi.stubEnv(gate, r.env[gate]);
      expect((await retry()).status).toBe(403);
      set(1);
      expect((await r.request(current)()).status).toBe(403);
      expect(await r.issue()).toBeNull();
      expect(await r.step("status")).toEqual(await r.evidence());
      await r.seal();
      expect(await r.read()).toEqual(stopped);
      await r.unchanged();
    });
  }
}

test("disabled gate rejects foreign, spent, misrouted and malformed requests without sealing", async () => {
  const r = await start();
  await r.until("open");
  const spent = r.request("open");
  await r.step("open");
  const prior = await r.read();
  vi.stubEnv("FWG_BENCH_ENABLED", "");
  for (const fire of [spent, r.request("preflight"), r.request("finish"), r.request("snapshot", { ticket: "wrong" }),
    r.request("snapshot", {}, epoch, "a".repeat(32)), r.request("status", { extra: 1 }),
    () => r.request("snapshot")({ authorization: "Bearer " + r.token }),
    () => r.request("snapshot")({ "x-bench-signature": "bad" })]) {
    const res = await fire();
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(missing);
    expect(await r.read()).toEqual(prior);
  }
  vi.stubEnv("FWG_BENCH_ENABLED", r.env.FWG_BENCH_ENABLED);
  await r.step("snapshot");
  await r.unchanged();
});

test("restoration during signature verification cannot convert a disabled finish into success", async () => {
  const r = await start();
  await r.until("finish");
  const finish = r.request("finish");
  vi.stubEnv("FWG_BENCH_ENABLED", "");
  const verify = crypto.subtle.verify.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "verify").mockImplementationOnce(async (...args) => {
    const valid = await verify(...args);
    vi.stubEnv("FWG_BENCH_ENABLED", r.env.FWG_BENCH_ENABLED);
    return valid;
  });
  await finish(); // lost 404
  expect((await finish()).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ finished: false, stop: { reason: "binding" }, attemptKey: key });
  await r.unchanged();
});

for (const terminal of ["finish", "seal"] as const) {
  test(`disabled status cannot replace ${terminal} evidence`, async () => {
    const r = await start();
    await r.until("finish");
    if (terminal === "finish") await r.step("finish");
    else await r.seal();
    const before = await r.read();
    set(1);
    vi.stubEnv("CONVEX_SITE_URL", "");
    expect((await r.request("status")()).status).toBe(404);
    vi.stubEnv("CONVEX_SITE_URL", origin);
    expect(await r.step("status")).toEqual(await r.evidence());
    expect(await r.read()).toEqual(before);
    await r.unchanged();
  });
}

test("stale and valid rejection contend for one ticket, only valid evidence can win", async () => {
  const r = await start();
  await r.until("rejection");
  set(5100);
  const [stale, valid] = await Promise.all([
    r.request("rejection", event, epoch + 5101)(), r.request("rejection", event)(),
  ]);
  expect(stale.status).toBe(403);
  expect([200, 403]).toContain(valid.status);
  const won = valid.status === 200;
  const e = await r.evidence();
  expect(e).toMatchObject({ stop: won ? null : { reason: "payload" }, attemptKey: won ? key : null,
    signedCommits: won ? [epoch, epoch, epoch, epoch + 5100] : [epoch, epoch, epoch] });
  expect(e!.commits).toHaveLength(won ? 4 : 3);
  await r.unchanged();
});

for (const [server, signed] of [[100, 101], [101, 100]]) {
  test(`event must follow both confirmation samples at +${server}/+${signed}`, async () => {
    const r = await start();
    await r.until("confirm_cache");
    set(server);
    await r.step("confirm_cache", {}, epoch + signed);
    set(200);
    expect((await r.request("rejection", event)()).status).toBe(403);
    expect(await r.evidence()).toMatchObject({ commits: [epoch, epoch, epoch + server],
      signedCommits: [epoch, epoch, epoch + signed], stop: { reason: "payload" }, attemptKey: null });
    await r.unchanged();
  });
}

test("lost rejection and disabled status preserve signed evidence without recovering a ticket", async () => {
  const r = await start();
  await r.until("confirm_cache");
  set(100);
  await r.step("confirm_cache", {}, epoch + 85);
  set(5100);
  const fire = r.request("rejection", event, epoch + 5099);
  await fire();
  await r.restart();
  expect((await fire()).status).toBe(403);
  expect((await r.request("finish")()).status).toBe(403);
  vi.stubEnv("FWG_BENCH_STAGING_ORIGIN", "");
  await r.request("status")();
  await r.restart();
  vi.stubEnv("FWG_BENCH_STAGING_ORIGIN", origin);
  const e = await r.step("status");
  expect(e).toEqual(await r.evidence());
  expect(e).toMatchObject({ ...event, bestScore: score, attemptKey: key, finished: false,
    commits: [epoch, epoch, epoch + 100, epoch + 5100], signedCommits: [epoch, epoch, epoch + 85, epoch + 5099],
    stop: { reason: "binding", observedAt: epoch + 5100 } });
  expect(json(e)).not.toMatch(/ticket/i);
  await r.unchanged();
});

test("gate closing during signature verification still stops inside the mutation", async () => {
  const r = await start();
  await r.until("finish");
  const finish = r.request("finish");
  const verify = crypto.subtle.verify.bind(crypto.subtle);
  vi.spyOn(crypto.subtle, "verify").mockImplementationOnce(async (...args) => {
    const valid = await verify(...args);
    vi.stubEnv("CONVEX_SITE_URL", "");
    return valid;
  });
  expect((await finish()).status).toBe(403);
  vi.stubEnv("CONVEX_SITE_URL", origin);
  expect((await finish()).status).toBe(403);
  expect(await r.evidence()).toMatchObject({ finished: false, stop: { reason: "binding" }, attemptKey: key });
  await r.unchanged();
});

test("disabled finish racing operator seal preserves exactly one first stop", async () => {
  const r = await start();
  await r.until("finish");
  const prior = await r.read();
  const finish = r.request("finish");
  vi.stubEnv("FWG_BENCH_ENABLED", "");
  const [res] = await Promise.all([finish(), r.seal()]);
  expect(res.status).toBe(404);
  const stopped = await r.read();
  expect(["binding", "operator"]).toContain(stopped!.stop?.reason);
  expect(stopped).toEqual({ ...prior, stop: { reason: stopped!.stop!.reason, observedAt: epoch } });
  vi.stubEnv("FWG_BENCH_ENABLED", r.env.FWG_BENCH_ENABLED);
  expect((await finish()).status).toBe(403);
  await r.step("status");
  expect(await r.read()).toEqual(stopped);
  await r.unchanged();
});
