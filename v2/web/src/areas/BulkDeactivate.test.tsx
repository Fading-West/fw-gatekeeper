import { getFunctionName } from "convex/server";
import { ConvexError } from "convex/values";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WorkerRow } from "../../../domain";
import People from "./People";

const mock = vi.hoisted(() => ({
  role: "admin", member: "admin1", search: "", rows: [] as WorkerRow[], send: vi.fn(),
}));
vi.mock("convex/react", () => ({
  useQuery: (ref: Parameters<typeof getFunctionName>[0], args: { includeInactive?: boolean }) =>
    getFunctionName(ref) === "workers:list" ? mock.rows.filter(w => args.includeInactive || w.active) : [],
  useMutation: (ref: Parameters<typeof getFunctionName>[0]) => {
    const name = getFunctionName(ref);
    return name === "workers:deactivateReviewed" ? mock.send : () => { throw new Error("Unexpected mutation " + name); };
  },
}));
vi.mock("../lib/session", () => ({
  useSession: () => ({ isAdmin: mock.role === "admin", canEdit: mock.role !== "viewer", me: { memberId: mock.member } }),
  useNow: () => 0,
}));
vi.mock("../lib/router", () => ({
  useLocation: () => ({ query: new URLSearchParams(mock.search) }), Link: "a", navigate: vi.fn(), setQuery: vi.fn(),
}));

const row = (workerId: string, rosterSequence: number, name: string, department: string, active = true) => ({
  workerId, name, rosterSequence, department, employeeId: null, active, enrolled: true, needsReenroll: false,
  templateUpdatedAt: 1, biometricsPurgedAt: null,
}) as WorkerRow;
let tree: ReactTestRenderer;
const mount = async () => { await act(async () => { tree = create(<People />); }); };
const refresh = async () => { await act(async () => tree.update(<People />)); };
const dialog = () => tree.root.findByType("dialog");
function content(node: ReactTestInstance): string {
  return node.children.map(c => typeof c === "string" ? c : content(c)).join("");
}
const find = (text: string) => tree.root.findAllByType("button").find(b => content(b) === text);
function click(text: string) {
  const b = find(text);
  if (!b || b.props.disabled) throw new Error("Missing or disabled button " + text);
  return act(async () => { await b.props.onClick(); });
}
const check = (i: number) => act(async () => {
  const box = dialog().findAllByProps({ type: "checkbox" })[i];
  box.props.onChange({ target: { checked: !box.props.checked } });
});
const filter = (value: string) => act(async () => {
  dialog().findByProps({ "aria-label": "Filter active workers" }).props.onChange({ target: { value } });
});
async function reviewAll() {
  await mount();
  await click("Deactivate workers");
  await click("Select shown (3)");
  await click("Review selection");
}
beforeEach(() => {
  mock.rows = [row("alpha", 10, "Example One", "Paint"), row("beta", 11, "Example One", "Paint"),
    { ...row("gamma", 12, "Example Two", "Electrical"), employeeId: "E003" }, row("delta", 13, "Inactive Example", "Paint", false)];
  mock.role = "admin";
  mock.member = "admin1";
  mock.search = "";
  mock.send.mockReset().mockResolvedValue("deactivated");
});
afterEach(async () => { await act(async () => tree.unmount()); });

it.each(["viewer", "supervisor"])("hides the control from %s", async role => {
  mock.role = role;
  await mount();
  expect(find("Deactivate workers")).toBeUndefined();
});

it("does not offer deactivation in the inactive filter or for an all-inactive roster", async () => {
  mock.search = "show=inactive";
  await mount();
  expect(find("Deactivate workers")).toBeUndefined();
  mock.search = "";
  mock.rows = mock.rows.filter(w => !w.active);
  await refresh();
  await click("Deactivate workers");
  expect(dialog().findAllByProps({ type: "checkbox" })).toHaveLength(0);
  expect(find("Review selection")!.props.disabled).toBe(true);
});

