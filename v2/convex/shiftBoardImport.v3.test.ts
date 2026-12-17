// Packet v3 regressions from the independent reviews. Synthetic, in-memory only.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { canonicalJson, sha256HexSync } from "../domain/digest";
import {
  deviceFreeDigest, directoryDigest, headerDigest, packetHeader, rowsDigest, SHIFTBOARD_MAX_ROWS, type ReviewedDirectory,
} from "../domain/shiftBoardImport";
import { api } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { insertKiosk } from "./kiosks";
import * as lib from "./lib";
import { approval, date, fixture, NO_SCHEDULES, readinessArgs, schedulesNow, synthetic, target } from "./shiftBoardImport.fixture";
import { addMember, addSchedule, expectCode, setup, type T } from "./test.helpers";

const ops = api.shiftBoardImport;
const clock = (time: string) => vi.setSystemTime(new Date(date + "T" + time + ":00-06:00"));
const pin = (digest?: string) => {
  vi.stubEnv("FWG_SHIFTBOARD_APPROVED_SHA256", digest);
  vi.stubEnv("FWG_SHIFTBOARD_DEVICE_FREE_SHA256", digest && deviceFreeDigest(digest, date));
};
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock("06:00");
  vi.stubEnv("CONVEX_CLOUD_URL", target.deployment);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

const everything = (t: T) => t.run(async ctx => ({
  workers: await ctx.db.query("workers").collect(),
  shifts: await ctx.db.query("shifts").collect(),
  ledger: await ctx.db.query("shiftBoardImports").collect(),
  audit: (await ctx.db.query("auditLog").collect()).filter(a => a.targetTable === "shiftBoardImports"),
  counter: await ctx.db.query("rosterCounter").collect(),
  exceptions: await ctx.db.query("exceptions").collect(),
}));

async function scenario(batch: ReviewedDirectory, opts: { limits?: boolean } = {}) {
  const t = setup({ transactionLimits: opts.limits ?? true });
  const admin = await addMember(t, "admin");
  const { as } = admin;
  const digest = directoryDigest(batch, target);
  pin(digest);
  const check = () => as.query(ops.readiness, readinessArgs(batch));
  const approve = async (expectedScheduleDigest?: string) =>
    as.mutation(ops.approve, approval(batch, expectedScheduleDigest ?? await schedulesNow(t)));
  const apply = async (approvalId: Id<"shiftBoardImports">, expectedScheduleDigest?: string) =>
    as.mutation(ops.apply, { approvalId, digest, batch, expectedScheduleDigest: expectedScheduleDigest ?? await schedulesNow(t) });
  const retire = (approvalId: Id<"shiftBoardImports">, expectedState: "approved" | "applied" = "applied") =>
    as.mutation(ops.retire, { approvalId, digest, expectedState, reason: "Synthetic recovery" });
  const receipt = (approvalId: Id<"shiftBoardImports">) => as.query(ops.receipt, { approvalId, digest });
  return { t, as, admin, digest, check, approve, apply, retire, receipt };
}

// ---------------------------------------------------------------- cohort size and provenance

test.each([159, 160])("%i rows without employee IDs succeed end-to-end and keep their workbook rows", async n => {
  const batch = synthetic(n, i => ({ active: i % 10 !== 0, sourceActive: null }));
  const d = await scenario(batch);
  expect(await d.check()).toMatchObject({ phase: "ready", reason: null, digest: d.digest });
  const id = await d.approve();
  const inactive = batch.rows.filter(r => !r.active).length;
  expect(await d.check()).toMatchObject({ phase: "approved", coverage: { scheduled: 0, unscheduled: n - inactive, inactive } });
  expect(await d.apply(id)).toEqual({ created: n, active: n - inactive, inactive });
  const r = await d.receipt(id);
  expect(r.intact).toBe(true);
  expect(r.bindings.map(b => [b.sourceId, b.sourceRow, b.approvedActive])).toEqual(batch.rows.map(x => [x.sourceId, x.sourceRow, x.active]));
  const s = await everything(d.t);
  expect(s.workers).toHaveLength(n);
  expect(s.workers.every(w => w.employeeId === null)).toBe(true);
  expect(s.ledger[0]).toMatchObject({ version: 3, count: n, source: batch.source, rowsHash: rowsDigest(batch.rows) });
  expect(await d.check()).toMatchObject({ phase: "applied", approvalId: id });
});

