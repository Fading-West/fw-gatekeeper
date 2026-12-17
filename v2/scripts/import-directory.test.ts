import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { planDirectory } from "./import-directory";

const root = fileURLToPath(new URL("../", import.meta.url));
const fixture = join(root, "spec/fixtures/directory");
const input = readFileSync(join(fixture, "input.json"), "utf8");
const review = readFileSync(join(fixture, "review.json"), "utf8");
const date = "2026-12-15";

// Re-bind a synthetic review after each edit so that a digest mismatch
// cannot hide a failure to detect a bad mapping.
function example() {
  const source = JSON.parse(input);
  const mapping = JSON.parse(review);
  function run() {
    const body = JSON.stringify(source);
    mapping.inputSha256 = createHash("sha256").update(body).digest("hex");
    return planDirectory(body, JSON.stringify(mapping), date);
  }
  return { source, mapping, run };
}

test("reviewed batch preserves leading zeros, canonicalizes ID case, and leaves both sources intact", () => {
  const first = planDirectory(input, review, date);
  expect(first).toEqual(planDirectory(input, review, date));
  expect(first.summary).toMatchObject({ blocked: false, create: 2, kept: 1, excluded: 1, existingWithoutId: 1 });
  expect(first.candidate?.version).toBe(1);
  expect(first.candidate?.additions.map(w => w.employeeId)).toEqual(["DEMO-08", "0009"]);
  expect(Object.keys(first.candidate!.additions[0]).sort()).toEqual(["department", "employeeId", "name"]);
  expect(JSON.stringify(first.summary)).not.toContain("Example");
});

test("missing review, modified source and different payroll dates cannot authorize even one addition", () => {
  for (const result of [planDirectory(input, undefined, date), planDirectory(input + " ", review, date),
    planDirectory(input, review, "2026-12-16")]) {
    expect(result.summary.blocked).toBe(true);
    expect(result.candidate).toBeNull();
  }
});

test.each([
  ["duplicateDirectoryIds", "employeeId", "DEMO-08"],
  ["duplicateDirectoryIds", "employeeId", "demo 08"],
  ["duplicateDirectoryNames", "name", " Rémy-Sample "],
])("rejects %s, including variants", (reason, field, value) => {
  const { source, run } = example();
  source.directory[2][field] = value;
  expect(run().summary.conflicts).toMatchObject({ [reason]: 1 });
  expect(run().candidate).toBeNull();
});

test.each([
  ["duplicateWorkerIds", "workerId", "worker-a"],
  ["duplicateLegacyIds", "legacyId", "legacy-a"],
  ["duplicateExistingEmployeeIds", "employeeId", " 0007 "],
  ["createCollisions", "name", "REMY SAMPLE"],
  ["createCollisions", "employeeId", "demo-08"],
  ["invalidKeeps", "name", "Alex Example"],
])("includes inactive and ID-less workers when checking %s", (reason, field, value) => {
  const { source, run } = example();
  source.workers[1][field] = value;
  const result = run();
  expect(result.summary.conflicts).toMatchObject({ [reason]: 1 });
  expect(result.candidate).toBeNull();
});

test.each([
  ["employeeId", null], ["employeeId", "OTHER"], ["department", "Changed"],
  ["name", "Different"], ["active", false], ["workerId", "different-worker"],
])("keep cannot silently change %s, link by name or reactivate a worker", (field, value) => {
  const { source, run } = example();
  source.workers[0][field] = value;
  expect(run().summary.conflicts.invalidKeeps).toBe(1);
  expect(run().candidate).toBeNull();
});

test("rejects omissions, extra entries, repeated targets and duplicate decisions", () => {
  const { mapping, run } = example();
  mapping.decisions.pop();
  mapping.decisions.push({ employeeId: "UNKNOWN", action: "exclude" },
    { employeeId: " demo-08 ", action: "keep", workerId: "worker-a" });
  expect(run().summary.conflicts).toMatchObject({ unreviewed: 1, unknownDecisions: 1, reusedTargets: 1, duplicateDecisions: 1 });
  expect(run().candidate).toBeNull();
});

