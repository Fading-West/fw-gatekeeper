import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { ConvexError } from "convex/values";
import { canonicalJson } from "../../../domain/digest";
import { readPacket } from "../../../domain/reviewedPacket";
import { headerDigest, type PacketHeader } from "../../../domain/shiftBoardImport";
import { InitialImport } from "./InitialImport";

const target = { deployment: "https://synthetic-a.convex.cloud", timezone: "UTC" };
const mock = vi.hoisted(() => ({
  admin: true, phase: "ready", id: null as string | null, reason: null as string | null,
  digest: undefined as string | null | undefined, // undefined: the server computes it for its own target
  target: { deployment: "https://synthetic-a.convex.cloud", timezone: "UTC" },
  schedule: "c".repeat(64) as string | null,
  coverage: null as { scheduled: number; unscheduled: number; inactive: number } | null,
  fresh: vi.fn(), approve: vi.fn(), apply: vi.fn(), query: vi.fn(),
}));
vi.mock("../lib/session", () => ({ useSession: () => ({ isAdmin: mock.admin, tz: "UTC", me: { memberId: "a" } }) }));
vi.mock("convex/react", () => ({
  useConvex: () => ({ query: mock.fresh }),
  useQuery: (_: unknown, args: { header: PacketHeader; rowsHash: string }) => {
    mock.query(args);
    const snapshot = {
      phase: mock.phase, reason: mock.reason, approvalId: mock.id, target: mock.target,
      digest: mock.digest === undefined ? headerDigest(args.header, args.rowsHash, mock.target) : mock.digest,
      scheduleDigest: mock.phase === "ready" || mock.phase === "approved" ? mock.schedule : null,
      coverage: mock.phase === "approved" || mock.phase === "applied" ? mock.coverage : null,
    };
    mock.fresh.mockResolvedValue(snapshot);
    return snapshot;
  },
  useMutation: (ref: Parameters<typeof getFunctionName>[0]) => getFunctionName(ref).endsWith(":apply") ? mock.apply : mock.approve,
}));

function packet(n = 84, edit?: (rows: Record<string, unknown>[]) => void) {
  const rows: Record<string, unknown>[] = Array.from({ length: n }, (_, i) => ({
    sourceId: "Roster!" + (i + 2), sourceRow: i + 2, name: "Same name", active: !!i, sourceActive: null,
  }));
  edit?.(rows);
  return {
    version: 3, inputHash: "a".repeat(64), reviewHash: "b".repeat(64), asOf: "2026-12-16", reviewer: "Synthetic",
    source: { workbookSha256: "d".repeat(64), sheet: "Roster" }, count: n, rows,
  };
}
const batch = packet();
const raw = canonicalJson(batch);
const schedule = "c".repeat(64);

let tree: ReactTestRenderer;
const text = () => JSON.stringify(tree.toJSON());
const button = (name: string) => tree.root.findAllByType("button").find(b => b.children.includes(name));
const checkbox = () => tree.root.findAllByProps({ type: "checkbox" })[0] as ReactTestInstance | undefined;
const check = () => act(async () => checkbox()!.props.onChange({ target: { checked: true } }));
const click = (name: string) => act(async () => button(name)!.props.onClick());
const paint = (change: Partial<typeof mock> = {}) => act(async () => { Object.assign(mock, change); tree.update(<InitialImport />); });
async function open(body: string = raw) {
  await act(async () => {
    const file = { size: body.length, arrayBuffer: async () => new TextEncoder().encode(body) };
    tree.root.findByProps({ type: "file" }).props.onChange({ target: { files: [file] } });
  });
}
const flat = (node: unknown): string => !node ? "" : typeof node === "string" ? node
  : Array.isArray(node) ? node.map(flat).join("") : flat((node as { children?: unknown }).children);
const rendered = () => flat(tree.toJSON());
const textOf = (node: ReactTestInstance | string): string => typeof node === "string" ? node : node.children.map(textOf).join("");

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
  vi.stubEnv("VITE_CONVEX_URL", target.deployment);
  await act(async () => { tree = create(<InitialImport />); });
});
afterEach(async () => {
  await act(async () => tree.unmount());
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  Object.assign(mock, { admin: true, phase: "ready", id: null, reason: null, digest: undefined, target: { ...target }, schedule, coverage: null });
});