function roster(b: ReviewedDirectory) {
  b.source.sheet = "Roster";
  for (const r of b.rows) r.sourceId = "Roster!" + r.sourceRow;
}

test("the canonical Roster control is accepted, so the alias cases below fail only on the alias", async () => {
  const batch = synthetic(6);
  roster(batch);
  const d = await scenario(batch);
  expect((await d.apply(await d.approve())).created).toBe(6);
});

test.each([
  ["duplicate sourceRow", (b: ReviewedDirectory) => { b.rows[1].sourceRow = b.rows[0].sourceRow; }],
  ["descending sourceRow", (b: ReviewedDirectory) => { [b.rows[0].sourceRow, b.rows[1].sourceRow] = [b.rows[1].sourceRow, b.rows[0].sourceRow]; }],
  ["case alias", (b: ReviewedDirectory) => { b.rows[0].sourceId = "Sheet 1!2"; b.rows[1].sourceId = "sheet 1!2"; }],
  ["spacing alias", (b: ReviewedDirectory) => { b.rows[0].sourceId = "Sheet 1!2"; b.rows[1].sourceId = "Sheet  1!2"; }],
  // Reviewer locator probes: a reference with "!" must be exactly "<sheet>!<sourceRow>"; folded aliases collide.
  ["quoted absolute A1 reference", (b: ReviewedDirectory) => { b.rows[1].sourceId = "'Synthetic'!$A$3"; }],
  ["A1-style reference", (b: ReviewedDirectory) => { b.rows[1].sourceId = "Synthetic!A3"; }],
  ["zero-padded row reference", (b: ReviewedDirectory) => { b.rows[1].sourceId = "Synthetic!03"; }],
  ["full-width row reference", (b: ReviewedDirectory) => { b.rows[1].sourceId = "Synthetic!\uff13"; }],
  ["sheet case variant", (b: ReviewedDirectory) => { b.rows[1].sourceId = "synthetic!3"; }],
  ["reference to another row", (b: ReviewedDirectory) => { b.rows[1].sourceId = "Synthetic!2"; }],
  ["composed vs decomposed opaque IDs", (b: ReviewedDirectory) => { b.rows[0].sourceId = "Jos\u00e9"; b.rows[1].sourceId = "Jose\u0301"; }],
  // Reviewer's exact cases on 79465fe: one sheet reference padded or spaced on a distinct physical row.
  // Every other row stays canonical for sheet "Roster", so only the alias can cause the refusal.
  ["Roster!02 beside Roster!2", (b: ReviewedDirectory) => { roster(b); b.rows[3].sourceId = "Roster!02"; }],
  ["Roster! 02 beside Roster!2", (b: ReviewedDirectory) => { roster(b); b.rows[3].sourceId = "Roster! 02"; }],
  // Reviewer's exact case on a54f57d: full-width separator U+FF01, plus other look-alike separators.
  ["Roster\uff0102 beside Roster!2", (b: ReviewedDirectory) => { roster(b); b.rows[3].sourceId = "Roster\uff0102"; }],
  ["Roster\ufe5702 beside Roster!2", (b: ReviewedDirectory) => { roster(b); b.rows[3].sourceId = "Roster\ufe5702"; }],
  ["Roster\u01c302 beside Roster!2", (b: ReviewedDirectory) => { roster(b); b.rows[3].sourceId = "Roster\u01c302"; }],
  ["count above rows", (b: ReviewedDirectory) => { b.count = b.rows.length + 1; }],
  ["count above capacity", (b: ReviewedDirectory) => { b.count = SHIFTBOARD_MAX_ROWS + 1; }],
])("%s is rejected with no writes", async (_name, change) => {
  const batch = synthetic(6);
  change(batch);
  const d = await scenario(batch);
  await expectCode(d.approve(), "INVALID_ARGUMENT");
  expect(await everything(d.t)).toEqual({ workers: [], shifts: [], ledger: [], audit: [], counter: [], exceptions: [] });
});

