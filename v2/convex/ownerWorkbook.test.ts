// Generated worksheet → reviewed packet → rendered People control → registered in-memory handlers.
import { createElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { canonicalJson, sha256HexSync } from "../domain/digest";
import { readPacket } from "../domain/reviewedPacket";
import { deviceFreeDigest, directoryDigest, type ReviewedDirectory } from "../domain/shiftBoardImport";
import { syntheticPacket } from "../scripts/rehearse-import";
import { InitialImport } from "../web/src/areas/InitialImport";
import { api } from "./_generated/api";
import { approval, date, NO_SCHEDULES, readinessArgs, target } from "./shiftBoardImport.fixture";
import { addMember, addSchedule, expectCode, setup, type T } from "./test.helpers";

const ops = api.shiftBoardImport;
const ui = vi.hoisted(() => ({ snapshot: undefined as unknown, fresh: vi.fn(), write: vi.fn(), admin: true }));
vi.mock("../web/src/lib/session", () => ({
  useSession: () => ({ isAdmin: ui.admin, tz: "America/Chicago", me: { memberId: "synthetic" } }),
}));
vi.mock("convex/react", () => ({
  useQuery: () => ui.snapshot,
  useConvex: () => ({ query: ui.fresh }),
  useMutation: (ref: unknown) => (args: unknown) => ui.write(ref, args),
}));

// Neither case decides anything about real people. The generated pair is explicitly selected by row.
function worksheet(n: number) {
  const roleOnlyRows = [3, 29, 81, 164];
  const representedOnce = n === 159 ? { retainedRow: 8, additionalRow: 127 } : null;
  const sheet = "sim-Roster";
  const physical = Array.from({ length: 164 }, (_, i) => {
    const sourceRow = i + 2;
    return { sourceRow, name: roleOnlyRows.includes(sourceRow) ? "" : [8, 127].includes(sourceRow) ? "Generated Twin" : "Generated " + sourceRow,
      role: i % 5 ? "Staff" : "Subcontractor", number: "omit-" + i };
  });
  const source = { sheet, workbookSha256: sha256HexSync(canonicalJson(physical)), namedRoster: { roleOnlyRows, representedOnce } };
  const directory = physical.filter(r => r.name && r.sourceRow !== representedOnce?.additionalRow)
    .map(({ sourceRow, name }) => ({ sourceRow, name, sourceId: sheet + "!" + sourceRow }));
  const input = canonicalJson({ synthetic: true, asOf: date, source, directory });
  const review = { synthetic: true, asOf: date, source, count: n, inputSha256: sha256HexSync(input),
    reviewedBy: "Synthetic reviewer", ownerApproved: true,
    decisions: directory.map(({ sourceRow, sourceId }) => ({ sourceRow, sourceId, action: "create", status: "active" })).reverse() };
  const batch = syntheticPacket(input, canonicalJson(review), date);
  return { input, review, batch, directory, source };
}

let tree: ReactTestRenderer | undefined;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(date + "T12:00:00Z"));
  vi.stubEnv("VITE_CONVEX_URL", target.deployment);
  vi.stubEnv("CONVEX_CLOUD_URL", target.deployment);
});
afterEach(async () => {
  await act(async () => tree?.unmount());
  tree = undefined;
  ui.admin = true;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});
const text = (r: ReactTestInstance | string): string => typeof r === "string" ? r : r.children.map(text).join("");
const snapshot = (t: T) => t.run(async ctx => ({
  workers: await ctx.db.query("workers").collect(), shifts: await ctx.db.query("shifts").collect(),
  ledger: await ctx.db.query("shiftBoardImports").collect(), counter: await ctx.db.query("rosterCounter").collect(),
  audit: await ctx.db.query("auditLog").collect(), exceptions: await ctx.db.query("exceptions").collect(),
}));

async function preview(n: number, scheduled = false) {
  const t = setup({ transactionLimits: true });
  const { as } = await addMember(t, "admin");
  if (scheduled) await addSchedule(t, { start: "08:00", end: "16:00" });
  const fixture = worksheet(n);
  const { batch } = fixture;
  const digest = directoryDigest(batch, target);
  vi.stubEnv("FWG_SHIFTBOARD_APPROVED_SHA256", digest);
  vi.stubEnv("FWG_SHIFTBOARD_DEVICE_FREE_SHA256", deviceFreeDigest(digest, date));
  ui.fresh.mockImplementation((ref, args) => as.query(ref, args));
  ui.write.mockImplementation((ref, args) => as.mutation(ref, args));
  const refresh = async () => {
    const result = await as.query(ops.readiness, readinessArgs(batch));
    ui.snapshot = result;
    await act(async () => tree?.update(createElement(InitialImport)));
    return result;
  };
  const ready = await refresh();
  await act(async () => { tree = create(createElement(InitialImport)); });
  const view = tree!;
  const bytes = new TextEncoder().encode(canonicalJson(batch));
  await act(async () => view.root.findByProps({ type: "file" }).props.onChange({
    target: { files: [{ size: bytes.length, arrayBuffer: async () => bytes.buffer }] },
  }));
  const button = (label: string) => view.root.findAllByType("button").find(b => text(b) === label);
  const submit = async (label: string) => {
    await act(async () => view.root.findByProps({ type: "checkbox" }).props.onChange({ target: { checked: true } }));
    expect(button(label)?.props.disabled).toBeFalsy();
    await act(async () => {
      button(label)!.props.onClick();
      await ui.fresh.mock.results.slice(-1)[0]!.value;
      await ui.write.mock.results.slice(-1)[0]?.value;
    });
  };
  return { ...fixture, t, as, digest, ready, refresh, view, button, submit };
}

