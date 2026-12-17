// Manual-punch PIN proof and per-kiosk PIN lockouts (CONTRACT 6.3/6.4/6.7, R-PUNCH-04, R-PIN-01/02).
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { C } from "../domain/constants";
import { pinVerifierValue } from "../domain/digest";
import { factoryDateOf } from "../domain/time";
import { embeddingToBase64 } from "../face/web/math";
import { api } from "./_generated/api";
import {
  addKiosk, addMember, addWorker, kioskFetch, manualRow, punchRow, setPin, setup, TEST_PIN, TEST_SEALING_PUBLIC, unit, useSealingKey, type T,
} from "./test.helpers";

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
    // made a viewer counts the same way; reactivating as a supervisor restores the rights
    await w.admin.as.mutation(api.members.update, { memberId: w.sup.memberId, active: true, role: "viewer" });
    expect((await t.run((ctx) => ctx.db.get(w.sup.memberId)))!.kioskRightsEndedAt).toBe(endedAt);
    await w.admin.as.mutation(api.members.update, { memberId: w.sup.memberId, role: "supervisor" });
    expect((await t.run((ctx) => ctx.db.get(w.sup.memberId)))!.kioskRightsEndedAt).toBeNull();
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
    // a guessing batch: 30 distinct PINs, only 5 are ever checked
    const guesses = await Promise.all(Array.from({ length: 30 }, (_, i) => manualRow(w.kioskId, w.workerId, "in", now - 1_000_000 + i, w.sup.memberId, String(300000 + i)))) ;
    const out = await w.outcome(...guesses);
    expect(out.filter((c) => c === "PIN_INVALID")).toHaveLength(5);
    expect(out.filter((c) => c === "PIN_LOCKED")).toHaveLength(25);
    // a correct *previous* PIN proves an old punch but does not clear the lockout
    const [row] = await failures(t);
    await t.run((ctx) => ctx.db.patch(row._id, { lockedUntil: Date.now() - 1 }));
    await setPin(w.sup, OTHER_PIN); // clears lockouts: a new PIN starts clean
    expect(await failures(t)).toEqual([]);
    const wrong = await Promise.all(["400001", "400002"].map((p, i) => manualRow(w.kioskId, w.workerId, "in", now - 500_000 + i, w.sup.memberId, p)));
    const oldPinOldPunch = await manualRow(w.kioskId, w.workerId, "in", now - 400_000, w.sup.memberId, TEST_PIN);
    expect(await w.outcome(...wrong, oldPinOldPunch)).toEqual(["PIN_INVALID", "PIN_INVALID", "created"]);
    expect((await failures(t))[0]).toMatchObject({ count: 3 });
  });
});

test("enrollment: the right PIN with rejected scans, or a malformed body, never builds toward a lockout (R-PIN-02)", async () => {
  const t = setup();
  const w = await world(t);
  const enroll = (pin: string, embeddings: unknown) => w.post("/enroll", {
    requestKey: `req-${Math.random()}`, supervisorId: w.sup.memberId, supervisorPin: pin, worker: { id: w.workerId },
    embeddings, modelVersion: C.face.modelVersion, consentAgeMs: 1000,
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
});