test("a header with no valid provenance or count is reported invalid without a digest", async () => {
  const d = await scenario(synthetic(3));
  const args = readinessArgs(synthetic(3));
  for (const header of [
    { ...args.header, count: 0 }, { ...args.header, count: 1.5 }, { ...args.header, count: SHIFTBOARD_MAX_ROWS + 1 },
    { ...args.header, source: { ...args.header.source, sheet: "a/b" } }, { ...args.header, source: { ...args.header.source, workbookSha256: "x" } },
    { ...args.header, asOf: "16/12/2026" }, { ...args.header, reviewer: " " },
  ]) {
    expect(await d.as.query(ops.readiness, { header, rowsHash: args.rowsHash })).toEqual({
      phase: "blocked", reason: "invalid", approvalId: null, digest: null, target, scheduleDigest: null, coverage: null,
    });
  }
});

// ---------------------------------------------------------------- readiness freshness

test("copied pins on another deployment are not enabled there, and approval fails without writes", async () => {
  const batch = synthetic(4);
  const d = await scenario(batch);
  const other = { ...target, deployment: "https://synthetic-b.convex.cloud" };
  vi.stubEnv("CONVEX_CLOUD_URL", other.deployment);
  expect(await d.check()).toMatchObject({ phase: "blocked", reason: "not-enabled", digest: directoryDigest(batch, other), target: other });
  await expectCode(d.approve(), "INVALID_ARGUMENT");
  await expectCode(d.as.mutation(ops.approve, approval(batch, NO_SCHEDULES, other)), "FORBIDDEN");
  expect((await everything(d.t)).ledger).toHaveLength(0);
});

test("a cancelled review is consumed, and a different current review occupies the slot", async () => {
  const batch = synthetic(4);
  const d = await scenario(batch);
  const id = await d.approve();
  expect(await d.retire(id, "approved")).toEqual({ deactivated: 0 });
  expect(await d.check()).toMatchObject({ phase: "blocked", reason: "consumed", approvalId: null, digest: d.digest });
  await expectCode(d.approve(), "INVALID_ARGUMENT");
  const replacement = { ...batch, reviewHash: sha256HexSync("replacement review") };
  const next = approval(replacement);
  pin(next.digest);
  const nextId = await d.as.mutation(ops.approve, next);
  expect(await d.as.query(ops.readiness, readinessArgs(replacement))).toMatchObject({ phase: "approved", approvalId: nextId });
  expect(await d.check()).toMatchObject({ phase: "blocked", reason: "consumed" });
  const third = { ...batch, reviewHash: sha256HexSync("third review") };
  pin(directoryDigest(third, target));
  expect(await d.as.query(ops.readiness, readinessArgs(third))).toMatchObject({ phase: "blocked", reason: "occupied" });
  expect((await everything(d.t)).workers).toHaveLength(0);
});

