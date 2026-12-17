import { getFunctionName } from "convex/server";
import { strToU8, zipSync } from "fflate";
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

it("names-only paste: the optional department for rows without one, import in bounded batches, then point at face enrollment", async () => {
  mocks.workers = [W("w1", "Marcus Bell", "E1001", "Framing")];
  fakeServer();
  const tree = await render();
  const names = Array.from({ length: 30 }, (_, i) => `Worker ${String.fromCharCode(65 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`);
  await act(async () => tree.root.findByProps({ id: "import-paste" }).props.onChange({ target: { value: ["Bell, Marcus", ...names].join("\n") } }));
  // No department is needed: the rows import as they are; Marcus is unchanged (matched by name, keeps his).
  expect(button(tree, /Import 30 workers/).props.disabled).toBeFalsy();
  expect(text(tree.root)).toContain("31 rows: 30 new, 0 to update, 1 unchanged.");
  expect(text(tree.root)).toContain("Department for rows without one (optional)");
  expect(tree.root.findByProps({ id: "import-department" }).props.placeholder).toBe("No department");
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
  expect(out).toMatch(/8 rows: 5 new, 2 to update, 0 unchanged, 1 with problems/);
  expect(out).toContain("Department: Framing → Paint");
  expect(out).not.toContain("Needs a department");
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

it("no department, role tags and nameless rows: imports with none, shows the sheet's text, skips nameless rows quietly", async () => {
  mocks.workers = [W("w1", "Marcus Bell", null, "Framing")];
  fakeServer();
  const tree = await render();
  await paste(tree, ["Employee Name\tEmployee ID #", "Quentin Harlow (SL)\tF-", "Marcus Bell (AM / Assist. Super)\t", "(D)\t", "(D)\tX-", "\t-", "Lee Park\t", "Lee Park (CEO)\t", "(D)\tE77"].join("\n"));
  const out = text(tree.root);
  expect(out).toContain("5 rows: 2 new, 0 to update, 1 unchanged, 2 with problems.");
  expect(out).toContain("3 rows without a name were skipped");
  expect(out).toContain("Rows 4, 5, 6: no name and no employee ID");
  expect(out).toContain("from: Quentin Harlow (SL)");
  expect(out).toContain("from: Marcus Bell (AM / Assist. Super)");
  expect(out).toContain("No name for employee ID E77.");
  expect(out).toContain("Same as row 7. If they are two people, add employee IDs to tell them apart.");
  // Placeholder IDs ("F-") are no ID, so they are never a duplicate-ID problem.
  expect(out).not.toContain("Employee ID is on rows");
  expect(out).toContain("No department");
  await act(async () => button(tree, /Import 2 workers/).props.onClick());
  await flush(() => text(tree.root).includes("Import finished"));
  const sent = mocks.importRoster.mock.calls.flatMap((c) => c[0].rows as RosterImportRow[]);
  expect(sent.map((r) => [r.key, r.name, r.employeeId, r.department])).toEqual([[2, "Quentin Harlow", null, null], [7, "Lee Park", null, null]]);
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

const paste = (tree: ReactTestRenderer, value: string) => act(async () => tree.root.findByProps({ id: "import-paste" }).props.onChange({ target: { value } }));
const boxes = (tree: ReactTestRenderer) => tree.root.findAll((n) => n.type === "input" && n.props.type === "checkbox");
const select = (tree: ReactTestRenderer, label: string) => tree.root.findAll((n) => typeof n.type === "function" && n.props.label === label)[0];

it("a tick belongs to its row: a different paste with another inactive worker on that line starts unticked", async () => {
  mocks.workers = [W("w1", "Beth Turner", null, "Framing", { active: false }), W("w2", "Rosa Delgado", null, "Paint", { active: false })];
  fakeServer();
  const tree = await render();
  await paste(tree, "Name\tDept\nBeth Turner\tFraming");
  expect(boxes(tree).map((b) => b.props.checked)).toEqual([false]);
  await act(async () => boxes(tree)[0].props.onChange({ target: { checked: true } }));
  expect(button(tree, /Import 1 worker/)).toBeDefined();
  // Row 2 is now another inactive worker: reactivating them must be its own choice.
  await paste(tree, "Name\tDept\nRosa Delgado\tPaint");
  expect(text(tree.root)).toContain("Rosa Delgado");
  expect(boxes(tree).map((b) => b.props.checked)).toEqual([false]);
  expect(button(tree, /Nothing to import/).props.disabled).toBe(true);
  // The same row again keeps its tick.
  await act(async () => boxes(tree)[0].props.onChange({ target: { checked: true } }));
  await paste(tree, "Name\tDept\nRosa Delgado\tPaint\n");
  expect(boxes(tree).map((b) => b.props.checked)).toEqual([true]);
});

it("a column choice holds for that text only: a paste with other headings is mapped from its own", async () => {
  mocks.workers = [];
  const tree = await render();
  await paste(tree, "Name\tTeam\tArea\nAna Ruiz\tBlue\tPaint");
  expect(text(tree.root)).toContain("Blue");
  await act(async () => select(tree, "Department").props.onChange({ target: { value: "2" } }));
  expect(text(tree.root)).toContain("Paint");
  // Editing a value keeps the choice; different headings start over.
  await paste(tree, "Name\tTeam\tArea\nAna Ruiz\tBlue\tPaint & Finish");
  expect(text(tree.root)).toContain("Paint & Finish");
  await paste(tree, "Worker\tDept\nNia Okoro\tYard");
  expect(select(tree, "Department").props.value).toBe(1);
  expect(text(tree.root)).toContain("Yard");
  expect(text(tree.root)).not.toContain("No department");
});

it("a hidden sheet is never chosen: with data only on hidden sheets, the page says so", async () => {
  mocks.workers = [];
  const sheet = (cells: string[]) => strToU8(`<worksheet><sheetData>${cells.map((c, r) => `<row r="${r + 1}"><c r="A${r + 1}" t="inlineStr"><is><t>${c}</t></is></c></row>`).join("")}</sheetData></worksheet>`);
  const bytes = zipSync({
    "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="Old list" sheetId="1" state="hidden" r:id="rId1"/><sheet name="Roster" sheetId="2" r:id="rId2"/><sheet name="Notes" sheetId="3" r:id="rId3"/></sheets></workbook>'),
    "xl/_rels/workbook.xml.rels": strToU8('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Target="worksheets/sheet3.xml"/></Relationships>'),
    "xl/worksheets/sheet1.xml": sheet(["Name", "Ana Ruiz"]),
    "xl/worksheets/sheet2.xml": sheet([]),
    "xl/worksheets/sheet3.xml": sheet([]),
  });
  const tree = await render();
  await act(async () => tree.root.findByProps({ type: "file" }).props.onChange({ target: { files: [new File([bytes], "roster.xlsx")], value: "x" } }));
  await flush(() => text(tree.root).includes("roster.xlsx"));
  expect(select(tree, "Sheet").props.value).toBe(1);
  expect(tree.root.findAllByType("option").map((o) => o.props.children)).toEqual(["Roster", "Notes"]);
  expect(text(tree.root)).toContain("This workbook's data is on hidden sheets only (Old list).");
  expect(text(tree.root)).not.toContain("Ana Ruiz");
});

it("leaving the page stops the import after the batch in flight", async () => {
  mocks.workers = [];
  let release!: () => void;
  mocks.importRoster.mockImplementation(({ rows }: { rows: RosterImportRow[] }) => new Promise((resolve) => {
    release = () => resolve(rows.map((r) => ({ key: r.key, status: "created", workerId: `n${r.key}`, reactivated: false, code: null, message: null })));
  }));
  const tree = await render();
  await paste(tree, ["Name\tDept", ...Array.from({ length: 30 }, (_, i) => `Worker ${String.fromCharCode(65 + (i % 26))}${i}\tPaint`)].join("\n"));
  await act(async () => button(tree, /Import 30 workers/).props.onClick());
  expect(mocks.importRoster).toHaveBeenCalledTimes(1);
  await act(async () => tree.unmount());
  await act(async () => release());
  await flush();
  expect(mocks.importRoster).toHaveBeenCalledTimes(1);
});

it("the Columns panel stays open once a name column is picked; the file picker shows keyboard focus", async () => {
  mocks.workers = [];
  const tree = await render();
  const label = tree.root.findAll((n) => n.type === "label" && n.findAllByProps({ type: "file" }).length > 0)[0];
  expect(label.props.className).toContain("has-[:focus-visible]:outline-2");
  await paste(tree, "ID\tWho\tDept\n1001\tAna Ruiz\tPaint");
  const details = () => tree.root.findByType("details");
  expect(details().props.open).toBe(true);
  expect(text(tree.root)).toContain("Choose which column holds the names.");
  await act(async () => select(tree, "Full name").props.onChange({ target: { value: "1" } }));
  expect(text(tree.root)).not.toContain("Choose which column holds the names.");
  expect(details().props.open).toBe(true);
});
