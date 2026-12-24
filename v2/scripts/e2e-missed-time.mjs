// Add a missed time end to end: run `bash scripts/e2e-dashboard.sh scripts/e2e-missed-time.mjs` (it starts the backend
// and dashboard). The dev admin adds a worker with no schedule, no face and no scan, fills in yesterday from the
// worker's page, sees the hours there and in Records, then undoes the clock-out. Made-up people only.
import { mkdirSync } from "node:fs";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const BASE = process.env.DASHBOARD_URL ?? "http://127.0.0.1:5297";
const SHOTS = process.env.E2E_SHOTS_DIR ?? "/tmp/fwg-e2e-missed-time";
mkdirSync(SHOTS, { recursive: true });
const NAME = `Rosa Delgado ${Date.now().toString(36)}`;

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
page.setDefaultTimeout(15_000);
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
const step = async (label, fn) => {
  await fn();
  console.log(`ok   ${label}`);
};
const form = page.getByRole("form", { name: "Add a missed time" });
try {
  await page.goto(`${BASE}/login`);
  await page.getByLabel("Email").fill("admin@example.com");
  await page.getByLabel("Password").fill("Change-me-1");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("navigation", { name: "Main" }).first().waitFor();
  await step("add a worker with no department", async () => {
    await page.goto(`${BASE}/people`);
    await page.getByRole("button", { name: "Add worker" }).click();
    await page.getByLabel("Full name").fill(NAME);
    await page.getByRole("button", { name: "Save and add another" }).click();
    await page.getByText(`Added ${NAME}`).waitFor();
    await page.goto(`${BASE}/people`);
    await page.getByRole("link", { name: new RegExp(NAME) }).first().click();
    await page.getByRole("heading", { name: NAME }).waitFor();
  });
  await page.getByText("No scans in the last two weeks.").waitFor();
  await page.getByRole("button", { name: "Add a missed time" }).click();
  const today = await form.getByLabel("Day").inputValue();
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  await step("fill in yesterday, both times in one save", async () => {
    await form.getByLabel("Day").fill(yesterday);
    await form.getByText("Nothing is recorded on").waitFor();
    await form.getByLabel("Clock-in time").fill("07:00");
    await form.getByLabel("Clock-out time").fill("15:30");
    await form.getByRole("button", { name: "Save time" }).click();
    await form.getByText("Added clock-in at 7:00 AM and clock-out at 3:30 PM").waitFor();
    await form.getByText("Already recorded: in 7:00 AM, out 3:30 PM.").waitFor();
  });
  await step("the worker's page shows 8h 30m", () => page.getByRole("row", { name: /7:00 AM 3:30 PM 8h 30m/ }).waitFor());
  await page.screenshot({ path: `${SHOTS}/saved.png`, fullPage: true });
  await step("the same time again is refused", async () => {
    await form.getByLabel("Clock-in time").fill("07:00");
    await form.getByRole("button", { name: "Save time" }).click();
    await form.getByText("A clock-in at 7:00 AM is already recorded.").waitFor();
    await form.getByLabel("Clock-in time").fill("");
  });
  await step("undo the clock-out: hours are held back again", async () => {
    await form.getByRole("listitem").filter({ hasText: "Added clock-out at 3:30 PM" }).getByRole("button", { name: "Undo" }).click();
    await page.locator("dialog[open]").getByLabel("Why are you undoing it?").fill("Typo");
    await page.locator("dialog[open]").getByRole("button", { name: "Undo correction" }).click();
    await form.getByText("Already recorded: in 7:00 AM.").waitFor();
    await page.getByRole("row", { name: /7:00 AM – Needs review/ }).waitFor();
  });
  await step("put it back at the right time", async () => {
    await form.getByLabel("Clock-out time").fill("15:00");
    await form.getByRole("button", { name: "Save time" }).click();
    await page.getByRole("row", { name: /7:00 AM 3:00 PM 8h/ }).waitFor();
  });
  await step("Records lists it as a correction", async () => {
    await page.goto(`${BASE}/records?date=${yesterday}`);
    await page.getByRole("row", { name: new RegExp(`3:00 PM ${NAME}.*Correction`) }).waitFor();
  });
  await page.screenshot({ path: `${SHOTS}/records.png`, fullPage: true });
  if (errors.length) throw new Error(`page errors: ${errors.join("; ")}`);
  console.log("e2e-missed-time: PASS");
} catch (e) {
  await page.screenshot({ path: `${SHOTS}/failed.png`, fullPage: true });
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser.close();
}
