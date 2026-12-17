// Manual-punch PIN proof and per-kiosk PIN lockouts (CONTRACT 6.3/6.4/6.7, R-PUNCH-04, R-PIN-01/02).
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { C } from "../domain/constants";
import { pinVerifierValue } from "../domain/digest";
import { factoryDateOf } from "../domain/time";
import { embeddingToBase64 } from "../face/web/math";
import { api } from "./_generated/api";
import {
  addKiosk, addMember, addWorker, kioskFetch, manualRow, punchRow, setPin, setup, TEST_PIN, TEST_SEALING_PUBLIC, unit, useSealingKey, type T,
} from "./test.helpers";
import pinFixture from "../spec/fixtures/pin.json";

const HEALTH = {
  cameraOk: true, modelOk: true, livenessAvailable: false, rosterSize: 1, queuedPunches: 0, queuedAttempts: 0, quarantinedPunches: 0,
  lastScanAt: null, degraded: [], softwareVersion: "2.0.0", modelVersion: C.face.modelVersion,
};
const OTHER_PIN = "731940";

beforeEach(() => useSealingKey());
afterEach(() => useSealingKey(false));

async function world(t: T) {
  const k = await addKiosk(t);
  const post = kioskFetch(t, k.token);
  const workerId = await addWorker(t);
  const admin = await addMember(t, "admin");
  const sup = await addMember(t, "supervisor", { name: "Dana Lee" });
  await setPin(sup);
  const upload = async (...rows: unknown[]) => (await post("/punches", { punches: rows })).body.results as { status: string; code?: string }[];
  const outcome = async (...rows: unknown[]) => (await upload(...rows)).map((r) => r.code ?? r.status);
  return { ...k, post, workerId, admin, sup, upload, outcome };
}

const manualPunches = (t: T) => t.run(async (ctx) => (await ctx.db.query("punches").collect()).filter((p) => p.source === "manual"));
const failures = (t: T) => t.run((ctx) => ctx.db.query("kioskPinFailures").collect());