it("previews exactly 41 active fictional IDs, excludes 11 inactive and blocks same-count replacements", async () => {
  mock.rows = Array.from({ length: 52 }, (_, i) => ({
    ...row(`fixture-${i}`, 1000 + i * 7, "Fictional worker", "", i >= 11),
    employeeId: i === 11 ? "E-001" : null,
  }));
  await mount();
  await click("Deactivate workers");
  await click("Select shown (41)");
  await click("Review selection");
  const reviewed = () => dialog().findAllByType("li").map(item => {
    const [id, version] = item.findAllByType("code").map(content);
    expect(content(item)).toContain(`Internal worker ID ${id}`);
    expect(content(item)).toContain(`Selected roster version ${version}`);
    return [id, Number(version)];
  });
  const expected = mock.rows.slice(11).map(w => [w.workerId, w.rosterSequence]);
  expect(reviewed()).toEqual(expected);
  expect(content(dialog())).toContain("Employee ID E-001");
  expect(find("Deactivate 41 workers")).toBeDefined();
  mock.rows[0] = { ...mock.rows[0], active: true, rosterSequence: 53 };
  mock.rows[11] = { ...mock.rows[11], active: false, rosterSequence: 54 };
  await refresh();
  expect(find("Deactivate 41 workers")).toBeUndefined();
  expect(content(dialog())).toContain("Already inactive");
  expect(reviewed()).toEqual(expected);
  expect(content(dialog().findAllByType("li")[0])).toContain("Current roster version 54");
  await click("Cancel");
  await click("Deactivate workers");
  expect(content(dialog())).toContain("0 selected");
  await click("Select shown (41)");
  await click("Review selection");
  expect(reviewed()).toEqual([[mock.rows[0].workerId, 53], ...expected.slice(1)]);
  await click("Cancel");
  expect(mock.send).not.toHaveBeenCalled();
});

it("selects exact IDs across filters, distinguishes namesakes, and sends only after review", async () => {
  await mount();
  await act(async () => tree.root.findByProps({ type: "search" }).props.onChange({ target: { value: "paint" } }));
  await click("Deactivate workers");
  expect(content(dialog())).not.toContain("Inactive Example");
  expect(find("Review selection")!.props.disabled).toBe(true);
  await click("Select shown (2)");
  await check(0);
  await filter("E003");
  expect(content(dialog())).toContain("1 outside this view");
  await check(0);
  await click("Review selection");
  expect(content(dialog())).toContain("Review 2 workers");
  expect(content(dialog())).toContain("Internal worker ID beta");
  expect(content(dialog())).not.toContain("Internal worker ID alpha");
  expect(content(dialog())).toContain("Employee ID E003");
  expect(content(dialog())).toContain("Internal worker ID gamma");
  expect(content(dialog())).toContain("Selected roster version 12");
  expect(mock.send).not.toHaveBeenCalled();
  await click("Deactivate 2 workers");
  expect(mock.send.mock.calls).toEqual([
    [{ workerId: "beta", expectedRosterSequence: 11 }],
    [{ workerId: "gamma", expectedRosterSequence: 12 }],
  ]);
  expect(content(dialog())).toContain("Actions · 2 committed");
  await click("Done");
  expect(tree.root.findAllByType("dialog")).toHaveLength(0);
});

it("back, clear, cancel and reopening cannot authorize an earlier selection", async () => {
  await reviewAll();
  await click("Back");
  await click("Clear all");
  expect(find("Review selection")!.props.disabled).toBe(true);
  await check(0);
  await click("Review selection");
  await click("Cancel");
  await click("Deactivate workers");
  expect(content(dialog())).toContain("0 selected");
  expect(mock.send).not.toHaveBeenCalled();
});

it("blocks missing versions on the old backend", async () => {
  delete mock.rows[0].rosterSequence;
  await mount();
  await click("Deactivate workers");
  expect(content(dialog())).toContain("versions are unavailable");
  expect(find("Review selection")!.props.disabled).toBe(true);
  expect(mock.send).not.toHaveBeenCalled();
});

