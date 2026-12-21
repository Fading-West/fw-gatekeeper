import { StrictMode } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";
import { Confirm } from "./ui";

// One Confirm stays mounted while its target changes (review/shared CorrectionList: Undo on any correction of the
// day). Each opening must start empty, or a reason typed for one correction is submitted for the next.
const text = (n: ReactTestInstance): string => n.children.map((c) => (typeof c === "string" ? c : text(c))).join("");

async function mount(onConfirm: (reason: string) => Promise<unknown>, onClose: () => void = () => {}, strict = false) {
  let tree!: ReactTestRenderer;
  const render = (open: boolean, title: string) => {
    const c = <Confirm open={open} onClose={onClose} title={title} body="" confirmLabel="Undo correction" reasonLabel="Why?" onConfirm={onConfirm} />;
    return strict ? <StrictMode>{c}</StrictMode> : c;
  };
  await act(async () => {
    tree = create(render(true, "Undo A?"), { createNodeMock: () => ({ open: true, showModal() {}, close() {} }) });
  });
  return {
    close: () => act(async () => tree.update(render(false, "Undo A?"))),
    reopen: async (title: string) => {
      await act(async () => tree.update(render(false, title)));
      await act(async () => tree.update(render(true, title)));
    },
    type: (value: string) => act(async () => tree.root.findByType("textarea").props.onChange({ target: { value } })),
    reason: () => tree.root.findByType("textarea").props.value,
    confirm: () => act(async () => tree.root.findAllByType("button").find((b) => text(b) === "Undo correction")!.props.onClick()),
    // Clicks without waiting for the request, so the caller can cancel and reopen while it is pending.
    startConfirm: () => {
      let done!: Promise<unknown>;
      act(() => {
        done = tree.root.findAllByType("button").find((b) => text(b) === "Undo correction")!.props.onClick();
      });
      return done;
    },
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

function deferred() {
  let resolve!: () => void, reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}

describe.each([false, true])("a request still pending after Cancel (StrictMode: %s)", (strict) => {
  it("does not show its error on the next opening", async () => {
    const a = deferred();
    const c = await mount(() => a.promise, () => {}, strict);
    await c.type("Duplicate scan");
    const sent = c.startConfirm();
    await c.reopen("Undo B?");
    await act(async () => {
      a.reject(new Error("boom"));
      await sent;
    });
    expect(c.alerts()).toEqual([]);
  });

  it("does not close the next opening or drop its reason", async () => {
    const a = deferred();
    const onClose = vi.fn();
    const c = await mount(() => a.promise, onClose, strict);
    await c.type("Duplicate scan");
    const sent = c.startConfirm();
    await c.reopen("Undo B?");
    await c.type("Wrong worker");
    await act(async () => {
      a.resolve();
      await sent;
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(c.reason()).toBe("Wrong worker");
  });

  // Kiosks keeps one dialog state for Revoke, Retire and Edit: a late close would dismiss whatever opened next.
  it("does not call onClose once its opening has closed, even if nothing reopened", async () => {
    const a = deferred();
    const onClose = vi.fn();
    const c = await mount(() => a.promise, onClose, strict);
    await c.type("Duplicate scan");
    const sent = c.startConfirm();
    await c.close();
    await act(async () => {
      a.resolve();
      await sent;
    });
    expect(onClose).not.toHaveBeenCalled();
  });
});

it("a successful confirm still sends the trimmed reason", async () => {
  const onConfirm = vi.fn(async () => {});
  const c = await mount(onConfirm);
  await c.type("  Duplicate scan  ");
  await c.confirm();
  expect(onConfirm).toHaveBeenCalledWith("Duplicate scan");
});

it("a successful confirm still closes the opening that sent it", async () => {
  const onClose = vi.fn();
  const c = await mount(async () => {}, onClose);
  await c.type("Duplicate scan");
  await c.confirm();
  expect(onClose).toHaveBeenCalledTimes(1);
});