test("readiness returns deterministic refusals for date, device verification, quiet target, receipt and retirement", async () => {
  const batch = synthetic(4);
  const d = await scenario(batch);
  vi.stubEnv("FWG_SHIFTBOARD_DEVICE_FREE_SHA256", undefined);
  expect(await d.check()).toMatchObject({ phase: "blocked", reason: "device-free" });
  pin(d.digest);
  vi.setSystemTime(new Date("2026-12-17T00:30:00-06:00"));
  expect(await d.check()).toMatchObject({ phase: "blocked", reason: "date" });
  clock("06:00");
  const worker = await d.t.run(ctx => ctx.db.insert("workers", {
    name: "Preexisting", employeeId: null, department: "", active: false, joinedAt: 1, deactivatedAt: 1,
    rosterSequence: 0, template: null, enrollRequestKey: null, biometricsPurgedAt: null, legacyId: null,
  }));
  expect(await d.check()).toMatchObject({ phase: "blocked", reason: "not-quiet" });
  await d.t.run(ctx => ctx.db.delete(worker));
  const id = await d.approve();
  await d.apply(id);
  pin();
  expect(await d.check()).toMatchObject({ phase: "applied", reason: null, approvalId: id, coverage: { scheduled: 0, unscheduled: 4, inactive: 0 } });
  pin(d.digest);
  expect(await d.retire(id)).toEqual({ deactivated: 4 });
  expect(await d.check()).toMatchObject({ phase: "reconcile", reason: "retired", approvalId: id });
  await d.t.run(async ctx => ctx.db.patch((await ctx.db.query("workers").first())!._id, { name: "Drifted" }));
  expect(await d.check()).toMatchObject({ phase: "reconcile", reason: "receipt", approvalId: id });
});

test("viewers and supervisors cannot read readiness", async () => {
  const d = await scenario(synthetic(2));
  for (const role of ["viewer", "supervisor"] as const) {
    await expectCode((await addMember(d.t, role)).as.query(ops.readiness, readinessArgs(synthetic(2))), "FORBIDDEN");
  }
});

// ---------------------------------------------------------------- schedule binding and coverage

test("approval requires the previewed schedule digest, and a removal in between is refused", async () => {
  vi.useRealTimers();
  vi.useFakeTimers();
  clock("06:00");
  const d = await scenario(fixture());
  const scheduleId = await addSchedule(d.t, { start: "07:00", end: "15:00", days: [3] });
  const preview = (await d.check()).scheduleDigest!;
  await d.as.mutation(api.schedules.remove, { scheduleId });
  await d.t.finishAllScheduledFunctions(vi.runAllTimers);
  await expectCode(d.approve(preview), "INVALID_ARGUMENT");
  const missing = approval(fixture()) as Partial<ReturnType<typeof approval>>;
  delete missing.expectedScheduleDigest;
  await expect(d.as.mutation(ops.approve, missing as ReturnType<typeof approval>)).rejects.toThrow(/expectedScheduleDigest/);
  expect(await everything(d.t)).toEqual({ workers: [], shifts: [], ledger: [], audit: [], counter: [], exceptions: [] });
  const id = await d.approve();
  await expect(d.as.mutation(ops.apply, { approvalId: id, digest: d.digest, batch: fixture() } as never)).rejects.toThrow(/expectedScheduleDigest/);
  expect((await everything(d.t)).workers).toHaveLength(0);
});

test("zero scheduled coverage is the owner's choice: allowed, recorded and reported", async () => {
  const d = await scenario(fixture());
  await addSchedule(d.t, { start: "07:00", end: "15:00", days: [4] }); // not on the import date
  const id = await d.approve();
  const coverage = { scheduled: 0, unscheduled: 72, inactive: 12 };
  expect(await d.check()).toMatchObject({ phase: "approved", coverage });
  expect((await d.apply(id)).created).toBe(84);
  expect(await d.check()).toMatchObject({ phase: "applied", coverage, scheduleDigest: null });
  expect((await everything(d.t)).ledger[0].coverage).toEqual(coverage);
});

test("coverage is recomputed at creation and must match the approval", async () => {
  const d = await scenario(fixture());
  await addSchedule(d.t, { start: "07:00", end: "15:00", days: [3] });
  const id = await d.approve();
  expect(await d.check()).toMatchObject({ coverage: { scheduled: 72, unscheduled: 0, inactive: 12 } });
  // A restored approval whose recorded coverage disagrees with its schedule digest is refused.
  await d.t.run(async ctx => {
    const doc = (await ctx.db.get(id))!;
    await ctx.db.patch(id, { coverage: { scheduled: 0, unscheduled: 72, inactive: 12 } });
    await ctx.db.patch(id, { snapshotHash: sha256HexSync(canonicalJson({ ...doc, coverage: { scheduled: 0, unscheduled: 72, inactive: 12 }, _creationTime: undefined, snapshotHash: undefined })) });
  });
  await expectCode(d.apply(id), "INVALID_ARGUMENT");
  expect((await everything(d.t)).workers).toHaveLength(0);
});

