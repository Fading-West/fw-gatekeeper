// Synthetic registered handlers and the in-memory HTTP router only.
import { afterEach, expect, test, vi } from "vitest";
import { C } from "../domain/constants";
import { factoryDateOf } from "../domain/time";
import { api, internal } from "./_generated/api";
import { bumpRoster, rosterCounter } from "./lib";
import { addKiosk, addMember, addWorker, expectCode, kioskFetch, manualRow, setPin, setup, useSealingKey } from "./test.helpers";

const health = {
  cameraOk: true, modelOk: true, livenessAvailable: false, rosterSize: 1, queuedPunches: 1, queuedAttempts: 0,
  quarantinedPunches: 0, lastScanAt: null, degraded: [], softwareVersion: "synthetic", modelVersion: C.face.modelVersion,
};
afterEach(() => { vi.useRealTimers(); useSealingKey(false); });

async function device() {
  const t = setup({ transactionLimits: true });
  const admin = await addMember(t, "admin");
  const workerId = await addWorker(t);
  const { kioskId, token } = await addKiosk(t);
  const post = kioskFetch(t, token);
  const list = async () => (await admin.as.query(api.kiosks.list, {}))[0];
  const purge = () => admin.as.mutation(api.workers.purgeBiometrics, { workerId, reason: "Synthetic regression" });
  const read = () => t.run(ctx => ctx.db.get(kioskId));
  const heartbeat = async () => (await post("/heartbeat", { health, ntpSynced: true })).body;
  const checkStatus = async (expected: "pending" | "current" | "conflict" | "unauthorized") => {
    const date = factoryDateOf(Date.now(), C.factory.defaultTimezone);
    const today = await admin.as.query(api.today.get, { date });
    expect(today.kiosks[0].rosterStatus).toBe(expected);
    expect((await list()).rosterStatus).toBe(expected);
  };
  return { t, admin, workerId, kioskId, post, list, read, purge, heartbeat, checkStatus };
}

test.each(["heartbeat", "full", "unobserved"] as const)("ahead acknowledgment stays blocked after catch-up (%s)", async route => {
  const d = await device();
  await d.t.run(ctx => ctx.db.patch(d.kioskId, { rosterAppliedSequence: 2 }));
  await d.checkStatus("conflict");
  if (route === "heartbeat") expect((await d.heartbeat()).rosterAppliedSequence).toBeNull();
  if (route === "full") expect((await d.post("/roster", { full: true, cursor: null })).status).toBe(409);
  if (route !== "unobserved") expect((await d.read())?.rosterConflict?.head).toBe(1);
  await d.purge();
  expect(await d.read()).toMatchObject({ rosterAppliedSequence: 2, rosterConflict: { head: 1 } });
  await d.checkStatus("conflict");
  expect(await d.heartbeat()).toMatchObject({ rosterSequence: 2, rosterAppliedSequence: null });
  expect(await d.list()).toMatchObject({ rosterStatus: "conflict", rosterAppliedSequence: null, purgePending: true });
  const date = factoryDateOf(Date.now(), C.factory.defaultTimezone);
  expect((await d.admin.as.query(api.today.get, { date })).attention).toContainEqual(expect.objectContaining({ kind: "purge", count: 1 }));
  await d.t.run(ctx => bumpRoster(ctx));
  await d.checkStatus("conflict");
  for (const full of [true, false]) expect((await d.post("/roster", { full, cursor: null })).status).toBe(409);
  expect((await d.list()).purgePending).toBe(true);
});

test.each([true, false])("a future receipt cannot revive after catch-up (ack tried first %s)", async tried => {
  const d = await device();
  const pendingReceipt = { id: "r_future", sequence: 2, sinceSequence: 1, issuedAt: Date.now(), continuation: null };
  await d.t.run(ctx => ctx.db.patch(d.kioskId, { rosterAppliedSequence: 1, pendingReceipt }));
  const ack = () => d.post("/roster/ack", { receiptId: pendingReceipt.id });
  await d.checkStatus("conflict");
  if (tried) expect((await ack()).status).toBe(409);
  await d.purge();
  await d.checkStatus("conflict");
  expect((await ack()).status).toBe(409);
  expect((await d.post("/roster", { cursor: null })).status).toBe(409);
  expect(await d.read()).toMatchObject({ rosterConflict: { head: 1 }, rosterAppliedSequence: 1, pendingReceipt });
  expect((await d.list()).purgePending).toBe(true);
});

