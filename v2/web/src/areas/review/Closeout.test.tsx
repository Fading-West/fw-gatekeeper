import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { CloseoutPanel } from "./Closeout";

const mock = vi.hoisted(() => ({ save: vi.fn(), digest: "initial" as string | undefined }));
vi.mock("convex/react", () => ({
  useQuery: () => ({
    date: "2026-12-10", revision: null, status: "none", notes: null, blockers: [], blockerDigest: "constant",
    reviewDigest: mock.digest, evidence: { status: "not_applicable" }, current: {}, history: [],
  }),
  useMutation: () => mock.save,
}));
vi.mock("../../lib/session", () => ({ useSession: () => ({ tz: "America/Chicago", canEdit: true }) }));
vi.mock("../../ui", async original => ({ ...await original<typeof import("../../ui")>(), Confirm: () => null }));

it("pins the reviewed digest across live changes and never silently signs a replacement", async () => {
  let tree!: ReactTestRenderer;
  const panel = () => <CloseoutPanel date="2026-12-10" />;
  const update = async (digest?: string) => {
    mock.digest = digest;
    await act(async () => tree.update(panel()));
  };
  const button = (name: string) => tree.root.findAllByType("button").find(b => b.children.includes(name))!;
  await act(async () => { tree = create(panel()); });
  try {
    expect(button("Sign off day").props.disabled).toBeFalsy();
    await update("replacement");
    expect(button("Sign off day").props.disabled).toBe(true);
    await update("initial");
    expect(button("Sign off day").props.disabled).toBe(true);
    await update("replacement");
    await act(async () => button("I've reviewed the changes").props.onClick());
    expect(mock.save).not.toHaveBeenCalled();
    await act(async () => button("Sign off day").props.onClick());
    expect(mock.save).toHaveBeenCalledWith(expect.objectContaining({ action: "complete", expectedReviewDigest: "replacement" }));
    await update();
    expect(button("Sign off day").props.disabled).toBe(true);
    await act(async () => button("Save note").props.onClick());
    expect(mock.save.mock.lastCall?.[0]).not.toHaveProperty("expectedReviewDigest");
  } finally {
    await act(async () => tree.unmount());
  }
});