test("approval after a matching shift has started is refused like creation, with no writes", async () => {
  const d = await scenario(synthetic(3));
  await addSchedule(d.t, { start: "05:30", end: "15:00" });
  await expectCode(d.approve(), "INVALID_ARGUMENT");
  expect(await everything(d.t)).toEqual({ workers: [], shifts: [], ledger: [], audit: [], counter: [], exceptions: [] });
});

// ---------------------------------------------------------------- partial-restore residual evidence

// Reviewer probe: an audit row naming an evidence table must block even when no row of that table survives.
const auditOnly = ["kiosks", "benchGrants", "alertEpisodes", "alertEmails", "pendingEnrollments", "cancelledEnrollmentKeys",
  "recognitionAttempts", "punches", "corrections", "shifts", "exceptions", "closeouts", "closeoutHistory", "workers",
].map(table => `audit:${table}` as const);
const residuals = ["cancelledEnrollmentKeys", "alertEpisodes", "alertEmails", "benchGrants", "kioskActorEnrollment",
  "kioskActorOther", "kioskKindOnly", "enrollmentDecision", "pinFailures", ...auditOnly] as const;
type Residual = typeof residuals[number];

function seed(t: T, kind: Residual, memberId: Id<"members">) {
  // A partial restore: the kiosk itself is gone, one piece of its evidence remains.
  return t.run(async ctx => {
    const kioskId = await insertKiosk(ctx, { name: "Synthetic", location: "In-memory", direction: "auto" });
    const now = Date.now();
    if (kind.startsWith("audit:")) {
      await lib.audit(ctx, { actor: { kind: "member", id: memberId }, action: "synthetic.restore", targetTable: kind.slice(6), targetId: "synthetic" });
    } else if (kind === "cancelledEnrollmentKeys") {
      await ctx.db.insert("cancelledEnrollmentKeys", { kioskId, requestKey: "synthetic", supervisorId: memberId, cancelledAt: now });
    } else if (kind === "alertEpisodes") {
      await ctx.db.insert("alertEpisodes", { kioskId, condition: "offline", firstSeenAt: now, lastNotifiedAt: null, resolvedAt: null });
    } else if (kind === "alertEmails") {
      await ctx.db.insert("alertEmails", { subject: "Synthetic", text: "Synthetic", status: "delivered", attempts: 1, nextAttemptAt: now, lastError: null, createdAt: now, finishedAt: now });
    } else if (kind === "benchGrants") {
      const workerId = await ctx.db.insert("workers", {
        name: "Bench", employeeId: null, department: "", active: false, joinedAt: 1, deactivatedAt: 1,
        rosterSequence: 0, template: null, enrollRequestKey: null, biometricsPurgedAt: null, legacyId: null,
      });
      await ctx.db.insert("benchGrants", {
        slot: "kiosk3", monitor: "m", observations: [], origin: "o", device: "d", kioskId, workerId, templateSha: "t", manifestSha: "m",
        baseline: "b", applied: null, purge: null, ticketSalt: "s", issuedAt: now, expiresAt: now, owner: null, reservedAt: null,
        lastSignedAt: null, deadline: null, stop: null, commits: [], signedCommits: [], receipt: null, attempt: null,
      });
      await ctx.db.delete(workerId);
    } else if (kind === "kioskActorEnrollment") {
      await lib.audit(ctx, { actor: { kind: "kiosk", id: kioskId }, action: "kioskEnrollments.submit", targetTable: "pendingEnrollments", targetId: "synthetic" });
    } else if (kind === "kioskKindOnly") {
      await ctx.db.insert("auditLog", { actorKind: "kiosk", actorKioskId: null, actorMemberId: null,
        action: "synthetic.restore", targetTable: "settings", targetId: "synthetic", at: now, reason: null, details: null });
    } else if (kind === "kioskActorOther") {
      await lib.audit(ctx, { actor: { kind: "kiosk", id: kioskId }, action: "synthetic.other", targetTable: "settings", targetId: "synthetic" });
    } else if (kind === "enrollmentDecision") {
      await lib.audit(ctx, { actor: { kind: "member", id: memberId }, action: "kioskEnrollments.approve", targetTable: "pendingEnrollments", targetId: "synthetic" });
    } else {
      await ctx.db.patch(memberId, { pinFailures: { count: 1, lockedUntil: null } });
    }
    await ctx.db.delete(kioskId);
  });
}