test("marker rolls back with an aborted batch and is set at the crossing on retry", async () => {
  const d = await device();
  await d.t.run(ctx => ctx.db.patch(d.kioskId, { rosterAppliedSequence: 3 }));
  await expect(d.t.run(async ctx => {
    await bumpRoster(ctx);
    await bumpRoster(ctx);
    throw new Error("abort batch");
  })).rejects.toThrow("abort batch");
  expect((await d.read())?.rosterConflict).toBeUndefined();
  expect((await d.t.run(rosterCounter)).value).toBe(1);
  await d.t.run(async ctx => { for (let i = 0; i < 3; i++) await bumpRoster(ctx); });
  expect((await d.read())?.rosterConflict?.head).toBe(2);
});

test("blocked roster still accepts a delayed manual punch exactly once", async () => {
  const d = await device();
  await d.t.run(ctx => ctx.db.patch(d.kioskId, { rosterAppliedSequence: 2 }));
  expect((await d.post("/roster", { cursor: null })).status).toBe(409);
  // Manual punches carry the supervisor's PIN sealed to the server (R-PUNCH-04).
  useSealingKey();
  await setPin(d.admin);
  const row = await manualRow(d.kioskId, d.workerId, "in", Date.now(), d.admin.memberId);
  for (const status of ["created", "duplicate"]) {
    expect((await d.post("/punches", { punches: [row] })).body.results[0].status).toBe(status);
  }
  expect(await d.t.run(ctx => ctx.db.query("punches").collect())).toMatchObject([{ idempotencyKey: row.key, workerId: d.workerId }]);
  expect((await d.read())?.rosterConflict).toBeDefined();
});

test("purge on last page needs the exact ordered cursor chain and one successful ack", async () => {
  const d = await device();
  // Force three pages with the purged row last.
  for (let i = 0; i < 2 * C.kioskProtocol.rosterPageSize; i++) await addWorker(d.t);
  await d.purge();
  const first = (await d.post("/roster", { full: true, cursor: null })).body;
  const receiptId = first.receipt.id;
  const page = (cursor: string) => d.post("/roster", { receiptId, cursor });
  const ack = () => d.post("/roster/ack", { receiptId });
  expect(first.done).toBe(false);
  expect((await ack()).status).toBe(409);
  expect((await page("c_999999")).status).toBe(409);
  const second = (await page(first.cursor)).body;
  expect(second.done).toBe(false);
  expect((await page(first.cursor)).status).toBe(409);
  expect((await ack()).status).toBe(409);
  expect((await d.list()).purgePending).toBe(true);
  const final = (await page(second.cursor)).body;
  expect(final).toMatchObject({ done: true, workers: [{ id: d.workerId, template: null, active: false }] });
  expect((await page(second.cursor)).status).toBe(409);
  expect((await d.list()).purgePending).toBe(true);
  expect((await Promise.all([ack(), ack()])).map(x => x.status).sort()).toEqual([200, 409]);
  expect((await d.list()).purgePending).toBe(false);
});

test("old receipts lack final-page proof, fresh empty deltas can complete", async () => {
  const d = await device();
  await d.t.run(ctx => ctx.db.patch(d.kioskId, { rosterAppliedSequence: 1,
    pendingReceipt: { id: "legacy", sequence: 1, sinceSequence: null, issuedAt: Date.now() } }));
  expect((await d.post("/roster/ack", { receiptId: "legacy" })).status).toBe(409);
  expect((await d.post("/roster", { receiptId: "legacy", cursor: "c_1" })).status).toBe(409);
  await d.checkStatus("pending");
  const fresh = (await d.post("/roster", { cursor: null })).body;
  expect(fresh).toMatchObject({ done: true, mode: "full" });
  expect((await d.post("/roster/ack", { receiptId: fresh.receipt.id })).status).toBe(200);
  const delta = (await d.post("/roster", { cursor: null })).body;
  expect(delta).toMatchObject({ done: true, workers: [], mode: "delta" });
  await d.checkStatus("pending");
  expect((await d.post("/roster/ack", { receiptId: delta.receipt.id })).status).toBe(200);
  await d.checkStatus("current");
});

