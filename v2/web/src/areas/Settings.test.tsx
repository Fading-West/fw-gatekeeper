import { getFunctionName } from "convex/server";
import { ConvexError } from "convex/values";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { passwordProblem } from "../lib/validate";
import Settings, { signInText } from "./Settings";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  reset: vi.fn(),
  writeText: vi.fn(),
  members: [] as unknown[],
}));
const MEMBERS = [
  { memberId: "m1", email: "dana@example.com", name: "Dana Lee", role: "admin", active: true, hasKioskPin: false, kioskPinMustBeReset: false, createdAt: 0 },
  { memberId: "m2", email: "pat@example.com", name: "Pat Singh", role: "supervisor", active: true, hasKioskPin: false, kioskPinMustBeReset: false, createdAt: 0 },
];
vi.mock("convex/react", () => ({
  useQuery: (ref: never) => (getFunctionName(ref) === "members:list" ? mocks.members : getFunctionName(ref) === "jobs:status" ? { stopped: 0 } : undefined),
  useMutation: () => vi.fn(),
  useAction: (ref: never) => (getFunctionName(ref) === "members:create" ? mocks.create : getFunctionName(ref) === "members:resetPassword" ? mocks.reset : vi.fn()),
}));
vi.mock("@convex-dev/auth/react", () => ({ useAuthActions: () => ({ signIn: vi.fn(), signOut: vi.fn() }) }));
vi.mock("../lib/session", () => ({
  useSession: () => ({
    me: { memberId: "m1", email: "dana@example.com", name: "Dana Lee", role: "admin", hasKioskPin: false, kioskPinMustBeReset: false },
    settings: { factoryName: "Main plant", timezone: "America/Chicago", timezoneEditable: false },
    tz: "America/Chicago",
    isAdmin: true,
    canEdit: true,
  }),
}));
vi.mock("../ui", async (original) => ({
  ...(await original<typeof import("../ui")>()),
  Dialog: ({ open, title, children }: { open: boolean; title: string; children: React.ReactNode }) =>
    open ? (
      <div>
        <h2 data-dialog>{title}</h2>
        {children}
      </div>
    ) : null,
  Confirm: () => null,
}));

beforeEach(() => {
  mocks.members = MEMBERS;
  vi.stubGlobal("location", { origin: "https://gk.example" });
  vi.stubGlobal("navigator", { clipboard: { writeText: mocks.writeText } });
});
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const text = (n: ReactTestInstance): string => n.children.map((c) => (typeof c === "string" ? c : text(c))).join("");

async function open() {
  let tree!: ReactTestRenderer;
  // The fallback textarea gets a stand-in DOM node so the card can select its text.
  await act(async () => {
    tree = create(<Settings />, { createNodeMock: (el) => (el.type === "textarea" ? { focus: vi.fn(), select: vi.fn() } : null) });
  });
  const buttons = () => tree.root.findAllByType("button");
  const button = (label: string) => buttons().find((b) => text(b) === label);
  const click = (label: string) => act(async () => button(label)!.props.onClick());
  const inputs = () => tree.root.findAllByType("input");
  const name = () => inputs().find((i) => i.props.autoFocus)!;
  const email = () => inputs().find((i) => i.props.type === "email")!;
  const radios = () => inputs().filter((i) => i.props.type === "radio");
  const checked = () => radios().find((r) => r.props.checked)!.props.value;
  const password = () => inputs().find((i) => i.props.spellCheck === false)!;
  const dialogs = () => tree.root.findAll((n) => n.type === "h2" && n.props["data-dialog"]).map(text);
  const heading = () => dialogs().at(-1);
  const page = () => text(tree.root);
  const type = (input: () => ReactTestInstance, value: string) => act(async () => input().props.onChange({ target: { value } }));
  const submit = () => act(async () => tree.root.findAllByType("form").at(-1)!.props.onSubmit({ preventDefault() {} }));
  return { tree, button, click, name, email, radios, checked, password, dialogs, heading, page, type, submit };
}

it("Add account opens with Supervisor picked, a generated password that meets the rule, and a New password button", async () => {
  const ui = await open();
  await ui.click("Add account");
  expect(ui.heading()).toBe("Add account");
  expect(ui.radios().map((r) => r.props.value)).toEqual(["admin", "supervisor", "viewer"]);
  expect(ui.checked()).toBe("supervisor");
  expect(ui.page()).toContain("Everything, including accounts, kiosks and schedules"); // each role says what it can do
  const first = ui.password().props.value;
  expect(passwordProblem(first)).toBeNull();
  await ui.click("New password");
  expect(ui.password().props.value).not.toBe(first);
  expect(passwordProblem(ui.password().props.value)).toBeNull();
  await ui.type(ui.password, "my-Own-pass-9"); // still editable
  expect(ui.password().props.value).toBe("my-Own-pass-9");
});