it("shows the captured pair beside a newer or unavailable version without refreshing the request", async () => {
  const workerId = ("internal-" + "x".repeat(40)) as WorkerRow["workerId"];
  const version = 823741;
  mock.rows[2] = { ...mock.rows[2], workerId, rosterSequence: version };
  await mount();
  await click("Deactivate workers");
  await filter("E003");
  expect(content(dialog())).toContain(`Internal worker ID ${workerId}`);
  expect(content(dialog())).toContain(`Current roster version ${version}`);
  await check(0);
  await click("Review selection");
  mock.rows[2] = { ...mock.rows[2], employeeId: "CHANGED", rosterSequence: version + 1 };
  await refresh();
  expect(content(dialog())).toContain("Employee ID E003");
  expect(content(dialog())).not.toContain("CHANGED");
  expect(content(dialog())).toContain(`Selected roster version ${version}`);
  expect(content(dialog())).toContain(`Current roster version ${version + 1}`);
  expect(find("Deactivate 1 worker")).toBeUndefined();
  delete mock.rows[2].rosterSequence;
  await refresh();
  expect(content(dialog())).toContain("Current roster version unavailable");
  expect(content(dialog())).toContain(`Internal worker ID ${workerId}`);
  expect(content(dialog())).toContain(`Selected roster version ${version}`);
  expect(find("Deactivate 1 worker")).toBeUndefined();
  await click("Cancel");
  expect(mock.send).not.toHaveBeenCalled();
});

it("keeps the displayed ID and version through a lost response, retry and roster update", async () => {
  await mount();
  await click("Deactivate workers");
  await filter("gamma");
  await check(0);
  await click("Review selection");
  const verify = () => {
    expect(content(dialog())).toContain("Internal worker ID gamma");
    expect(content(dialog())).toContain("Selected roster version 12");
  };
  verify();
  mock.send.mockRejectedValueOnce(new Error("connection lost"));
  await click("Deactivate 1 worker");
  verify();
  await click("Review retry (1)");
  verify();
  await click("Deactivate 1 worker");
  mock.rows[2] = { ...mock.rows[2], rosterSequence: 97, active: false };
  await refresh();
  verify();
  expect(content(dialog())).toContain("Current roster version 97");
  expect(content(dialog())).toContain("Attempt 1 · Outcome unknown");
  const request = { workerId: "gamma", expectedRosterSequence: 12 };
  expect(mock.send.mock.calls).toEqual([[request], [request]]);
});

it("keeps the exact reviewed snapshot when rows change and requires a new review", async () => {
  await reviewAll();
  mock.rows = [{ ...mock.rows[0], active: false }, { ...mock.rows[1], name: "Replacement", rosterSequence: 20 }];
  await refresh();
  expect(content(dialog())).toContain("Changed since selection");
  expect(content(dialog())).toContain("Already inactive");
  expect(content(dialog())).toContain("Unavailable");
  expect(content(dialog())).not.toContain("Replacement");
  expect(find("Deactivate 3 workers")).toBeUndefined();
  await click("Remove marked (3)");
  expect(mock.send).not.toHaveBeenCalled();
  await check(0);
  await click("Review selection");
  expect(content(dialog())).toContain("Replacement");
  await click("Deactivate 1 worker");
  expect(mock.send).toHaveBeenCalledWith({ workerId: "beta", expectedRosterSequence: 20 });
});

it("reports server-side skips individually and never automatically resubmits them", async () => {
  await reviewAll();
  mock.send.mockResolvedValueOnce("inactive").mockResolvedValueOnce("changed").mockResolvedValueOnce("missing");
  await click("Deactivate 3 workers");
  expect(content(dialog())).toContain("Actions · 0 committed · 1 already inactive · 2 unresolved");
  expect(content(dialog())).toContain("Changed · select again");
  expect(content(dialog())).toContain("Unavailable · skipped");
  expect(content(dialog())).not.toContain("Review retry");
});

it("stops at a failed request, reviews only unfinished workers, and never repeats a success", async () => {
  await reviewAll();
  mock.send.mockResolvedValueOnce("deactivated").mockRejectedValueOnce(new ConvexError({ code: "INVALID_ARGUMENT", message: "Synthetic refusal" }));
  await click("Deactivate 3 workers");
  expect(mock.send).toHaveBeenCalledTimes(2);
  expect(content(dialog())).toContain("Actions · 1 committed");
  expect(content(dialog())).toContain("Synthetic refusal");
  expect(content(dialog())).toContain("Failed");
  expect(content(dialog())).toContain("Not sent");
  await click("Review retry (2)");
  expect(content(dialog())).toContain("Review 2 workers");
  expect(content(dialog())).not.toContain("Internal worker ID alpha");
  expect(mock.send).toHaveBeenCalledTimes(2);
  await click("Deactivate 2 workers");
  expect(mock.send.mock.calls.map(([a]) => a.workerId)).toEqual(["alpha", "beta", "beta", "gamma"]);
});

