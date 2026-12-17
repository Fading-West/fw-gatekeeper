// All records and fake HTTP requests exist only inside convex-test.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { signedEvidence } from "../domain/closeout";
import { hoursCsv as formatHours } from "../domain/csv";
import { api } from "./_generated/api";
import { addKiosk, addMember, addWorker, expectCode, kioskFetch, punchRow, setup } from "./test.helpers";

const date = "2026-12-17";
const start = Date.parse("2026-12-17T15:00:00Z");
const end = start + 8 * 3_600_000;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(end + 60_000);
  vi.stubEnv("FWG_REVIEW_WARNINGS", "1");
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

async function setupDay() {
  const t = setup();
  const worker = await addWorker(t, { name: "Synthetic worker" });
  const { as } = await addMember(t, "supervisor");
  const a = await addKiosk(t, "auto");
  const b = await addKiosk(t, "auto"); // Deliberately identical names, distinct device IDs.
  const post = (token: string) => async (row: ReturnType<typeof punchRow>) => {
    const response = await kioskFetch(t, token)("/punches", { punches: [row] });
    expect(response.status).toBe(200);
    return response.body.results[0];
  };
  const get = () => as.query(api.closeouts.get, { date });
  // One date with a handful of rows fits on the first page.
  const hours = async () => (await as.query(api.records.hours, { from: date, to: date })).rows;
  const warnings = (day = date, offset = 0) => as.query(api.records.reviewWarnings, { date: day, offset });
  const read = async () => ({
    day: await get(), hours: await hours(),
    raw: await t.run(ctx => ctx.db.query("punches").collect()),
    edits: await t.run(ctx => ctx.db.query("corrections").collect()),
    audit: await t.run(ctx => ctx.db.query("auditLog").collect()),
  });
  return { t, worker, as, devices: [a.kioskId, b.kioskId], a: post(a.token), b: post(b.token), get, hours, warnings, read };
}

test("off by default and limited to authorized reviewers", async () => {
  const d = await setupDay();
  vi.stubEnv("FWG_REVIEW_WARNINGS", undefined);
  expect(await d.warnings()).toEqual({ status: "disabled" });
  vi.stubEnv("FWG_REVIEW_WARNINGS", "1");
  const viewer = await addMember(d.t, "viewer");
  await expectCode(viewer.as.query(api.records.reviewWarnings, { date }), "FORBIDDEN");
  await expectCode(d.t.query(api.records.reviewWarnings, { date }), "UNAUTHENTICATED");
});

test("late arrival changes signed evidence without reopening, original retry keys survive", async () => {
  const d = await setupDay();
  const later = punchRow(d.worker, "in", end);
  const earlier = punchRow(d.worker, "in", start);
  const received = await d.b(later);
  const before = await d.get();
  await d.as.mutation(api.closeouts.save, {
    date, action: "complete", expectedRevision: null, notes: "Synthetic closeout",
    acknowledge: true, blockerDigest: before.blockerDigest, expectedReviewDigest: before.reviewDigest,
  });
  expect((await d.get()).evidence.status).toBe("unchanged");
  expect(await d.warnings()).toMatchObject({ total: 0 });
  vi.setSystemTime(end + 600_000);
  const late = await d.a(earlier);
  expect(await d.a(earlier)).toMatchObject({ status: "duplicate", punchId: late.punchId });
  expect(await d.b(later)).toMatchObject({ status: "duplicate", punchId: received.punchId });
  expect(await d.a({ ...earlier, type: "out" })).toMatchObject({ code: "KEY_CONFLICT" });
  const baseline = await d.read();
  expect(baseline.raw).toHaveLength(2);
  expect(baseline.raw).toEqual(expect.arrayContaining([
    expect.objectContaining({ kioskId: d.devices[0], occurredAt: start, receivedAt: end + 600_000, idempotencyKey: earlier.key }),
    expect.objectContaining({ kioskId: d.devices[1], occurredAt: end, receivedAt: end + 60_000, idempotencyKey: later.key }),
  ]));
  expect(baseline.raw.map(p => p.idempotencyKey).sort()).toEqual([earlier.key, later.key].sort());
  expect(baseline.day).toMatchObject({ status: "completed", revision: 1, evidence: { status: "changed" } });
  expect(baseline.hours[0]).toMatchObject({ hoursMs: null, withheld: expect.arrayContaining(["repeated_in"]) });
  expect(await d.warnings()).toMatchObject({ status: "ready", total: 1, rows: [{
    reason: "repeat", first: { ref: `p:${late.punchId}`, at: start, received: end + 600_000 },
    second: { ref: `p:${received.punchId}`, at: end, received: end + 60_000 },
  }] });
  expect(await d.read()).toEqual(baseline);
});

