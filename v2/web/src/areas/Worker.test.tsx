import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import Worker from "./Worker";

const server = vi.hoisted(() => ({ id: "0007", sequence: 1 }));
const update = vi.hoisted(() => vi.fn().mockResolvedValue(null));
vi.mock("convex/react", () => ({
  useMutation: () => update,
  useQuery: (_ref: unknown, args: { workerId?: string; date?: string }) => args.date
    ? { workerId: args.workerId, rosterSequence: server.sequence, name: "Sample Person", department: "Test", active: true,
        employeeId: args.workerId === "first" ? null : server.id, assignmentToday: "none" }
    : [],
}));
vi.mock("../lib/session", () => ({ useSession: () => ({ isAdmin: true, canEdit: true }), useToday: () => "2026-12-15" }));
vi.mock("../lib/router", () => ({
  useLocation: () => ({ query: new URLSearchParams() }),
  Link: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
}));
vi.mock("../ui", async original => ({ ...await original<typeof import("../ui")>(), Confirm: () => null }));

it("does not carry an employee ID draft across namesakes and clears only the selected worker", async () => {
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<Worker workerId="first" />); });
  try {
    const field = () => tree.root.findAllByType("input").find(i => i.props.autoCapitalize === "characters")!;
    expect(JSON.stringify(tree.toJSON())).toContain("Employee ID (optional)");
    expect(field().props.value).toBe("");
    await act(async () => field().props.onChange({ target: { value: "draft" } }));
    await act(async () => tree.update(<Worker workerId="second" />));
    expect(field().props.value).toBe("0007");
    await act(async () => field().props.onChange({ target: { value: "  " } }));
    await act(async () => tree.root.findByType("form").props.onSubmit({ preventDefault() {} }));
    expect(update).toHaveBeenCalledExactlyOnceWith({ workerId: "second", expectedSequence: 1, employeeId: null });
  } finally {
    await act(async () => tree.unmount());
  }
});

it("clears only department without resubmitting an untouched employee ID", async () => {
  update.mockClear();
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<Worker workerId="second" />); });
  try {
    const field = tree.root.findAllByType("input").find(i => i.props.list === "departments")!;
    await act(async () => field.props.onChange({ target: { value: "   " } }));
    await act(async () => tree.root.findByType("form").props.onSubmit({ preventDefault() {} }));
    expect(update).toHaveBeenCalledExactlyOnceWith({ workerId: "second", expectedSequence: 1, department: "" });
  } finally {
    await act(async () => tree.unmount());
  }
});

it("releases a reverted ID and blocks a real draft when its revision changes", async () => {
  update.mockClear();
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<Worker workerId="second" />); });
  try {
    const id = () => tree.root.findAllByType("input").find(x => x.props.autoCapitalize === "characters")!;
    const department = () => tree.root.findAllByType("input").find(x => x.props.list === "departments")!;
    const submit = () => tree.root.findByType("form").props.onSubmit({ preventDefault() {} });
    for (const value of ["0008", "0007"]) await act(async () => id().props.onChange({ target: { value } }));
    server.id = "0009";
    server.sequence++;
    await act(async () => tree.update(<Worker workerId="second" />));
    expect(id().props.value).toBe("0009");
    await act(async () => department().props.onChange({ target: { value: "Mill" } }));
    await act(async () => submit());
    expect(update).toHaveBeenCalledExactlyOnceWith({ workerId: "second", expectedSequence: 2, department: "Mill" });
    await act(async () => id().props.onChange({ target: { value: "0010" } }));
    server.sequence++;
    await act(async () => tree.update(<Worker workerId="second" />));
    await act(async () => submit());
    expect(update).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(tree.toJSON())).toContain("Discard draft");
  } finally {
    server.sequence = 1;
    server.id = "0007";
    await act(async () => tree.unmount());
  }
});
