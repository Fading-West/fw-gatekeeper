import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { rehearse, reviewedBatch } from "./rehearse-import";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const sample = "spec/fixtures/restartable/";
const input = readFileSync(join(cwd, sample, "input.json"), "utf8");
const review = readFileSync(join(cwd, sample, "review.json"), "utf8");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const approval = hash(review);
const date = "2026-12-16";
let dir: string, file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "synthetic-restart-"));
  file = join(dir, "target.rehearsal.sqlite");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = (mode: "init" | "preview" | "apply" | "rollback") => rehearse(input, review, date, mode, file, approval);
function read(sql: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare(sql).all(); } finally { db.close(); }
}
function change(sql: string) {
  const db = new DatabaseSync(file);
  try { db.exec(sql); } finally { db.close(); }
}
const receipts = () => read("SELECT * FROM receipts ORDER BY ordinal");
const spawn = (...args: string[]) => spawnSync(process.execPath,
  ["--no-warnings", "--import", "./scripts/ts-resolve.mjs", ...args], { cwd, env: {}, encoding: "utf8", timeout: 10000 });

function crash(phase: "beforeCommit" | "afterCommit", ordinal: number) {
  // Exit the actual process without running its catch/finally blocks.
  const p = spawn("--input-type=module", "-e", `
    import { readFileSync } from "node:fs";
    import { rehearse } from "./scripts/rehearse-import.ts";
    const read = name => readFileSync("${sample}" + name + ".json", "utf8");
    rehearse(read("input"), read("review"), "${date}", "apply", ${JSON.stringify(file)}, "${approval}",
      (phase, ordinal) => { if (phase === "${phase}" && ordinal === ${ordinal}) process.exit(73); });
  `);
  expect(p.status, p.stderr).toBe(73);
}

test("reviewed synthetic owners choose each status explicitly, dry run writes nothing", () => {
  const result = rehearse(input, review, date, "preview");
  expect(result).toMatchObject({ approvedActive: 72, approvedInactive: 12, remaining: 84, created: 0 });
  expect(readdirSync(dir)).toEqual([]);
  expect(() => rehearse(input, review, date, "init", file)).toThrow("confirm-exact-review");
  expect(() => rehearse(input, review, date, "init", file, hash(input))).toThrow("confirm-exact-review");
  expect(() => run("apply")).toThrow();
  expect(existsSync(file)).toBe(false);
  expect(() => reviewedBatch(input + " ", review, date)).toThrow("stale-review");
  expect(() => reviewedBatch(input, review, "2026-12-17")).toThrow("stale-review");
  expect(() => reviewedBatch(input, review.replace('"status": "inactive"', '"status":"active","status":"inactive"'), date)).toThrow("duplicate-json-field");
});

test.each(["unapproved", "missing reviewer", "missing decision", "repeated decision", "unreviewed source", "duplicate source",
  "missing source", "conflicting status", "missing status", "invalid status", "duplicate employee", "unexpected field",
  "not synthetic", "missing name", "wrong count", "unexpected action"])("fails before initializing on %s", reason => {
  const source = JSON.parse(input);
  const owner = JSON.parse(review);
  const [a, b, c] = source.directory;
  const decisions = owner.decisions;
  switch (reason) {
    case "unapproved": owner.ownerApproved = false; break;
    case "missing reviewer": owner.reviewedBy = " "; break;
    case "missing decision": decisions.pop(); break;
    case "repeated decision": decisions[0] = decisions[1]; break;
    case "unreviewed source": a.sourceId = "sim-unknown"; break;
    case "duplicate source": a.sourceId = b.sourceId; break;
    case "missing source": delete a.sourceId; break;
    case "conflicting status": b.status = "inactive"; break;
    case "missing status": delete decisions[0].status; break;
    case "invalid status": decisions[0].status = "pending"; break;
    case "duplicate employee": a.employeeId = " " + c.employeeId + " "; break;
    case "unexpected field": a.template = null; break;
    case "not synthetic": source.synthetic = false; break;
    case "missing name": a.name = " "; break;
    case "wrong count": source.directory.pop(); decisions.shift(); break;
    case "unexpected action": decisions[0].action = "keep"; break;
  }
  const body = JSON.stringify(source);
  owner.inputSha256 = hash(body);
  const signature = JSON.stringify(owner);
  expect(() => rehearse(body, signature, date, "init", file, hash(signature))).toThrow();
  expect(existsSync(file)).toBe(false);
});