test.each([
  [60_000, "in", "quickRepeat"], [299_999, "out", "short"], [300_000, "out", null],
  [300_001, "out", null], [300_000, "in", "repeat"], [0, "in", "tie"],
] as const)("two kiosks, gap %i ms, second %s", async (gap, type, reason) => {
  const d = await setupDay();
  const a = punchRow(d.worker, "in", start);
  const b = punchRow(d.worker, type, start + gap, { key: a.key });
  const results = await Promise.all([d.a(a), d.b(b)]);
  expect(results.map(r => r.status)).toEqual(["created", "created"]);
  expect(results[0].punchId).not.toBe(results[1].punchId);
  const baseline = await d.read();
  const result = await d.warnings();
  expect(result).toMatchObject(reason ? { total: 1, rows: [{ reason }] } : { total: 0 });
  if (type === "out") expect(baseline.hours[0].hoursMs).toBe(gap);
  expect(await d.read()).toEqual(baseline);
});

test.each([[0, 1], [1, 0]])("16-hour window plus %i ms", async (extra, expected) => {
  const d = await setupDay();
  await d.b(punchRow(d.worker, "in", end));
  await d.a(punchRow(d.worker, "in", end - 16 * 3_600_000 - extra));
  expect(await d.warnings()).toMatchObject({ total: expected });
  expect((await d.read()).raw).toHaveLength(2);
});

test("cross-midnight pair belongs to the second day, void and reversal recompute it", async () => {
  const d = await setupDay();
  const midnight = Date.parse("2026-12-17T06:00:00Z");
  const b = await d.b(punchRow(d.worker, "in", midnight + 30_000));
  await d.a(punchRow(d.worker, "in", midnight - 30_000));
  expect(await d.warnings("2026-12-16")).toMatchObject({ total: 0 });
  expect(await d.warnings()).toMatchObject({ total: 1, rows: [{ reason: "quickRepeat" }] });
  const { correctionId } = await d.as.mutation(api.corrections.create, {
    date, workerId: d.worker, action: "void", punchId: b.punchId, reason: "Synthetic void",
  });
  expect(await d.warnings()).toMatchObject({ total: 0 });
  await d.as.mutation(api.corrections.reverse, { correctionId, reason: "Synthetic reversal" });
  expect(await d.warnings()).toMatchObject({ total: 1 });
});

test("same device and other workers never pair, suspect clock takes priority", async () => {
  const d = await setupDay();
  await d.a(punchRow(d.worker, "in", start));
  await d.b(punchRow(await addWorker(d.t), "in", start + 1));
  await d.a(punchRow(d.worker, "in", start + 2));
  expect(await d.warnings()).toMatchObject({ total: 0 });
  await d.b(punchRow(d.worker, "out", end, { clockSynced: false }));
  expect(await d.warnings()).toMatchObject({ total: 1, rows: [{ reason: "clock" }] });
});

test("late overnight exit changes the signed start day and keeps eight hours", async () => {
  const d = await setupDay();
  const at = Date.parse("2026-12-18T04:00:00Z");
  vi.setSystemTime(at);
  await d.a(punchRow(d.worker, "in", at));
  const preview = await d.get();
  await d.as.mutation(api.closeouts.save, { date, action: "complete", expectedRevision: null,
    acknowledge: true, notes: "Synthetic sign-off", blockerDigest: preview.blockerDigest, expectedReviewDigest: preview.reviewDigest });
  vi.setSystemTime(at + 9 * 3_600_000);
  await d.b(punchRow(d.worker, "out", at + 8 * 3_600_000));
  expect(await d.get()).toMatchObject({ status: "completed", evidence: { status: "changed", current: { crossDay: 1 } } });
  expect((await d.hours())[0].hoursMs).toBe(8 * 3_600_000);
  expect(await d.warnings("2026-12-18")).toMatchObject({ total: 0 });
});

