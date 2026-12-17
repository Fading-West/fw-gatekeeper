import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import People from "./People";
const mocks = vi.hoisted(() => ({ create: vi.fn(), navigate: vi.fn() }));
vi.mock("convex/react", () => ({ useQuery: () => [], useMutation: () => mocks.create }));
vi.mock("../lib/session", () => ({ useSession: () => ({ isAdmin: true, canEdit: true }), useNow: () => 0 }));
vi.mock("../lib/router", () => ({ useLocation: () => ({ query: new URLSearchParams() }), setQuery: vi.fn(), navigate: mocks.navigate, Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span> }));
vi.mock("../ui", async (original) => ({ ...await original<typeof import("../ui")>(), Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div>{children}</div> : null, Confirm: () => null }));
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
it("department is optional: a worker is added without one, and the field says it can be set later", async () => {
  mocks.create.mockResolvedValue({ workerId: "worker-a" });
  const { tree, button, name, dept } = await openAdd();
  expect(dept().props.required).toBeFalsy();
  const out = JSON.stringify(tree.toJSON());
  expect(out).toContain("Department (optional)");
  expect(out).toContain("Schedules are matched by department. It can stay empty and be set later.");
  await act(async () => name().props.onChange({ target: { value: "Worker A" } }));
  await act(async () => button("Save and add another").props.onClick());
  expect(mocks.create).toHaveBeenCalledWith({ name: "Worker A", employeeId: undefined, department: "" });
  expect(out).not.toContain("Enter a name and a department.");
});
