// Settings > Add account end to end: run `bash scripts/e2e-dashboard.sh scripts/e2e-add-account.mjs` (it starts the
// backend and dashboard). Headless Chromium against the real dashboard and local backend: the dev admin adds an admin
// with the generated password (counting clicks), copies the sign-in card, and the new admin signs in with exactly the
// copied details in a fresh browser, makes the forced password change, lands in the dashboard and opens Settings >
// Accounts. Then the same card after Manage > Reset password. Results are checked against the backend's members table.
/* global navigator -- used inside page callbacks, which run in the browser */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const BASE = process.env.DASHBOARD_URL ?? "http://127.0.0.1:5297";
const SHOTS = process.env.E2E_SHOTS_DIR ?? "/tmp/fwg-e2e-add-account";
const V2 = fileURLToPath(new URL("..", import.meta.url));
mkdirSync(SHOTS, { recursive: true });

const NEW = { name: "Sam Rivera", email: `sam.rivera+${Date.now().toString(36)}@example.com`, own: "Sam-owns-this-7" };

/** The backend's members table, read directly. */
function members() {
  const out = execFileSync("npx", ["convex", "data", "members", "--format", "jsonArray", "--limit", "1000"], { cwd: V2, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return out.trim() ? JSON.parse(out) : [];
}
const failures = [];
function check(label, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures.push(label);
}
const shots = [];
let n = 0;
async function snap(page, name) {
  const file = `${SHOTS}/${String(++n).padStart(2, "0")}-${name}.png`;
  await page.screenshot({ path: file, fullPage: !(await page.locator("dialog[open]").count()) });
  shots.push(file);
}
/** Parse the copied sign-in text back into its parts. */
function parseCard(text) {
  const field = (k) => text.match(new RegExp(`^${k}: (.+)$`, "m"))?.[1];
  return { url: field("Dashboard"), email: field("Email"), password: field("Temporary password") };
}

const browser = await chromium.launch();
async function fresh(viewport = { width: 1280, height: 900 }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: viewport.width < 600 ? 2 : 1 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  const page = await context.newPage();
  page.on("pageerror", (e) => failures.push(`page error: ${e.message}`));
  return { context, page };
}
async function signIn(page, url, email, password) {
  await page.goto(url);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}
const mainNav = (page) => page.getByRole("navigation", { name: "Main" }).first();

try {
  if (members().some((m) => m.name === NEW.name)) throw new Error(`the backend already has ${NEW.name}: use a fresh local backend`);

  // ------------------------------------------------------------ the dev admin adds an admin, counting clicks
  const admin = await fresh();
  let page = admin.page;
  await signIn(page, `${BASE}/login`, "admin@example.com", "Change-me-1");
  await mainNav(page).waitFor();
  await snap(page, "admin-signed-in");
  const clicks = [];
  const click = async (label, locator) => {
    clicks.push(label);
    await locator.click();
  };
  await click("Settings", mainNav(page).getByRole("link", { name: "Settings" }));
  await click("Add account", page.getByRole("button", { name: "Add account" }));
  const dialog = page.locator("dialog[open]");
  await dialog.getByRole("heading", { name: "Add account" }).waitFor();
  await snap(page, "add-account-dialog");
  const generated = await dialog.getByLabel("Temporary password").inputValue();
  check("a temporary password is filled in", /^([A-Z][a-z]{2}\d-){2}[A-Z][a-z]{2}\d$/.test(generated), generated);
  check("Supervisor is picked by default", await dialog.getByRole("radio", { name: /^Supervisor/ }).isChecked());
  // Name has focus on open: type it, Tab to Email, type it (no clicks).
  await page.keyboard.type(NEW.name);
  await page.keyboard.press("Tab");
  await page.keyboard.type(NEW.email);
  await click("Admin", dialog.getByText("Admin", { exact: true }));
  check("Admin is picked", await dialog.getByRole("radio", { name: /^Admin/ }).isChecked());
  await snap(page, "add-account-filled");
  await click("Create account", dialog.getByRole("button", { name: "Create account" }));
  await dialog.getByRole("heading", { name: "Account created" }).waitFor();
  await snap(page, "sign-in-card");
  await click("Copy", dialog.getByRole("button", { name: "Copy" }));
  await dialog.getByRole("button", { name: "Copied" }).waitFor();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  await snap(page, "sign-in-card-copied");
  console.log(`copied text:\n${copied.replace(/^/gm, "  | ")}`);
  const card = parseCard(copied);
  check("copied: the dashboard sign-in link", card.url === `${BASE}/login`, card.url);
  check("copied: the email", card.email === NEW.email, card.email);
  check("copied: the generated password", card.password === generated, card.password);
  check("copied: says they choose their own password", copied.includes("You'll choose your own password when you first sign in."));
  const row = members().find((m) => m.email === NEW.email);
  check("backend: an active admin that must change the password", row?.role === "admin" && row.active && row.mustChangePassword === true, JSON.stringify(row && { role: row.role, active: row.active, mustChangePassword: row.mustChangePassword }));
  console.log(`add an admin: ${clicks.length} clicks (${clicks.join(" -> ")}), plus typing the name and email (Tab between them)`);
  await dialog.getByRole("button", { name: "Done" }).click();
  await page.getByText(NEW.email).waitFor();
  await snap(page, "accounts-list-with-new-admin");

  // ------------------------------------------------------------ the new admin, in a fresh browser, with exactly what was copied
  const them = await fresh({ width: 375, height: 812 });
  page = them.page;
  await signIn(page, card.url, card.email, card.password);
  await page.getByRole("heading", { name: "Choose a new password" }).waitFor();
  await snap(page, "new-admin-forced-change");
  await page.getByLabel("Current password").fill(card.password);
  await page.getByLabel("New password", { exact: true }).fill(NEW.own);
  await page.getByLabel("New password again").fill(NEW.own);
  await page.getByRole("button", { name: "Save and continue" }).click();
  await mainNav(page).waitFor({ timeout: 20_000 });
  check("new admin lands in the dashboard (Today)", new URL(page.url()).pathname === "/", page.url());
  await page.getByRole("heading", { name: "Today" }).waitFor();
  await snap(page, "new-admin-today");
  check("backend: password changed", members().find((m) => m.email === NEW.email)?.mustChangePassword === false);
  await mainNav(page).getByRole("link", { name: "Settings" }).click();
  await page.getByRole("heading", { name: "Accounts" }).waitFor();
  check("new admin sees Accounts with Add account", await page.getByRole("button", { name: "Add account" }).isVisible());
  check("new admin sees both accounts", (await page.getByText("admin@example.com").count()) > 0 && (await page.getByText(NEW.email).count()) > 0);
  await page.getByRole("heading", { name: "Accounts" }).scrollIntoViewIfNeeded();
  await snap(page, "new-admin-settings-accounts");

  // The temporary password no longer works.
  const late = await fresh();
  await signIn(late.page, card.url, card.email, card.password);
  await late.page.getByText("That email and password don't match an account.").waitFor();
  check("the temporary password stops working after the change", true);
  await late.context.close();

  // ------------------------------------------------------------ Manage > Reset password shows the same card
  page = admin.page;
  await page.getByRole("button", { name: `Manage ${NEW.name}` }).click();
  await click("Reset password", dialog.getByRole("button", { name: "Reset password" }));
  await snap(page, "reset-form");
  await dialog.locator("form").getByRole("button", { name: "Reset password" }).click();
  await dialog.getByRole("heading", { name: "Password reset" }).waitFor();
  await dialog.getByRole("button", { name: "Copy" }).click();
  await dialog.getByRole("button", { name: "Copied" }).waitFor();
  const reset = parseCard(await page.evaluate(() => navigator.clipboard.readText()));
  await snap(page, "reset-card");
  check("reset card: same link and email, a new password", reset.url === card.url && reset.email === NEW.email && reset.password !== card.password, reset.password);
  check("backend: reset sets must-change again", members().find((m) => m.email === NEW.email)?.mustChangePassword === true);
  const again = await fresh();
  await signIn(again.page, reset.url, reset.email, reset.password);
  await again.page.getByRole("heading", { name: "Choose a new password" }).waitFor();
  check("the reset password signs in to the forced change", true);
  await snap(again.page, "after-reset-forced-change");
  await again.context.close();
} catch (e) {
  failures.push(String(e?.message ?? e).split("\n")[0]);
  console.error(e);
} finally {
  await browser.close();
}
console.log(`\nscreenshots:\n${shots.join("\n")}`);
if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("\ne2e-add-account: PASS");