it("distinguishes an ambiguous response and excludes inactive or revised rows from retry", async () => {
  await reviewAll();
  mock.send.mockRejectedValueOnce(new Error("network disconnected"));
  await click("Deactivate 3 workers");
  expect(content(dialog())).toContain("Outcome unknown");
  mock.rows = [{ ...mock.rows[0], active: false }, { ...mock.rows[1], rosterSequence: 15 }, mock.rows[2]];
  await refresh();
  expect(content(dialog())).toContain("Current roster · Inactive");
  await click("Review retry (1)");
  await click("Deactivate 1 worker");
  expect(mock.send.mock.calls.map(([a]) => a.workerId)).toEqual(["alpha", "gamma"]);
});

it.each(["stop", "role change", "admin change", "navigation"])("prevents duplicate submissions and further sends on %s", async exit => {
  await reviewAll();
  let resolve!: (result: string) => void;
  mock.send.mockReturnValueOnce(new Promise<string>(done => { resolve = done; }));
  let pending!: Promise<void>;
  const confirm = find("Deactivate 3 workers")!.props.onClick;
  await act(async () => { pending = confirm(); await confirm(); });
  expect(mock.send).toHaveBeenCalledTimes(1);
  let prevented = false;
  dialog().props.onCancel({ preventDefault() { prevented = true; } });
  expect(prevented).toBe(true);
  if (exit === "stop") await click("Stop after this worker");
  if (exit === "role change") { mock.role = "viewer"; await refresh(); }
  if (exit === "admin change") { mock.member = "admin2"; await refresh(); }
  if (exit === "navigation") await act(async () => tree.unmount());
  await act(async () => { resolve("deactivated"); await pending; });
  expect(mock.send).toHaveBeenCalledTimes(1);
  if (exit === "stop") expect(content(dialog())).toContain("Not sent");
});

it("excludes ten previously deactivated synthetic rows from Select shown and every request", async () => {
  mock.rows = [mock.rows[0], ...Array.from({ length: 10 }, (_, i) => row("prior-" + i, i + 30, "Inactive " + i, "Paint", false))];
  await mount();
  await click("Deactivate workers");
  await click("Select shown (1)");
  await click("Review selection");
  await click("Deactivate 1 worker");
  expect(mock.send.mock.calls).toEqual([[{ workerId: "alpha", expectedRosterSequence: 10 }]]);
});

it("keeps a lost result and all original identities after retrying only the other two", async () => {
  await reviewAll();
  mock.send.mockRejectedValueOnce(new Error("network lost"));
  await click("Deactivate 3 workers");
  mock.rows[0] = { ...mock.rows[0], active: false, rosterSequence: 15 };
  await refresh();
  await click("Review retry (2)");
  expect(content(dialog())).toContain("2 of 3 originally selected");
  await click("Back");
  expect(content(dialog())).toContain("Outcome unknown");
  await click("Review retry (2)");
  await click("Deactivate 2 workers");
  const result = content(dialog());
  expect(result).toContain("Original selection · 3 workers");
  expect(result).toContain("Actions · 2 committed · 0 already inactive · 1 unresolved");
  expect(result).toContain("Outcome unknown");
  expect(result).toContain("Internal worker ID alpha");
  expect(result).toContain("Attempt 1 · Not sent");
  expect(result).toContain("Attempt 2 · Deactivation committed");
  expect(mock.send.mock.calls.map(([a]) => a.workerId)).toEqual(["alpha", "beta", "gamma"]);
});

it("distinguishes committed actions from reactivation during a later request", async () => {
  await reviewAll();
  let finish!: (value: string) => void;
  mock.send.mockResolvedValueOnce("deactivated").mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve; }));
  let pending!: Promise<void>;
  await act(async () => { pending = find("Deactivate 3 workers")!.props.onClick(); });
  mock.rows[0] = { ...mock.rows[0], active: true, rosterSequence: 19 };
  mock.rows[1] = { ...mock.rows[1], active: false, rosterSequence: 20 };
  mock.rows[2] = { ...mock.rows[2], active: false, rosterSequence: 21 };
  await refresh();
  await act(async () => { finish("deactivated"); await pending; });
  expect(content(dialog())).toContain("Actions · 3 committed");
  expect(content(dialog())).toContain("Current roster · 1 active · 2 inactive");
  expect(content(dialog())).toContain("Current roster · Active · version changed");
  const first = content(dialog().findAllByType("li")[0]);
  expect(first).toContain("Selected roster version 10");
  expect(first).toContain("Current roster version 19");
  expect(content(dialog())).toContain("Check the latest roster and audit");
  expect(content(dialog())).not.toContain("Review retry");
  mock.rows = mock.rows.slice(1);
  await refresh();
  expect(content(dialog())).toContain("Current roster · Unavailable");
  expect(content(dialog())).toContain("Internal worker ID alpha");
});