test.each(residuals)("residual %s alone blocks readiness, approval, creation and retirement", async kind => {
  const batch = synthetic(5);
  // Before approval.
  {
    const d = await scenario(batch);
    await seed(d.t, kind, d.admin.memberId);
    expect(await d.check()).toMatchObject({ phase: "blocked", reason: "not-quiet" });
    await expectCode(d.approve(), "INVALID_ARGUMENT");
    expect((await everything(d.t)).ledger).toHaveLength(0);
  }
  // Between approval and creation.
  {
    const d = await scenario(batch);
    const id = await d.approve();
    await seed(d.t, kind, d.admin.memberId);
    expect(await d.check()).toMatchObject({ phase: "blocked", reason: "not-quiet", approvalId: id });
    const before = await everything(d.t);
    await expectCode(d.apply(id), "INVALID_ARGUMENT");
    expect(await everything(d.t)).toEqual(before);
  }
  // After creation.
  {
    const d = await scenario(batch);
    const id = await d.approve();
    await d.apply(id);
    await seed(d.t, kind, d.admin.memberId);
    const before = await everything(d.t);
    await expectCode(d.retire(id), "INVALID_ARGUMENT");
    expect(await everything(d.t)).toEqual(before);
    expect(before.workers.every(w => w.active)).toBe(true);
  }
});

// ---------------------------------------------------------------- capacity

test.each([159, 160, SHIFTBOARD_MAX_ROWS])("%i active rows with 200 active schedules fit one transaction", async n => {
  const batch = synthetic(n, i => ({ department: "Dept-" + (i % 200) }));
  const d = await scenario(batch);
  await d.t.run(async ctx => {
    for (let i = 0; i < 200; i++) {
      await ctx.db.insert("schedules", {
        active: true, supported: true, name: "Synthetic " + i, legacyId: null, department: "Dept-" + i, days: [3], start: "07:00", end: "15:00",
      });
    }
  });
  const id = await d.approve();
  expect(await d.check()).toMatchObject({ phase: "approved", coverage: { scheduled: n, unscheduled: 0, inactive: 0 } });
  expect(await d.apply(id)).toEqual({ created: n, active: n, inactive: 0 });
  const s = await everything(d.t);
  expect(s.workers).toHaveLength(n);
  expect(s.shifts).toHaveLength(n);
  expect(s.shifts.every(x => x.assignment === "unique" && x.scheduleId !== null)).toBe(true);
  expect((await d.receipt(id)).intact).toBe(true);
}, 120_000);

test("opaque IDs without a sheet reference remain valid alongside canonical references", async () => {
  const batch = synthetic(4, i => (i % 2 ? { sourceId: "SB-" + i } : {}));
  const d = await scenario(batch);
  const id = await d.approve();
  expect((await d.apply(id)).created).toBe(4);
  expect((await d.receipt(id)).bindings.map(b => [b.sourceId, b.sourceRow])).toEqual(batch.rows.map(r => [r.sourceId, r.sourceRow]));
});

