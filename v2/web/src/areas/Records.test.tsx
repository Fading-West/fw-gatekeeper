import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import Records from "./Records";
const mocks = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[] }));
vi.mock("convex/react", () => ({ useQuery: (_api: unknown, args: { date?: string }) => args.date ? mocks.rows : [] }));
vi.mock("../lib/session", () => ({ useSession: () => ({ tz: "America/Chicago" }), useToday: () => "2026-12-14" }));
vi.mock("../lib/router", () => ({ useLocation: () => ({ query: new URLSearchParams("worker=inactive-worker") }), setQuery: vi.fn() }));
it.each([false, true])("keeps the selected worker visible when absent from the active roster (has scans: %s)", async (hasScans) => {
  mocks.rows = hasScans ? [{ ref: "p:1", workerId: "inactive-worker", workerName: "Former Worker", department: "Assembly", occurredAt: 0, type: "in", source: "kiosk", voided: false }] : [];
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<Records />); });
  const select = tree.root.findByType("select");
  expect(select.props.value).toBe("inactive-worker");
  const selected = select.findAllByType("option").find(o => o.props.value === select.props.value);
  expect(selected).toBeDefined();
  expect(selected!.children.join("")).toBe(hasScans ? "Former Worker" : "Worker inactive-worker");
  await act(async () => tree.unmount());
});
