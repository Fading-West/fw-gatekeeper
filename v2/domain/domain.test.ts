import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { validateCorrection } from "./corrections";
import type { HoursRow } from "./api";
import { csvCell, hoursCsv, hoursNote, IN_PROGRESS_NOTE, needsReview } from "./csv";
import { canonicalJson, hashPin, isValidPin, makeKioskPin, pbkdf2Pin, pinVerifierValue, sha256HexSync, verifyPin } from "./digest";
import { checkSealingKey, openSeal, parseSealingKey, sealBinding, sealingKeyId, sealPin, sealPlaintext } from "./sealing";
import { contactNeedsWrite, judgePunchTime, kioskState, type KioskContact } from "./kiosk";
import { addDays, factoryDateOf, wallTimeToInstant, weekday } from "./time";
import { C } from "./constants";

const iso = (ms: number) => new Date(ms).toISOString();

describe("time (R-TIME-*)", () => {
  test("factory dates and day arithmetic", () => {
    expect(factoryDateOf(Date.parse("2026-12-10T05:59:59Z"), "America/Chicago")).toBe("2026-12-09");
    expect(factoryDateOf(Date.parse("2026-12-10T06:00:00Z"), "America/Chicago")).toBe("2026-12-10");
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
    expect(addDays("2026-01-01", -1)).toBe("2025-12-31");
    expect(weekday("2026-12-09")).toBe(3);
  });
  test("wall time to instant: normal, fall-back first occurrence, spring-forward jump", () => {
    expect(iso(wallTimeToInstant("2026-12-09", "07:00", "America/Chicago"))).toBe("2026-12-09T13:00:00.000Z");
    expect(iso(wallTimeToInstant("2026-11-01", "01:30", "America/Chicago"))).toBe("2026-11-01T06:30:00.000Z");
    expect(iso(wallTimeToInstant("2026-03-08", "02:30", "America/Chicago"))).toBe("2026-03-08T08:00:00.000Z");
    expect(iso(wallTimeToInstant("2026-03-08", "03:00", "America/Chicago"))).toBe("2026-03-08T08:00:00.000Z");
    expect(iso(wallTimeToInstant("2026-03-29", "02:15", "Europe/Berlin"))).toBe("2026-03-29T01:00:00.000Z");
    expect(iso(wallTimeToInstant("2026-06-01", "00:00", "UTC"))).toBe("2026-06-01T00:00:00.000Z");
  });
});

describe("hours CSV cells (R-HOURS-04, v1 src/lib/csv.ts)", () => {
  test("formula-like text is neutralized, including behind whitespace and in full-width forms", () => {
    for (const v of ["=SUM(A1)", "+1", "-2", "@x", "  =x", "\t=x", "＝x", "＋1", "－2", "＠x", "\tx", "\rx"]) {
      expect(csvCell(v).replace(/^"|"$/g, "")).toBe(`'${v}`);
    }
    expect(csvCell("\nx")).toBe(`"'\nx"`);
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(csvCell("Ana Ruiz")).toBe("Ana Ruiz");
    expect(csvCell("O-Neil")).toBe("O-Neil");
  });
});

describe("hours export for a shift still in progress (R-HOURS-05)", () => {
  const row = (over: Partial<HoursRow>): HoursRow => ({
    factoryDate: "2026-12-09", workerId: "w1" as HoursRow["workerId"], employeeId: "=E1", name: "@Ana", department: "Paint", firstInAt: Date.parse("2026-12-09T13:00:00Z"),
    lastOutAt: null, hoursMs: null, withheld: ["unclosed_in"], overnightFrom: null, inProgress: false, ...over,
  });
  test("reads 'still clocked in' and needs no review; an overdue open clock-in still does", () => {
    expect(hoursNote(row({ inProgress: true }))).toBe(IN_PROGRESS_NOTE);
    expect(needsReview(row({ inProgress: true }))).toBe(false);
    expect(hoursNote(row({}))).toBe("needs review: clock-in without clock-out; hours withheld");
    expect(needsReview(row({}))).toBe(true);
    expect(needsReview(row({ withheld: [], hoursMs: 3_600_000 }))).toBe(false);
  });
  test("the CSV row stays formula-injection safe", () => {
    const [, line] = hoursCsv([row({ inProgress: true })], "America/Chicago").split("\r\n");
    expect(line).toBe(`2026-12-09,'=E1,'@Ana,Paint,07:00,,,${IN_PROGRESS_NOTE}`);
  });
});