// Reviewer probe: maximal multibyte labels previously exceeded the emulator's byte budget even at 84 rows.
test.each([84, SHIFTBOARD_MAX_ROWS])("%i active rows with 200 maximal multibyte schedules and departments fit one transaction", async n => {
  const label = (i: number) => "\u754c".repeat(197) + String(i).padStart(3, "0");
  const batch = synthetic(n, i => ({ name: label(i), department: label(i % 200) }));
  const d = await scenario(batch);
  await d.t.run(async ctx => {
    for (let i = 0; i < 200; i++) {
      await ctx.db.insert("schedules", {
        active: true, supported: true, name: label(i), legacyId: null, department: label(i), days: [3], start: "07:00", end: "15:00",
      });
    }
  });
  const id = await d.approve();
  expect(await d.apply(id)).toEqual({ created: n, active: n, inactive: 0 });
  const s = await everything(d.t);
  expect(s.shifts).toHaveLength(n);
  expect((await d.receipt(id)).intact).toBe(true);
}, 120_000);

// ---------------------------------------------------------------- historical receipts

// Verbatim copy of the 9fae272 snapshot algorithm, frozen here as the reference for historical 84-row receipts.
const SHIFTBOARD_SIZE = 84;
const rosterCounter = lib.rosterCounter;
type Approval = Doc<"shiftBoardImports">;
async function snapshot(ctx: QueryCtx, doc: Approval) {
  const closed = doc.state === "retired" || doc.state === "cancelled";
  const committed = doc.state === "applied" || doc.state === "retired";
  if (!doc.target || doc.current !== (doc.state !== "cancelled") ||
      committed !== (doc.appliedAt !== null) || closed !== (doc.closedAt !== null) ||
      closed !== (doc.closedBy !== undefined) || closed !== (doc.reasonHash !== undefined)) return null;
  const header = { ...doc, _creationTime: undefined, snapshotHash: undefined };
  const { bindings } = doc;
  if (!committed) return bindings.length === 0 ? sha256HexSync(canonicalJson(header)) : null;
  const workers = await ctx.db.query("workers").take(SHIFTBOARD_SIZE + 1);
  const byId = new Map(workers.map(w => [w._id, w]));
  if (bindings.length !== SHIFTBOARD_SIZE || workers.length !== SHIFTBOARD_SIZE
      || new Set(bindings.map(b => b.sourceId)).size !== SHIFTBOARD_SIZE
      || new Set(bindings.map(b => b.workerId)).size !== SHIFTBOARD_SIZE) return null;
  const rows = [];
  let sequence = SHIFTBOARD_SIZE;
  for (const [i, b] of bindings.entries()) {
    const w = byId.get(b.workerId);
    const retired = doc.state === "retired" && b.approvedActive;
    if (!w || w.template !== null || w.biometricsPurgedAt !== null || w.legacyId !== null || w.enrollRequestKey !== null ||
        w.active !== (b.approvedActive && !retired) || w.joinedAt !== doc.appliedAt ||
        w.deactivatedAt !== (retired ? doc.closedAt : b.approvedActive ? null : doc.appliedAt) ||
        w.rosterSequence !== (retired ? ++sequence : i + 1)) return null;
    rows.push({ ...w, _creationTime: undefined });
  }
  const counter = await rosterCounter(ctx);
  if (counter.value !== sequence || counter.lastPurgeSequence !== null) return null;
  return sha256HexSync(canonicalJson({ header, rows, counter: counter.value }));
}