test("pagination covers every pair and an oversized window returns no partial results", async () => {
  const d = await setupDay();
  for (let i = 0; i < 22; i++) await (i % 2 ? d.a : d.b)(punchRow(d.worker, "in", start + i * 1000));
  const first = await d.warnings();
  const next = await d.warnings(date, 20);
  if (first.status !== "ready" || next.status !== "ready") throw Error("Missing pages");
  expect(first.total).toBe(21);
  expect(first.rows).toHaveLength(20);
  expect(next.rows).toHaveLength(1);
  expect(new Set([...first.rows, ...next.rows].map(r => r.ref)).size).toBe(21);
  await d.t.run(async ctx => {
    const sample = (await ctx.db.query("punches").first())!;
    const { _id, _creationTime, ...row } = sample;
    expect(_id && _creationTime).toBeTruthy();
    for (let i = 0; i < 1979; i++) await ctx.db.insert("punches", { ...row, idempotencyKey: `extra-${i}` });
  });
  expect(await d.warnings()).toEqual({ status: "limit" });
});

type Day = Awaited<ReturnType<typeof setupDay>>;

async function completeDay(d: Day, expectedRevision: number | null = null) {
  const preview = await d.get();
  return d.as.mutation(api.closeouts.save, {
    date, action: "complete", expectedRevision, acknowledge: true,
    notes: "Synthetic closeout", blockerDigest: preview.blockerDigest, expectedReviewDigest: preview.reviewDigest,
  });
}

const signatures = (d: Day) => d.t.run(async ctx => ({
  signed: await ctx.db.query("closeouts").collect(),
  history: await ctx.db.query("closeoutHistory").collect(),
}));

const previousIn = Date.parse("2026-12-17T05:00:00Z"); // 23:00 on the prior factory date

test.each(["same", "different"] as const)("prior-day IN changes signed hours on the %s kiosk", async kiosk => {
  const d = await setupDay();
  await d.a(punchRow(d.worker, "in", start));
  await d.a(punchRow(d.worker, "out", end));
  await completeDay(d);
  const before = await d.read();
  const frozen = await signatures(d);
  expect(before.hours[0].hoursMs).toBe(28_800_000);
  expect(before.day.evidence).toMatchObject({ status: "unchanged", signed: { version: 3 } });
  const post = kiosk === "same" ? d.a : d.b;
  const row = punchRow(d.worker, "in", previousIn);
  const late = await post(row);
  expect(late.status).toBe("created");
  expect(await post(row)).toMatchObject({ status: "duplicate", punchId: late.punchId });
  const after = await d.read();
  expect(after.hours[0]).toMatchObject({ hoursMs: null, withheld: ["repeated_in"] });
  expect(after.day).toMatchObject({ status: "completed", revision: 1, evidence: {
    status: "changed", signed: { version: 3, punches: 2 }, current: { version: 3, punches: 2 },
  } });
  expect(await d.warnings()).toMatchObject({ total: kiosk === "same" ? 0 : 1 });
  expect(await d.read()).toEqual(after);
  expect(await signatures(d)).toEqual(frozen);
  expect(after.raw).toEqual(expect.arrayContaining(before.raw));
});

test("a late prior-day IN resolves an orphan and changes the signed export even with warnings off", async () => {
  vi.stubEnv("FWG_REVIEW_WARNINGS", undefined);
  const d = await setupDay();
  await d.a(punchRow(d.worker, "out", start));
  await d.a(punchRow(d.worker, "in", start + 3_600_000));
  await d.a(punchRow(d.worker, "out", end));
  await completeDay(d);
  const frozen = await signatures(d);
  expect((await d.hours())[0]).toMatchObject({ hoursMs: null, withheld: ["orphan_out"] });
  await d.b(punchRow(d.worker, "in", previousIn));
  const after = await d.read();
  expect(after.hours[0]).toMatchObject({ hoursMs: 25_200_000, withheld: [], overnightFrom: "2026-12-16" });
  expect(formatHours(after.hours, "America/Chicago")).toContain(",7.00,");
  expect(after.day).toMatchObject({ status: "completed", revision: 1, evidence: { status: "changed" } });
  expect(await d.warnings()).toEqual({ status: "disabled" });
  expect(await d.read()).toEqual(after);
  expect(await signatures(d)).toEqual(frozen);
});

