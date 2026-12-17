// Role matrix for every public function, the mustChangePassword gate, and account rules (R-AUTH-*).
import { describe, expect, test, vi } from "vitest";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { addKiosk, addMember, addSchedule, addWorker, codeOf, expectCode, setup, unit, type Role, type T } from "./test.helpers";

const DATE = "2026-12-09";
type Ctx = Awaited<ReturnType<typeof seed>>;
type Caller = ReturnType<T["withIdentity"]>;

async function seed(t: T) {
  const other = await addMember(t, "supervisor");
  const workerId = await addWorker(t, { template: unit(0) });
  const scheduleId = await addSchedule(t, { start: "07:00", end: "15:30" });
  const { kioskId } = await addKiosk(t);
  const ids = await t.run(async (ctx) => {
    const punchId = await ctx.db.insert("punches", {
      workerId, kioskId, type: "in", source: "face", occurredAt: Date.parse("2026-12-09T13:00:00Z"), receivedAt: 0, factoryDate: DATE,
      idempotencyKey: "seed", score: 0.7, margin: 0.2, liveness: "not_checked", supervisorId: null, clockTrust: "ok", modelVersion: null, legacyId: null,
    });
    const correctionId = await ctx.db.insert("corrections", {
      workerId, factoryDate: DATE, action: "add_out", occurredAt: Date.parse("2026-12-09T21:00:00Z"), punchId: null, reason: "r", exceptionId: null,
      actorId: other.memberId, createdAt: 0, reversal: null, legacyId: null,
    });
    const exceptionId = await ctx.db.insert("exceptions", {
      key: `${DATE}:late_arrival:${workerId}`, factoryDate: DATE, type: "late_arrival", severity: "warning", status: "open", statusBeforeClear: null,
      evidenceKey: "e", workerId, kioskId: null, facts: {}, suggestion: { action: "review_only", why: "late_arrival_evidence" },
      firstSeenAt: null, lastSeenAt: null, openedAt: 0, clearedAt: null, review: null, updatedAt: 0,
    });
    const pendingId = await ctx.db.insert("pendingEnrollments", {
      kioskId, requestKey: "seed", targetSequence: 1, supervisorId: other.memberId, workerId, newWorker: null,
      template: { embedding: unit(1), modelVersion: "fwg2-buffalo_s@0ff17518-scrfd640-arcface112-mbf512", consentAt: 0, kept: [0, 1] },
      status: "awaiting_review", submittedAt: Date.now(), expiresAt: Date.now() + 86_400_000, decidedAt: null, decidedBy: null,
    });
    return { punchId, correctionId, exceptionId, pendingId };
  });
  return { other, workerId, scheduleId, kioskId, ...ids };
}

const ALL: Role[] = ["admin", "supervisor", "viewer"];
const AS: Role[] = ["admin", "supervisor"];
const A: Role[] = ["admin"];