test("process death mid-write rolls back, lost acknowledgement resumes exactly once, replay is inert", () => {
  run("init");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(() => run("init")).toThrow();
  crash("beforeCommit", 14);
  // A writer can recover SQLite's hot journal. A read-only connection might not.
  crash("afterCommit", 24);
  const partial = receipts();
  expect(partial).toHaveLength(24);
  expect(run("preview")).toMatchObject({ confirmed: 24, remaining: 60 });
  expect(run("apply")).toMatchObject({ state: "complete", created: 60, confirmed: 84, active: 72 });
  const final = receipts();
  expect(final.slice(0, 24)).toEqual(partial);
  expect(new Set(final.map(r => r.sourceId)).size).toBe(84);
  expect(new Set(final.map(r => r.workerId)).size).toBe(84);
  expect(final.every(r => r.committedAt && r.fingerprint)).toBe(true);
  expect(read("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(r => r.name)).toEqual(["batch", "receipts", "workers"]);
  const rows = read("SELECT * FROM workers JOIN receipts USING(workerId) ORDER BY ordinal");
  expect(rows[0].name).toBe(rows[1].name);
  expect(rows[0].employeeId).toBeNull();
  expect(rows[1].employeeId).toBeNull();
  expect(rows[2].employeeId).toBe("00003");
  expect(rows.filter(r => !r.active)).toHaveLength(12);
  expect(rows.every(r => r.active === r.approvedActive)).toBe(true);
  expect(run("apply")).toMatchObject({ created: 0, remaining: 0 });
  expect(receipts()).toEqual(final);
  expect(read("SELECT inputHash,reviewHash,reviewer,committed FROM batch")[0]).toMatchObject({
    inputHash: hash(input), reviewHash: approval, committed: 84, reviewer: "Synthetic owner fixture",
  });
});

test("a crash after the last commit needs no additional creation", () => {
  run("init");
  crash("afterCommit", 84);
  expect(run("apply")).toMatchObject({ state: "complete", confirmed: 84, created: 0 });
});

test.each([
  "UPDATE workers SET active=0 WHERE active=1",
  "UPDATE workers SET employeeId='OTHER' WHERE employeeId IS NULL AND workerId=(SELECT workerId FROM receipts WHERE ordinal=1)",
  "UPDATE workers SET department='Different'",
  "UPDATE workers SET name='Different'",
  "UPDATE receipts SET sourceId='sim-changed' WHERE ordinal=1",
  "DELETE FROM receipts WHERE ordinal=2",
  "INSERT INTO workers VALUES('unknown','Example Person 2','Sample',NULL,1)",
])("drift blocks continuation and rollback without further changes (%s)", sql => {
  run("init");
  crash("afterCommit", 3);
  change(sql);
  const before = [read("SELECT * FROM workers"), receipts()];
  expect(() => run("apply")).toThrow(/divergent|unresolved/);
  expect(() => run("rollback")).toThrow(/divergent|unresolved/);
  expect([read("SELECT * FROM workers"), receipts()]).toEqual(before);
});

test("a new valid review cannot replace the original during a restart", () => {
  run("init");
  crash("afterCommit", 2);
  const revised = review.replace("Synthetic owner fixture", "New mock reviewer");
  expect(() => rehearse(input, revised, date, "apply", file, hash(revised))).toThrow("batch-changed");
  expect(receipts()).toHaveLength(2);
});

test.each([9, 84])("rollback retires a %i-row prefix and preserves receipts, including already inactive rows", count => {
  run("init");
  crash("afterCommit", count);
  const before = receipts();
  expect(run("rollback")).toMatchObject({ state: "rolled-back", confirmed: count, active: 0,
    deactivated: count - Math.floor(count / 7) });
  expect(read("SELECT * FROM workers WHERE active=1")).toHaveLength(0);
  expect(read("SELECT rolledBackAt FROM batch")[0].rolledBackAt).toBeTruthy();
  expect(run("rollback").deactivated).toBe(0);
  expect(() => run("apply")).toThrow("batch-retired");
  expect(receipts()).toEqual(before);
});

test("CLI is local only, refuses conflicting flags and restricts output to aggregates", () => {
  const cli = (...args: string[]) => spawn("scripts/rehearse-import.ts", "--input", sample+"input.json",
    "--review", sample+"review.json", "--as-of", date, "--state", file, ...args);
  expect(cli("--url", "forbidden").status).toBe(1);
  expect(cli("--dry-run", "--init-local", approval).status).toBe(1);
  expect(cli("--init-local", approval).status).toBe(0);
  const result = cli("--apply-local", approval);
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).confirmed).toBe(84);
  expect(result.stdout + result.stderr).not.toMatch(/sim-|Example Person|00003|Synthetic owner/);
  const alias = join(dir, "alias.rehearsal.sqlite");
  symlinkSync(file, alias);
  expect(() => rehearse(input, review, date, "apply", alias, approval)).toThrow("private-file-required");
  chmodSync(file, 0o644);
  expect(cli("--apply-local", approval).status).toBe(1);
});

