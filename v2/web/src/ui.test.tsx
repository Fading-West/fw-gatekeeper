import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";
import { Confirm, Dialog } from "./ui";

// The browser does not bubble a <dialog>'s close or cancel event, but React does: closing a Confirm opened from
// inside another Dialog also reaches the outer <dialog>'s handlers, with the inner <dialog> as the target.
async function nested() {
  const outerClose = vi.fn();
  const innerClose = vi.fn();
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = create(
      <Dialog open onClose={outerClose} title="Manage">
        <Confirm open onClose={innerClose} title="Disable?" body="" confirmLabel="Disable" onConfirm={async () => {}} />
      </Dialog>,
      { createNodeMock: () => ({ open: true, showModal() {}, close() {} }) },
    );
  });
  const [outer, inner] = tree.root.findAllByType("dialog");
  const innerNode = { id: "inner" };
  const fire = (d: typeof outer, type: "onClose" | "onCancel", target: unknown, currentTarget: unknown) =>
    act(async () => d.props[type]({ target, currentTarget }));
  return { outer, inner, innerNode, outerClose, innerClose, fire };
}

it("closing or cancelling a nested Confirm closes only the Confirm", async () => {
  const { outer, inner, innerNode, outerClose, innerClose, fire } = await nested();
  for (const type of ["onCancel", "onClose"] as const) {
    await fire(inner, type, innerNode, innerNode);
    await fire(outer, type, innerNode, { id: "outer" }); // React's bubbled copy of the same event
  }
  expect(innerClose).toHaveBeenCalledTimes(2);
  expect(outerClose).not.toHaveBeenCalled();
});

it("closing or cancelling a Dialog itself still calls its onClose", async () => {
  const { outer, outerClose, fire } = await nested();
  const outerNode = { id: "outer" };
  await fire(outer, "onCancel", outerNode, outerNode);
  await fire(outer, "onClose", outerNode, outerNode);
  expect(outerClose).toHaveBeenCalledTimes(2);
});
