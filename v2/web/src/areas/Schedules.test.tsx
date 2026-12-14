import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { Schedules } from "./Schedules";

const mocks = vi.hoisted(() => ({ update: vi.fn(), rows: [
  { scheduleId: "a", name: "Shift A", days: [1], start: "07:00", end: "15:00", department: null, supported: true, assignedWorkers: 1 },
  { scheduleId: "b", name: "Shift B", days: [1], start: "08:00", end: "16:00", department: null, supported: true, assignedWorkers: 1 },
] }));
vi.mock("convex/react", () => ({ useQuery: () => mocks.rows, useMutation: () => mocks.update }));
vi.mock("../lib/session", () => ({ useSession: () => ({ isAdmin: true }) }));
vi.mock("../ui", async (original) => ({
  ...await original<typeof import("../ui")>(),
  Dialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Confirm: () => null,
}));
afterEach(() => vi.clearAllMocks());

it("keeps a newer schedule draft when an older cancelled save completes", async () => {
  let resolve!: (value: null) => void;
  mocks.update.mockReturnValue(new Promise<null>(done => { resolve = done; }));
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<Schedules />); });
  const editButtons = () => tree.root.findAllByType("button").filter(b => b.children.includes("Edit"));
  await act(async () => editButtons()[0].props.onClick());
  let save!: Promise<void>;
  await act(async () => { save = tree.root.findByType("form").props.onSubmit({ preventDefault() {} }); });
  await act(async () => tree.root.findAllByType("button").find(b => b.children.includes("Cancel"))!.props.onClick());
  await act(async () => editButtons()[1].props.onClick());
  const nameInput = () => tree.root.findAllByType("input")[0];
  await act(async () => nameInput().props.onChange({ target: { value: "Unsaved B draft" } }));
  await act(async () => { resolve(null); await save; });
  expect(tree.root.findAllByType("form")).toHaveLength(1);
  expect(nameInput().props.value).toBe("Unsaved B draft");
  await act(async () => tree.unmount());
});
