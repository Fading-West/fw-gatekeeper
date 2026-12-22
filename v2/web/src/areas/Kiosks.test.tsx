import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import Kiosks from "./Kiosks";
const mocks = vi.hoisted(() => ({ save: vi.fn() }));
vi.mock("convex/react", () => ({ useQuery: () => [], useMutation: () => mocks.save, useAction: () => vi.fn() }));
vi.mock("../lib/session", () => ({ useSession: () => ({ isAdmin: true, canEdit: false }), useNow: () => 0 }));
vi.mock("../ui", async (original) => ({ ...await original<typeof import("../ui")>(), Dialog: ({ open, children }: { open: boolean; children: React.ReactNode }) => open ? <div>{children}</div> : null, Confirm: () => null }));
it("keeps a newer kiosk draft when an older cancelled save completes", async () => {
  let resolve!: () => void;
  mocks.save.mockReturnValue(new Promise<void>(done => { resolve = done; }));
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(<Kiosks />); });
  const button = (label: string) => tree.root.findAllByType("button").find(b => b.children.includes(label))!;
  await act(async () => button("Add kiosk").props.onClick());
  await act(async () => {
    tree.root.findByProps({ placeholder: "Main entry" }).props.onChange({ target: { value: "Door A" } });
    tree.root.findByProps({ placeholder: "North door" }).props.onChange({ target: { value: "North" } });
  });
  let save!: Promise<void>;
  await act(async () => { save = tree.root.findByType("form").props.onSubmit({ preventDefault() {} }); });
  await act(async () => button("Cancel").props.onClick());
  await act(async () => button("Add kiosk").props.onClick());
  await act(async () => tree.root.findByProps({ placeholder: "Main entry" }).props.onChange({ target: { value: "Door B draft" } }));
  await act(async () => { resolve(); await save; });
  expect(tree.root.findAllByType("form")).toHaveLength(1);
  expect(tree.root.findByProps({ placeholder: "Main entry" }).props.value).toBe("Door B draft");
  await act(async () => tree.unmount());
});
