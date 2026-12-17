import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { validateCorrection } from "./corrections";
import type { HoursRow } from "./api";
import { csvCell, hoursCsv, hoursNote, IN_PROGRESS_NOTE, needsReview } from "./csv";
import { canonicalJson, hashPin, isValidPin, pbkdf2Pin, sha256HexSync, verifyPin } from "./digest";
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