describe("who may record a manual punch (R-PUNCH-04)", () => {
  test("the right PIN of an active supervisor is created and names them; a wrong PIN is rejected", async () => {
    const t = setup();
    const w = await world(t);
    const now = Date.now();
    expect(await w.outcome(
      await manualRow(w.kioskId, w.workerId, "in", now - 60_000, w.sup.memberId),
      await manualRow(w.kioskId, w.workerId, "out", now - 30_000, w.sup.memberId, OTHER_PIN),
    )).toEqual(["created", "PIN_INVALID"]);
    expect(await manualPunches(t)).toEqual([expect.objectContaining({ supervisorId: w.sup.memberId, type: "in", score: null })]);
  });

  test("a viewer cannot vouch for a punch even with a valid PIN; an unknown member is unknown", async () => {
    const t = setup();
    const w = await world(t);
    const viewer = await addMember(t, "viewer");
    // a viewer cannot set a PIN, so give one directly: the role alone must refuse the punch
    const pin = (await t.run((ctx) => ctx.db.get(w.sup.memberId)))!.kioskPin;
    await t.run((ctx) => ctx.db.patch(viewer.memberId, { kioskPin: pin }));
    expect(await w.outcome(
      await manualRow(w.kioskId, w.workerId, "in", Date.now() - 60_000, viewer.memberId),
      await manualRow(w.kioskId, w.workerId, "in", Date.now() - 50_000, "jd7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    )).toEqual(["SUPERVISOR_NOT_ALLOWED", "UNKNOWN_SUPERVISOR"]);
    expect(await manualPunches(t)).toEqual([]);
  });

  test("deactivated before the punch is rejected; deactivated after it (offline upload) is kept", async () => {
    const t = setup();
    const w = await world(t);
    const before = await manualRow(w.kioskId, w.workerId, "in", Date.now() - 60_000, w.sup.memberId);
    await w.admin.as.mutation(api.members.update, { memberId: w.sup.memberId, active: false });
    const endedAt = (await t.run((ctx) => ctx.db.get(w.sup.memberId)))!.kioskRightsEndedAt!;
    expect(endedAt).toBeGreaterThan(before.occurredAt);
    const after = await manualRow(w.kioskId, w.workerId, "out", endedAt + 1, w.sup.memberId);
    expect(await w.outcome(before, after)).toEqual(["created", "SUPERVISOR_NOT_ALLOWED"]);
    // made a viewer counts the same way; reactivating as a supervisor starts a new period and keeps the old one
    await w.admin.as.mutation(api.members.update, { memberId: w.sup.memberId, active: true, role: "viewer" });
    expect((await t.run((ctx) => ctx.db.get(w.sup.memberId)))!.kioskRightsEndedAt).toBe(endedAt);
    await w.admin.as.mutation(api.members.update, { memberId: w.sup.memberId, role: "supervisor" });
    expect(await t.run((ctx) => ctx.db.get(w.sup.memberId))).toMatchObject({ kioskRightsEndedAt: endedAt, kioskRightsSince: expect.any(Number) });
    expect(await w.outcome(await manualRow(w.kioskId, w.workerId, "out", Date.now(), w.sup.memberId))).toEqual(["created"]);
  });

  test("a legacy deactivation without a recorded time fails closed", async () => {
    const t = setup();
    const w = await world(t);
    await t.run((ctx) => ctx.db.patch(w.sup.memberId, { active: false }));
    expect(await w.outcome(await manualRow(w.kioskId, w.workerId, "in", Date.now() - 60_000, w.sup.memberId))).toEqual(["SUPERVISOR_NOT_ALLOWED"]);
  });

  test("no seal, a seal moved to another row or kiosk, or a seal for another key is refused", async () => {
    const t = setup();
    const w = await world(t);
    const now = Date.now();
    const plain = punchRow(w.workerId, "in", now - 90_000, { source: "manual", score: null, margin: null, modelVersion: null, supervisorId: w.sup.memberId });
    const donor = await manualRow(w.kioskId, w.workerId, "in", now - 80_000, w.sup.memberId);
    const moved = { ...punchRow(w.workerId, "out", now - 70_000, { source: "manual", score: null, margin: null, modelVersion: null, supervisorId: w.sup.memberId }), pinSeal: donor.pinSeal };
    const other = await addKiosk(t);
    const otherKiosk = await manualRow(other.kioskId, w.workerId, "in", now - 60_000, w.sup.memberId);
    const wrongKey = { ...(await manualRow(w.kioskId, w.workerId, "in", now - 50_000, w.sup.memberId)) };
    wrongKey.pinSeal = { ...wrongKey.pinSeal, keyId: "0".repeat(64) };
    expect(await w.outcome(plain, moved, otherKiosk, wrongKey, donor)).toEqual(["PIN_REQUIRED", "PIN_SEAL_INVALID", "PIN_SEAL_INVALID", "PIN_SEAL_INVALID", "created"]);
    // a resend of an uploaded row is a duplicate, whatever happens to its seal
    expect(await w.outcome({ ...donor, pinSeal: moved.pinSeal })).toEqual(["duplicate"]);
  });

  test("a PIN changed between an offline punch and its upload: the old PIN proves only punches made before the change", async () => {
    const t = setup();
    const w = await world(t);
    const beforeChange = await manualRow(w.kioskId, w.workerId, "in", Date.now() - 60_000, w.sup.memberId);
    await setPin(w.sup, OTHER_PIN);
    const m = (await t.run((ctx) => ctx.db.get(w.sup.memberId)))!;
    expect(m.kioskPinPrevious).toMatchObject({ replacedAt: m.kioskPin!.setAt });
    const afterChangeOldPin = await manualRow(w.kioskId, w.workerId, "out", m.kioskPin!.setAt + 1, w.sup.memberId);
    const afterChangeNewPin = await manualRow(w.kioskId, w.workerId, "out", m.kioskPin!.setAt + 2, w.sup.memberId, OTHER_PIN);
    expect(await w.outcome(beforeChange, afterChangeOldPin, afterChangeNewPin)).toEqual(["created", "PIN_INVALID", "created"]);
    // past the grace period the old PIN proves nothing; removing the PIN revokes both
    await t.run((ctx) => ctx.db.patch(w.sup.memberId, { kioskPinPrevious: { ...m.kioskPinPrevious!, replacedAt: Date.now() - C.pin.previousPinGraceDays * 86_400_000 - 1 } }));
    expect(await w.outcome(await manualRow(w.kioskId, w.workerId, "in", Date.now() - 40 * 86_400_000, w.sup.memberId))).toEqual(["PIN_INVALID"]);
    await w.sup.as.mutation(api.members.clearKioskPin, { memberId: w.sup.memberId });
    expect((await t.run((ctx) => ctx.db.get(w.sup.memberId)))!.kioskPinPrevious).toBeNull();
    expect(await w.outcome(await manualRow(w.kioskId, w.workerId, "in", Date.now() - 1000, w.sup.memberId, OTHER_PIN))).toEqual(["PIN_INVALID"]);
  });

  test("without the sealing key the server rejects manual punches and the kiosk is told there is no key", async () => {
    const t = setup();
    const w = await world(t);
    const row = await manualRow(w.kioskId, w.workerId, "in", Date.now() - 60_000, w.sup.memberId);
    expect((await w.post("/supervisors", {})).body.sealingKey).toMatchObject({ alg: "RSA-OAEP-256", keyId: TEST_SEALING_PUBLIC.keyId });
    expect(await w.admin.as.query(api.pinSealing.status, {})).toEqual({ configured: true, problem: null });
    const digestWithKey = (await w.post("/supervisors", {})).body.digest;
    useSealingKey(false);
    expect(await w.outcome(row)).toEqual(["PIN_CHECK_UNAVAILABLE"]);
    const res = await w.post("/supervisors", {});
    expect(res.body.sealingKey).toBeNull();
    expect(res.body.digest).not.toBe(digestWithKey); // kiosks refetch and stop offering manual punches
    expect(await w.admin.as.query(api.pinSealing.status, {})).toEqual({ configured: false, problem: "missing" });
    process.env[C.pin.sealing.envVar] = "{\"kty\":\"RSA\"}";
    expect(await w.admin.as.query(api.pinSealing.status, {})).toEqual({ configured: false, problem: "invalid" });
    expect(await manualPunches(t)).toEqual([]);
  });
});

describe("server PIN lockout per (kiosk, supervisor) (R-PIN-02)", () => {
  test("5 wrong PINs lock this supervisor at this kiosk only; the lock doubles; the right PIN clears it", async () => {
    const t = setup();
    const w = await world(t);
    const now = Date.now();
    const wrong = await Promise.all(["100001", "100002", "100003", "100004"].map((p, i) => manualRow(w.kioskId, w.workerId, "in", now - 90_000 + i, w.sup.memberId, p)));
    expect(await w.outcome(...wrong)).toEqual(Array(4).fill("PIN_INVALID"));
    expect(await w.outcome(await manualRow(w.kioskId, w.workerId, "in", now - 80_000, w.sup.memberId, "100005"))).toEqual(["PIN_INVALID"]);
    // locked: even the right PIN is not checked here...
    expect(await w.outcome(await manualRow(w.kioskId, w.workerId, "in", now - 70_000, w.sup.memberId))).toEqual(["PIN_LOCKED"]);
    const [row] = await failures(t);
    expect(row).toMatchObject({ kioskId: w.kioskId, memberId: w.sup.memberId, lockouts: 1 });
    expect(row.lockedUntil! - Date.now()).toBeGreaterThan(C.pin.lockoutSeconds * 1000 - 5000);
    // ...but a stolen kiosk cannot lock the supervisor out elsewhere: manual punches and enrollment work at another kiosk
    const other = await addKiosk(t);
    const elsewhere = kioskFetch(t, other.token);
    const r = await elsewhere("/punches", { punches: [await manualRow(other.kioskId, w.workerId, "out", now - 60_000, w.sup.memberId)] });
    expect(r.body.results[0].status).toBe("created");
    // after it expires, 5 more wrong PINs lock for twice as long
    await t.run((ctx) => ctx.db.patch(row._id, { lockedUntil: Date.now() - 1 }));
    const more = await Promise.all(["200001", "200002", "200003", "200004", "200005", "200006"].map((p, i) => manualRow(w.kioskId, w.workerId, "in", now - 50_000 + i, w.sup.memberId, p)));
    expect(await w.outcome(...more)).toEqual([...Array(5).fill("PIN_INVALID"), "PIN_LOCKED"]);
    const [again] = await failures(t);
    expect(again.lockouts).toBe(2);
    expect(again.lockedUntil! - Date.now()).toBeGreaterThan(2 * C.pin.lockoutSeconds * 1000 - 5000);
    await t.run((ctx) => ctx.db.patch(again._id, { lockedUntil: Date.now() - 1 }));
    expect(await w.outcome(await manualRow(w.kioskId, w.workerId, "out", now - 40_000, w.sup.memberId))).toEqual(["created"]);
    expect(await failures(t)).toEqual([]);
  });

  test("one batch checks at most 5 distinct guesses; repeats of one PIN count once; an old PIN never resets the count", async () => {
    const t = setup();
    const w = await world(t);
    const now = Date.now();
    // a legitimate offline backlog: 20 punches with the same (right) PIN cost one check
    const backlog = await Promise.all(Array.from({ length: 20 }, (_, i) => manualRow(w.kioskId, w.workerId, i % 2 ? "out" : "in", now - 3_600_000 + i * 60_000, w.sup.memberId)));
    expect(new Set(await w.outcome(...backlog))).toEqual(new Set(["created"]));
    // a guessing batch: 30 distinct PINs, only 5 are ever checked (and only 25 seals opened)
    const guesses = await Promise.all(Array.from({ length: 30 }, (_, i) => manualRow(w.kioskId, w.workerId, "in", now - 1_000_000 + i, w.sup.memberId, String(300000 + i)))) ;
    const out = await w.outcome(...guesses);
    expect(out.filter((c) => c === "PIN_INVALID")).toHaveLength(5);
    expect(out.filter((c) => c === "PIN_LOCKED")).toHaveLength(C.pin.sealing.maxOpensPerRequest - 5);
    expect(out.filter((c) => c === "PIN_CHECK_DEFERRED")).toHaveLength(30 - C.pin.sealing.maxOpensPerRequest);
    // a correct *previous* PIN proves an old punch but does not clear the lockout
    const [row] = await failures(t);
    await t.run((ctx) => ctx.db.patch(row._id, { lockedUntil: Date.now() - 1 }));
    await setPin(w.sup, OTHER_PIN); // clears lockouts: a new PIN starts clean
    expect(await failures(t)).toEqual([]);
    const wrong = await Promise.all(["400001", "400002"].map((p, i) => manualRow(w.kioskId, w.workerId, "in", now - 500_000 + i, w.sup.memberId, p)));
    const oldPinOldPunch = await manualRow(w.kioskId, w.workerId, "in", now - 400_000, w.sup.memberId, TEST_PIN);
    expect(await w.outcome(...wrong, oldPinOldPunch)).toEqual(["PIN_INVALID", "PIN_INVALID", "created"]);
    // the old PIN's own reserved check is given back; the two wrong guesses still count
    expect((await failures(t))[0]).toMatchObject({ count: 2, lockedUntil: null });
  });
});

test("enrollment: the right PIN with rejected scans, or a malformed body, never builds toward a lockout (R-PIN-02)", async () => {
  const t = setup();
  const w = await world(t);
  // The revision-bound route (the legacy /enroll route refuses with 409): this kiosk and the worker's current version.
  const sequence = (await t.run((ctx) => ctx.db.get(w.workerId)))!.rosterSequence;
  const enroll = (pin: string, embeddings: unknown) => w.post("/enroll/revision", {
    kioskId: w.kioskId, requestKey: `req-${Math.random()}`, supervisorId: w.sup.memberId, supervisorPin: pin,
    worker: { id: w.workerId, sequence }, embeddings, modelVersion: C.face.modelVersion, consentAgeMs: 1000,
  });
  const scattered = [unit(1), unit(2), unit(3)].map(embeddingToBase64);
  const statuses = [];
  for (let i = 0; i < C.pin.maxFailedAttempts + 2; i++) statuses.push((await enroll(TEST_PIN, scattered)).status);
  for (let i = 0; i < C.pin.maxFailedAttempts + 2; i++) statuses.push((await enroll("000000", ["AAAA"])).status);
  expect(new Set(statuses)).toEqual(new Set([422, 400]));
  expect(await failures(t)).toEqual([]);
  expect((await enroll(TEST_PIN, [unit(7), unit(7, 0.1), unit(7, 0.05)].map(embeddingToBase64))).status).toBe(200);
});

describe("kiosk supervisor data (CONTRACT 6.3, 6.7)", () => {
  test("kiosks get a verifier that matches the PIN, never the hash; a PIN from before verifiers must be set again", async () => {
    const t = setup();
    const w = await world(t);
    const res = await w.post("/supervisors", {});
    expect(JSON.stringify(res.body)).not.toContain((await t.run((ctx) => ctx.db.get(w.sup.memberId)))!.kioskPin!.hash);
    const [s] = res.body.supervisors;
    expect(s.pin.verifier).toBe(await pinVerifierValue(TEST_PIN, Uint8Array.from(Buffer.from(s.pin.salt, "base64")), s.pin.iterations, s.pin.bits));
    // a legacy PIN (no verifier): left out for kiosks, still flagged in the dashboard
    await t.run(async (ctx) => {
      const m = (await ctx.db.get(w.sup.memberId))!;
      const legacy = { ...m.kioskPin! };
      delete legacy.verifier;
      await ctx.db.patch(m._id, { kioskPin: legacy });
    });
    expect((await w.post("/supervisors", {})).body.supervisors).toEqual([]);
    expect(await w.sup.as.query(api.members.me, {})).toMatchObject({ hasKioskPin: true, kioskPinMustBeReset: true });
    expect((await w.admin.as.query(api.members.list, {})).find((m) => m.memberId === w.sup.memberId)).toMatchObject({ kioskPinMustBeReset: true });
    await setPin(w.sup);
    expect(await w.sup.as.query(api.members.me, {})).toMatchObject({ kioskPinMustBeReset: false });
  });

  test("heartbeat stores refused-punch reasons for the Kiosks page and Today; malformed groups are refused", async () => {
    const t = setup();
    const w = await world(t);
    const rejectedPunches = [{ code: "PIN_INVALID", source: "manual", count: 3, lastAt: Date.now() - 1000 }];
    expect((await w.post("/heartbeat", { ntpSynced: true, health: { ...HEALTH, quarantinedPunches: 3, rejectedPunches } })).status).toBe(200);
    const [row] = await w.admin.as.query(api.kiosks.list, {});
    expect(row.health).toMatchObject({ quarantinedPunches: 3, rejectedPunches });
    const today = await w.admin.as.query(api.today.get, { date: factoryDateOf(Date.now(), C.factory.defaultTimezone) });
    expect(today.kiosks[0].rejectedPunches).toEqual(rejectedPunches);
    expect((await w.post("/heartbeat", { ntpSynced: true, health: { ...HEALTH, rejectedPunches: [{ code: "X", source: "other", count: 1, lastAt: null }] } })).status).toBe(400);
    expect((await w.post("/heartbeat", { ntpSynced: true, health: HEALTH })).status).toBe(200); // older kiosks omit it
  });

  test("a change in refused-punch reasons reaches the stored kiosk at once, inside the contact-write interval (R-KIOSK-04/05)", async () => {
    const t = setup();
    const w = await world(t);
    const row = () => t.run((ctx) => ctx.db.get(w.kioskId as never)) as Promise<{ health: { rejectedPunches?: unknown } | null }>;
    expect((await w.post("/heartbeat", { ntpSynced: true, health: HEALTH })).status).toBe(200);
    const one = [{ code: "PIN_INVALID", source: "manual", count: 1, lastAt: Date.now() - 1000 }];
    await w.post("/heartbeat", { ntpSynced: true, health: { ...HEALTH, quarantinedPunches: 1, rejectedPunches: one } });
    expect((await row()).health?.rejectedPunches).toEqual(one);
    const two = [{ ...one[0], count: 2, lastAt: Date.now() }];
    await w.post("/heartbeat", { ntpSynced: true, health: { ...HEALTH, quarantinedPunches: 2, rejectedPunches: two } });
    expect((await row()).health?.rejectedPunches).toEqual(two);
  });
});

// ------------------------------------------------------------------ security review fixes (PR #399)

const DAY = 86_400_000;
const results = async (w: Awaited<ReturnType<typeof world>>, ...rows: unknown[]) =>
  (await w.post("/punches", { punches: rows })).body.results as { status: string; code?: string; retryAfterMs?: number }[];
const backlog = (w: Awaited<ReturnType<typeof world>>, n: number, at: number, pin = TEST_PIN) =>
  Promise.all(Array.from({ length: n }, (_, i) => manualRow(w.kioskId, w.workerId, i % 2 ? "out" : "in", at + i * 60_000, w.sup.memberId, pin)));

describe("RSA work happens only for an authenticated kiosk, and is bounded (review P1-1)", () => {
  afterEach(() => vi.restoreAllMocks());

  test("an unknown or revoked credential gets 401 without a single seal opened", async () => {
    const t = setup();
    const w = await world(t);
    expect(await w.outcome(await manualRow(w.kioskId, w.workerId, "in", Date.now() - 1000, w.sup.memberId))).toEqual(["created"]); // warms the key
    const rows = await backlog(w, C.kioskProtocol.maxBatch, Date.now() - 10 * 3_600_000);
    const decrypt = vi.spyOn(crypto.subtle, "decrypt");
    const importKey = vi.spyOn(crypto.subtle, "importKey");
    const stranger = kioskFetch(t, `${C.kioskProtocol.credentialPrefix}${"B".repeat(43)}`);
    expect((await stranger("/punches", { punches: rows })).status).toBe(401);
    await t.run((ctx) => ctx.db.patch(w.kioskId as never, { active: false }));
    expect((await w.post("/punches", { punches: rows })).status).toBe(401);
    expect(decrypt).not.toHaveBeenCalled();
    expect(importKey).not.toHaveBeenCalled();
  });

  test("at most pin.sealing.maxOpensPerRequest seals are opened per upload, with one key import; the rest wait", async () => {
    const t = setup();
    const w = await world(t);
    const max = C.pin.sealing.maxOpensPerRequest;
    const rows = await backlog(w, max + 5, Date.now() - 10 * 3_600_000);
    const decrypt = vi.spyOn(crypto.subtle, "decrypt");
    const importKey = vi.spyOn(crypto.subtle, "importKey");
    const first = await results(w, ...rows);
    expect(first.slice(0, max).map((r) => r.status)).toEqual(Array(max).fill("created"));
    expect(first.slice(max)).toEqual(Array(5).fill(expect.objectContaining({ status: "retry", code: "PIN_CHECK_DEFERRED" })));
    expect(decrypt.mock.calls.length).toBeLessThanOrEqual(max + 1); // + one key round trip the first time
    expect(importKey.mock.calls.length).toBeLessThanOrEqual(2); // private key once (+ the round trip's public key)
    decrypt.mockClear();
    // a resend: the uploaded rows are duplicates and are not opened again; the deferred ones go through now
    const second = await results(w, ...rows);
    expect(second.map((r) => r.status)).toEqual([...Array(max).fill("duplicate"), ...Array(5).fill("created")]);
    expect(decrypt).toHaveBeenCalledTimes(5);
  });
});

describe("PIN check reservations are always settled (review P1-2)", () => {
  test("rows refused for another reason (unknown worker, invalid row, not allowed) never reserve a check", async () => {
    const t = setup();
    const w = await world(t);
    const viewer = await addMember(t, "viewer");
    for (let i = 0; i < C.pin.maxFailedAttempts + 1; i++) {
      const at = Date.now() - 60_000 - i;
      const unknownWorker = await manualRow(w.kioskId, "jd7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "in", at, w.sup.memberId);
      const invalid = await manualRow(w.kioskId, w.workerId, "in", at - 100, w.sup.memberId, TEST_PIN, { liveness: "bogus" });
      const notAllowed = await manualRow(w.kioskId, w.workerId, "in", at - 200, viewer.memberId);
      expect(await w.outcome(unknownWorker, invalid, notAllowed)).toEqual(["UNKNOWN_WORKER", "INVALID_ROW", "SUPERVISOR_NOT_ALLOWED"]);
    }
    expect(await failures(t)).toEqual([]);
    expect(await w.outcome(await manualRow(w.kioskId, w.workerId, "in", Date.now() - 1000, w.sup.memberId))).toEqual(["created"]);
  });

  test("a backlog proven by the previous PIN, uploaded over many requests, never locks the supervisor out", async () => {
    const t = setup();
    const w = await world(t);
    const rows = await backlog(w, C.pin.maxFailedAttempts + 2, Date.now() - 5 * 3_600_000);
    await setPin(w.sup, OTHER_PIN);
    for (const r of rows) expect(await w.outcome(r)).toEqual(["created"]);
    expect(await failures(t)).toEqual([]);
  });

  test("the previous PIN never ends a lockout, but takes back one that its own check started", async () => {
    const t = setup();
    const w = await world(t);
    const now = Date.now();
    const old = await backlog(w, 3, now - 5 * 3_600_000);
    await setPin(w.sup, OTHER_PIN);
    const wrong = (n: number, base: number) => Promise.all(Array.from({ length: n }, (_, i) => manualRow(w.kioskId, w.workerId, "in", now - 60_000 + base + i, w.sup.memberId, String(500000 + base + i))));
    // 4 wrong guesses and the right old PIN in one upload: the 5th reserved check was right, so no lockout
    expect(await w.outcome(...(await wrong(4, 0)), old[0])).toEqual([...Array(4).fill("PIN_INVALID"), "created"]);
    expect((await failures(t))[0]).toMatchObject({ count: 4, lockedUntil: null, lockouts: 0 });
    // one more wrong guess locks; the old PIN is then not even checked and does not end the lockout
    expect(await w.outcome(...(await wrong(1, 10)))).toEqual(["PIN_INVALID"]);
    const [locked] = await failures(t);
    expect(locked.lockedUntil).toBeGreaterThan(Date.now());
    const [r] = await results(w, old[1]);
    expect(r).toMatchObject({ status: "retry", code: "PIN_LOCKED" });
    expect(r.retryAfterMs).toBeGreaterThan(C.pin.lockoutSeconds * 1000 - 5000);
    expect(await failures(t)).toEqual([locked]);
  });
});

describe("the sealing key is checked whole and never breaks the kiosk API (review P2-3)", () => {
  const jwk = pinFixture.sealing.privateJwk;
  const flip = (s: string, i: number) => s.slice(0, i) + (s[i] === "A" ? "B" : "A") + s.slice(i + 1);

  test("a truncated modulus fails closed: heartbeat and /supervisors still answer, status says invalid", async () => {
    const t = setup();
    const w = await world(t);
    process.env[C.pin.sealing.envVar] = JSON.stringify({ ...jwk, n: jwk.n.slice(0, jwk.n.length - (jwk.n.length % 4) - 3) });
    expect((await w.post("/heartbeat", { ntpSynced: true, health: HEALTH })).status).toBe(200);
    const sups = await w.post("/supervisors", {});
    expect(sups.status).toBe(200);
    expect(sups.body.sealingKey).toBeNull();
    expect(await w.admin.as.query(api.pinSealing.status, {})).toEqual({ configured: false, problem: "invalid" });
  });

  test("a corrupted private component is invalid, so kiosks are not offered a key that cannot open seals", async () => {
    const t = setup();
    const w = await world(t);
    const row = await manualRow(w.kioskId, w.workerId, "in", Date.now() - 60_000, w.sup.memberId);
    for (const f of ["d", "p", "q", "dp", "dq", "qi"] as const) {
      process.env[C.pin.sealing.envVar] = JSON.stringify({ ...jwk, [f]: flip(jwk[f], 40) });
      expect(await w.admin.as.query(api.pinSealing.status, {})).toEqual({ configured: false, problem: "invalid" });
      expect((await w.post("/supervisors", {})).body.sealingKey).toBeNull();
    }
    const [r] = await results(w, row);
    expect(r).toMatchObject({ status: "retry", code: "PIN_CHECK_UNAVAILABLE" });
    expect(await failures(t)).toEqual([]);
    useSealingKey();
    expect(await w.outcome(row)).toEqual(["created"]); // the same row goes through once the key is fixed
  });
});

describe("kiosk rights periods bound manual punches (review P2-4)", () => {
  test("a deactivated supervisor's earlier punches count only for pin.previousPinGraceDays after the change", async () => {
    const t = setup();
    const w = await world(t);
    await w.admin.as.mutation(api.members.update, { memberId: w.sup.memberId, active: false });
    const endedAt = Date.now() - C.pin.previousPinGraceDays * DAY - 60_000;
    await t.run((ctx) => ctx.db.patch(w.sup.memberId, { kioskRightsEndedAt: endedAt }));
    const tooLate = await manualRow(w.kioskId, w.workerId, "in", endedAt - 60_000, w.sup.memberId);
    expect(await w.outcome(tooLate)).toEqual(["SUPERVISOR_NOT_ALLOWED"]);
    await t.run((ctx) => ctx.db.patch(w.sup.memberId, { kioskRightsEndedAt: Date.now() - DAY }));
    const inTime = await manualRow(w.kioskId, w.workerId, "in", Date.now() - DAY - 60_000, w.sup.memberId);
    expect(await w.outcome(inTime)).toEqual(["created"]);
    expect(await failures(t)).toEqual([]);
  });

  test("after reactivation, punches dated while the member had no rights are refused", async () => {
    const t = setup();
    const w = await world(t);
    await w.admin.as.mutation(api.members.update, { memberId: w.sup.memberId, active: false });
    expect(await t.run((ctx) => ctx.db.get(w.sup.memberId))).toMatchObject({ kioskRightsSince: null, kioskRightsEndedFrom: null, kioskRightsEndedAt: expect.any(Number) });
    await w.admin.as.mutation(api.members.update, { memberId: w.sup.memberId, active: true });
    const now = Date.now();
    // the inactive period: 2 h ago until 1 h ago
    await t.run((ctx) => ctx.db.patch(w.sup.memberId, { kioskRightsEndedAt: now - 2 * 3_600_000, kioskRightsSince: now - 3_600_000 }));
    const row = (h: number) => manualRow(w.kioskId, w.workerId, "in", now - h * 3_600_000, w.sup.memberId);
    expect(await w.outcome(await row(3), await row(1.5), await row(0.5))).toEqual(["created", "SUPERVISOR_NOT_ALLOWED", "created"]);
    // deactivated again: only the period that just ended counts, not the older one
    await w.admin.as.mutation(api.members.update, { memberId: w.sup.memberId, active: false });
    expect(await t.run((ctx) => ctx.db.get(w.sup.memberId))).toMatchObject({ kioskRightsEndedFrom: now - 3_600_000, kioskRightsSince: null });
    expect(await w.outcome(await row(4), await row(0.25))).toEqual(["SUPERVISOR_NOT_ALLOWED", "created"]);
  });
});

describe("transient PIN failures are retried, not refused (review P2-5)", () => {
  test("no sealing key: status retry PIN_CHECK_UNAVAILABLE; a wrong PIN stays a permanent rejection", async () => {
    const t = setup();
    const w = await world(t);
    const right = await manualRow(w.kioskId, w.workerId, "in", Date.now() - 60_000, w.sup.memberId);
    const wrong = await manualRow(w.kioskId, w.workerId, "out", Date.now() - 50_000, w.sup.memberId, OTHER_PIN);
    useSealingKey(false);
    expect(await results(w, right)).toEqual([expect.objectContaining({ status: "retry", code: "PIN_CHECK_UNAVAILABLE" })]);
    useSealingKey();
    expect(await results(w, right, wrong)).toEqual([
      expect.objectContaining({ status: "created" }), expect.objectContaining({ status: "rejected", code: "PIN_INVALID" }),
    ]);
  });
});

describe("the seal covers clockSynced, and manual rows carry no recognition evidence (review P3-6)", () => {
  test("flipping clockSynced breaks the seal; liveness and modelVersion are not taken from a manual row", async () => {
    const t = setup();
    const w = await world(t);
    const unsynced = await manualRow(w.kioskId, w.workerId, "in", Date.now() - 60_000, w.sup.memberId, TEST_PIN, { clockSynced: false });
    expect(await w.outcome({ ...unsynced, clockSynced: true })).toEqual(["PIN_SEAL_INVALID"]);
    const dressed = await manualRow(w.kioskId, w.workerId, "out", Date.now() - 50_000, w.sup.memberId, TEST_PIN, { liveness: "passed", modelVersion: "x" });
    expect(await w.outcome(dressed)).toEqual(["created"]);
    expect(await manualPunches(t)).toEqual([expect.objectContaining({ liveness: "not_checked", modelVersion: null })]);
  });
});
