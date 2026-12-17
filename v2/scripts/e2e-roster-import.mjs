// Browser half of scripts/e2e-roster-import.sh (run that; it starts the backend and dashboard). Headless Chromium against
// the real dashboard and local backend: (a) messy .xlsx import, (b) a names-only pasted list on a phone, counting the
// user's actions, (c) the same .xlsx again. Every result is checked by reading the backend's workers table.
/* global navigator -- used inside a page callback, which runs in the browser */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const BASE = process.env.DASHBOARD_URL ?? "http://127.0.0.1:5297";
const SHOTS = process.env.E2E_SHOTS_DIR ?? "/tmp/fwg-roster-import-e2e";
const V2 = fileURLToPath(new URL("..", import.meta.url));
const XLSX = fileURLToPath(new URL("../spec/fixtures/roster/messy-roster.xlsx", import.meta.url));
mkdirSync(SHOTS, { recursive: true });

/** The backend's workers table, read directly (an empty table prints nothing on stdout). */
function workers() {
  const out = execFileSync("npx", ["convex", "data", "workers", "--format", "jsonArray", "--limit", "1000"], { cwd: V2, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return out.trim() ? JSON.parse(out) : [];
}
const pick = (w) => ({ name: w.name, employeeId: w.employeeId, department: w.department, active: w.active });
const failures = [];
function check(label, ok, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail ? `: ${detail}` : ""}`);
  if (!ok) failures.push(label);
}
const shots = [];
let n = 0;
async function snap(page, name) {
  const file = `${SHOTS}/${String(++n).padStart(2, "0")}-${name}.png`;
  await page.screenshot({ path: file, fullPage: true });
  shots.push(file);
}

if (workers().length) {
  console.error("e2e-roster-import: the backend already has workers. Use a fresh local backend (stop it, remove v2/.convex/, rerun).");
  process.exit(2);
}

const browser = await chromium.launch();
async function signedIn(viewport) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: viewport.width < 600 ? 2 : 1 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE });
  const page = await context.newPage();
  page.on("pageerror", (e) => failures.push(`page error: ${e.message}`));
  await page.goto(`${BASE}/login`);
  await page.getByLabel("Email").fill("admin@example.com");
  await page.getByLabel("Password").fill("Change-me-1");
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("navigation", { name: "Main" }).first().waitFor();
  return { context, page };
}

try {
  // ------------------------------------------------------------ seed two existing workers through Add worker
  const desk = await signedIn({ width: 1280, height: 900 });
  let page = desk.page;
  await page.goto(`${BASE}/people`);
  await page.getByRole("button", { name: "Add worker" }).click();
  for (const [name, id] of [["Marcus Bell", "1001"], ["Dee Walker", "1002"]]) {
    await page.getByLabel("Full name").fill(name);
    await page.getByLabel("Employee ID (optional)").fill(id);
    await page.getByLabel("Department").fill("Framing");
    await page.getByRole("button", { name: "Save and add another" }).click();
    await page.getByText(`Added ${name === "Marcus Bell" ? "Marcus Bell" : "2 workers"}`).waitFor();
  }
  await snap(page, "add-worker-save-and-add-another");
  check("Save and add another stays on People", new URL(page.url()).pathname === "/people");
  await page.getByRole("button", { name: "Done" }).click();
  check("seeded 2 workers", workers().length === 2);

  // ------------------------------------------------------------ (a) messy .xlsx
  await page.getByRole("button", { name: "Import workers" }).click();
  await page.getByRole("heading", { name: "Import workers" }).waitFor();
  await snap(page, "a1-import-page");
  await page.locator('input[type="file"]').setInputFiles(XLSX);
  await page.getByText("Will update (1)").waitFor();
  const summaryA = await page.locator('p[aria-live="polite"]').innerText();
  // Kate O'Brien has no department: a new row, not a problem (department is optional); the copy of Rosa is the only problem.
  check("xlsx preview counts before the optional department is picked", summaryA.includes("8 rows: 6 new, 1 to update, 0 unchanged, 1 with problems"), summaryA);
  await page.locator("#import-department").fill("Yard");
  await page.getByRole("button", { name: "Import 7 workers" }).waitFor();
  await snap(page, "a2-xlsx-preview");
  await page.getByRole("button", { name: "Import 7 workers" }).click();
  await page.getByText("Import finished").waitFor();
  await snap(page, "a3-xlsx-summary");
  const afterA = workers().map(pick).sort((x, y) => x.name.localeCompare(y.name));
  const expectA = [
    { name: "Dee Walker", employeeId: "1002", department: "Framing", active: true },
    { name: "Jae Park", employeeId: "1017", department: "Paint & Finish", active: true },
    { name: "Kate O'Brien", employeeId: null, department: "Yard", active: true },
    { name: "Linh Nguyen", employeeId: "1016", department: "Framing", active: true },
    { name: "Marcus Bell", employeeId: "1001", department: "Paint", active: true },
    { name: "Omar Haddad", employeeId: "1019", department: "Paint", active: true },
    { name: "Rosa Delgado", employeeId: "1015", department: "Paint", active: true },
    { name: "Sam Okafor", employeeId: "123456789012", department: "Yard", active: true },
  ];
  check("xlsx import: backend workers exactly as expected", JSON.stringify(afterA) === JSON.stringify(expectA), JSON.stringify(afterA));
  const summaryText = await page.locator("section[aria-live=polite]").innerText();
  check("summary: 6 added, 1 updated", /6\s*Added/.test(summaryText) && /1\s*Updated/.test(summaryText), summaryText.replace(/\s+/g, " ").slice(0, 160));
  check("summary: 7 need a face (6 new + Marcus)", summaryText.includes("7 workers need a face enrolled"));

  // ------------------------------------------------------------ (b) names-only paste on a phone, counting actions
  const phone = await signedIn({ width: 375, height: 812 });
  page = phone.page;
  await page.goto(`${BASE}/people`);
  await page.getByRole("button", { name: "Add worker" }).waitFor();
  const NAMES = ["Ruiz, Ana", "Tomás Ortega", "Priya Nair", "Okoro, Nia", "Grace Liu", "Lena Fischer"];
  await page.evaluate((t) => navigator.clipboard.writeText(t), `${NAMES.join("\n")}\n`);
  const actions = [];
  const act = async (label, fn) => {
    actions.push(label);
    await fn();
  };
  await act("tap Import", () => page.getByRole("button", { name: "Import workers" }).click());
  await page.locator("#import-paste").waitFor();
  await snap(page, "b1-phone-import-page");
  await act("tap the paste box", () => page.locator("#import-paste").click());
  await act("paste (Ctrl+V)", () => page.keyboard.press("Control+V"));
  let pasted = await page.locator("#import-paste").inputValue();
  if (!pasted.trim()) {
    console.log("note: headless clipboard paste was empty; typed the same text instead");
    await page.locator("#import-paste").fill(`${NAMES.join("\n")}\n`);
    pasted = await page.locator("#import-paste").inputValue();
  }
  await page.locator("p[aria-live=polite]", { hasText: "6 rows:" }).waitFor();
  await snap(page, "b2-phone-pasted");
  await act("tap Department for rows without one", () => page.locator("#import-department").click());
  await act("type the department", () => page.keyboard.type("Assembly"));
  await snap(page, "b3-phone-department");
  await act("tap Import 6 workers", () => page.getByRole("button", { name: "Import 6 workers" }).click());
  await page.getByText("Import finished").waitFor();
  await snap(page, "b4-phone-summary");
  const assembly = workers().filter((w) => w.department === "Assembly").map((w) => w.name).sort();
  check("names-only paste: 6 workers in Assembly", JSON.stringify(assembly) === JSON.stringify(["Ana Ruiz", "Grace Liu", "Lena Fischer", "Nia Okoro", "Priya Nair", "Tomás Ortega"]), assembly.join(", "));
  console.log(`names-only flow: ${actions.length} user actions (${actions.join(" -> ")}); steps: open, paste, department, import`);

  // ------------------------------------------------------------ (c) the same .xlsx again
  page = desk.page;
  const before = workers();
  await page.goto(`${BASE}/people/import`);
  await page.locator('input[type="file"]').setInputFiles(XLSX);
  await page.getByText("Unchanged (7)").waitFor();
  const summaryC = await page.locator('p[aria-live="polite"]').innerText();
  await snap(page, "c1-reimport-preview");
  check("re-import preview: 0 new, 0 to update, 7 unchanged", summaryC.includes("0 new, 0 to update, 7 unchanged"), summaryC);
  check("re-import: nothing to import", await page.getByRole("button", { name: "Nothing to import" }).isDisabled());
  const after = workers();
  check("re-import: backend unchanged (0 created)", JSON.stringify(after) === JSON.stringify(before), `${before.length} -> ${after.length}`);
} finally {
  await browser.close();
}
console.log(`\nscreenshots:\n${shots.join("\n")}`);
if (failures.length) {
  console.error(`\n${failures.length} failure(s):\n${failures.join("\n")}`);
  process.exit(1);
}
console.log("\ne2e-roster-import: PASS");