it("retains separate same-name IDs and refuses duplicate, contradictory, aliased or extra data", () => {
  expect(readPacket(raw, target).active).toBe(83);
  const altered = (change: object, at = 0) => canonicalJson({ ...batch, rows: batch.rows.map((r, i) => i === at ? { ...r, ...change } : r) });
  for (const bad of [altered({ sourceId: "Roster!3" }), altered({ sourceId: "roster!3" }), altered({ active: null }),
    altered({ sourceActive: true }), altered({ extra: "stop" }), altered({ sourceRow: 3 }), altered({ sourceRow: 2 }, 1),
    raw.replace('"active":false', '"active":true,"active":false'), canonicalJson({ ...batch, count: 85 }),
    canonicalJson({ ...batch, rows: batch.rows.map((r, i) => ({ ...r, employeeId: i ? "000-1" : "0001" })) })]) {
    expect(() => readPacket(bad, target)).toThrow();
  }
});

it("hides import from supervisors and the fictional-only site", async () => {
  await act(async () => tree.unmount());
  for (const admin of [true, false]) {
    mock.admin = admin;
    vi.stubEnv("VITE_CONVEX_URL", admin ? "https://deafening-marlin-724.convex.cloud" : target.deployment);
    await act(async () => { tree = create(<InitialImport />); });
    expect(tree.toJSON()).toBeNull();
    await act(async () => tree.unmount());
  }
  await act(async () => { tree = create(<InitialImport />); });
});

it.each([159, 160])("%i rows without employee IDs load and submit exact arguments once per step", async n => {
  const body = packet(n);
  const text = canonicalJson(body);
  await open(text);
  const { digest, header, rowsHash } = readPacket(text, target);
  expect(mock.query).toHaveBeenCalledWith({ header, rowsHash });
  expect(mock.query.mock.calls.every(([args]) => !("rows" in args) && !("batch" in args))).toBe(true);
  expect(rendered()).toContain(`${n} workers · ${n - 1} active · 1 inactive`);
  expect(rendered()).toContain("Sheet Roster · " + n + " rows · Workbook SHA-256 " + "d".repeat(64));
  expect(button("Record approval")!.props.disabled).toBe(true);
  await check();
  await act(async () => { button("Record approval")!.props.onClick(); button("Record approval")!.props.onClick(); });
  expect(mock.approve).toHaveBeenCalledExactlyOnceWith({ batch: body, digest, ownerApproved: true, expectedScheduleDigest: schedule });
  await paint({ phase: "approved", id: "one", coverage: { scheduled: n - 3, unscheduled: 2, inactive: 1 } });
  expect(rendered()).toContain(`On 2026-12-16: ${n - 3} of ${n - 1} active workers have a scheduled shift; 2 have no matching schedule; 1 inactive.`);
  expect(button(`Create ${n} workers`)!.props.disabled).toBe(true);
  await check();
  await act(async () => { button(`Create ${n} workers`)!.props.onClick(); button(`Create ${n} workers`)?.props.onClick(); });
  expect(mock.apply).toHaveBeenCalledExactlyOnceWith({ batch: body, digest, approvalId: "one", expectedScheduleDigest: schedule });
  expect(mock.approve).toHaveBeenCalledTimes(1);
  await paint({ phase: "applied" });
  expect(rendered()).toContain("Import committed.");
  expect(button(`Create ${n} workers`)).toBeUndefined();
  await paint({ admin: false });
  expect(tree.toJSON()).toBeNull();
});

it.each([
  ["deployment", { target: { deployment: "https://synthetic-b.convex.cloud", timezone: "UTC" } }, "Target mismatch"],
  ["timezone", { target: { deployment: target.deployment, timezone: "America/Chicago" } }, "Target mismatch"],
  ["digest", { digest: "e".repeat(64) }, "Digest mismatch"],
  ["missing digest", { digest: null }, "Digest mismatch"],
  ["missing digest with invalid reason", { digest: null, reason: "invalid" }, "Digest mismatch"],
])("a server %s mismatch never offers or sends rows", async (_, change, message) => {
  Object.assign(mock, change);
  await open();
  for (const phase of ["ready", "approved"]) {
    await paint({ phase, id: phase === "approved" ? "ref" : null });
    expect(rendered()).toContain(message);
    expect(checkbox()).toBeUndefined();
    expect(tree.root.findAllByType("button").map(b => b.children.join(""))).toEqual(["Close preview"]);
  }
  expect(mock.approve).not.toHaveBeenCalled();
  expect(mock.apply).not.toHaveBeenCalled();
});