it("creates an admin, then shows the sign-in card once with copyable text; Add another starts a fresh form", async () => {
  mocks.create.mockResolvedValue({ memberId: "m9" });
  mocks.writeText.mockResolvedValue(undefined);
  const ui = await open();
  await ui.click("Add account");
  await ui.type(ui.name, "  Sam Rivera ");
  await ui.type(ui.email, "Sam@Example.com ");
  await act(async () => ui.radios().find((r) => r.props.value === "admin")!.props.onChange());
  expect(ui.checked()).toBe("admin");
  const pw = ui.password().props.value;
  await ui.submit();
  expect(mocks.create).toHaveBeenCalledWith({ email: "sam@example.com", name: "Sam Rivera", role: "admin", temporaryPassword: pw });

  expect(ui.heading()).toBe("Account created");
  const card = ui.page();
  expect(card).toContain("Sam Rivera can now sign in as an Admin.");
  expect(card).toContain("https://gk.example/login");
  expect(card).toContain("sam@example.com");
  expect(card).toContain(pw);
  expect(card).toContain("They'll choose their own password the first time they sign in.");
  expect(card).toContain("This password won't be shown again.");

  await ui.click("Copy");
  const copied = [
    "Gatekeeper sign-in for Sam Rivera",
    "Dashboard: https://gk.example/login",
    "Email: sam@example.com",
    `Temporary password: ${pw}`,
    "You'll choose your own password when you first sign in.",
  ].join("\n");
  expect(mocks.writeText).toHaveBeenCalledWith(copied);
  expect(ui.button("Copied")).toBeTruthy();

  await ui.click("Add another");
  expect(ui.heading()).toBe("Add account");
  expect(ui.name().props.value).toBe("");
  expect(ui.email().props.value).toBe("");
  expect(ui.checked()).toBe("admin"); // the next one is usually the same kind
  expect(ui.password().props.value).not.toBe(pw);
  expect(passwordProblem(ui.password().props.value)).toBeNull();
});

it("falls back to selected text when the Clipboard API is missing (plain http)", async () => {
  vi.stubGlobal("navigator", {});
  mocks.create.mockResolvedValue({ memberId: "m9" });
  const ui = await open();
  await ui.click("Add account");
  await ui.type(ui.name, "Sam Rivera");
  await ui.type(ui.email, "sam@example.com");
  const pw = ui.password().props.value;
  await ui.submit();
  await ui.click("Copy");
  expect(ui.button("Copied")).toBeUndefined();
  expect(ui.tree.root.findByType("textarea").props.value).toBe(signInText({ name: "Sam Rivera", email: "sam@example.com", password: pw, url: "https://gk.example/login" }));
  expect(ui.page()).toContain("This browser blocked copying. The text is selected: press Ctrl+C");
  await ui.click("Done");
  expect(ui.dialogs()).not.toContain("Account created");
});

it("keeps the form and says why when the account can't be created", async () => {
  const ui = await open();
  await ui.click("Add account");
  await ui.type(ui.name, "Sam Rivera");
  await ui.type(ui.email, "sam@example");
  await ui.submit();
  expect(mocks.create).not.toHaveBeenCalled();
  expect(ui.page()).toContain("Enter a valid email address.");

  mocks.create.mockRejectedValueOnce(new ConvexError({ code: "INVALID_ARGUMENT", message: "An account with this email already exists." }));
  await ui.type(ui.email, "pat@example.com");
  await ui.submit();
  expect(ui.heading()).toBe("Add account");
  expect(ui.page()).toContain("An account with this email already exists.");

  mocks.create.mockRejectedValueOnce(new ConvexError({ code: "FORBIDDEN", message: "Your account cannot do this." }));
  await ui.submit();
  expect(ui.page()).toContain("Your account can't do this. Ask an admin.");

  await ui.type(ui.password, "short");
  await ui.submit();
  expect(ui.page()).toContain("Use at least 8 characters.");
});

it("the only admin gets an Add an admin link that opens the dialog on Admin; it goes once there are two", async () => {
  const ui = await open();
  expect(ui.page()).toContain("You're the only admin.");
  await ui.click("Add an admin");
  expect(ui.heading()).toBe("Add account");
  expect(ui.checked()).toBe("admin");
  await act(async () => ui.tree.unmount());

  mocks.members = [...MEMBERS, { ...MEMBERS[1], memberId: "m3", role: "admin" }];
  const two = await open();
  expect(two.page()).not.toContain("You're the only admin.");
  expect(two.button("Add an admin")).toBeUndefined();
});

it("Reset password opens a generated password, resets with it, and shows the same sign-in card", async () => {
  mocks.reset.mockResolvedValue(null);
  mocks.writeText.mockResolvedValue(undefined);
  const ui = await open();
  await act(async () => ui.tree.root.findAllByType("button").find((b) => b.props["aria-label"] === "Manage Pat Singh")!.props.onClick());
  expect(ui.heading()).toBe("Pat Singh");
  expect(ui.button("New password")).toBeUndefined(); // nothing is reset by a stray click
  await ui.click("Reset password");
  const pw = ui.password().props.value;
  expect(passwordProblem(pw)).toBeNull();
  await ui.click("New password");
  const pw2 = ui.password().props.value;
  expect(pw2).not.toBe(pw);
  await ui.submit();
  expect(mocks.reset).toHaveBeenCalledWith({ memberId: "m2", temporaryPassword: pw2 });
  expect(ui.heading()).toBe("Password reset");
  expect(ui.page()).toContain("Pat Singh's password was reset. They're signed out everywhere.");
  expect(ui.page()).toContain("pat@example.com");
  expect(ui.page()).toContain(pw2);
  expect(ui.button("Add another")).toBeUndefined();
  await ui.click("Copy");
  expect(mocks.writeText).toHaveBeenCalledWith(signInText({ name: "Pat Singh", email: "pat@example.com", password: pw2, url: "https://gk.example/login" }));
  await ui.click("Done");
  expect(ui.dialogs()).not.toContain("Password reset");
});

it("your own account has no Reset password (it would sign you out before the new password shows)", async () => {
  const ui = await open();
  await act(async () => ui.tree.root.findAllByType("button").find((b) => b.props["aria-label"] === "Manage Dana Lee")!.props.onClick());
  expect(ui.heading()).toBe("Dana Lee");
  expect(ui.button("Reset password")).toBeUndefined();
  expect(ui.page()).toContain("To change your own password, use Your password");
});