describe("kiosk contact writes (R-KIOSK-04)", () => {
  const t0 = Date.parse("2026-12-09T14:00:00Z");
  const health = {
    cameraOk: true, modelOk: true, livenessAvailable: false, rosterSize: 1, queuedPunches: 0, queuedAttempts: 0, quarantinedPunches: 0,
    lastScanAt: null, degraded: [], softwareVersion: "2.0.0", modelVersion: C.face.modelVersion, reportedAt: t0,
  };
  const stored: KioskContact = { status: "online", warnings: [], lastSeenAt: t0, health, clock: { offsetMs: 100, ntpSynced: true, observedAt: t0 } };
  const at = (dt: number, over: Partial<KioskContact> = {}): [KioskContact, number] => {
    const now = t0 + dt;
    return [{ ...stored, lastSeenAt: now, health: { ...health, reportedAt: now }, clock: { offsetMs: 100, ntpSynced: true, observedAt: now }, ...over }, now];
  };
  test("timestamps alone write once per contactWriteMs", () => {
    expect(contactNeedsWrite(stored, ...at(30_000))).toBe(false);
    expect(contactNeedsWrite(stored, ...at(30_000, { health: { ...health, lastScanAt: t0 + 1, queuedAttempts: 4, reportedAt: t0 + 30_000 } }))).toBe(false);
    expect(contactNeedsWrite(stored, ...at(C.kioskHealth.contactWriteMs))).toBe(true);
  });
  test("a visible change writes at once", () => {
    expect(contactNeedsWrite(stored, ...at(1, { warnings: ["queued_punches"] }))).toBe(true);
    expect(contactNeedsWrite(stored, ...at(1, { status: "stale" }))).toBe(true);
    expect(contactNeedsWrite(stored, ...at(1, { health: { ...health, queuedPunches: 1 } }))).toBe(true);
    expect(contactNeedsWrite(stored, ...at(1, { health: { ...health, softwareVersion: "2.0.1" } }))).toBe(true);
    expect(contactNeedsWrite(stored, ...at(1, { clock: { offsetMs: 100, ntpSynced: false, observedAt: t0 + 1 } }))).toBe(true);
    expect(contactNeedsWrite(stored, ...at(1, { clock: { offsetMs: 100 + C.kioskHealth.clockWriteDeltaMs, ntpSynced: true, observedAt: t0 + 1 } }))).toBe(true);
    expect(contactNeedsWrite(stored, ...at(1, { clock: { offsetMs: 100 + C.kioskHealth.clockWriteDeltaMs - 1, ntpSynced: true, observedAt: t0 + 1 } }))).toBe(false);
    expect(contactNeedsWrite({ ...stored, clock: null, health: null, lastSeenAt: null }, ...at(1))).toBe(true);
  });
  test("refused-punch reasons (R-KIOSK-05) are a visible change: written at once, not throttled", () => {
    const groups = [{ code: "PIN_INVALID", source: "manual" as const, count: 1, lastAt: t0 }];
    expect(contactNeedsWrite(stored, ...at(1, { health: { ...health, rejectedPunches: groups } }))).toBe(true);
    const withGroups = { ...stored, health: { ...health, rejectedPunches: groups } };
    expect(contactNeedsWrite(withGroups, ...at(1, { health: { ...health, rejectedPunches: [{ ...groups[0], count: 2 }] } }))).toBe(true);
    expect(contactNeedsWrite(withGroups, ...at(1, { health: { ...health, rejectedPunches: groups } }))).toBe(false);
    expect(contactNeedsWrite(withGroups, ...at(1, { health: { ...health, rejectedPunches: [] } }))).toBe(true);
  });
});

describe("digests", () => {
  test("sha256HexSync matches node:crypto", () => {
    for (const text of ["", "abc", "héllo ✓", "x".repeat(1000), canonicalJson({ b: [1, { d: null, c: "é" }], a: 1 })]) {
      expect(sha256HexSync(text)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
    }
    expect(sha256HexSync("héllo ✓")).toBe("5657cdef8a85a584e0e961e6f8247cf5d3f8ed21496ed6fdbcfd43a761e94245");
  });
  test("canonical JSON sorts keys and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: undefined, c: [2, null] } })).toBe('{"a":{"c":[2,null]},"b":1}');
  });
});

