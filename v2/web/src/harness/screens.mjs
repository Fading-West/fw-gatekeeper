// TEST HARNESS ONLY. Screenshots of every area at phone (375) and desktop (1280) width against fixtures.
// Usage: npm run screens   (PLAYWRIGHT_MODULE=<path to playwright/index.mjs> if playwright isn't resolvable)
// Output: /tmp/fwg-v2-screens/<name>-<width>.png (override with SCREENS_DIR).
/* global document, window -- used inside page.evaluate callbacks, which run in the browser */
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const outDir = process.env.SCREENS_DIR ?? "/tmp/fwg-v2-screens";
mkdirSync(outDir, { recursive: true });

const PORT = 5179;
const server = await createServer({
  configFile: fileURLToPath(new URL("../../../vite.config.ts", import.meta.url)),
  mode: "harness",
  server: { port: PORT, strictPort: true },
  logLevel: "warn",
});
await server.listen();

const consent = async (page) => {
  await page.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Start camera" }).click();
};

// A messy pasted roster against the harness workers: a title row, "Last, First" names, an update, an unchanged row,
// an inactive match, a duplicate ID and rows without a department.
const ROSTER = [
  "December roster", "", "Emp #\tName\tDept",
  "E1001\tBell, Marcus\tPaint", "E1002\tNair, Priya\tElectrical", "1015\tDelgado, Rosa\tPaint", "1016\tNguyen,  Linh\tframing",
  "E1014\tTurner, Beth\tFraming", "1017\tPark, Jae\t", "1018\tOkafor, Sam\t", "1015\tHaddad, Omar\tPaint", "1019\tLe, Minh\tYard",
].join("\n");
const pasteRoster = async (page) => {
  await page.locator("#import-paste").fill(ROSTER);
  await page.locator("#import-department").fill("Yard");
};
const addAnother = async (page) => {
  await page.getByRole("button", { name: "Add worker" }).click();
  await page.getByLabel("Full name").fill("Rosa Delgado");
  await page.getByLabel("Department").fill("Paint");
  await page.getByRole("button", { name: "Save and add another" }).click();
  await page.getByText("Added Rosa Delgado").waitFor();
};

const addAdmin = async (page) => {
  await page.getByRole("button", { name: "Add account" }).click();
  const dialog = page.locator("dialog[open]");
  await dialog.getByLabel("Name", { exact: true }).fill("Sam Rivera");
  await dialog.getByLabel("Email").fill("sam@example.com");
  await dialog.getByRole("radio", { name: /^Admin/ }).check();
  await dialog.getByRole("button", { name: "Create account" }).click();
  await page.getByText("won't be shown again").waitFor();
};

