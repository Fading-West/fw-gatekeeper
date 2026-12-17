// Kiosk HTTP API via t.fetch (CONTRACT 6, R-CLOCK-*, R-PUNCH-*, R-BIO-04, R-PIN-*).
import { describe, expect, test } from "vitest";
import { C } from "../domain/constants";
import { factoryDateOf } from "../domain/time";
import { embeddingFromBase64, embeddingToBase64 } from "../face/web/math";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { addKiosk, addMember, addWorker, expectCode, kioskFetch, manualRow, punchRow, setPin, setup, unit, useSealingKey, type T } from "./test.helpers";

const TZ = C.factory.defaultTimezone;
const HEALTH = {
  cameraOk: true, modelOk: true, livenessAvailable: false, rosterSize: 1, queuedPunches: 0, queuedAttempts: 0, quarantinedPunches: 0,
  lastScanAt: null, degraded: [], softwareVersion: "2.0.0", modelVersion: C.face.modelVersion,
};

async function kiosk(t: T, direction: "in" | "out" | "auto" = "in") {
  const k = await addKiosk(t, direction);
  return { ...k, post: kioskFetch(t, k.token) };
}

describe("auth and envelope", () => {
  test("missing, unknown, revoked and retired credentials get 401; bad envelopes 400/413", async () => {
    const t = setup();
    const { kioskId, token, post } = await kiosk(t);
    expect((await kioskFetch(t, null)("/heartbeat", { ntpSynced: true, health: HEALTH })).status).toBe(401);
    expect((await kioskFetch(t, `${C.kioskProtocol.credentialPrefix}unknown`)("/heartbeat", { ntpSynced: true, health: HEALTH })).body)
      .toEqual({ error: { code: "UNAUTHORIZED", message: "Kiosk not authorized." } });
    expect((await kioskFetch(t, token, null)("/heartbeat", { ntpSynced: true, health: HEALTH })).status).toBe(400);
    expect((await post("/heartbeat", "{not json")).status).toBe(400);
    expect((await post("/heartbeat", { ntpSynced: true })).body.error.code).toBe("INVALID_REQUEST");
    expect((await post("/punches", { punches: Array.from({ length: 101 }, () => ({})) })).status).toBe(413);
    expect((await post("/heartbeat", { ntpSynced: true, health: HEALTH })).status).toBe(200);

    const admin = await addMember(t, "admin");
    await admin.as.mutation(api.kiosks.revokeCredential, { kioskId });
    expect((await post("/heartbeat", { ntpSynced: true, health: HEALTH })).status).toBe(401);
    const issued = await admin.as.action(api.kiosks.issueCredential, { kioskId });
    expect(issued.token).toMatch(new RegExp(`^${C.kioskProtocol.credentialPrefix}[A-Za-z0-9_-]{43}$`));
    const post2 = kioskFetch(t, issued.token);
    expect((await post2("/heartbeat", { ntpSynced: true, health: HEALTH })).status).toBe(200);
    await admin.as.mutation(api.kiosks.retire, { kioskId });
    expect((await post2("/heartbeat", { ntpSynced: true, health: HEALTH })).status).toBe(401);
  });
});

describe("heartbeat and clocks (R-CLOCK-01, R-KIOSK-*)", () => {
  test("heartbeat materializes status and reports settings", async () => {
    const t = setup();
    const { kioskId, post } = await kiosk(t);
    const res = await post("/heartbeat", { ntpSynced: true, health: HEALTH });
    expect(res.body).toMatchObject({
      clockStatus: "ok", kiosk: { id: kioskId, direction: "in", livenessRequired: false, matchThreshold: C.recognition.matchThreshold, minMargin: C.recognition.minMargin },
      factory: { timezone: TZ }, modelVersion: C.face.modelVersion, rosterAppliedSequence: null,
    });
    const row = await t.run((ctx) => ctx.db.get(kioskId));
    expect(row).toMatchObject({ status: "online", warnings: [], clock: { ntpSynced: true } });
    expect(row!.health).toMatchObject({ cameraOk: true });
  });

  test("clock offset over 2 minutes is skew; device fault and queued punches are warnings", async () => {
    const t = setup();
    const k = await addKiosk(t);
    const skewed = kioskFetch(t, k.token, Date.now() + C.clock.maxSkewMs + 5000);
    const res = await skewed("/heartbeat", { ntpSynced: true, health: { ...HEALTH, cameraOk: false, queuedPunches: 3 } });
    expect(res.body.clockStatus).toBe("skewed");
    expect((await t.run((ctx) => ctx.db.get(k.kioskId)))!.warnings).toEqual(["device_fault", "queued_punches", "clock_skew"]);
  });
});