describe("PIN hashing (CONTRACT 6.7)", () => {
  test("PBKDF2-HMAC-SHA256 RFC vectors", async () => {
    const salt = new TextEncoder().encode("salt");
    const hex = (b64: string) => Buffer.from(b64, "base64").toString("hex");
    expect(hex(await pbkdf2Pin("password", salt, 1))).toBe("120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b");
    expect(hex(await pbkdf2Pin("password", salt, 4096))).toBe("c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a");
  });
  test("known answer with the contract parameters (computed with Python hashlib.pbkdf2_hmac)", async () => {
    const salt = Uint8Array.from({ length: 16 }, (_, i) => i);
    const h = await hashPin("482913", salt);
    expect(h).toEqual({
      algorithm: "pbkdf2-sha256", iterations: C.pin.iterations,
      salt: "AAECAwQFBgcICQoLDA0ODw==", hash: "Cqbd35S4VPlQeWZE59xv6HpcNyCbfQnHtjgTgXrnuT8=",
    });
    expect(await verifyPin("482913", h)).toBe(true);
    expect(await verifyPin("482914", h)).toBe(false);
  });
  test("kiosk vector spec/fixtures/pin.json (written by the kiosk, Python hashlib) hashes and verifies the same", async () => {
    const v = JSON.parse(readFileSync(new URL("../spec/fixtures/pin.json", import.meta.url), "utf8"));
    expect(v.iterations).toBe(C.pin.iterations);
    const h = await hashPin(v.pin, Uint8Array.from(Buffer.from(v.salt, "base64")));
    expect(h).toEqual({ algorithm: v.algorithm, iterations: v.iterations, salt: v.salt, hash: v.hash });
    expect(Buffer.from(h.hash, "base64").toString("hex")).toBe(v.hashHex);
    expect(await verifyPin(v.pin, h)).toBe(true);
    for (const wrong of v.wrongPins) expect(await verifyPin(wrong, h)).toBe(false);
  });
  test("kiosk verifier vector (Python hashlib): top 12 bits of PBKDF2 with its own salt", async () => {
    const v = JSON.parse(readFileSync(new URL("../spec/fixtures/pin.json", import.meta.url), "utf8")).verifier;
    expect([v.algorithm, v.iterations, v.bits]).toEqual([C.pin.verifierAlgorithm, C.pin.iterations, C.pin.verifierBits]);
    const salt = Uint8Array.from(Buffer.from(v.salt, "base64"));
    expect(await pinVerifierValue(v.pin, salt, v.iterations, v.bits)).toBe(v.value);
    for (const [pin, value] of Object.entries(v.wrongPins)) expect(await pinVerifierValue(pin, salt, v.iterations, v.bits)).toBe(value);
    const made = await makeKioskPin("482913");
    expect(made.verifier.salt).not.toBe(made.salt); // independent salts: the verifier says nothing about the hash
    expect(made.verifier.value).toBe(await pinVerifierValue("482913", Uint8Array.from(Buffer.from(made.verifier.salt, "base64"))));
    expect(made.verifier.value).toBeLessThan(2 ** C.pin.verifierBits);
  });
  test("sealing vector (Python cryptography): key id, binding, plaintext, and the kiosk's ciphertext opens here", async () => {
    const s = JSON.parse(readFileSync(new URL("../spec/fixtures/pin.json", import.meta.url), "utf8")).sealing;
    const key = parseSealingKey(JSON.stringify(s.privateJwk));
    if (!key.ok) throw new Error(key.problem);
    expect(key.publicKey).toEqual(s.publicKey);
    expect(sealingKeyId(s.privateJwk.n, s.privateJwk.e)).toBe(s.publicKey.keyId);
    expect(sealBinding(s.row)).toBe(s.bind);
    expect(sealPlaintext("482913", s.bind)).toBe(s.plaintext);
    expect(await openSeal(key, s.seal)).toEqual({ pin: "482913", bind: s.bind });
    expect(await openSeal(key, await sealPin(key.publicKey, "12345678", s.bind))).toEqual({ pin: "12345678", bind: s.bind });
    expect(await openSeal(key, { ...s.seal, keyId: "other" })).toBeNull();
    expect(await openSeal(key, { ...s.seal, ciphertext: s.seal.ciphertext.replace(/^../, "AA") })).toBeNull();
    expect(parseSealingKey(undefined)).toEqual({ ok: false, problem: "missing" });
    expect(parseSealingKey("not json")).toEqual({ ok: false, problem: "invalid" });
    const small = (await crypto.subtle.exportKey("jwk", ((await crypto.subtle.generateKey(
      { name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["encrypt", "decrypt"])) as CryptoKeyPair).privateKey));
    expect(parseSealingKey(JSON.stringify(small))).toEqual({ ok: false, problem: "too_small" });
    // clockSynced is part of the binding
    expect(sealBinding({ ...s.row, clockSynced: !s.row.clockSynced })).not.toBe(s.bind);
  });
  test("a corrupted sealing key is invalid, never a crash (review P2-3)", async () => {
    const jwk = JSON.parse(readFileSync(new URL("../spec/fixtures/pin.json", import.meta.url), "utf8")).sealing.privateJwk;
    expect((await checkSealingKey(JSON.stringify(jwk))).ok).toBe(true);
    // base64url of length % 4 === 1 is not base64 at all: atob would throw
    for (const f of ["n", "d", "qi"]) {
      const v = jwk[f] as string;
      const bad = JSON.stringify({ ...jwk, [f]: v.slice(0, v.length - ((v.length - 1) % 4)) });
      expect(() => parseSealingKey(bad)).not.toThrow();
      expect(parseSealingKey(bad)).toEqual({ ok: false, problem: "invalid" });
    }
    const flip = (v: string, i: number) => v.slice(0, i) + (v[i] === "A" ? "B" : "A") + v.slice(i + 1);
    for (const f of ["d", "p", "q", "dp", "dq", "qi"]) {
      const bad = JSON.stringify({ ...jwk, [f]: flip(jwk[f], 17) });
      expect(parseSealingKey(bad)).toEqual({ ok: false, problem: "invalid" });
      expect(await checkSealingKey(bad)).toEqual({ ok: false, problem: "invalid" });
    }
    expect(parseSealingKey(JSON.stringify({ ...jwk, e: "Aw" }))).toEqual({ ok: false, problem: "invalid" }); // e no longer inverts d
  });
  test("PIN format", () => {
    expect(isValidPin("123456")).toBe(true);
    expect(isValidPin("12345678")).toBe(true);
    expect(isValidPin("12345")).toBe(false);
    expect(isValidPin("123456789")).toBe(false);
    expect(isValidPin("12345a")).toBe(false);
  });
});

describe("kiosk clocks and health (R-CLOCK-*, R-KIOSK-*)", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  test("punch time verdicts", () => {
    expect(judgePunchTime(now - 1000, now, 0, true)).toEqual({ ok: true, clockTrust: "ok" });
    expect(judgePunchTime(now - 1000, now, 0, false)).toEqual({ ok: true, clockTrust: "suspect" });
    expect(judgePunchTime(now, now, C.clock.maxSkewMs + 1, true)).toEqual({ ok: true, clockTrust: "suspect" });
    expect(judgePunchTime(now + C.clock.maxFutureMs + 1, now, 0, true)).toEqual({ ok: true, clockTrust: "suspect" });
    expect(judgePunchTime(now - C.clock.staleEvidenceMs - 1, now, 0, true)).toEqual({ ok: true, clockTrust: "suspect" });
    expect(judgePunchTime(now + C.clock.rejectFutureMs + 1, now, 0, true)).toEqual({ ok: false });
    expect(judgePunchTime(C.clock.minPlausibleEpochMs - 1, now, 0, true)).toEqual({ ok: false });
  });
  test("status and warnings", () => {
    const health = { cameraOk: true, modelOk: true, livenessAvailable: false, queuedPunches: 0, degraded: [] };
    const k = { lastSeenAt: now, health, clock: { offsetMs: 0 }, settings: { livenessRequired: false } };
    expect(kioskState(k, now)).toEqual({ status: "online", warnings: [] });
    expect(kioskState({ ...k, lastSeenAt: null, health: null, clock: null }, now)).toEqual({ status: "never", warnings: ["never"] });
    expect(kioskState(k, now + C.kioskHealth.onlineMs + 1).status).toBe("stale");
    expect(kioskState(k, now + C.kioskHealth.staleMs + 1).status).toBe("offline");
    expect(kioskState({ ...k, settings: { livenessRequired: true } }, now).warnings).toEqual(["device_fault"]);
    expect(kioskState({ ...k, health: { ...health, queuedPunches: 2 }, clock: { offsetMs: -C.clock.maxSkewMs - 1 } }, now).warnings)
      .toEqual(["queued_punches", "clock_skew"]);
  });
});

describe("corrections (R-CORR-02)", () => {
  test("a non-finite added-punch time is INVALID_ARGUMENT, not a crash", () => {
    for (const occurredAt of [NaN, Infinity, -Infinity]) {
      const v = validateCorrection({ action: "add_in", workerId: "w1", date: "2026-12-09", reason: "r", occurredAt, now: Date.now(), timezone: C.factory.defaultTimezone });
      expect(v).toMatchObject({ ok: false, code: "INVALID_ARGUMENT" });
    }
  });
});