/** [function, allowed roles, call]. Every public function in CONTRACT 5 appears here. */
const MATRIX: Array<[string, Role[], (as: Caller, c: Ctx) => Promise<unknown>]> = [
  // Readiness reports the platform-identified target, so the matrix supplies one. Invalid headers return "blocked".
  ["shiftBoardImport.readiness", A, async (as) => {
    vi.stubEnv("CONVEX_CLOUD_URL", "https://matrix-only.convex.cloud");
    try {
      return await as.query(api.shiftBoardImport.readiness, {
        header: { version: 3, inputHash: "", reviewHash: "", reviewer: "", asOf: DATE, source: { workbookSha256: "", sheet: "" }, count: 0 },
        rowsHash: "",
      });
    } finally { vi.unstubAllEnvs(); }
  }],
  ["members.list", A, (as) => as.query(api.members.list, {})],
  ["members.create", A, (as) => as.action(api.members.create, { email: "new@example.com", name: "New", role: "viewer", temporaryPassword: "Temp-pass1" })],
  ["members.update", A, (as, c) => as.mutation(api.members.update, { memberId: c.other.memberId, name: "Renamed" })],
  ["members.resetPassword", A, async (as, c) => {
    // A target with a password account (seeded members have none); non-admins fail at either call with FORBIDDEN.
    const target = await as.action(api.members.create, { email: "reset@example.com", name: "Reset", role: "viewer", temporaryPassword: "Temp-pass1" })
      .catch(() => ({ memberId: c.other.memberId }));
    return as.action(api.members.resetPassword, { memberId: target.memberId, temporaryPassword: "Temp-pass2" });
  }],
  ["members.setKioskPin", AS, (as) => as.action(api.members.setKioskPin, { pin: "482913" })],
  ["members.clearKioskPin", A, (as, c) => as.mutation(api.members.clearKioskPin, { memberId: c.other.memberId })],
  ["settings.get", ALL, (as) => as.query(api.settings.get, {})],
  ["settings.update", A, (as) => as.mutation(api.settings.update, { factoryName: "Plant 1" })],
  ["jobs.status", ALL, (as) => as.query(api.jobs.status, {})],
  ["jobs.retry", A, (as) => as.mutation(api.jobs.retry, {})],
  ["today.get", ALL, (as) => as.query(api.today.get, { date: DATE })],
  ["exceptions.list", ALL, (as) => as.query(api.exceptions.list, { date: DATE })],
  ["exceptions.get", ALL, (as, c) => as.query(api.exceptions.get, { exceptionId: c.exceptionId })],
  ["exceptions.counts", ALL, (as) => as.query(api.exceptions.counts, { date: DATE })],
  ["exceptions.setStatus", AS, (as, c) => as.mutation(api.exceptions.setStatus, { exceptionId: c.exceptionId, evidenceKey: "e", status: "reviewed" })],
  ["corrections.list", ALL, (as) => as.query(api.corrections.list, { date: DATE })],
  ["corrections.create", AS, (as, c) => as.mutation(api.corrections.create, { workerId: c.workerId, date: DATE, action: "void", punchId: c.punchId, reason: "dup" })],
  ["corrections.reverse", AS, (as, c) => as.mutation(api.corrections.reverse, { correctionId: c.correctionId, reason: "oops" })],
  ["closeouts.get", ALL, (as) => as.query(api.closeouts.get, { date: DATE })],
  ["closeouts.list", ALL, (as) => as.query(api.closeouts.list, { from: "2026-12-01", to: DATE })],
  ["closeouts.save", AS, (as) => as.mutation(api.closeouts.save, { date: DATE, expectedRevision: null, action: "save", notes: "n" })],
  ["workers.list", ALL, (as) => as.query(api.workers.list, {})],
  ["workers.list(includeInactive)", A, (as) => as.query(api.workers.list, { includeInactive: true })],
  ["workers.get", ALL, (as, c) => as.query(api.workers.get, { workerId: c.workerId, date: DATE })],
  ["workers.shifts", ALL, (as, c) => as.query(api.workers.shifts, { workerId: c.workerId, from: "2026-12-01", to: DATE })],
  ["workers.create", AS, (as) => as.mutation(api.workers.create, { name: "Nia", department: "Paint" })],
  ["workers.update", A, (as, c) => as.mutation(api.workers.update, { expectedSequence: 1, workerId: c.workerId, name: "Renamed" })], // S: unchanged values only, below
  ["workers.importRoster", AS, (as) => as.mutation(api.workers.importRoster, { rows: [{ key: 1, name: "Nia", employeeId: null, department: "Paint", match: null, reactivate: false }] })],
  ["workers.setActive", A, (as, c) => as.mutation(api.workers.setActive, { workerId: c.workerId, active: false })],
  ["workers.deactivateReviewed", A, (as, c) => as.mutation(api.workers.deactivateReviewed, { workerId: c.workerId, expectedRosterSequence: 1 })],
  ["workers.saveTemplate", AS, (as, c) => as.mutation(api.workers.saveTemplate, {
    workerId: c.workerId, expectedSequence: 1, modelVersion: "fwg2-buffalo_s@0ff17518-scrfd640-arcface112-mbf512", embeddings: [unit(1), unit(1, 0.1), unit(1, 0.05)], consentAgeMs: 1000,
  })],
  ["workers.purgeBiometrics", A, (as, c) => as.mutation(api.workers.purgeBiometrics, { workerId: c.workerId, reason: "left the company" })],
  ["kioskEnrollments.list", AS, (as) => as.query(api.kioskEnrollments.list, {})],
  ["kioskEnrollments.approve", AS, (as, c) => as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId: c.pendingId })],
  ["kioskEnrollments.reject", AS, (as, c) => as.mutation(api.kioskEnrollments.reject, { pendingId: c.pendingId })],
  ["schedules.list", ALL, (as) => as.query(api.schedules.list, {})],
  ["schedules.create", A, (as) => as.mutation(api.schedules.create, { name: "Late", days: [1], start: "14:00", end: "22:00" })],
  ["schedules.update", A, (as, c) => as.mutation(api.schedules.update, { scheduleId: c.scheduleId, name: "Early" })],
  ["schedules.remove", A, (as, c) => as.mutation(api.schedules.remove, { scheduleId: c.scheduleId })],
  ["kiosks.list", ALL, (as) => as.query(api.kiosks.list, {})],
  ["kiosks.create", A, (as) => as.mutation(api.kiosks.create, { name: "Side", location: "West", direction: "out" })],
  ["kiosks.update", A, (as, c) => as.mutation(api.kiosks.update, { kioskId: c.kioskId, matchThreshold: 0.5 })],
  ["kiosks.issueCredential", A, (as, c) => as.action(api.kiosks.issueCredential, { kioskId: c.kioskId })],
  ["kiosks.revokeCredential", A, (as, c) => as.mutation(api.kiosks.revokeCredential, { kioskId: c.kioskId })],
  ["kiosks.retire", A, (as, c) => as.mutation(api.kiosks.retire, { kioskId: c.kioskId })],
  ["kiosks.attempts", AS, (as) => as.query(api.kiosks.attempts, { date: DATE })],
  ["records.punches", ALL, (as) => as.query(api.records.punches, { date: DATE })],
  ["records.reviewWarnings", AS, (as) => as.query(api.records.reviewWarnings, { date: DATE })],
  ["records.hours", ALL, (as) => as.query(api.records.hours, { from: "2026-12-01", to: DATE })],
];

