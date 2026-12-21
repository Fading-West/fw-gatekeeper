import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { Confirm } from "./ui";

// One Confirm stays mounted while its target changes (review/shared CorrectionList: Undo on any correction of the
// day). Each opening must start empty, or a reason typed for one correction is submitted for the next.
const text = (n: ReactTestInstance): string => n.children.map((c) => (typeof c === "string" ? c : text(c))).join("");

async function mount(onConfirm: (reason: string) => Promise<unknown>) {
  let tree!: ReactTestRenderer;
  const render = (open: boolean, title: string) => (
    <Confirm open={open} onClose={() => {}} title={title} body="" confirmLabel="Undo correction" reasonLabel="Why?" onConfirm={onConfirm} />
  );
  await act(async () => {
    tree = create(render(true, "Undo A?"), { createNodeMock: () => ({ open: true, showModal() {}, close() {} }) });
  });
  return {
    reopen: async (title: string) => {
      await act(async () => tree.update(render(false, title)));
      await act(async () => tree.update(render(true, title)));
    },
    type: (value: string) => act(async () => tree.root.findByType("textarea").props.onChange({ target: { value } })),
    reason: () => tree.root.findByType("textarea").props.value,
    confirm: () => act(async () => tree.root.findAllByType("button").find((b) => text(b) === "Undo correction")!.props.onClick()),
    confirmDisabled: () => tree.root.findAllByType("button").find((b) => text(b) === "Undo correction")!.props.disabled,
    alerts: () => tree.root.findAll((n) => n.type === "p" && n.props.role === "alert").map(text),
  };
}

it("a reason typed and cancelled for one target is not carried to the next", async () => {
  const onConfirm = vi.fn(async () => {});
  const c = await mount(onConfirm);
  await c.type("Wrong worker on this scan");
  await c.reopen("Undo B?");
  expect(c.reason()).toBe("");
  expect(c.confirmDisabled()).toBe(true);
});

it("an error from a failed attempt is gone when the confirm opens again", async () => {
  const c = await mount(async () => {
    throw new Error("boom");
  });
  await c.type("Duplicate scan");
  await c.confirm();
  expect(c.alerts()).toEqual(["Something went wrong. Try again."]);
  await c.reopen("Undo B?");
  expect(c.alerts()).toEqual([]);
});

it("a successful confirm still sends the trimmed reason", async () => {
  const onConfirm = vi.fn(async () => {});
  const c = await mount(onConfirm);
  await c.type("  Duplicate scan  ");
  await c.confirm();
  expect(onConfirm).toHaveBeenCalledWith("Duplicate scan");
});