test.each([0, -1])("member writes check the session deadline before cleanup (%i ms)", async remaining => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const d = await device();
  const { as, sessionId } = d.admin;
  await d.t.run(ctx => ctx.db.patch(sessionId, { expirationTime: Date.now() + remaining }));
  const before = await d.t.run(ctx => ctx.db.get(d.workerId));
  await expectCode(as.mutation(api.workers.deactivateReviewed, { workerId: d.workerId, expectedRosterSequence: 1 }), "UNAUTHENTICATED");
  await expectCode(as.query(api.workers.list, { includeInactive: true }), "UNAUTHENTICATED");
  await expectCode(as.mutation(api.workers.setActive, { workerId: d.workerId, active: false }), "UNAUTHENTICATED");
  await expectCode(as.mutation(api.workers.update, { workerId: d.workerId, expectedSequence: 1, department: "Test" }), "UNAUTHENTICATED");
  await expectCode(d.purge(), "UNAUTHENTICATED");
  await expectCode(as.query(internal.members.authorize, { roles: ["admin"] }), "UNAUTHENTICATED");
  expect(await d.t.run(ctx => ctx.db.get(d.workerId))).toEqual(before);
  expect((await d.t.run(rosterCounter)).value).toBe(1);
  expect(await d.t.run(ctx => ctx.db.query("auditLog").first())).toBeNull();
});

test("a same-head full refresh needs all pages and its own ack, even after a heartbeat", async () => {
  const d = await device();
  for (let i = 0; i < C.kioskProtocol.rosterPageSize; i++) await addWorker(d.t);
  await d.purge();
  const start = async (full = false) => (await d.post("/roster", { cursor: null, full })).body;
  const finish = async (receiptId: string, cursor: string) =>
    expect((await d.post("/roster", { receiptId, cursor })).body.done).toBe(true);
  const ack = async (receiptId: string) => (await d.post("/roster/ack", { receiptId })).status;
  const initial = await start(true);
  await finish(initial.receipt.id, initial.cursor);
  expect(await ack(initial.receipt.id)).toBe(200);
  await d.checkStatus("current");
  const partial = await start(true);
  expect(partial.done).toBe(false);
  expect(await ack(partial.receipt.id)).toBe(409);
  await d.checkStatus("pending");
  expect((await d.heartbeat()).rosterAppliedSequence).toBeNull();
  expect(await d.list()).toMatchObject({ rosterAppliedSequence: null, purgePending: true });
  const retry = await start();
  expect(retry).toMatchObject({ mode: "full", done: false });
  await finish(retry.receipt.id, retry.cursor);
  await d.checkStatus("pending");
  expect(await ack(partial.receipt.id)).toBe(409);
  await d.checkStatus("pending");
  expect(await ack(retry.receipt.id)).toBe(200);
  await d.checkStatus("current");
  expect((await d.list()).purgePending).toBe(false);
});

test("a replacement credential cannot inherit confirmation or finish an old receipt", async () => {
  const d = await device();
  const first = (await d.post("/roster", { cursor: null })).body;
  expect((await d.post("/roster/ack", { receiptId: first.receipt.id })).status).toBe(200);
  await d.checkStatus("current");
  const old = (await d.post("/roster", { cursor: null })).body;
  const { token } = await d.admin.as.action(api.kiosks.issueCredential, { kioskId: d.kioskId });
  const post = kioskFetch(d.t, token);
  expect((await post("/roster/ack", { receiptId: old.receipt.id })).status).toBe(409);
  await d.checkStatus("pending");
  const fresh = (await post("/roster", { cursor: null })).body;
  expect(fresh.mode).toBe("full");
  expect((await post("/roster/ack", { receiptId: fresh.receipt.id })).status).toBe(200);
  await d.checkStatus("current");
});