it("a retained readiness result does not dispatch after factory midnight", async () => {
  vi.setSystemTime(new Date("2026-12-16T23:59:59Z"));
  await open();
  await check();
  expect(button("Record approval")!.props.disabled).toBeFalsy();
  vi.setSystemTime(new Date("2026-12-17T00:00:01Z"));
  await click("Record approval");
  expect(mock.approve).not.toHaveBeenCalled();
  expect(rendered()).toContain("Date changed — reload the packet.");
  expect(checkbox()).toBeUndefined();
  await paint({ phase: "approved", id: "ref" });
  expect(button("Create 84 workers")).toBeUndefined();
  expect(mock.apply).not.toHaveBeenCalled();
});

it("shows no confirmation or action while a request is in flight", async () => {
  let resolve!: () => void;
  mock.approve.mockReturnValueOnce(new Promise<void>(r => { resolve = r; }));
  await open();
  await check();
  await click("Record approval");
  expect(checkbox()).toBeUndefined();
  expect(button("Record approval")).toBeUndefined();
  await paint({ phase: "approved", id: "ref" });
  expect(checkbox()).toBeUndefined();
  expect(button("Create 84 workers")).toBeUndefined();
  await act(async () => resolve());
  expect(button("Create 84 workers")!.props.disabled).toBe(true);
  await check();
  await click("Create 84 workers");
  expect(mock.apply).toHaveBeenCalledTimes(1);
});

it("a deterministic refusal says nothing was written and requires fresh confirmation", async () => {
  mock.approve.mockRejectedValueOnce(new ConvexError({ code: "CONFLICT", message: "Schedules changed." }));
  await open();
  await check();
  await click("Record approval");
  expect(rendered()).toContain("Refused: Schedules changed. Nothing was written.");
  expect(rendered()).not.toContain("Response uncertain");
  expect(checkbox()).toBeUndefined();
  expect(button("Record approval")).toBeUndefined();
  await paint({ schedule: "f".repeat(64) });
  await check();
  await click("Record approval");
  expect(mock.approve).toHaveBeenLastCalledWith(expect.objectContaining({ expectedScheduleDigest: "f".repeat(64) }));
  expect(mock.approve).toHaveBeenCalledTimes(2);
});

it("any other error is uncertain until readiness shows the next step, then only the committed state", async () => {
  Object.assign(mock, { phase: "approved", id: "ref", coverage: { scheduled: 80, unscheduled: 3, inactive: 1 } });
  mock.apply.mockRejectedValueOnce(Error("synthetic lost response"));
  await open();
  await check();
  await click("Create 84 workers");
  expect(rendered()).toContain("Response uncertain");
  expect(rendered()).not.toContain("Import committed");
  expect(button("Create 84 workers")).toBeUndefined();
  await paint({ phase: "blocked", reason: "not-quiet" });
  expect(rendered()).toContain("Response uncertain");
  await paint({ phase: "approved" });
  expect(rendered()).toContain("Response uncertain");
  expect(checkbox()).toBeUndefined();
  await paint({ phase: "applied" });
  expect(rendered()).toContain("Import committed.");
  expect(rendered()).not.toContain("Response uncertain");
  expect(rendered()).not.toContain("Refused");
  expect(mock.apply).toHaveBeenCalledTimes(1);
});

it("a lost approval response resolves when readiness shows the approval and then asks again", async () => {
  mock.approve.mockRejectedValueOnce(Error("synthetic lost response"));
  await open();
  await check();
  await click("Record approval");
  expect(rendered()).toContain("Response uncertain");
  await paint({ phase: "approved", id: "ref" });
  expect(rendered()).not.toContain("Response uncertain");
  expect(button("Create 84 workers")!.props.disabled).toBe(true);
});

