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
    expect(mocks.navigate).toHaveBeenCalledWith(models === "ready" ? "/people/new-worker?enroll=1" : "/people/new-worker");
  } finally {
    vi.unstubAllEnvs();
    await act(async () => tree.unmount());
  }
});