test.each([159, 160])("%i all-active workers preserve the exact selection through preview, commit, replay and retirement", async n => {
  const d = await preview(n);
  const { batch, source, directory, view, digest, as, t } = d;
  expect(text(view.root)).toContain(n + " workers · " + n + " active · 0 inactive");
  expect(text(view.root)).toContain(source.workbookSha256);
  expect(text(view.root)).toContain("Excluded role-only rows: 3, 29, 81, 164");
  expect(text(view.root)).toContain(n === 159 ? "Row 127 is represented by row 8" : "represented separately");
  expect(canonicalJson(batch)).not.toContain("omit-");
  expect(view.root.findByType("tbody").findAllByType("tr").map(r => r.findAllByType("td").map(text)))
    .toEqual(directory.map(r => [String(r.sourceRow), r.sourceId, r.name, "none", "none", "Unavailable", "Active"]));
  await d.submit("Record approval");
  expect(ui.write.mock.calls[0][1]).toEqual(approval(batch));
  const approved = await d.refresh();
  expect(approved.coverage).toEqual({ scheduled: 0, unscheduled: n, inactive: 0 });
  const key = { approvalId: approved.approvalId!, digest };
  expect(await as.mutation(ops.approve, approval(batch))).toBe(key.approvalId);
  const args = { ...key, batch, expectedScheduleDigest: NO_SCHEDULES };
  const before = await snapshot(t);
  expect(before.workers).toHaveLength(0);
  await expect(as.mutation(ctx => ctx.runMutation(ops.apply, args, { transactionLimits: { documentsWritten: n - 1 } }))).rejects.toThrow(/documents/i);
  expect(await snapshot(t)).toEqual(before);
  await d.submit("Create " + n + " workers");
  expect(ui.write.mock.calls[1][1]).toEqual(args);
  expect(ui.fresh.mock.calls.map(([, a]) => a.checkId)).toEqual([expect.any(String), expect.any(String)]);
  expect(ui.fresh.mock.calls[0][1].checkId).not.toBe(ui.fresh.mock.calls[1][1].checkId);
  expect((await d.refresh()).phase).toBe("applied");
  const receipt = await as.query(ops.receipt, key);
  expect(receipt).toMatchObject({ source, intact: true });
  expect(receipt.bindings.map(b => [b.sourceId, b.sourceRow])).toEqual(directory.map(r => [r.sourceId, r.sourceRow]));
  expect(new Set(receipt.bindings.map(b => b.workerId)).size).toBe(n);
  const committed = await snapshot(t);
  expect(committed.workers).toHaveLength(n);
  expect(committed.workers.every(w => w.active && w.employeeId === null && !w.template)).toBe(true);
  expect(committed.workers.filter(w => w.name === "Generated Twin")).toHaveLength(n - 158);
  expect(await as.mutation(ops.apply, args)).toEqual({ created: 0, active: n, inactive: 0 });
  expect(await snapshot(t)).toEqual(committed);
  const retire = { ...key, expectedState: "applied" as const, reason: "Synthetic recovery" };
  await expect(as.mutation(ctx => ctx.runMutation(ops.retire, retire, { transactionLimits: { documentsWritten: n - 1 } }))).rejects.toThrow(/documents/i);
  expect(await snapshot(t)).toEqual(committed);
  expect(await as.mutation(ops.retire, retire)).toEqual({ deactivated: n });
  expect(await as.mutation(ops.retire, retire)).toEqual({ deactivated: 0 });
  expect((await snapshot(t)).workers.every(w => !w.active)).toBe(true);
  expect(await as.query(ops.receipt, key)).toMatchObject({ source, state: "retired", intact: true, bindings: receipt.bindings });
  await expectCode(as.mutation(ops.apply, args), "INVALID_ARGUMENT");
});

