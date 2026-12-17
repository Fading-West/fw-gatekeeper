import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import People from "./People";
const mocks = vi.hoisted(() => ({ create: vi.fn(), navigate: vi.fn(), pending: [] as unknown[] }));
vi.mock("convex/react", () => ({ useQuery: (_ref: unknown, args: object) => "includeInactive" in args ? [] : mocks.pending, useMutation: () => mocks.create }));
vi.mock("../lib/session", () => ({ useSession: () => ({ isAdmin: true, canEdit: true, tz: "UTC" }), useNow: () => 0 }));
vi.mock("../lib/router", () => ({ useLocation: () => ({ query: new URLSearchParams() }), setQuery: vi.fn(), navigate: mocks.navigate, Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span> }));
vi.mock("../ui", async (original) => ({ ...await original<typeof import("../ui")>(), Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div>{children}</div> : null, Confirm: ({ open, onConfirm }: { open: boolean; onConfirm: () => void }) =>
  open ? <button onClick={onConfirm}>Confirm identity</button> : null }));
afterEach(() => vi.clearAllMocks());
it.each(["cancel", "unmount"])("does not navigate after create completes following %s", async (exit) => {
  let resolve!: (value: { workerId: string }) => void;
  mocks.create.mockReturnValue(new Promise<{ workerId: string }>(done => { resolve = done; }));
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<People />); });
  const button = (label: string) => tree.root.findAllByType("button").find(b => b.children.includes(label))!;
  await act(async () => button("Add worker").props.onClick());
  const name = () => tree.root.findAllByType("input").find(i => i.props.autoFocus)!;
  await act(async () => { name().props.onChange({ target: { value: "Worker A" } }); tree.root.findAllByType("input").find(i => i.props.list === "departments")!.props.onChange({ target: { value: "Assembly" } }); });
  let save!: Promise<void>;
  await act(async () => { save = tree.root.findByType("form").props.onSubmit({ preventDefault() {} }); });
  if (exit === "unmount") await act(async () => tree.unmount());
  else { await act(async () => button("Cancel").props.onClick()); await act(async () => button("Add worker").props.onClick()); await act(async () => name().props.onChange({ target: { value: "Worker B draft" } })); }
  await act(async () => { resolve({ workerId: "worker-a" }); await save; });
  expect(mocks.navigate).not.toHaveBeenCalled();
  if (exit === "cancel") { expect(tree.root.findAllByType("form")).toHaveLength(1); expect(name().props.value).toBe("Worker B draft"); await act(async () => tree.unmount()); }
});

it.each(["absent", "ready"])("routes new workers according to model availability (%s)", async (models) => {
  vi.stubEnv("FWG_FACE_MODELS", models);
  mocks.create.mockResolvedValue({ workerId: "new-worker" });
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<People />); });
  try {
    expect(JSON.stringify(tree.toJSON()).includes("Needs a face")).toBe(models === "ready");
    await act(async () => tree.root.findAllByType("button").find(b => b.children.includes("Add worker"))!.props.onClick());
    const form = tree.root.findByType("form");
    expect(form.findAllByType("button").find(b => b.props.type === "submit")!.children)
      .toContain(models === "ready" ? "Add and enroll face" : "Add worker");
    await act(async () => {
      form.findAllByType("input").find(i => i.props.autoFocus)!.props.onChange({ target: { value: "Worker A" } });
      form.findAllByType("input").find(i => i.props.list === "departments")!.props.onChange({ target: { value: "Assembly" } });
    });
    await act(async () => form.props.onSubmit({ preventDefault() {} }));
    expect(mocks.create).toHaveBeenCalledWith({ name: "Worker A", department: "Assembly", employeeId: undefined });
    expect(mocks.navigate).toHaveBeenCalledWith(models === "ready" ? "/people/new-worker?enroll=1" : "/people/new-worker");
  } finally {
    vi.unstubAllEnvs();
    await act(async () => tree.unmount());
  }
});