test("legacy matches cannot certify hours, known changes survive, only a new completion writes v3", async () => {
  const d = await setupDay();
  await d.a(punchRow(d.worker, "in", start));
  await d.a(punchRow(d.worker, "out", end));
  await completeDay(d);
  // Seed a pre-upgrade snapshot and its matching immutable history in this fixture only.
  await d.t.run(async ctx => {
    const evidence = signedEvidence({ punches: await ctx.db.query("punches").collect(), corrections: [], crossDay: [] }, "legacy");
    await ctx.db.patch((await ctx.db.query("closeouts").unique())!._id, { evidence });
    await ctx.db.patch((await ctx.db.query("closeoutHistory").unique())!._id, { evidence });
  });
  const frozen = await signatures(d);
  const audit = (await d.read()).audit;
  expect((await d.get()).evidence).toEqual({ status: "not_applicable", reason: "legacy" });
  await completeDay(d, 1);
  expect((await d.read()).audit).toEqual(audit);
  await d.b(punchRow(d.worker, "in", previousIn));
  expect((await d.get()).evidence).toEqual({ status: "not_applicable", reason: "legacy" });
  await d.b(punchRow(d.worker, "out", end + 1000));
  expect((await d.get()).evidence).toMatchObject({ status: "changed", signed: { version: 2 }, current: { version: 2 } });
  expect(await signatures(d)).toEqual(frozen);
  await d.as.mutation(api.closeouts.save, { date, action: "reopen", expectedRevision: 1 });
  await completeDay(d, 2);
  const now = await signatures(d);
  expect(now.history).toEqual(expect.arrayContaining(frozen.history));
  expect(now.history).toHaveLength(3);
  expect(now.signed[0].evidence?.version).toBe(3);
  expect((await d.get()).evidence).toMatchObject({ status: "unchanged", signed: { version: 3 } });
});

test("a page revision catches both a skipped pair and a replacement at unchanged total", async () => {
  const d = await setupDay();
  const first = await d.a(punchRow(d.worker, "in", start));
  for (let i = 1; i < 23; i++) await (i % 2 ? d.b : d.a)(punchRow(d.worker, "in", start + i * 1000));
  const ready = async (offset: number) => {
    const page = await d.warnings(date, offset);
    if (page.status !== "ready") throw Error("Missing page");
    return page;
  };
  const before = await ready(0);
  const next = await ready(20);
  expect(before.revision).toMatch(/^[0-9a-f]{64}$/);
  expect(next.revision).toBe(before.revision);
  await d.as.mutation(api.corrections.create, {
    date, workerId: d.worker, action: "void", punchId: first.punchId, reason: "Synthetic void",
  });
  const shifted = await ready(20);
  expect(shifted.revision).not.toBe(before.revision);
  expect((await ready(0)).rows[19].ref).toBe(next.rows[0].ref);
  await d.b(punchRow(d.worker, "in", start + 23_000));
  const replacement = await ready(20);
  expect(replacement.total).toBe(before.total);
  expect(replacement.revision).not.toBe(before.revision);
  const restart = await ready(0);
  expect(restart.revision).toBe(replacement.revision);
  expect(new Set([...restart.rows, ...replacement.rows].map(r => r.ref)).size).toBe(before.total);
});

test("a change confined to the exported hours invalidates review even with identical counts and blockers", async () => {
  const d = await setupDay();
  await d.a(punchRow(d.worker, "in", start));
  await d.a(punchRow(d.worker, "out", end));
  const seen = await d.get();
  const viewer = await addMember(d.t, "viewer");
  expect((await viewer.as.query(api.closeouts.get, { date })).reviewDigest).toBeUndefined();
  // Isolate the projection used by records.hours from the other digest inputs.
  await d.t.run(async ctx => {
    const shift = (await ctx.db.query("shifts").withIndex("by_date", q => q.eq("factoryDate", date)).unique())!;
    await ctx.db.patch(shift._id, { hoursMs: shift.hoursMs! - 1 });
  });
  const fresh = await d.get();
  expect(fresh.current).toEqual(seen.current);
  expect(fresh.blockerDigest).toBe(seen.blockerDigest);
  expect(fresh.reviewDigest).not.toBe(seen.reviewDigest);
  const before = await signatures(d);
  await expectCode(d.as.mutation(api.closeouts.save, {
    date, action: "complete", expectedRevision: null, acknowledge: true, notes: "Reviewed",
    blockerDigest: seen.blockerDigest, expectedReviewDigest: seen.reviewDigest,
  }), "CLOSEOUT_REVIEW_CHANGED");
  expect(await signatures(d)).toEqual(before);
});
