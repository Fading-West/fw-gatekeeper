import { getFunctionName } from "convex/server";
import { readFileSync } from "node:fs";
import { StrictMode } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { RosterImportResult, RosterImportRow, WorkerRow } from "../../../domain";
import Import from "./Import";

const W = (workerId: string, name: string, employeeId: string | null, department: string, extra: Partial<WorkerRow> = {}): WorkerRow => ({
  workerId: workerId as WorkerRow["workerId"], name, employeeId, department, active: true, enrolled: true, needsReenroll: false,
  templateUpdatedAt: null, biometricsPurgedAt: null, ...extra,
});
const mocks = vi.hoisted(() => ({
  importRoster: vi.fn(),
  session: { isAdmin: true, canEdit: true },
  workers: [] as unknown[],
}));
vi.mock("convex/react", () => ({
  useQuery: (ref: Parameters<typeof getFunctionName>[0]) => (getFunctionName(ref) === "workers:list" ? mocks.workers : []),
  useMutation: () => mocks.importRoster,
}));
vi.mock("../lib/session", () => ({ useSession: () => mocks.session }));
vi.mock("../lib/router", () => ({ Link: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
afterEach(() => {
  vi.clearAllMocks();
  mocks.session = { isAdmin: true, canEdit: true };
});

/** Server stand-in: creates new rows (ids n1, n2, ...), applies matched rows. */
function fakeServer() {
  let n = 0;
  mocks.importRoster.mockImplementation(async ({ rows }: { rows: RosterImportRow[] }): Promise<RosterImportResult[]> =>
    rows.map((r) => ({ key: r.key, status: r.match ? "updated" : "created", workerId: (r.match ?? `n${++n}`) as RosterImportResult["workerId"], reactivated: r.reactivate, code: null, message: null })));
}

const text = (node: ReactTestInstance): string => node.children.map((c) => (typeof c === "string" ? c : text(c))).join("");
const button = (tree: ReactTestRenderer, label: RegExp) => tree.root.findAll((n) => n.type === "button" && label.test(text(n)))[0];
async function render() {
  let tree!: ReactTestRenderer;
  // StrictMode, as in main.tsx: double-run effects must not send a batch twice.
  await act(async () => { tree = create(<StrictMode><Import /></StrictMode>); });
  return tree;
}
/** Let async work (file reading, the lazy xlsx chunk, batches) settle until `ready` holds (2 s at most). */
async function flush(ready: () => boolean = () => false) {
  for (let i = 0; i < 200; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, i < 5 ? 0 : 10)); });
    if (i >= 5 && ready()) return;
  }
}

it("names-only paste: pick a department, import in bounded batches, then point at face enrollment", async () => {
  mocks.workers = [W("w1", "Marcus Bell", "E1001", "Framing")];
  fakeServer();
  const tree = await render();
  const names = Array.from({ length: 30 }, (_, i) => `Worker ${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`);
  await act(async () => tree.root.findByProps({ id: "import-paste" }).props.onChange({ target: { value: ["Bell, Marcus", ...names].join("\n") } }));
  // Every new row needs a department until one is picked; Marcus is unchanged (matched by name, keeps his).
  expect(button(tree, /Pick a department first/).props.disabled).toBe(true);
  expect(text(tree.root)).toContain("30 with problems");
  await act(async () => tree.root.findByProps({ id: "import-department" }).props.onChange({ target: { value: "framing" } }));
  const go = button(tree, /Import 30 workers/);
  await act(async () => go.props.onClick());
  await flush(() => text(tree.root).includes("Import finished"));

  expect(mocks.importRoster.mock.calls.map((c) => c[0].rows.length)).toEqual([25, 5]);
  expect(mocks.importRoster.mock.calls[0][0].rows[0]).toEqual({ key: 2, name: names[0], employeeId: null, department: "Framing", match: null, reactivate: false });
  const out = text(tree.root);
  expect(out).toContain("Import finished");
  expect(out).toContain("30 workers need a face enrolled");
  expect(tree.root.findAll((n) => n.type === "a" && n.props.href === "/people/n1?enroll=1")).toHaveLength(1);
});