it("creates a worker with only a name, leaving department and employee ID unset", async () => {
  mocks.create.mockResolvedValue({ workerId: "synthetic" });
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<People />); });
  try {
    await act(async () => tree.root.findAllByType("button").find(b => b.children.includes("Add worker"))!.props.onClick());
    const form = tree.root.findByType("form");
    const fields = form.findAllByType("input");
    expect(fields.find(i => i.props.list === "departments")!.props.required).toBeFalsy();
    await act(async () => fields.find(i => i.props.autoFocus)!.props.onChange({ target: { value: " Sample " } }));
    await act(async () => form.props.onSubmit({ preventDefault() {} }));
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({ name: "Sample", department: "", employeeId: undefined });
  } finally {
    await act(async () => tree.unmount());
  }
});

it("shows distinct references for name-only approvals and confirms the selected request", async () => {
  mocks.pending = [1, 2].map(i => ({
    pendingId: "ref-" + i, workerId: null, isNew: true, name: "Same Name", department: "", employeeId: null,
    kioskName: "Desk", supervisorName: "Reviewer", submittedAt: 1000 * i, expiresAt: 90000, canApprove: true,
  }));
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<People />); });
  try {
    const rows = tree.root.findAllByType("li");
    expect(rows).toHaveLength(2);
    rows.forEach((row, i) => expect(row.findAllByType("p").some(p => p.children.includes("ref-" + (i + 1)))).toBe(true));
    const button = (label: string) => rows[1].findAllByType("button").find(b => b.children.includes(label))!;
    await act(async () => button("Approve").props.onClick());
    expect(mocks.create).not.toHaveBeenCalled();
    await act(async () => button("Confirm identity").props.onClick());
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith({ pendingId: "ref-2", identityVerified: true });
  } finally {
    mocks.pending = [];
    await act(async () => tree.unmount());
  }
});
async function openAdd() {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<People />); });
  const button = (label: string) => tree.root.findAllByType("button").find(b => b.children.includes(label))!;
  await act(async () => button("Add worker").props.onClick());
  const name = () => tree.root.findAllByType("input").find(i => i.props.autoFocus)!;
  const dept = () => tree.root.findAllByType("input").find(i => i.props.list === "departments")!;
  return { tree, button, name, dept };
}
it("Save and add another stays on People, keeps the department and clears the name for the next person", async () => {
  mocks.create.mockResolvedValue({ workerId: "worker-a" });
  const { tree, button, name, dept } = await openAdd();
  await act(async () => { name().props.onChange({ target: { value: "Worker A" } }); dept().props.onChange({ target: { value: "Assembly" } }); });
  await act(async () => button("Save and add another").props.onClick());
  expect(mocks.create).toHaveBeenCalledWith({ name: "Worker A", employeeId: undefined, department: "Assembly" });
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(name().props.value).toBe("");
  expect(dept().props.value).toBe("Assembly");
  expect(JSON.stringify(tree.toJSON())).toContain("Added Worker A.");
  expect(button("Done")).toBeTruthy();
});
it("several names pasted into the name field open the import preview with them", async () => {
  const { peekImportDraft } = await import("../lib/importDraft");
  const { name, dept } = await openAdd();
  await act(async () => dept().props.onChange({ target: { value: "Paint" } }));
  const preventDefault = vi.fn();
  await act(async () => name().props.onPaste({ clipboardData: { getData: () => "Ana Ruiz\nMarcus Bell\n" }, preventDefault }));
  expect(preventDefault).toHaveBeenCalled();
  expect(mocks.navigate).toHaveBeenCalledWith("/people/import");
  expect(peekImportDraft()).toEqual({ text: "Ana Ruiz\nMarcus Bell\n", department: "Paint" });
  // One name pastes normally.
  mocks.navigate.mockClear();
  const one = await openAdd();
  await act(async () => one.name().props.onPaste({ clipboardData: { getData: () => "Ana Ruiz" }, preventDefault: vi.fn() }));
  expect(mocks.navigate).not.toHaveBeenCalled();
});
