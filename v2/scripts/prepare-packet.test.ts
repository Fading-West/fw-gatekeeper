import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { canonicalJson } from "../domain/digest";
import { readPacket } from "../domain/reviewedPacket";

// Invented rows and invented workbook bytes only. No spreadsheet is parsed; only its bytes are hashed.
const cwd = fileURLToPath(new URL("../", import.meta.url));
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const date = "2026-12-16";
const target = { deployment: "https://synthetic-a.convex.cloud", timezone: "America/Chicago" };
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "synthetic-packet-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const save = (name: string, raw: string | Buffer) => writeFileSync(join(dir, name), raw, { mode: 0o600 });
function files(n: number, workbook: Buffer, edit?: (review: Record<string, unknown>) => void) {
  const source = { workbookSha256: hash(workbook), sheet: "Roster" };
  const directory = Array.from({ length: n }, (_, i) => ({
    sourceId: "Roster!" + (i + 2), sourceRow: i + 2, name: "Synthetic Person " + (i % 9),
    ...(i % 4 ? { department: "Sample" } : {}), ...(i % 6 === 0 ? { status: "active" } : {}),
  }));
  const input = JSON.stringify({ synthetic: false, asOf: date, source, directory }, null, 1);
  const review: Record<string, unknown> = {
    synthetic: false, asOf: date, inputSha256: hash(input), reviewedBy: "Synthetic owner", ownerApproved: true,
    source, count: n, decisions: directory.map((r, i) => ({
      sourceId: r.sourceId, sourceRow: r.sourceRow, action: "create", status: i % 6 === 0 || i % 11 ? "active" : "inactive",
    })),
  };
  edit?.(review);
  save("input.json", input);
  save("review.json", JSON.stringify(review));
  save("workbook.xlsx", workbook);
  return { input, review: JSON.stringify(review) };
}
const cli = (out: string, ...extra: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning",
  "--import", "./scripts/ts-resolve.mjs", "scripts/prepare-packet.ts",
  "--input", join(dir, "input.json"), "--review", join(dir, "review.json"), "--as-of", date, "--output", join(dir, out),
  "--deployment", target.deployment, "--timezone", target.timezone, ...extra], { cwd, env: {}, encoding: "utf8", timeout: 20000 });
const workbook = Buffer.from("PK\u0003\u0004 synthetic workbook bytes, not a spreadsheet");

test.each([159, 160])("compiles %i workbook-bound rows without employee IDs into a private canonical packet", n => {
  const { input, review } = files(n, workbook);
  const result = cli("packet", "--workbook", join(dir, "workbook.xlsx"));
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  const raw = readFileSync(join(dir, "packet"), "utf8");
  expect(statSync(join(dir, "packet")).mode & 0o777).toBe(0o600);
  const { batch, digest, active } = readPacket(raw, target);
  expect(raw).toBe(canonicalJson(batch));
  expect(batch).toMatchObject({ version: 3, count: n, inputHash: hash(input), reviewHash: hash(review),
    source: { workbookSha256: hash(workbook), sheet: "Roster" } });
  expect(batch.rows.map(r => r.sourceRow)).toEqual(Array.from({ length: n }, (_, i) => i + 2));
  expect(batch.rows.every(r => r.employeeId === null)).toBe(true);
  expect(JSON.parse(result.stdout)).toEqual({ digest, count: n, active, inactive: n - active, asOf: date,
    sheet: "Roster", workbookSha256: hash(workbook) });
  expect(result.stdout).not.toMatch(/Synthetic Person|Roster!/);
  // Never overwrite.
  expect(cli("packet", "--workbook", join(dir, "workbook.xlsx")).status).not.toBe(0);
  expect(readFileSync(join(dir, "packet"), "utf8")).toBe(raw);
});

test.each([
  ["different workbook bytes", () => { files(20, workbook); save("workbook.xlsx", Buffer.concat([workbook, Buffer.from(" ")])); }],
  ["empty workbook", () => { files(20, workbook); save("workbook.xlsx", ""); }],
  ["review pins another workbook", () => files(20, workbook, r => { r.source = { workbookSha256: hash("other"), sheet: "Roster" }; })],
  ["review count differs", () => files(20, workbook, r => { r.count = 21; })],
  ["not approved", () => files(20, workbook, r => { r.ownerApproved = false; })],
  ["synthetic flag", () => files(20, workbook, r => { r.synthetic = true; })],
])("blocks %s without writing", (_, arrange) => {
  arrange();
  const result = cli("blocked", "--workbook", join(dir, "workbook.xlsx"));
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Packet blocked");
  expect(existsSync(join(dir, "blocked"))).toBe(false);
});

test("requires the workbook flag and refuses the legacy 84-row format", () => {
  files(20, workbook);
  expect(cli("no-workbook").status).toBe(1);
  expect(cli("extra", "--workbook", join(dir, "workbook.xlsx"), "--url", "x").status).toBe(1);
  // The legacy synthetic fixture with its flag flipped is still refused: it has no workbook provenance.
  const legacy = readFileSync(join(cwd, "spec/fixtures/restartable/input.json"), "utf8").replace('"synthetic": true', '"synthetic": false');
  const owner = readFileSync(join(cwd, "spec/fixtures/restartable/review.json"), "utf8")
    .replace('"synthetic": true', '"synthetic": false').replace(/"inputSha256": "[a-f0-9]+"/, `"inputSha256": "${hash(legacy)}"`);
  save("input.json", legacy);
  save("review.json", owner);
  expect(cli("legacy", "--workbook", join(dir, "workbook.xlsx")).status).toBe(1);
  expect(existsSync(join(dir, "legacy"))).toBe(false);
  expect(existsSync(join(dir, "no-workbook"))).toBe(false);
});

test.each([159, 160])("named workbook CLI preserves %i decisions and every excluded row without copying numbers", n => {
  const roleOnlyRows = [2, 37, 74, 149];
  const representedOnce = n === 159 ? { retainedRow: 3, additionalRow: 165 } : null;
  const source = { sheet: "Roster", workbookSha256: hash(workbook), namedRoster: { roleOnlyRows, representedOnce } };
  const directory = Array.from({ length: 164 }, (_, i) => i + 2)
    .filter(row => !roleOnlyRows.includes(row) && row !== representedOnce?.additionalRow)
    .map(sourceRow => ({ sourceRow, sourceId: "Roster!" + sourceRow, name: [3, 165].includes(sourceRow) ? "Generated Twin" : "Generated " + sourceRow }));
  const compile = (out: string) => {
    const input = canonicalJson({ source, synthetic: false, asOf: date, directory });
    save("input.json", input);
    save("review.json", canonicalJson({ synthetic: false, asOf: date, source, inputSha256: hash(input), count: n,
      ownerApproved: true, reviewedBy: "Generated", decisions: directory.map(({ sourceRow, sourceId }) =>
        ({ sourceId, sourceRow, action: "create", status: "active" })) }));
    save("workbook.xlsx", workbook);
    return cli(out, "--workbook", join(dir, "workbook.xlsx"));
  };
  expect(compile("named").status).toBe(0);
  const { batch, active } = readPacket(readFileSync(join(dir, "named"), "utf8"), target);
  expect(batch.source).toEqual(source);
  expect(active).toBe(n);
  expect(batch.rows.map(r => r.sourceRow)).toEqual(directory.map(r => r.sourceRow));
  Object.assign(directory[n - 1], { employeeId: "00123" });
  expect(compile("forbidden").status).toBe(1);
  expect(existsSync(join(dir, "forbidden"))).toBe(false);
});