test.each(["approval", "creation"])("changed target before %s withholds the full packet even with a stale subscription", async phase => {
  const d = await preview(160);
  if (phase === "creation") { await d.submit("Record approval"); await d.refresh(); }
  const before = await snapshot(d.t);
  vi.stubEnv("CONVEX_CLOUD_URL", "https://synthetic-b.convex.cloud");
  await d.submit(phase === "approval" ? "Record approval" : "Create 160 workers");
  expect(ui.write).toHaveBeenCalledTimes(phase === "approval" ? 0 : 1);
  expect(text(d.view.root)).toContain("review changed");
  expect(await snapshot(d.t)).toEqual(before);
});

test("changed tail or scope cannot pass the digest, and a scheduled import rolls back fully on a late error", async () => {
  const d = await preview(160, true);
  const { batch, digest, as, t } = d;
  const expectedScheduleDigest = d.ready.scheduleDigest!;
  const shifts = () => d.view.root.findByType("tbody").findAllByType("tr").map(r => text(r.findAllByType("td")[7]));
  expect(shifts()).toEqual(Array(160).fill("08:00–16:00 (default)"));
  const changed = structuredClone(batch);
  changed.rows[159].name += " changed";
  await expectCode(as.mutation(ops.approve, { ...approval(batch, expectedScheduleDigest), batch: changed }), "INVALID_ARGUMENT");
  expect((await snapshot(t)).ledger).toHaveLength(0);
  await d.submit("Record approval");
  const approvalId = (await d.refresh()).approvalId!;
  expect(shifts()).toEqual(Array(160).fill("08:00–16:00 (default)"));
  const args = { approvalId, digest, batch, expectedScheduleDigest };
  const before = await snapshot(t);
  await expectCode(as.mutation(ops.apply, { ...args, batch: changed }), "INVALID_ARGUMENT");
  const altered = structuredClone(batch);
  altered.source.namedRoster!.roleOnlyRows.reverse();
  await expectCode(as.mutation(ops.apply, { ...args, batch: altered }), "INVALID_ARGUMENT");
  await expect(as.mutation(async ctx => { await ctx.runMutation(ops.apply, args); throw Error("abort after receipt"); })).rejects.toThrow("abort after receipt");
  expect(await snapshot(t)).toEqual(before);
  await d.submit("Create 160 workers");
  expect((await snapshot(t)).shifts).toHaveLength(160);
  await expectCode(as.mutation(ops.retire, { approvalId, digest, expectedState: "applied", reason: "Synthetic" }), "INVALID_ARGUMENT");
});

test.each(["supervisor", "viewer"] as const)("%s cannot access preview or submit either step", async role => {
  const d = await preview(159);
  ui.admin = false;
  await d.refresh();
  expect(d.view.toJSON()).toBeNull();
  const { as } = await addMember(d.t, role);
  await expectCode(as.query(ops.readiness, readinessArgs(d.batch)), "FORBIDDEN");
  await expectCode(as.mutation(ops.approve, approval(d.batch)), "FORBIDDEN");
  const approvalId = await d.as.mutation(ops.approve, approval(d.batch));
  const args = { approvalId, digest: d.digest, batch: d.batch, expectedScheduleDigest: NO_SCHEDULES };
  await expectCode(as.mutation(ops.apply, args), "FORBIDDEN");
  expect((await snapshot(d.t)).workers).toHaveLength(0);
});

test("named scope rejects placeholder overlap, renumbering, unreviewed pair, employee numbers and inactive choices", async () => {
  const { input, review, batch } = worksheet(159);
  expect(() => syntheticPacket(input, canonicalJson({ ...review, source: worksheet(160).source }), date)).toThrow();
  const changes: ((b: ReviewedDirectory) => void)[] = [
    b => { b.source.namedRoster!.roleOnlyRows[0] = 2; },
    b => { b.source.namedRoster!.representedOnce = null; },
    b => { b.source.namedRoster!.representedOnce!.additionalRow = 4; },
    b => { b.rows[0].sourceId = "opaque"; },
    b => { b.rows[1].active = false; },
    b => { b.rows[2].employeeId = "00123"; },
  ];
  const t = setup();
  const { as } = await addMember(t, "admin");
  for (const change of changes) {
    const bad = structuredClone(batch);
    change(bad);
    expect(() => readPacket(canonicalJson(bad), target)).toThrow();
    const args = approval(bad);
    vi.stubEnv("FWG_SHIFTBOARD_APPROVED_SHA256", args.digest);
    vi.stubEnv("FWG_SHIFTBOARD_DEVICE_FREE_SHA256", deviceFreeDigest(args.digest, date));
    await expectCode(as.mutation(ops.approve, args), "INVALID_ARGUMENT");
  }
  expect((await snapshot(t)).ledger).toHaveLength(0);
});