// A legacy record has no version, count, source, rowsHash or coverage. Its digest field is opaque to the
// server. Here it equals a v3 header digest only so readiness can locate it.
async function legacy(state: "approved" | "applied" | "retired") {
  const d = await scenario(fixture(), { limits: false });
  const v3 = fixture();
  const digest = headerDigest(packetHeader(v3), rowsDigest(v3.rows), target);
  const id = await d.t.run(async ctx => {
    const appliedAt = Date.now() - 60_000;
    const closedAt = Date.now() - 30_000;
    const bindings: Approval["bindings"] = [];
    let sequence = 0;
    for (const row of v3.rows) {
      const retired = state === "retired" && row.active;
      const workerId = await ctx.db.insert("workers", {
        name: row.name, employeeId: null, department: "", active: state !== "approved" && row.active && !retired, joinedAt: appliedAt,
        deactivatedAt: row.active ? null : appliedAt, rosterSequence: ++sequence, template: null, biometricsPurgedAt: null,
        enrollRequestKey: null, legacyId: null,
      });
      bindings.push({ sourceId: row.sourceId, workerId, approvedActive: row.active });
    }
    if (state === "retired") {
      for (const b of bindings) {
        if (b.approvedActive) await ctx.db.patch(b.workerId, { deactivatedAt: closedAt, rosterSequence: ++sequence });
      }
    }
    if (state === "approved") for (const b of bindings) await ctx.db.delete(b.workerId);
    else await ctx.db.insert("rosterCounter", { key: "roster", value: sequence, lastPurgeSequence: null });
    const id = await ctx.db.insert("shiftBoardImports", {
      digest, inputHash: v3.inputHash, reviewHash: v3.reviewHash, asOf: v3.asOf, target, approvedBy: d.admin.memberId,
      approvedAt: appliedAt - 1, state, current: true, appliedAt: state === "approved" ? null : appliedAt,
      closedAt: state === "retired" ? closedAt : null, bindings: state === "approved" ? [] : bindings, snapshotHash: null,
      ...state === "retired" ? { closedBy: d.admin.memberId, reasonHash: sha256HexSync("Historical") } : {},
    });
    const doc = (await ctx.db.get(id))!;
    const frozen = await snapshot(ctx, doc);
    expect(frozen).not.toBeNull();
    await ctx.db.patch(id, { snapshotHash: frozen });
    return id;
  });
  const key = { approvalId: id, digest };
  pin(digest);
  return { ...d, v3, key, check: () => d.as.query(ops.readiness, readinessArgs(v3)) };
}

test.each(["applied", "retired"] as const)("a historical 84-row %s receipt sealed by the 9fae272 algorithm stays intact", async state => {
  const d = await legacy(state);
  const r = await d.as.query(ops.receipt, d.key);
  expect(r).toMatchObject({ state, intact: true });
  expect(r.bindings).toHaveLength(84);
  expect(r.bindings.every(b => b.sourceRow === undefined)).toBe(true);
  pin();
  if (state === "applied") {
    expect(await d.check()).toMatchObject({ phase: "applied", reason: null, approvalId: d.key.approvalId, coverage: null });
    await expectCode(d.as.mutation(ops.apply, { ...d.key, batch: d.v3, expectedScheduleDigest: NO_SCHEDULES }), "INVALID_ARGUMENT");
  } else {
    expect(await d.check()).toMatchObject({ phase: "reconcile", reason: "retired" });
  }
  // Another packet sees a permanently occupied slot.
  const other = synthetic(3);
  expect(await d.as.query(ops.readiness, readinessArgs(other))).toMatchObject({ phase: "blocked", reason: "occupied" });
});

test("a historical approved-but-unapplied record can never apply but can be cancelled", async () => {
  const d = await legacy("approved");
  expect(await d.check()).toMatchObject({ phase: "reconcile", reason: "legacy", approvalId: d.key.approvalId });
  await expectCode(d.as.mutation(ops.approve, approval(d.v3)), "INVALID_ARGUMENT");
  await expectCode(d.as.mutation(ops.apply, { ...d.key, batch: d.v3, expectedScheduleDigest: NO_SCHEDULES }), "INVALID_ARGUMENT");
  expect((await everything(d.t)).workers).toHaveLength(0);
  expect(await d.as.mutation(ops.retire, { ...d.key, expectedState: "approved", reason: "Legacy" })).toEqual({ deactivated: 0 });
  expect(await d.as.query(ops.receipt, d.key)).toMatchObject({ state: "cancelled" });
});

test("a v3 receipt of 160 is intact and does not verify under the legacy count", async () => {
  const batch = synthetic(160);
  const d = await scenario(batch);
  const id = await d.approve();
  await d.apply(id);
  expect((await d.receipt(id)).intact).toBe(true);
  const doc = (await d.t.run(ctx => ctx.db.get(id)))!;
  expect(await d.t.run(ctx => snapshot(ctx, doc))).toBeNull();
});