describe("role matrix (CONTRACT 5)", () => {
  for (const [name, allowed, call] of MATRIX) {
    test(name, async () => {
      for (const role of ["viewer", "supervisor", "admin"] as Role[]) {
        const t = setup();
        const c = await seed(t);
        const m = await addMember(t, role);
        const code = await codeOf(call(m.as, c));
        if (allowed.includes(role)) expect(code, `${name} as ${role}`).toBe("ok");
        else expect(code, `${name} as ${role}`).toBe("FORBIDDEN");
      }
      const t = setup();
      const c = await seed(t);
      const gated = await addMember(t, "admin", { mustChangePassword: true });
      await expectCode(call(gated.as, c), "PASSWORD_CHANGE_REQUIRED");
      await expectCode(call(t as unknown as Caller, c), "UNAUTHENTICATED");
    });
  }

  test("members.me and members.changePassword skip the password gate", async () => {
    const t = setup();
    const m = await addMember(t, "viewer", { mustChangePassword: true });
    expect(await m.as.query(api.members.me, {})).toMatchObject({ role: "viewer", mustChangePassword: true, hasKioskPin: false });
    expect(await t.query(api.members.me, {})).toBeNull();
    // The gate passes; the password check itself then fails (no password account in this test).
    expect(await codeOf(m.as.action(api.members.changePassword, { currentPassword: "Wrong-pass1", newPassword: "Better-pass2" }))).toBe("INVALID_ARGUMENT");
  });

  test("members.clearKioskPin: self is allowed for every role", async () => {
    const t = setup();
    for (const role of ALL) {
      const m = await addMember(t, role);
      await expectCode(m.as.mutation(api.members.clearKioskPin, { memberId: m.memberId }), "ok");
    }
  });
});