it("xlsx upload: headings below a title, updates shown old -> new, problems and reactivations excluded by default", async () => {
  mocks.workers = [
    W("w1", "Marcus Bell", "1001", "Framing"),
    W("w2", "Rosa Delgado", "1015", "Paint", { active: false }),
  ];
  fakeServer();
  const tree = await render();
  const bytes = readFileSync(new URL("../../../spec/fixtures/roster/messy-roster.xlsx", import.meta.url));
  const input = tree.root.findByProps({ type: "file" });
  await act(async () => input.props.onChange({ target: { files: [new File([bytes], "messy-roster.xlsx")], value: "x" } }));
  await flush(() => text(tree.root).includes("Will update"));
  const out = text(tree.root);
  expect(out).toContain("messy-roster.xlsx");
  expect(out).toMatch(/8 rows: 4 new, 2 to update, 0 unchanged, 2 with problems/);
  expect(out).toContain("Department: Framing → Paint");
  expect(out).toContain("Needs a department. Pick one above for rows without a department.");
  expect(out).toContain("Will reactivate");
  expect(out).toContain("Same as row 6.");
  // Kate O'Brien has no department: the picker shows; the sheet picker lists both visible sheets.
  expect(tree.root.findAllByProps({ id: "import-department" })).toHaveLength(1);
  expect(tree.root.findAllByType("option").filter((o) => o.props.children === "Notes")).toHaveLength(1);
  await act(async () => tree.root.findByProps({ id: "import-department" }).props.onChange({ target: { value: "Yard" } }));

  await act(async () => button(tree, /Import 6 workers/).props.onClick());
  await flush(() => text(tree.root).includes("Import finished"));
  const sent = mocks.importRoster.mock.calls.flatMap((c) => c[0].rows as RosterImportRow[]);
  expect(sent.map((r) => [r.key, r.name, r.employeeId, r.department, r.match])).toEqual([
    [5, "Marcus Bell", "1001", "Paint", "w1"],
    [8, "Linh Nguyen", "1016", "Framing", null], // the known spelling,
    [9, "Jae Park", "1017", "Paint & Finish", null],
    [11, "Sam Okafor", "123456789012", "Yard", null],
    [12, "Kate O'Brien", null, "Yard", null],
    [13, "Omar Haddad", "1019", "Paint", null],
  ]);
  expect(sent.some((r) => r.reactivate)).toBe(false);
});

it("a failed batch stops with a retry that resumes where it stopped", async () => {
  mocks.workers = [];
  fakeServer();
  const ok = mocks.importRoster.getMockImplementation()!;
  mocks.importRoster.mockRejectedValueOnce(new Error("network connection lost"));
  const tree = await render();
  await act(async () => tree.root.findByProps({ id: "import-paste" }).props.onChange({ target: { value: "Name\tDept\nAna Ruiz\tPaint\nNia Okoro\tYard" } }));
  await act(async () => button(tree, /Import 2 workers/).props.onClick());
  await flush(() => text(tree.root).includes("Import stopped"));
  expect(text(tree.root)).toContain("Import stopped");
  mocks.importRoster.mockImplementation(ok);
  await act(async () => button(tree, /Try again/).props.onClick());
  await flush(() => text(tree.root).includes("Import finished"));
  expect(mocks.importRoster).toHaveBeenCalledTimes(2);
  expect(text(tree.root)).toContain("Import finished");
});

it("viewers get no import", async () => {
  mocks.session = { isAdmin: false, canEdit: false };
  const tree = await render();
  expect(text(tree.root)).toContain("Your account can't import workers.");
  expect(tree.root.findAllByProps({ id: "import-paste" })).toHaveLength(0);
});