it("keeps per-worker results through multiple retries, stops and stale retry selections", async () => {
  await reviewAll();
  mock.send.mockResolvedValueOnce("inactive").mockRejectedValueOnce(new Error("network lost"));
  await click("Deactivate 3 workers");
  await click("Review retry (2)");
  mock.rows[2] = { ...mock.rows[2], name: "Revised", rosterSequence: 20 };
  await refresh();
  expect(find("Deactivate 2 workers")).toBeUndefined();
  expect(content(dialog())).toContain("retry selection changed");
  await click("Back");
  await click("Review retry (1)");
  mock.send.mockRejectedValueOnce(new ConvexError({ code: "INVALID_ARGUMENT", message: "Synthetic refusal" }));
  await click("Deactivate 1 worker");
  await click("Review retry (1)");
  await click("Deactivate 1 worker");
  expect(mock.send.mock.calls.map(([a]) => a.workerId)).toEqual(["alpha", "beta", "beta", "beta"]);
  const result = content(dialog());
  expect(result).toContain("1 committed · 1 already inactive · 1 unresolved");
  expect(result).toContain("Attempt 1 · Outcome unknown");
  expect(result).toContain("Attempt 2 · Failed · Synthetic refusal");
  expect(result).toContain("Attempt 3 · Deactivation committed");
  expect(result).toContain("Not sent");
  expect(result).toContain("Example Two");
  expect(result).not.toContain("Revised");
  expect(result).not.toContain("Review retry");
});

it.each([" Unknown department ", "ALPHA", "example one"])("uses the directory filter in the picker (%s)", async term => {
  mock.rows[0] = { ...mock.rows[0], department: "" };
  mock.rows[1] = { ...mock.rows[1], active: false };
  await mount();
  await act(async () => tree.root.findByProps({ type: "search" }).props.onChange({ target: { value: term } }));
  expect(content(tree.root)).toContain("Unknown department");
  expect(content(tree.root)).toContain("worker alpha");
  await click("Deactivate workers");
  expect(content(dialog())).toContain("Unknown department");
  expect(content(dialog())).toContain("Internal worker ID alpha");
  expect(dialog().findAllByProps({ type: "checkbox" })).toHaveLength(1);
  expect(mock.send).not.toHaveBeenCalled();
});

it("uses the Needs a face scope for searches, including re-enrollment and excluding inactive rows", async () => {
  vi.stubEnv("FWG_FACE_MODELS", "ready");
  try {
    mock.search = "show=needs_face";
    mock.rows[0].enrolled = false;
    mock.rows[2].needsReenroll = true;
    mock.rows[3].enrolled = false;
    await mount();
    await click("Deactivate workers");
    await filter("Paint");
    await click("Select shown (1)");
    await filter("E003");
    await click("Select shown (1)");
    await click("Review selection");
    expect(content(dialog())).toContain("automatic import rollback");
    await click("Deactivate 2 workers");
    expect(mock.send.mock.calls.map(([a]) => a.workerId)).toEqual(["alpha", "gamma"]);
  } finally { vi.unstubAllEnvs(); }
});

it("Escape from retry review returns to the entire ledger and a later skip cannot erase an unknown reply", async () => {
  await reviewAll();
  mock.send.mockRejectedValueOnce(new Error("network lost"));
  await click("Deactivate 3 workers");
  await click("Review retry (3)");
  const preventDefault = vi.fn();
  await act(async () => dialog().props.onCancel({ preventDefault }));
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(content(dialog())).toContain("Outcome unknown");
  await click("Review retry (3)");
  mock.send.mockResolvedValueOnce("inactive");
  await click("Deactivate 3 workers");
  expect(content(dialog())).toContain("Attempt 1 · Outcome unknown");
  expect(content(dialog())).toContain("Attempt 2 · Already inactive");
  expect(content(dialog())).toContain("Check the audit history");
  expect(content(dialog())).not.toContain("Review retry");
});