test("abrupt exit after insert but before receipt leaves no orphan or skipped source", () => {
  run("init");
  crash("beforeCommit", 7);
  expect(run("apply")).toMatchObject({ created: 78, confirmed: 84 });
  expect(receipts()).toHaveLength(84);
});

test("a second runner can finish between commits without duplicating workers", () => {
  run("init");
  const a = rehearse(input, review, date, "apply", file, approval, (phase, ordinal) => {
    if (phase === "afterCommit" && ordinal === 1) {
      expect(run("apply")).toMatchObject({ created: 83, confirmed: 84 });
    }
  });
  expect(a).toMatchObject({ created: 1, confirmed: 84 });
  expect(receipts()).toHaveLength(84);
});

test("unexpected target tables block all writes", () => {
  run("init");
  change("CREATE TABLE unrelated (n INTEGER)");
  expect(() => run("apply")).toThrow("unexpected-store");
  expect(() => run("rollback")).toThrow("unexpected-store");
  expect(receipts()).toHaveLength(0);
});

test("projection preserves supplied status, including false, and marks absent source status explicitly", () => {
  const source = JSON.parse(input) as { directory: { sourceId: string; status?: string }[] };
  const batch = reviewedBatch(input, review, date);
  const statuses = new Map(source.directory.map(r => [r.sourceId, r.status]));
  expect(new Set(batch.rows.map(r => r.sourceActive))).toEqual(new Set([null, false, true]));
  for (const row of batch.rows) {
    const supplied = statuses.get(row.sourceId);
    expect(row.sourceActive).toBe(supplied === undefined ? null : supplied === "active");
    if (row.sourceActive !== null) expect(row.active).toBe(row.sourceActive);
  }
});

test("84 sources with no metadata retain exact status and receipts on retry", () => {
  const source = JSON.parse(input);
  for (const [i, row] of source.directory.entries()) {
    row.department = row.employeeId = [null, "  ", undefined][i % 3];
  }
  const raw = JSON.stringify(source);
  const reviewed = JSON.stringify({ ...JSON.parse(review), inputSha256: hash(raw) });
  const apply = (mode: "init" | "apply") => rehearse(raw, reviewed, date, mode, file, hash(reviewed));
  apply("init");
  expect(apply("apply")).toMatchObject({ created: 84, approvedActive: 72, approvedInactive: 12 });
  const saved = receipts();
  expect(saved).toHaveLength(84);
  expect(read("SELECT * FROM workers WHERE department != '' OR employeeId IS NOT NULL")).toEqual([]);
  expect(apply("apply")).toMatchObject({ created: 0, remaining: 0 });
  expect(receipts()).toEqual(saved);
});

test("private packet compiler uses explicit choices, binds exact hashes and refuses replacement", () => {
  // Invented rows only. Exercise the operational schema without an external target.
  const source = input.replace('"synthetic": true', '"synthetic": false');
  const owner = review.replace('"synthetic": true', '"synthetic": false').replace(hash(input), hash(source));
  const save = (name: string, raw: string) => writeFileSync(join(dir, name), raw);
  save("data", source);
  save("review", owner);
  const run = (out: string) => spawnSync(process.execPath, ["--import", "./scripts/ts-resolve.mjs", "scripts/prepare-packet.ts",
    "--input", join(dir, "data"), "--review", join(dir, "review"), "--as-of", date, "--output", join(dir, out),
    "--deployment", "https://synthetic-a.convex.cloud", "--timezone", "America/Chicago"], { cwd, encoding: "utf8" });
  const result = run("packet");
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ active: 72, inactive: 12 });
  expect(result.stdout).not.toContain("sim-");
  const path = join(dir, "packet");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ inputHash: hash(source), reviewHash: hash(owner) });
  expect(run("packet").status).not.toBe(0);
  save("review", owner.replace('"ownerApproved": true', '"ownerApproved": false'));
  expect(run("blocked").status).not.toBe(0);
  expect(existsSync(join(dir, "blocked"))).toBe(false);
});
