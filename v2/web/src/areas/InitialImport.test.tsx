import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { getFunctionName } from "convex/server";
import { canonicalJson } from "../../../domain/digest";
import { readPacket } from "../../../domain/reviewedPacket";
import { InitialImport } from "./InitialImport";

const mock = vi.hoisted(() => ({
  admin: true, phase: "ready", id: null as string | null, approve: vi.fn(), apply: vi.fn(), query: vi.fn(),
}));
vi.mock("../lib/session", () => ({ useSession: () => ({ isAdmin: mock.admin, tz: "UTC", me: { memberId: "a" } }) }));
vi.mock("convex/react", () => ({
  useQuery: (_: unknown, args: object) => { mock.query(args); return { phase: mock.phase, approvalId: mock.id }; },
  useMutation: (ref: Parameters<typeof getFunctionName>[0]) => getFunctionName(ref).endsWith(":apply") ? mock.apply : mock.approve,
}));
const target = { deployment: "https://synthetic-a.convex.cloud", timezone: "UTC" };
const batch = {
  inputHash: "a".repeat(64), reviewHash: "b".repeat(64), asOf: "2026-12-16", reviewer: "Synthetic",
  rows: Array.from({ length: 84 }, (_, i) => ({ sourceId: "s" + i, name: "Same name", active: !!i, sourceActive: null })),
};
const raw = canonicalJson(batch);
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); mock.admin = true; mock.phase = "ready"; mock.id = null; });

it("retains separate same-name IDs and refuses duplicate, contradictory or extra data", () => {
  expect(readPacket(raw, target).active).toBe(83);
  const altered = (change: object) => canonicalJson({ ...batch, rows: [{ ...batch.rows[0], ...change }, ...batch.rows.slice(1)] });
  for (const text of [altered({ sourceId: "s1" }), altered({ active: null }), altered({ sourceActive: true }),
    altered({ extra: "stop" }), raw.replace('"active":false', '"active":true,"active":false'),
    canonicalJson({ ...batch, rows: batch.rows.map((r, i) => ({ ...r, employeeId: i ? "000-1" : "0001" })) })]) {
    expect(() => readPacket(text, target)).toThrow();
  }
});

it("hides import from supervisors and the fictional-only site", async () => {
  for (const admin of [true, false]) {
    mock.admin = admin;
    vi.stubEnv("VITE_CONVEX_URL", admin ? "https://deafening-marlin-724.convex.cloud" : target.deployment);
    let tree!: ReactTestRenderer;
    await act(async () => { tree = create(<InitialImport />); });
    expect(tree.toJSON()).toBeNull();
    await act(async () => tree.unmount());
  }
});

it("sends only digest and date before confirmation, separates writes and blocks uncertain replay", async () => {
  vi.stubEnv("VITE_CONVEX_URL", target.deployment);
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<InitialImport />); });
  const button = (name: string) => tree.root.findAllByType("button").find(b => b.children.includes(name));
  const check = () => act(async () => tree.root.findByProps({ type: "checkbox" }).props.onChange({ target: { checked: true } }));
  const update = async (phase: string) => {
    mock.phase = phase;
    await act(async () => tree.update(<InitialImport />));
  };
  try {
    await act(async () => {
      const file = { size: raw.length, arrayBuffer: async () => new TextEncoder().encode(raw) };
      tree.root.findByProps({ type: "file" }).props.onChange({ target: { files: [file] } });
    });
    const { digest } = readPacket(raw, target);
    expect(mock.query).toHaveBeenCalledWith({ digest, asOf: batch.asOf });
    expect(button("Record approval")!.props.disabled).toBe(true);
    expect(mock.approve).not.toHaveBeenCalled();
    await check();
    await act(async () => button("Record approval")!.props.onClick());
    expect(mock.approve).toHaveBeenCalledWith({ digest, batch, ownerApproved: true });
    mock.id = "approval";
    await update("approved");
    expect(button("Create 84 workers")!.props.disabled).toBe(true);
    await check();
    await update("blocked");
    await update("approved");
    expect(button("Create 84 workers")!.props.disabled).toBe(true);
    await check();
    mock.apply.mockRejectedValueOnce(new Error("lost"));
    await act(async () => button("Create 84 workers")!.props.onClick());
    expect(mock.apply).toHaveBeenCalledExactlyOnceWith({ batch, digest, approvalId: mock.id });
    expect(button("Create 84 workers")).toBeUndefined();
    expect(JSON.stringify(tree.toJSON())).toContain("Response uncertain");
  } finally { await act(async () => tree.unmount()); }
});