describe("punches (CONTRACT 6.4)", () => {
  test("per-row results: created, duplicate, every rejection code; one bad row never blocks the rest", async () => {
    const t = setup();
    useSealingKey();
    const { kioskId, post } = await kiosk(t);
    const workerId = await addWorker(t);
    const sup = await addMember(t, "supervisor");
    await setPin(sup);
    const now = Date.now();
    const good = punchRow(workerId, "in", now - 60_000);
    const rows = [
      good,
      { ...good }, // same key, same content: duplicate
      { ...good, type: "out" }, // same key, different content
      punchRow("jd7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "in", now),
      punchRow(workerId, "in", now, { source: "manual", score: null, supervisorId: "jd7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }),
      punchRow(workerId, "in", now + C.clock.rejectFutureMs + 60_000),
      punchRow(workerId, "in", C.clock.minPlausibleEpochMs - 1),
      punchRow(workerId, "in", now, { score: null }),
      punchRow(workerId, "in", now, { source: "import" }),
      await manualRow(kioskId, workerId, "out", now - 30_000, sup.memberId),
    ];
    const res = await post("/punches", { punches: rows });
    expect(res.status).toBe(200);
    const r = res.body.results;
    expect(r.map((x: { status: string; code?: string }) => x.code ?? x.status)).toEqual([
      "created", "duplicate", "KEY_CONFLICT", "UNKNOWN_WORKER", "UNKNOWN_SUPERVISOR", "IMPLAUSIBLE_TIME", "IMPLAUSIBLE_TIME", "INVALID_ROW", "INVALID_ROW", "created",
    ]);
    expect(r[1].punchId).toBe(r[0].punchId);
    expect(r[0]).toMatchObject({ key: good.key, clockTrust: "ok" });
    const again = await post("/punches", { punches: [good] });
    expect(again.body.results[0]).toMatchObject({ status: "duplicate", punchId: r[0].punchId });

    const stored = await t.run((ctx) => ctx.db.query("punches").collect());
    expect(stored).toHaveLength(2);
    const manual = stored.find((p) => p.source === "manual")!;
    expect(manual).toMatchObject({ supervisorId: sup.memberId, score: null, kioskId, factoryDate: factoryDateOf(now - 30_000, TZ) });
    const shift = await t.run((ctx) => ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", workerId)).collect());
    expect(shift.find((s) => s.factoryDate === factoryDateOf(now, TZ))).toMatchObject({ punchCount: 2 });
  });

  test("an offline manual punch is kept after its supervisor is deactivated before upload (O2)", async () => {
    const t = setup();
    useSealingKey();
    const { kioskId, post } = await kiosk(t);
    const workerId = await addWorker(t);
    const sup = await addMember(t, "supervisor");
    const admin = await addMember(t, "admin");
    await setPin(sup);
    const row = await manualRow(kioskId, workerId, "in", Date.now() - 60_000, sup.memberId);
    await admin.as.mutation(api.members.update, { memberId: sup.memberId, active: false });
    expect((await post("/punches", { punches: [row] })).body.results[0]).toMatchObject({ status: "created" });
  });

  test("suspect punches are kept and open clock_suspect (R-CLOCK-02); deactivated scans open R-EXC-INACTIVE", async () => {
    const t = setup();
    const { post } = await kiosk(t);
    const workerId = await addWorker(t);
    const now = Date.now();
    const rows = [
      punchRow(workerId, "in", now - 1000, { clockSynced: false }),
      punchRow(workerId, "out", now + C.clock.maxFutureMs + 60_000),
      punchRow(workerId, "in", now - C.clock.staleEvidenceMs - 3_600_000),
    ];
    const res = await post("/punches", { punches: rows });
    expect(res.body.results.map((x: { clockTrust: string }) => x.clockTrust)).toEqual(["suspect", "suspect", "suspect"]);
    const skewed = kioskFetch(t, (await addKiosk(t)).token, now + C.clock.maxSkewMs + 10_000);
    const r2 = await skewed("/punches", { punches: [punchRow(workerId, "out", now - 500)] });
    expect(r2.body.results[0].clockTrust).toBe("suspect");
    const ex = await t.run((ctx) => ctx.db.query("exceptions").collect());
    expect(ex.filter((e) => e.type === "clock_suspect")).toHaveLength(4);

    const admin = await addMember(t, "admin");
    const leaver = await addWorker(t);
    await post("/punches", { punches: [punchRow(leaver, "in", Date.now() - 60_000)] });
    await admin.as.mutation(api.workers.setActive, { workerId: leaver, active: false });
    const r3 = await post("/punches", { punches: [punchRow(leaver, "in", Date.now() + 1)] });
    expect(r3.body.results[0].status).toBe("created");
    const inactive = await t.run((ctx) => ctx.db.query("exceptions").collect());
    expect(inactive.filter((e) => e.type === "inactive_worker_scan")).toHaveLength(1);
  });

  test("a punch updates Today in the same mutation", async () => {
    const t = setup();
    const { post } = await kiosk(t);
    const workerId = await addWorker(t, { name: "Ana" });
    const admin = await addMember(t, "admin");
    await post("/punches", { punches: [punchRow(workerId, "in", Date.now() - 1000)] });
    const today = await admin.as.query(api.today.get, { date: factoryDateOf(Date.now(), TZ) });
    expect(today.workers).toEqual([expect.objectContaining({ workerId, presence: "in" })]);
    expect(today.counts.present).toBe(1);
  });
});

describe("roster (CONTRACT 6.2, R-BIO-03/04/05)", () => {
  test("full, pagination, ack, delta, 409 and template rules", async () => {
    const t = setup();
    const { kioskId, post } = await kiosk(t);
    const enrolled = await addWorker(t, { name: "Enrolled", template: unit(3) });
    for (let i = 0; i < 201; i++) await addWorker(t);
    const page1 = await post("/roster", { cursor: null });
    expect(page1.body).toMatchObject({ mode: "full", done: false, receipt: { sequence: 202 } });
    expect(page1.body.workers).toHaveLength(C.kioskProtocol.rosterPageSize);
    const first = page1.body.workers[0];
    expect(first).toMatchObject({ id: enrolled, name: "Enrolled", active: true, sequence: 1, template: { modelVersion: C.face.modelVersion } });
    expect(Array.from(embeddingFromBase64(first.template.embedding))[3]).toBeCloseTo(1, 6);
    expect(page1.body.workers[1].template).toBeNull();
    const page2 = await post("/roster", { cursor: page1.body.cursor, receiptId: page1.body.receipt.id });
    expect(page2.body).toMatchObject({ done: true, mode: "full" });
    expect(page2.body.workers).toHaveLength(2);
    expect((await post("/roster", { cursor: page1.body.cursor, receiptId: "r_wrong" })).status).toBe(409);
    expect((await post("/roster/ack", { receiptId: "r_wrong" })).body.error.code).toBe("RECEIPT_UNKNOWN");
    expect((await post("/roster/ack", { receiptId: page1.body.receipt.id })).body).toEqual({ appliedSequence: 202 });
    expect((await post("/roster/ack", { receiptId: page1.body.receipt.id })).status).toBe(409);

    const admin = await addMember(t, "admin");
    await admin.as.mutation(api.workers.update, { expectedSequence: 1, workerId: enrolled, department: "Paint" });
    await t.run((ctx) => ctx.db.patch(enrolled, { template: { embedding: unit(3), modelVersion: "old-model", updatedAt: 0, via: "dashboard", consentAt: 0, consentBy: admin.memberId, kioskId: null } }));
    const delta = await post("/roster", { cursor: null });
    expect(delta.body).toMatchObject({ mode: "delta", done: true });
    expect(delta.body.workers).toEqual([expect.objectContaining({ id: enrolled, department: "Paint", template: null })]);
    const hb = await post("/heartbeat", { ntpSynced: true, health: HEALTH });
    expect(hb.body).toMatchObject({ rosterSequence: 203, rosterAppliedSequence: 202 });
    // A new receipt replaces a pending one.
    const again = await post("/roster", { cursor: null });
    expect((await post("/roster/ack", { receiptId: delta.body.receipt.id })).status).toBe(409);
    expect((await post("/roster/ack", { receiptId: again.body.receipt.id })).body).toEqual({ appliedSequence: 203 });
    expect((await t.run((ctx) => ctx.db.get(kioskId)))!.pendingReceipt).toBeNull();
  });

  test("an ack after a worker changed mid-sync is 409, so a skipped worker or purge is never certified (S2)", async () => {
    const t = setup();
    const { post } = await kiosk(t);
    const workerId = await addWorker(t, { template: unit(3) });
    const admin = await addMember(t, "admin");
    const r1 = await post("/roster", { cursor: null });
    await admin.as.mutation(api.workers.purgeBiometrics, { workerId, reason: "Asked to be removed" });
    expect((await post("/roster/ack", { receiptId: r1.body.receipt.id })).body.error.code).toBe("RECEIPT_UNKNOWN");
    const r2 = await post("/roster", { cursor: null });
    expect(r2.body.workers).toEqual([expect.objectContaining({ id: workerId, template: null })]);
    expect((await post("/roster/ack", { receiptId: r2.body.receipt.id })).body).toEqual({ appliedSequence: r2.body.receipt.sequence });
  });

  test("a kiosk that lost its roster asks for full and gets every worker, not a delta", async () => {
    const t = setup();
    const { post } = await kiosk(t);
    const a = await addWorker(t, { template: unit(3) });
    const r1 = await post("/roster", { cursor: null });
    await post("/roster/ack", { receiptId: r1.body.receipt.id });
    const b = await addWorker(t, { template: unit(4) });
    const full = await post("/roster", { cursor: null, full: true });
    expect(full.body).toMatchObject({ mode: "full", done: true });
    expect(full.body.workers.map((w: { id: string }) => w.id)).toEqual([a, b]);
    expect((await post("/roster/ack", { receiptId: full.body.receipt.id })).body).toEqual({ appliedSequence: 2 });
  });

  test("purge is confirmed only by an ack whose receipt includes it, even when racing a receipt", async () => {
    const t = setup();
    const { kioskId, post } = await kiosk(t);
    const workerId = await addWorker(t, { template: unit(5) });
    const admin = await addMember(t, "admin");
    const r1 = await post("/roster", { cursor: null });
    await post("/roster/ack", { receiptId: r1.body.receipt.id });
    const racing = await post("/roster", { cursor: null }); // receipt issued before the purge
    await admin.as.mutation(api.workers.purgeBiometrics, { workerId, reason: "Asked to be removed" });
    await post("/roster/ack", { receiptId: racing.body.receipt.id });
    const pending = (await admin.as.query(api.kiosks.list, {})).find((k) => k.kioskId === kioskId)!;
    expect(pending.purgePending).toBe(true);
    const r3 = await post("/roster", { cursor: null });
    expect(r3.body.workers).toEqual([expect.objectContaining({ id: workerId, active: false, template: null })]);
    await post("/roster/ack", { receiptId: r3.body.receipt.id });
    expect((await admin.as.query(api.kiosks.list, {})).find((k) => k.kioskId === kioskId)!.purgePending).toBe(false);
    const w = await t.run((ctx) => ctx.db.get(workerId));
    expect(w).toMatchObject({ template: null, active: false });
    expect(w!.biometricsPurgedAt).not.toBeNull();
  });
});

describe("supervisors and attempts (CONTRACT 6.3, 6.5)", () => {
  test("supervisor list carries only lossy PIN verifiers and a stable digest", async () => {
    const t = setup();
    const { post } = await kiosk(t);
    const sup = await addMember(t, "supervisor", { name: "Dana Lee" });
    await addMember(t, "viewer");
    await sup.as.action(api.members.setKioskPin, { pin: "482913" });
    const res = await post("/supervisors", {});
    expect(res.body.supervisors).toEqual([{
      memberId: sup.memberId, name: "Dana Lee", role: "supervisor",
      pin: { algorithm: "pbkdf2-sha256-trunc", iterations: 60000, salt: expect.any(String), bits: C.pin.verifierBits, verifier: expect.any(Number) },
    }]);
    const hb = await post("/heartbeat", { ntpSynced: true, health: HEALTH });
    expect(hb.body.supervisorsDigest).toBe(res.body.digest);
  });

  test("attempts: created, duplicate, conflict, unknown worker; near miss opens a review; punchKey resolves", async () => {
    const t = setup();
    const { post } = await kiosk(t);
    const workerId = await addWorker(t);
    const now = Date.now();
    const punch = punchRow(workerId, "in", now - 2000);
    await post("/punches", { punches: [punch] });
    const base = { occurredAt: now - 2000, candidateWorkerId: workerId, bestScore: 0.6, secondScore: 0.3, margin: 0.3, threshold: 0.45, minMargin: 0.08, modelVersion: C.face.modelVersion, liveness: "not_checked", punchKey: null };
    const rows = [
      { ...base, key: "a1", decision: "accepted", punchKey: punch.key },
      { ...base, key: "a1", decision: "accepted", punchKey: punch.key },
      { ...base, key: "a1", decision: "near_miss" },
      { ...base, key: "a2", decision: "near_miss", bestScore: 0.4 },
      { ...base, key: "a3", decision: "rejected_unknown", candidateWorkerId: null },
      { ...base, key: "a4", decision: "accepted", candidateWorkerId: "jd7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      { ...base, key: "a5", decision: "maybe" },
    ];
    const res = await post("/attempts", { attempts: rows });
    expect(res.body.results.map((x: { status: string; code?: string }) => x.code ?? x.status))
      .toEqual(["created", "duplicate", "KEY_CONFLICT", "created", "created", "UNKNOWN_WORKER", "INVALID_ROW"]);
    const attempts = await t.run((ctx) => ctx.db.query("recognitionAttempts").collect());
    expect(attempts.find((a) => a.idempotencyKey === "a1")!.punchId).not.toBeNull();
    const reviews = await t.run((ctx) => ctx.db.query("exceptions").collect());
    expect(reviews.filter((e) => e.type === "recognition_review")).toHaveLength(1);
    const admin = await addMember(t, "admin");
    const view = await admin.as.query(api.kiosks.attempts, { date: factoryDateOf(now, TZ) });
    expect(view.stats).toMatchObject({ total: 3, byDecision: { accepted: 1, near_miss: 1, rejected_unknown: 1 } });
  });
});

describe("enroll (CONTRACT 6.6, R-PIN-02/04)", () => {
  async function enrollSetup(template?: number[]) {
    const t = setup();
    const k = await kiosk(t);
    const sup = await addMember(t, "supervisor");
    await sup.as.action(api.members.setKioskPin, { pin: "482913" });
    const admin = await addMember(t, "admin");
    const workerId = await addWorker(t, { template });
    const embeddings = [unit(7), unit(7, 0.1), unit(7, 0.05)].map(embeddingToBase64);
    const body = (over: Record<string, unknown> = {}) => ({
      requestKey: `req-${Math.random()}`, supervisorId: sup.memberId, supervisorPin: "482913", kioskId: k.kioskId, worker: { id: workerId, sequence: 1 },
      embeddings, modelVersion: C.face.modelVersion, consentAgeMs: 41000, ...over,
    });
    const rosterTemplates = async () => {
      const r = await k.post("/roster", { cursor: null, full: true });
      return Object.fromEntries(r.body.workers.map((w: { id: string; template: { embedding: string } | null }) =>
        [w.id, w.template && Array.from(embeddingFromBase64(w.template.embedding))]));
    };
    const pendingRow = (id: string) => t.run((ctx) => ctx.db.get(id as Id<"pendingEnrollments">));
    return { t, ...k, sup, admin, workerId, body, rosterTemplates, pendingRow };
  }

  test.each([{}, { department: null, employeeId: null }, { department: " ", employeeId: " " }])(
    "new kiosk worker accepts optional metadata %j through approval and roster", async fields => {
      const { post, body, admin, pendingRow } = await enrollSetup();
      const request = body({ worker: { new: { name: "Sample Worker", ...fields } } });
      const first = await post("/enroll/revision", request);
      expect(first.status).toBe(200);
      expect((await post("/enroll/revision", request)).body).toEqual(first.body);
      const { pendingId } = first.body;
      expect(await pendingRow(pendingId)).toMatchObject({ newWorker: { department: "", employeeId: null } });
      const { workerId } = await admin.as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId });
      const roster = await post("/roster", { cursor: null, full: true });
      expect(roster.body.workers).toContainEqual(expect.objectContaining({ id: workerId, active: true, department: "", employeeId: null }));
    });

  test("consent must match the selected worker revision and stale dashboard saves cannot replace an approval", async () => {
    const { t, admin, post, workerId, body } = await enrollSetup(unit(1));
    const stale = body();
    await admin.as.mutation(api.workers.update, { workerId, expectedSequence: 1, employeeId: "007" });
    expect((await post("/enroll/revision", stale)).body.error.code).toBe("STALE_TARGET");
    expect((await post("/enroll/revision", body({ worker: { id: workerId } }))).status).toBe(400);
    const current = body({ worker: { id: workerId, sequence: 2 } });
    const { pendingId } = (await post("/enroll/revision", current)).body;
    expect((await post("/enroll/revision", { ...current, worker: stale.worker })).status).toBe(400);
    const args = { workerId, modelVersion: C.face.modelVersion, embeddings: [unit(2), unit(2, 0.1), unit(2, 0.05)], consentAgeMs: 2000 };
    await admin.as.mutation(api.kioskEnrollments.approve, { pendingId, identityVerified: true });
    const snapshot = () => t.run(async ctx => [await ctx.db.get(workerId), await ctx.db.query("auditLog").collect()]);
    const saved = await snapshot();
    await expect(admin.as.mutation(api.workers.saveTemplate, args as never)).rejects.toThrow();
    await expectCode(admin.as.mutation(api.workers.saveTemplate, { ...args, expectedSequence: 2 }), "INVALID_ARGUMENT");
    expect(await snapshot()).toEqual(saved);
  });

  test("lost responses reconcile once and cancellation prevents delayed creates", async () => {
    const { t, post, body, admin } = await enrollSetup();
    const request = body({ worker: { new: { name: "Twin" } } });
    const recover = (requestKey: string) => post("/enroll/revision", {
      requestKey, supervisorId: request.supervisorId, supervisorPin: request.supervisorPin,
      kioskId: request.kioskId, recover: true,
    });
    const first = await post("/enroll/revision", request);
    expect((await recover(request.requestKey)).body).toEqual(first.body);
    expect((await post("/enroll/revision", request)).body).toEqual(first.body);
    expect((await recover("late")).body.status).toBe("cancelled");
    expect((await recover("late")).body.status).toBe("cancelled");
    expect((await post("/enroll/revision", { ...request, requestKey: "late" })).body.error.code).toBe("CANCELLED");
    const [submission, check] = await Promise.all([
      post("/enroll/revision", { ...request, requestKey: "race" }), recover("race"),
    ]);
    if (check.body.status === "cancelled") expect(submission.body.error.code).toBe("CANCELLED");
    else expect(check.body).toEqual(submission.body);
    expect(await admin.as.query(api.kioskEnrollments.list, {})).toHaveLength(check.body.status === "cancelled" ? 1 : 2);
    expect(await t.run(ctx => ctx.db.query("workers").collect())).toHaveLength(1);
  });

  test("protectPending is idempotent and preserves valid consent while isolating every old approval handler", async () => {
    const { t, post, admin, body, pendingRow } = await enrollSetup();
    const { pendingId } = (await post("/enroll/revision", body())).body;
    const fresh = await pendingRow(pendingId);
    expect(fresh?.status).toBe("awaiting_review");
    await t.run(ctx => ctx.db.patch(fresh!._id, { status: "pending" }));
    await expectCode(admin.as.mutation(api.kioskEnrollments.approve, { pendingId, identityVerified: true }), "INVALID_ARGUMENT");
    expect(await t.mutation(internal.kioskEnrollments.protectPending, {})).toEqual({ protected: 1 });
    expect(await t.mutation(internal.kioskEnrollments.protectPending, {})).toEqual({ protected: 0 });
    expect(await pendingRow(pendingId)).toEqual(fresh);
    expect(await t.run(ctx => ctx.db.query("pendingEnrollments").withIndex("by_status_expires", q => q.eq("status", "pending")).collect())).toEqual([]);
    await admin.as.mutation(api.kioskEnrollments.approve, { pendingId, identityVerified: true });
    expect((await pendingRow(pendingId))?.status).toBe("approved");
  });

  test("old kiosk submissions and legacy pending rows fail closed", async () => {
    const { t, post, body, admin } = await enrollSetup();
    expect((await post("/enroll", body())).status).toBe(409);
    expect((await post("/enroll/verified", body())).status).toBe(409);
    expect(await admin.as.query(api.kioskEnrollments.list, {})).toEqual([]);
    const { pendingId } = (await post("/enroll/revision", body({ worker: { new: { name: "Namesake" } } }))).body;
    await t.run(ctx => ctx.db.patch(pendingId as Id<"pendingEnrollments">, { targetSequence: undefined }));
    expect(await admin.as.query(api.kioskEnrollments.list, {})).toMatchObject([{ canApprove: false, needsRecapture: true }]);
    await expectCode(admin.as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId }), "INVALID_ARGUMENT");
    expect(await t.run(ctx => ctx.db.query("workers").collect())).toHaveLength(1);
  });

  test("mixed targets, changed retry targets and stale approvals cannot create or rebind a worker", async () => {
    const { t, post, workerId, body, admin } = await enrollSetup();
    const request = body();
    const mixed = { id: workerId, new: { name: "Worker 1" } };
    expect((await post("/enroll/revision", { ...request, worker: mixed })).status).toBe(400);
    const { pendingId } = (await post("/enroll/revision", request)).body;
    expect((await post("/enroll/revision", { ...request, worker: { new: mixed.new } })).status).toBe(400);
    await admin.as.mutation(api.workers.update, { workerId, expectedSequence: 1, department: "Mill" });
    await expectCode(admin.as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId }), "INVALID_ARGUMENT");
    await admin.as.mutation(api.workers.setActive, { workerId, active: false });
    expect((await post("/enroll/revision", body({ worker: mixed }))).status).toBe(400);
    expect(await t.run(ctx => ctx.db.query("workers").collect())).toEqual([
      expect.objectContaining({ _id: workerId, department: "Mill", active: false, template: null }),
    ]);
  });

  test("a kiosk enrollment is pending: not in the roster, replay returns the same result; template errors as before", async () => {
    const { t, post, workerId, body, sup, admin, rosterTemplates, pendingRow } = await enrollSetup();
    const b = body();
    const first = await post("/enroll/revision", b);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ status: "pending", workerId, pendingId: expect.any(String), message: expect.stringContaining("approval") });
    expect(first.body.expiresAt - Date.now()).toBeGreaterThan(C.enrollment.kioskApprovalDays * 86_400_000 - 60_000);
    expect((await post("/enroll/revision", b)).body).toEqual(first.body);
    expect((await t.run((ctx) => ctx.db.query("pendingEnrollments").collect())).length).toBe(1);
    expect((await t.run((ctx) => ctx.db.get(workerId)))!.template).toBeNull();
    expect(await rosterTemplates()).toEqual({ [workerId]: null });
    expect(await pendingRow(first.body.pendingId)).toMatchObject({ supervisorId: sup.memberId, template: { modelVersion: C.face.modelVersion } });

    const workersBefore = (await t.run((ctx) => ctx.db.query("workers").collect())).length;
    const created = await post("/enroll/revision", body({ worker: { new: { name: " Nia New ", employeeId: "e9", department: "Paint" } } }));
    expect(created.body).toMatchObject({ status: "pending", workerId: null });
    expect(await pendingRow(created.body.pendingId)).toMatchObject({ newWorker: { name: "Nia New", employeeId: "E9", department: "Paint" } });
    expect((await t.run((ctx) => ctx.db.query("workers").collect())).length).toBe(workersBefore);
    await admin.as.mutation(api.workers.create, { name: "Holder", employeeId: "E8", department: "Paint" });
    const taken = await post("/enroll/revision", body({ worker: { new: { name: "Other", employeeId: "e8", department: "Paint" } } }));
    expect([taken.status, taken.body.error.code]).toEqual([409, "EMPLOYEE_ID_TAKEN"]);
    expect((await post("/enroll/revision", body({ modelVersion: "other" }))).body.error.code).toBe("MODEL_VERSION_MISMATCH");
    expect((await post("/enroll/revision", body({ consentAgeMs: C.enrollment.consentMaxAgeMs + 1 }))).status).toBe(422);
    const bad = await post("/enroll/revision", body({ embeddings: [unit(1), unit(2), unit(3)].map(embeddingToBase64) }));
    expect(bad.status).toBe(422);
    expect(bad.body.error).toMatchObject({ code: "QUALITY_REJECTED", details: { keptIndexes: [], disagreeingPairs: expect.any(Array) } });
    expect((await post("/enroll/revision", body({ embeddings: ["AAAA"] }))).status).toBe(400);
    expect((await t.run((ctx) => ctx.db.query("pendingEnrollments").collect())).length).toBe(2);
    const audit = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(audit.filter((a) => a.action === "kioskEnrollments.submit" && a.actorKind === "kiosk")).toHaveLength(2);
    expect(audit.filter((a) => a.action === "workers.saveTemplate")).toHaveLength(0);
  });

  test("approval by another member creates the worker with the kiosk's template; the PIN's supervisor cannot approve", async () => {
    const { t, post, body, sup, admin, kioskId, rosterTemplates, pendingRow } = await enrollSetup();
    const res = await post("/enroll/revision", body({ worker: { new: { name: "Nia New", employeeId: "E9", department: "Paint" } } }));
    const pendingId = res.body.pendingId as Id<"pendingEnrollments">;
    const viewer = await addMember(t, "viewer");
    await expectCode(viewer.as.query(api.kioskEnrollments.list, {}), "FORBIDDEN");
    await expectCode(viewer.as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId }), "FORBIDDEN");
    expect(await sup.as.query(api.kioskEnrollments.list, {})).toEqual([expect.objectContaining({ pendingId, canApprove: false })]);
    await expectCode(sup.as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId }), "FORBIDDEN");
    expect(await admin.as.query(api.kioskEnrollments.list, {})).toEqual([{
      pendingId, workerId: null, isNew: true, name: "Nia New", employeeId: "E9", department: "Paint", kioskName: "Kiosk in",
      supervisorName: expect.any(String), submittedAt: expect.any(Number), expiresAt: res.body.expiresAt, canApprove: true,
    }]);

    const counter = async () => (await t.run((ctx) => ctx.db.query("rosterCounter").first()))!.value;
    const before = await counter();
    const { workerId } = await admin.as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId });
    const w = (await t.run((ctx) => ctx.db.get(workerId)))!;
    expect(w).toMatchObject({ name: "Nia New", employeeId: "E9", department: "Paint", active: true });
    expect(w.template).toMatchObject({ via: "kiosk", consentBy: sup.memberId, kioskId, modelVersion: C.face.modelVersion });
    expect(w.rosterSequence).toBeGreaterThan(before);
    expect(await counter()).toBe(w.rosterSequence);
    expect((await rosterTemplates())[workerId]![7]).toBeGreaterThan(0.9);
    expect(await pendingRow(pendingId)).toMatchObject({ status: "approved", template: null, workerId, decidedBy: admin.memberId });
    expect(await admin.as.query(api.kioskEnrollments.list, {})).toEqual([]);
    await expectCode(admin.as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId }), "INVALID_ARGUMENT");
    const audit = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(audit.find((a) => a.action === "kioskEnrollments.approve")).toMatchObject({ actorMemberId: admin.memberId, targetId: pendingId });
  });

  test("a re-enroll keeps the old template until approval; reject discards the scans", async () => {
    const { t, post, workerId, body, sup, admin, rosterTemplates, pendingRow } = await enrollSetup(unit(3));
    const other = await addMember(t, "supervisor");
    const seq = (await t.run((ctx) => ctx.db.get(workerId)))!.rosterSequence;
    const first = (await post("/enroll/revision", body())).body.pendingId as Id<"pendingEnrollments">;
    expect((await t.run((ctx) => ctx.db.get(workerId)))!).toMatchObject({ rosterSequence: seq, template: { embedding: unit(3) } });
    expect((await rosterTemplates())[workerId]![3]).toBeGreaterThan(0.99);

    await other.as.mutation(api.kioskEnrollments.reject, { pendingId: first });
    expect(await pendingRow(first)).toMatchObject({ status: "rejected", template: null, decidedBy: other.memberId });
    await expectCode(admin.as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId: first }), "INVALID_ARGUMENT");
    expect((await t.run((ctx) => ctx.db.get(workerId)))!.template!.embedding).toEqual(unit(3));

    const second = (await post("/enroll/revision", body())).body.pendingId as Id<"pendingEnrollments">;
    await other.as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId: second });
    const w = (await t.run((ctx) => ctx.db.get(workerId)))!;
    expect(w.template).toMatchObject({ via: "kiosk", consentBy: sup.memberId });
    expect(w.template!.embedding[7]).toBeGreaterThan(0.9);
    expect(w.rosterSequence).toBeGreaterThan(seq);
    const actions = (await t.run((ctx) => ctx.db.query("auditLog").collect())).map((a) => a.action);
    expect(actions.filter((a) => a.startsWith("kioskEnrollments."))).toEqual([
      "kioskEnrollments.submit", "kioskEnrollments.reject", "kioskEnrollments.submit", "kioskEnrollments.approve",
    ]);
  });

  test("a biometric purge cancels pending kiosk enrollments; after reactivation the old one still cannot be approved", async () => {
    const { t, post, workerId, body, admin, pendingRow } = await enrollSetup(unit(3));
    const pendingId = (await post("/enroll/revision", body())).body.pendingId as Id<"pendingEnrollments">;
    await admin.as.mutation(api.workers.purgeBiometrics, { workerId, reason: "Asked for deletion" });
    expect(await pendingRow(pendingId)).toMatchObject({ status: "rejected", template: null, decidedBy: admin.memberId });
    expect(await admin.as.query(api.kioskEnrollments.list, {})).toEqual([]);
    const audit = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(audit.find((a) => a.action === "kioskEnrollments.cancel")).toMatchObject({ actorMemberId: admin.memberId, targetId: pendingId });

    await admin.as.mutation(api.workers.setActive, { workerId, active: true });
    const other = await addMember(t, "admin");
    await expectCode(other.as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId }), "INVALID_ARGUMENT");
    expect((await t.run((ctx) => ctx.db.get(workerId)))!.template).toBeNull();
  });

  test("expired enrollments cannot be approved and the cron discards them", async () => {
    const { t, post, body, admin, pendingRow } = await enrollSetup();
    const pendingId = (await post("/enroll/revision", body())).body.pendingId as Id<"pendingEnrollments">;
    const fresh = (await post("/enroll/revision", body())).body.pendingId as Id<"pendingEnrollments">;
    await t.run((ctx) => ctx.db.patch(pendingId, { expiresAt: Date.now() - 1 }));
    await expectCode(admin.as.mutation(api.kioskEnrollments.approve, { identityVerified: true, pendingId }), "INVALID_ARGUMENT");
    await t.mutation(internal.kioskEnrollments.expire, {});
    expect(await pendingRow(pendingId)).toMatchObject({ status: "expired", template: null });
    expect(await pendingRow(fresh)).toMatchObject({ status: "awaiting_review" });
    expect((await admin.as.query(api.kioskEnrollments.list, {})).map((p) => p.pendingId)).toEqual([fresh]);
    const audit = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(audit.find((a) => a.action === "kioskEnrollments.expire")).toMatchObject({ actorKind: "system", targetId: pendingId });
  });

  test("browser enrollment by a signed-in member stays immediate", async () => {
    const { t, workerId, sup, rosterTemplates } = await enrollSetup();
    await sup.as.mutation(api.workers.saveTemplate, { workerId, expectedSequence: 1, modelVersion: C.face.modelVersion, embeddings: [unit(7), unit(7, 0.1), unit(7, 0.05)], consentAgeMs: 1000 });
    expect((await t.run((ctx) => ctx.db.get(workerId)))!.template).toMatchObject({ via: "dashboard", consentBy: sup.memberId, kioskId: null });
    expect((await rosterTemplates())[workerId]![7]).toBeGreaterThan(0.9);
    expect(await t.run((ctx) => ctx.db.query("pendingEnrollments").collect())).toEqual([]);
  });

  test("replays need the PIN and the same kiosk; bad consent stores nothing; a vanished supervisor is 403 (S11)", async () => {
    const { t, post, body, sup } = await enrollSetup();
    const b = body();
    const first = await post("/enroll/revision", b);
    expect(first.status).toBe(200);
    expect((await post("/enroll/revision", { ...b, supervisorPin: "000000" })).body.error.code).toBe("PIN_INVALID");
    const second = await addKiosk(t);
    const other = kioskFetch(t, second.token);
    expect((await other("/enroll/revision", b)).status).toBe(400);
    const elsewhere = await other("/enroll/revision", { ...b, kioskId: second.kioskId, worker: { new: { name: "Copy", employeeId: null, department: "" } } });
    expect(elsewhere.body).toMatchObject({ status: "pending", workerId: null });
    expect(elsewhere.body.pendingId).not.toBe(first.body.pendingId);
    const pending = async () => (await t.run((ctx) => ctx.db.query("pendingEnrollments").collect())).length;
    const before = await pending();
    const noConsent = await post("/enroll/revision", body({ worker: { new: { name: "Nobody", department: "" } }, consentAgeMs: undefined }));
    expect(noConsent.status).toBe(400);
    expect(await pending()).toBe(before);
    await t.run((ctx) => ctx.db.patch(sup.memberId, { active: false }));
    const gone = await t.mutation(internal.kioskApi.enrollFinish, {
      tokenHash: (await t.run((ctx) => ctx.db.query("kiosks").first()))!.credentialHash!, clockMs: Date.now(), body: body(), pinOk: true, checkedPinHash: "synthetic", embeddings: [],
    });
    expect(gone).toMatchObject({ status: 403, body: { error: { code: "PIN_INVALID" } } });
  });

  test("wrong PINs: 403, then 429 lockout after 5 that blocks even the right PIN until it expires", async () => {
    const { t, post, sup, body } = await enrollSetup();
    const statuses: number[] = [];
    for (let i = 0; i < C.pin.maxFailedAttempts; i++) statuses.push((await post("/enroll/revision", body({ supervisorPin: "000000" }))).status);
    expect(statuses).toEqual([403, 403, 403, 403, 429]);
    expect((await post("/enroll/revision", body())).body.error.code).toBe("PIN_LOCKED");
    const [locked] = await t.run((ctx) => ctx.db.query("kioskPinFailures").collect());
    expect(locked).toMatchObject({ memberId: sup.memberId, lockouts: 1 });
    expect(locked.lockedUntil! - Date.now()).toBeGreaterThan(C.pin.lockoutSeconds * 1000 - 5000);
    // the lockout is this kiosk's only: the same supervisor enrolls elsewhere
    const away = await addKiosk(t);
    expect((await kioskFetch(t, away.token)("/enroll/revision", body({ kioskId: away.kioskId }))).status).toBe(200);
    await t.run((ctx) => ctx.db.patch(locked._id, { lockedUntil: Date.now() - 1 }));
    expect((await post("/enroll/revision", body())).status).toBe(200);
    expect(await t.run((ctx) => ctx.db.query("kioskPinFailures").collect())).toEqual([]);
    expect((await post("/enroll/revision", body({ supervisorId: "jd7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }))).status).toBe(403);
  });
});

describe("devtools.seedE2E", () => {
  test("re-seeding a reused backend retires the earlier seed, so the kiosk sees one template and one kiosk", async () => {
    const t = setup();
    process.env.FWG_DEV_TOOLS = "1";
    try {
      const first = await t.mutation(internal.devtools.seedE2E, { workerName: "E2E Worker", embedding: unit(5) });
      const second = await t.mutation(internal.devtools.seedE2E, { workerName: "E2E Worker", embedding: unit(5) });
      const roster = await kioskFetch(t, second.token)("/roster", { cursor: null });
      const enrolled = roster.body.workers.filter((w: { template: unknown }) => w.template);
      expect(enrolled.map((w: { id: string }) => w.id)).toEqual([second.workerId]);
      expect((await kioskFetch(t, first.token)("/heartbeat", { ntpSynced: true, health: HEALTH })).status).toBe(401);
      expect(await t.run((ctx) => ctx.db.get(first.workerId))).toMatchObject({ active: false });
    } finally {
      delete process.env.FWG_DEV_TOOLS;
    }
  });
});