describe("accounts (R-AUTH-*, R-PIN-01)", () => {
  test("create, sign-in profile, last admin, disable revokes sessions", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const { memberId } = await admin.as.action(api.members.create, { email: " Nia@Example.com ", name: "Nia", role: "supervisor", temporaryPassword: "Temp-pass1" });
    const row = await t.run((ctx) => ctx.db.get(memberId));
    expect(row).toMatchObject({ email: "nia@example.com", mustChangePassword: true, role: "supervisor" });
    await expectCode(admin.as.action(api.members.create, { email: "nia@example.com", name: "Nia", role: "viewer", temporaryPassword: "Temp-pass1" }), "INVALID_ARGUMENT");
    await expectCode(admin.as.action(api.members.create, { email: "x@example.com", name: "X", role: "viewer", temporaryPassword: "short" }), "INVALID_ARGUMENT");
    await expectCode(admin.as.mutation(api.members.update, { memberId: admin.memberId, role: "viewer" }), "LAST_ADMIN");
    await expectCode(admin.as.mutation(api.members.update, { memberId: admin.memberId, active: false }), "LAST_ADMIN");

    const sup = await addMember(t, "supervisor");
    expect(await sup.as.query(api.members.me, {})).not.toBeNull();
    await admin.as.mutation(api.members.update, { memberId: sup.memberId, active: false });
    expect(await sup.as.query(api.members.me, {})).toBeNull();
    await expectCode(sup.as.query(api.today.get, { date: DATE }), "UNAUTHENTICATED");
    const audit = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["members.create", "members.update"]));
  });

  test("workers.update: only an admin changes name, employee ID or department; a supervisor's unchanged save passes (R-AUTH-01)", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const sup = await addMember(t, "supervisor");
    const workerId = await addWorker(t, { name: "Ana Ruiz", department: "Framing" });
    await expectCode(admin.as.mutation(api.workers.update, { expectedSequence: 1, workerId, name: "Ana Ruiz-Lopez", employeeId: "e7", department: "Paint" }), "ok");
    expect(await t.run((ctx) => ctx.db.get(workerId))).toMatchObject({ name: "Ana Ruiz-Lopez", employeeId: "E7", department: "Paint" });
    for (const change of [{ name: "Someone Else" }, { employeeId: "E8" }, { employeeId: null }, { department: "Yard" }]) {
      await expectCode(sup.as.mutation(api.workers.update, { expectedSequence: 2, workerId, ...change }), "FORBIDDEN");
    }
    // Same values as stored (after trimming / uppercasing) are not a change.
    await expectCode(sup.as.mutation(api.workers.update, { expectedSequence: 2, workerId, name: " Ana Ruiz-Lopez ", employeeId: "e7", department: "Paint " }), "ok");
    await expectCode(sup.as.mutation(api.workers.create, { name: "Nia", department: "Paint" }), "ok");
    expect(await t.run((ctx) => ctx.db.get(workerId))).toMatchObject({ name: "Ana Ruiz-Lopez", employeeId: "E7", department: "Paint" });
  });

  test("a session created before sessionRevokedAt is rejected (R-AUTH-03)", async () => {
    const t = setup();
    const m = await addMember(t, "viewer");
    await t.run((ctx) => ctx.db.patch(m.memberId, { sessionRevokedAt: Date.now() + 1 }));
    expect(await m.as.query(api.members.me, {})).toBeNull();
  });

  test("change password: wrong current password is rate limited after 10 tries; success revokes sessions", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const { memberId } = await admin.as.action(api.members.create, { email: "pat@example.com", name: "Pat", role: "viewer", temporaryPassword: "Temp-pass1" });
    const userId = (await t.run((ctx) => ctx.db.get(memberId)))!.userId;
    const sessionId = await t.run((ctx) => ctx.db.insert("authSessions", { userId, expirationTime: Date.now() + 1e7 }));
    const pat = t.withIdentity({ subject: `${userId}|${sessionId}` });
    await expectCode(pat.action(api.members.changePassword, { currentPassword: "Temp-pass1", newPassword: "weak" }), "INVALID_ARGUMENT");
    await expectCode(pat.query(api.today.get, { date: DATE }), "PASSWORD_CHANGE_REQUIRED");
    await expectCode(pat.action(api.members.changePassword, { currentPassword: "Temp-pass1", newPassword: "Better-pass2" }), "ok");
    const after = await t.run((ctx) => ctx.db.get(memberId));
    expect(after).toMatchObject({ mustChangePassword: false });
    expect(after!.sessionRevokedAt).not.toBeNull();
    expect(await pat.query(api.members.me, {})).toBeNull();

    const session2 = await t.run((ctx) => ctx.db.insert("authSessions", { userId, expirationTime: Date.now() + 1e7 }));
    const pat2 = t.withIdentity({ subject: `${userId}|${session2}` });
    const codes: string[] = [];
    for (let i = 0; i < 11; i++) codes.push(await codeOf(pat2.action(api.members.changePassword, { currentPassword: "Wrong-pass9", newPassword: "Other-pass3" })));
    expect(codes.slice(0, 10).every((c) => c === "INVALID_ARGUMENT")).toBe(true);
    expect(codes[10]).toBe("RATE_LIMITED");
  }, 30_000);

  test("sign-up is refused", async () => {
    const t = setup();
    const code = await codeOf(t.action(api.auth.signIn, { provider: "password", params: { email: "a@example.com", password: "Temp-pass1", flow: "signUp" } }));
    expect(code).toMatch(/Accounts are created by an administrator/);
    expect(await t.run((ctx) => ctx.db.query("users").collect())).toHaveLength(0);
  });

  test("kiosk PIN is stored as a PBKDF2 hash and served to kiosks", async () => {
    const t = setup();
    const sup = await addMember(t, "supervisor");
    await expectCode(sup.as.action(api.members.setKioskPin, { pin: "12a456" }), "INVALID_ARGUMENT");
    await sup.as.action(api.members.setKioskPin, { pin: "482913" });
    const row = await t.run((ctx) => ctx.db.get(sup.memberId));
    expect(row!.kioskPin).toMatchObject({ algorithm: "pbkdf2-sha256", iterations: 60000 });
    expect(JSON.stringify(row)).not.toContain("482913");
    expect(await sup.as.query(api.members.me, {})).toMatchObject({ hasKioskPin: true });
  });

  test("settings: timezone locks after the first punch (R-TZ-02)", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    await expectCode(admin.as.mutation(api.settings.update, { timezone: "Mars/Olympus" }), "INVALID_ARGUMENT");
    await admin.as.mutation(api.settings.update, { timezone: "America/Denver" });
    expect(await admin.as.query(api.settings.get, {})).toMatchObject({ timezone: "America/Denver", timezoneEditable: true });
    const c = await seed(t);
    void (c.workerId as Id<"workers">);
    await expectCode(admin.as.mutation(api.settings.update, { timezone: "America/Chicago" }), "TIMEZONE_LOCKED");
    expect(await admin.as.query(api.settings.get, {})).toMatchObject({ timezoneEditable: false });
  });

  test("settings: a correction alone also locks the time zone (R-TZ-02, O9)", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const workerId = await addWorker(t);
    await admin.as.mutation(api.corrections.create, { workerId, date: "2026-12-01", action: "add_in", occurredAt: Date.parse("2026-12-01T14:00:00Z"), reason: "paper sheet" });
    expect(await admin.as.query(api.settings.get, {})).toMatchObject({ timezoneEditable: false });
    await expectCode(admin.as.mutation(api.settings.update, { timezone: "America/Denver" }), "TIMEZONE_LOCKED");
  });
});