/** [name, url, optional interaction] */
const SHOTS = [
  ["login", "/login?signedout=1"],
  ["change-password", "/?mustchange=1"],
  ["today", "/"],
  ["today-missing-filter", "/?show=missing"],
  ["review", "/review"],
  ["review-item", "/review?exception=x1"],
  ["review-fix-form", "/review?exception=x1", (p) => p.getByRole("button", { name: /Add clock-in at/ }).click()],
  ["review-scan-order", "/review?exception=x3"],
  ["review-closeout", "/review?panel=closeout"],
  ["review-signed-changed", "/review?date=2026-12-09&panel=closeout"],
  ["review-viewer", "/review?exception=x1&as=viewer"],
  ["people", "/people"],
  ["people-schedules", "/people?tab=schedules"],
  ["people-add-another", "/people", addAnother],
  ["people-import", "/people/import"],
  ["people-import-preview", "/people/import", (p) => pasteRoster(p)],
  ["people-import-xlsx", "/people/import", async (p) => {
    await p.locator('input[type="file"]').setInputFiles(fileURLToPath(new URL("../../../spec/fixtures/roster/messy-roster.xlsx", import.meta.url)));
    await p.getByText("Will update").waitFor();
  }],
  ["people-import-summary", "/people/import", async (p) => {
    await pasteRoster(p);
    await p.getByRole("button", { name: /^Import \d+ workers$/ }).click();
    await p.getByText("Import finished").waitFor();
  }],
  ["enroll-queue", "/people/enroll"],
  ["enroll-next", "/people/enroll?dept=Finish", async (p) => {
    await p.getByRole("link", { name: /Ray Castillo/ }).click();
    await consent(p);
    await p.getByRole("button", { name: "Enroll next person" }).click({ timeout: 15000 });
    await p.getByText("Everyone in Finish has a face").waitFor();
  }],
  ["worker", "/people/w2"],
  ["worker-missed-time", "/people/w7", async (p) => {
    await p.getByRole("button", { name: "Add a missed time" }).click();
    await p.getByText("Already recorded: in 6:50 AM").waitFor();
    await p.getByLabel("Clock-out time").fill("09:30");
    await p.getByRole("button", { name: "Save time" }).click();
    await p.getByText("Added clock-out at 9:30 AM").waitFor();
  }],
  ["enroll-consent", "/people/w9?enroll=1"],
  ["enroll-hint", "/people/w9?enroll=1&face=small", async (p) => (await consent(p), p.waitForTimeout(1500))],
  ["enroll-done", "/people/w9?enroll=1", async (p) => (await consent(p), p.getByText("Face saved").waitFor({ timeout: 15000 }))],
  ["kiosks", "/kiosks", (p) => p.evaluate(() => document.querySelectorAll("details").forEach((d, i) => i < 2 && (d.open = true)))],
  [
    "kiosks-credential",
    "/kiosks",
    async (p) => {
      await p.evaluate(() => document.querySelectorAll("article details").forEach((d) => (d.open = true)));
      await p.getByRole("button", { name: "Issue credential" }).click();
      await p.getByText("shown only once").waitFor();
    },
  ],
  ["records", "/records"],
  ["records-hours", "/records?tab=hours", (p) => p.getByRole("button", { name: "Show hours" }).click()],
  ["settings", "/settings"],
  ["settings-add-account", "/settings", (p) => p.getByRole("button", { name: "Add account" }).click()],
  ["settings-sign-in-card", "/settings", addAdmin],
  ["settings-reset-form", "/settings", async (p) => {
    await p.getByRole("button", { name: "Manage Pat Singh" }).click();
    await p.getByRole("button", { name: "Reset password" }).click();
  }],
  ["settings-reset-card", "/settings", async (p) => {
    await p.getByRole("button", { name: "Manage Pat Singh" }).click();
    await p.getByRole("button", { name: "Reset password" }).click();
    await p.locator("dialog[open] form").getByRole("button", { name: "Reset password" }).click();
    await p.getByText("won't be shown again").waitFor();
  }],
  ["settings-recompute-stopped", "/settings?recompute=stopped"],
  ["today-recompute-stopped", "/?recompute=stopped"],
  ["error-state", "/?fail=today:get"],
];

const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
const problems = [];
const written = [];
for (const width of [375, 1280]) {
  const context = await browser.newContext({ viewport: { width, height: width < 600 ? 812 : 900 }, deviceScaleFactor: width < 600 ? 2 : 1, permissions: ["camera"] });
  for (const [name, path, act] of SHOTS) {
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date("2026-12-10T09:42:00-06:00"));
    page.on("pageerror", (e) => problems.push(`${name}@${width}: ${e.message}`));
    await page.goto(`http://localhost:${PORT}${path}`, { waitUntil: "networkidle" });
    await page.waitForTimeout(250);
    if (act) await act(page);
    await page.waitForTimeout(300);
    const file = `${outDir}/${name}-${width}.png`;
    // Dialog screenshots: the viewport (modal content); pages: the full page.
    const modal = await page.locator("dialog[open]").count();
    await page.screenshot({ path: file, fullPage: !modal });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 0) problems.push(`${name}@${width}: page scrolls sideways by ${overflow}px`);
    written.push(file);
    await page.close();
  }
  await context.close();
}
await browser.close();
await server.close();
console.log(written.join("\n"));
if (problems.length) {
  console.error(`\n${problems.length} problem(s):\n${problems.join("\n")}`);
  process.exit(1);
}