it.each([
  ["schedule digest", { schedule: "9".repeat(64) }],
  ["coverage", { coverage: { scheduled: 70, unscheduled: 13, inactive: 1 } }],
  ["approval ID", { id: "other" }],
])("a changed %s clears the confirmation", async (_, change) => {
  Object.assign(mock, { phase: "approved", id: "ref", coverage: { scheduled: 80, unscheduled: 3, inactive: 1 } });
  await open();
  await check();
  expect(button("Create 84 workers")!.props.disabled).toBeFalsy();
  await paint(change);
  expect(button("Create 84 workers")!.props.disabled).toBe(true);
  await check();
  await click("Create 84 workers");
  expect(mock.apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    approvalId: mock.id, expectedScheduleDigest: mock.schedule,
  }));
});

it("shows zero coverage plainly without adding a policy", async () => {
  Object.assign(mock, { phase: "approved", id: "ref", coverage: { scheduled: 0, unscheduled: 83, inactive: 1 } });
  await open();
  expect(rendered()).toContain("On 2026-12-16: 0 of 83 active workers have a scheduled shift; 83 have no matching schedule; 1 inactive.");
  await check();
  expect(button("Create 84 workers")!.props.disabled).toBeFalsy();
});

it("distinguishes a missing department from a literal dash and shows the source row", async () => {
  await open(canonicalJson(packet(84, rows => { rows[1].department = "—"; rows[2].department = "  "; })));
  const cells = (i: number) => tree.root.findAllByType("tr")[i + 1].findAllByType("td");
  expect(cells(0)[0].children.join("")).toBe("2");
  expect(cells(0)[4].findAllByType("em")).toHaveLength(1);
  expect(cells(1)[4].findAllByType("em")).toHaveLength(0);
  expect(textOf(cells(1)[4])).toBe("—");
  expect(cells(2)[4].findAllByType("em")).toHaveLength(1);
  expect(cells(0)[3].findAllByType("em")).toHaveLength(1);
});

it("shows employee IDs and departments exactly as the server will store them", async () => {
  await open(canonicalJson(packet(84, rows => { rows[1].employeeId = " test-007 "; rows[1].department = " Line A "; })));
  const cells = tree.root.findAllByType("tr")[2].findAllByType("td");
  expect(textOf(cells[3])).toBe("TEST-007");
  expect(textOf(cells[4])).toBe("Line A");
});

it.each([
  ["blocked", "consumed", "already used or cancelled. A new owner review is required"],
  ["blocked", "occupied", "already occupy this deployment"],
  ["blocked", "not-enabled", "not enabled for this digest"],
  ["blocked", "device-free", "Device-free verification is missing"],
  ["blocked", "date", "not the current factory date"],
  ["blocked", "not-quiet", "The target is not quiet"],
  ["blocked", "legacy", "earlier packet format"],
  ["reconcile", "schedule-changed", "Schedules changed since approval. Cancel this approval and obtain a new owner review"],
  ["reconcile", "receipt", "receipt no longer matches"],
  ["reconcile", "retired", "This import was retired"],
  ["blocked", "invalid", "could not validate this packet"],
])("explains %s (%s) and offers no action", async (phase, reason, message) => {
  Object.assign(mock, { phase, reason, id: phase === "reconcile" ? "ref" : null, digest: reason === "invalid" ? null : undefined });
  await open();
  expect(rendered()).toContain(message);
  expect(checkbox()).toBeUndefined();
  expect(text()).not.toContain("Record approval");
});

it("a changed target cannot restore an old confirmation when the original target returns", async () => {
  await open();
  await check();
  await paint({ target: { ...target, timezone: "America/Chicago" } });
  expect(checkbox()).toBeUndefined();
  await paint({ target });
  expect(button("Record approval")!.props.disabled).toBe(true);
});

it("blocks closing during a fresh check and cancels dispatch when admin access disappears", async () => {
  await open();
  await check();
  let finish!: () => void;
  const snapshot = await mock.fresh();
  mock.fresh.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(snapshot); }));
  await click("Record approval");
  expect(button("Close preview")!.props.disabled).toBe(true);
  await paint({ admin: false });
  await act(async () => finish());
  expect(mock.approve).not.toHaveBeenCalled();
  expect(tree.toJSON()).toBeNull();
});