test("a new snapshot after local creation needs a fresh review and explicit keeps", () => {
  const { source, mapping, run } = example();
  const additions = run().candidate!.additions;
  for (const row of additions) {
    source.workers.push({ ...row, active: true, legacyId: null, workerId: "local-" + row.employeeId });
  }
  expect(run().summary.conflicts.createCollisions).toBe(2);
  for (const d of mapping.decisions) {
    if (d.action === "create") Object.assign(d, { action: "keep", workerId: "local-" + d.employeeId });
  }
  expect(run().candidate?.additions).toEqual([]);
  expect(run().summary.kept).toBe(3);
});

test("rejects missing identity keys, numeric IDs, blank required fields, private columns and unsupported instructions", () => {
  for (const bad of [{ employeeId: 7 }, { employeeId: " " }, { department: 7 }, { name: "" },
    { template: null }, { credential: "" }, { faceEncoding: [] }]) {
    const { source, run } = example();
    Object.assign(source.directory[0], bad);
    expect(run).toThrow();
  }
  const { mapping, run } = example();
  mapping.reviewedBy = " ";
  expect(run).toThrow();
  mapping.reviewedBy = "Test";
  mapping.decisions[0].action = "merge";
  expect(run).toThrow();
});

test("CLI defaults to counts only, refuses remote flags, never overwrites a batch, and redacts failures", () => {
  const dir = mkdtempSync(join(tmpdir(), "directory-test-"));
  const output = join(dir, "candidate.json");
  const file = join(dir, "source.json");
  const approved = ["--review", join(fixture, "review.json")];
  const apply = ["--apply-local", "--output", output];
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["--import", "./scripts/ts-resolve.mjs", "scripts/import-directory.ts",
      "--as-of", date, "--input", file, ...args], { cwd: root, encoding: "utf8", env: {} });
    expect(r.stdout + r.stderr).not.toMatch(/Example|DEMO-08|private-value|Synthetic North/);
    return r;
  };
  try {
    writeFileSync(file, input);
    expect(cli(...apply).status).toBe(1);
    expect(JSON.parse(cli(...approved).stdout).result).toBe("preview");
    expect(cli(...approved, "--dry-run").status).toBe(0);
    expect(cli(...approved, "--url", "private-value").status).toBe(2);
    expect(cli(...approved, ...apply, "--dry-run").status).toBe(2);
    expect(existsSync(output)).toBe(false);
    expect(JSON.parse(cli(...approved, ...apply).stdout).result).toBe("created");
    const initial = statSync(output);
    expect(initial.mode & 0o777).toBe(0o600);
    expect(JSON.parse(cli(...approved, ...apply).stdout).result).toBe("unchanged");
    expect(statSync(output).mtimeMs).toEqual(initial.mtimeMs);
    writeFileSync(output, "private-value");
    expect(cli(...approved, ...apply).status).toBe(2);
    expect(readFileSync(output, "utf8")).toBe("private-value");
    writeFileSync(file, "private-value");
    expect(cli(...approved).status).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function sameName() {
  const fixture = example();
  fixture.source.directory = ["sb-a", "sb-b"].map(sourceId => ({ sourceId, name: "Sample Person", department: "Test" }));
  fixture.source.workers = [];
  fixture.mapping.decisions = ["sb-b", "sb-a"].map(sourceId => ({ sourceId, action: "create" }));
  return fixture;
}

test("84 source-keyed rows without employee IDs, including namesakes, stay distinct and repeatable", () => {
  const { source, mapping, run } = sameName();
  for (let i = 2; i < 84; i++) {
    const sourceId = "sb-" + i;
    source.directory.push({ sourceId, employeeId: i % 2 ? " \t " : null, name: "Test " + i, department: "Test" });
    mapping.decisions.push({ sourceId, action: "create" });
  }
  const first = run();
  expect(first.summary).toMatchObject({ blocked: false, directoryWithoutId: 84, create: 84 });
  expect(first.candidate?.version).toBe(2);
  expect(first.candidate!.additions.every(row => row.employeeId === null)).toBe(true);
  expect(new Set(first.candidate!.additions.map(row => row.sourceId)).size).toBe(84);
  expect(run()).toEqual(first);
});

test("source receipts make partial and complete reruns safe even after reordering namesakes", () => {
  const { source, mapping, run } = sameName();
  const [a, b] = run().candidate!.additions;
  source.workers = [{ ...a, workerId: "w-a", legacyId: null, active: true }];
  // Both attempts are blocked until the existing namesake has a reviewed keep.
  expect(run().summary.conflicts.createCollisions).toBe(2);
  mapping.decisions[1] = { sourceId: a.sourceId, action: "keep", workerId: "w-a" };
  source.directory.reverse();
  expect(run().candidate?.additions).toEqual([b]);
  source.workers.push({ ...b, workerId: "w-b", legacyId: null, active: true });
  mapping.decisions[0] = { sourceId: b.sourceId, action: "keep", workerId: "w-b" };
  expect(run().candidate?.additions).toEqual([]);
  mapping.decisions.reverse();
  mapping.decisions[0].workerId = "w-b";
  mapping.decisions[1].workerId = "w-a";
  expect(run().summary.conflicts.invalidKeeps).toBe(2);
  expect(run().candidate).toBeNull();
});

test("a matching name cannot authorize a link or an additional unverified creation", () => {
  const { source, mapping, run } = sameName();
  source.workers = [{ name: "Sample Person", employeeId: " ", department: "Test", active: true, legacyId: null, workerId: "old" }];
  expect(run().summary.conflicts.createCollisions).toBe(2);
  mapping.decisions[0] = { sourceId: "sb-b", action: "keep", workerId: "old" };
  expect(run().summary.conflicts.invalidKeeps).toBe(1);
  expect(run().candidate).toBeNull();
});

test("refuses missing or repeated source keys, employee ID collisions and conflicting reviews", () => {
  const { source, mapping, run } = sameName();
  delete source.directory[0].sourceId;
  expect(run).toThrow();
  source.directory[0].sourceId = "sb-b";
  expect(run().summary.conflicts.duplicateSourceIds).toBe(1);
  source.directory[0].sourceId = "sb-a";
  source.directory[0].employeeId = " ab-001 ";
  source.directory[1].employeeId = "AB-001";
  expect(run().summary.conflicts.duplicateDirectoryIds).toBe(1);
  expect(run().candidate).toBeNull();
  delete source.directory[1].employeeId;
  expect(run().candidate?.additions[0].employeeId).toBe("AB-001");
  mapping.decisions[1].employeeId = "ab-002";
  expect(run().summary.conflicts.mismatchedIds).toBe(1);
  expect(run().candidate).toBeNull();
});

test("duplicate source receipts and V1 aliases cannot be used as ShiftBoard bindings", () => {
  const { source, run } = sameName();
  source.workers = ["a", "b"].map(workerId => ({ workerId, name: "Other", department: "", active: false, legacyId: null, sourceId: "sb-other" }));
  expect(run().summary.conflicts.duplicateExistingSources).toBe(1);
  expect(run().candidate).toBeNull();
  source.workers[0].legacyId = "legacy-a";
  expect(run).toThrow();
});

test("V1 uses distinct legacy keys even for identical names, and rejects ambiguous legacy keys", async () => {
  const { planEmployeeIds } = await import("./import-v1");
  const a = { _id: "legacy-one", name: "Sample Person", employeeId: " " };
  const b = { _id: "legacy-two", name: a.name };
  expect([...planEmployeeIds([a, b], []).final]).toEqual([[a._id, null], [b._id, null]]);
  expect(() => planEmployeeIds([a, a], [])).toThrow(/duplicate V1/);
  expect(() => planEmployeeIds([{ name: a.name }], [])).toThrow(/Missing/);
});

test.each([undefined, null, "   "])("source-bound namesakes with unknown fields (%s) can be kept without clearing data", value => {
  const { source, mapping, run } = sameName();
  for (const row of source.directory) Object.assign(row, { department: value, employeeId: value });
  const result = run();
  expect(result.summary.directoryWithoutDepartment).toBe(2);
  expect(result.candidate?.additions[0]).toMatchObject({ department: "", employeeId: null });
  source.workers = [{ ...source.directory[0], workerId: "worker-a", active: true, legacyId: null,
    department: "Assembly", employeeId: "0007" }];
  mapping.decisions[1] = { action: "keep", sourceId: "sb-a", workerId: "worker-a" };
  expect(run().summary).toMatchObject({ blocked: false, kept: 1, create: 1 });
  source.directory[0].department = "Other";
  expect(run().candidate).toBeNull();
});
