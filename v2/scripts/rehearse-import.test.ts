import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, test } from "vitest";
import { canonicalJson } from "../domain/digest";
import { readPacket } from "../domain/reviewedPacket";
import { projectDirectory, rehearse, reviewedBatch, syntheticPacket } from "./rehearse-import";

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

// v3 workbook-bound format. Cohort size comes only from the review count.
const v3 = "spec/fixtures/shiftboard-v3/";
const v3Input = readFileSync(join(cwd, v3, "input.json"), "utf8");
const v3Review = readFileSync(join(cwd, v3, "review.json"), "utf8");
const target = { deployment: "https://synthetic-a.convex.cloud", timezone: "UTC" };
type Row = { sourceId: string; sourceRow: number; name: string; department?: string; employeeId?: string; status?: string };
type Decision = { sourceId: string; sourceRow: number; action: string; status: string };
function packet(n: number, { synthetic = true, edit }: {
  synthetic?: boolean;
  edit?: (x: Edit) => void;
} = {}) {
  const sheet = "Sheet 1";
  const src = { workbookSha256: hash("synthetic workbook"), sheet };
  const rows: Row[] = Array.from({ length: n }, (_, i) => ({
    sourceId: synthetic ? "sim-" + (i + 1) : sheet + "!" + (i + 2), sourceRow: i + 2,
    name: "Synthetic Person " + (i % 7), ...(i % 3 ? { department: "Sample" } : {}),
  }));
  const decisions: Decision[] = rows.map((r, i) => ({ sourceId: r.sourceId, sourceRow: r.sourceRow, action: "create", status: i % 5 ? "active" : "inactive" }));
  const inputObj: Record<string, unknown> = { synthetic, asOf: date, source: { ...src }, directory: rows };
  const reviewObj: Record<string, unknown> = { synthetic, asOf: date, reviewedBy: "Synthetic owner", ownerApproved: true,
    source: { ...src }, count: n, decisions };
  edit?.({ source: rows, decisions, input: inputObj, review: reviewObj });
  const body = JSON.stringify(inputObj);
  const signed = JSON.stringify({ ...reviewObj, inputSha256: hash(body) });
  return { body, signed };
}
const compile = (p: { body: string; signed: string }, synthetic = true) => projectDirectory(p.body, p.signed, date, synthetic as false);

test.each([159, 160])("%i synthetic rows without employee IDs compile to a v3 packet that passes readPacket", n => {
  for (const synthetic of [true, false]) {
    const batch = compile(packet(n, { synthetic }), synthetic);
    expect(batch).toMatchObject({ version: 3, count: n, source: { sheet: "Sheet 1", workbookSha256: hash("synthetic workbook") } });
    expect(batch.rows.map(r => r.sourceRow)).toEqual(Array.from({ length: n }, (_, i) => i + 2));
    expect(batch.rows.every(r => r.employeeId === null)).toBe(true);
    const read = readPacket(canonicalJson(batch), target);
    expect(read.batch).toEqual(batch);
    expect(read.active).toBe(n - Math.ceil(n / 5));
  }
});

test("the synthetic v3 fixture rehearses locally and keeps the same identities as the legacy fixture", () => {
  const batch = syntheticPacket(v3Input, v3Review, date);
  expect(batch.count).toBe(84);
  expect(readPacket(canonicalJson(batch), target).active).toBe(72);
  const legacy = reviewedBatch(input, review, date);
  expect(batch.rows.map(({ sourceRow: _, ...r }) => r)).toEqual(legacy.rows);
  expect(() => syntheticPacket(input, review, date)).toThrow("legacy-format");
  const approve = hash(v3Review);
  rehearse(v3Input, v3Review, date, "init", file, approve);
  expect(rehearse(v3Input, v3Review, date, "apply", file, approve)).toMatchObject({ state: "complete", confirmed: 84, created: 84 });
});

test("a 160-row v3 rehearsal resumes after a crash and completes at the reviewed count", () => {
  const { body, signed } = packet(160);
  const approve = hash(signed);
  rehearse(body, signed, date, "init", file, approve);
  expect(() => rehearse(body, signed, date, "apply", file, approve, (phase, ordinal) => {
    if (phase === "afterCommit" && ordinal === 100) throw Error("synthetic interruption");
  })).toThrow("synthetic interruption");
  expect(rehearse(body, signed, date, "preview", file)).toMatchObject({ confirmed: 100, remaining: 60, state: "pending" });
  expect(rehearse(body, signed, date, "apply", file, approve)).toMatchObject({ state: "complete", confirmed: 160, created: 60, remaining: 0 });
  expect(receipts()).toHaveLength(160);
});

test.each([
  ["case alias", "sheet 1!2", 3], ["leading zero", "Sheet 1!02", 3], ["spacing alias", "Sheet  1!2", 3],
  ["leading zero on same row", "Sheet 1!02", 2], ["other sheet", "Sheet 2!3", 3], ["opaque case alias", "SHEET 1!2", 3],
  ["full-width separator", "Sheet 1\uff0102", 3], ["full-width separator on same row", "Sheet 1\uff012", 2],
])("source ID %s (%s at row %i) is blocked", (_, alias, row) => {
  const p = packet(20, { synthetic: false, edit: ({ source, decisions }) => {
    source[1] = { ...source[1], sourceId: alias, sourceRow: row };
    decisions[1] = { ...decisions[1], sourceId: alias, sourceRow: row };
  } });
  expect(() => compile(p, false)).toThrow(/source-|alias/);
});

test("opaque source ID aliases are blocked by the shared fold", () => {
  const p = packet(20, { edit: ({ source, decisions }) => {
    for (const [i, id] of [[0, "sim-A-17"], [1, "sim-a 17"]] as const) {
      source[i].sourceId = id;
      decisions[i].sourceId = id;
    }
  } });
  expect(() => compile(p)).toThrow("source-id-alias");
});

test.each([
  ["duplicate source row", ({ source, decisions }: Edit) => { source[3].sourceRow = decisions[3].sourceRow = source[2].sourceRow; }, "source-row-order"],
  ["descending source rows", ({ source }: Edit) => { source.reverse(); }, "source-row-order"],
  ["swapped rows", ({ source }: Edit) => { [source[4], source[5]] = [source[5], source[4]]; }, "source-row-order"],
  ["zero source row", ({ source, decisions }: Edit) => { source[0].sourceRow = decisions[0].sourceRow = 0; }, "invalid-source-row"],
  ["fractional source row", ({ source, decisions }: Edit) => { source[0].sourceRow = decisions[0].sourceRow = 1.5; }, "invalid-source-row"],
  ["string source row", ({ source }: Edit) => { (source[0] as Record<string, unknown>).sourceRow = "2"; }, "invalid-source-row"],
  ["review sheet differs", ({ review }: Edit) => { review.source = { ...(review.source as object), sheet: "Sheet 2" }; }, "source-mismatch"],
  ["review workbook differs", ({ review }: Edit) => { review.source = { ...(review.source as object), workbookSha256: hash("other") }; }, "source-mismatch"],
  ["missing review source", ({ review }: Edit) => { delete review.source; }, "invalid-fields"],
  ["uppercase workbook hash", ({ input, review }: Edit) => {
    for (const x of [input, review]) x.source = { ...(x.source as object), workbookSha256: hash("synthetic workbook").toUpperCase() };
  }, "invalid-provenance"],
  ["invalid sheet name", ({ input, review }: Edit) => { for (const x of [input, review]) x.source = { ...(x.source as object), sheet: " Sheet 1" }; }, "invalid-provenance"],
  ["count larger than rows", ({ review }: Edit) => { review.count = 21; }, "wrong-count"],
  ["count smaller than rows", ({ review }: Edit) => { review.count = 19; }, "wrong-count"],
  ["count as string", ({ review }: Edit) => { review.count = "20"; }, "invalid-count"],
  ["count above capacity", ({ review }: Edit) => { review.count = 251; }, "invalid-count"],
  ["missing count", ({ review }: Edit) => { delete review.count; }, "invalid-count"],
  ["fewer decisions", ({ decisions }: Edit) => { decisions.pop(); }, "wrong-count"],
  ["decision for another row", ({ decisions }: Edit) => { decisions[2].sourceRow = 99; }, "status-or-source-conflict"],
  ["decision for unknown source", ({ decisions }: Edit) => { decisions[2].sourceId = "sim-x"; }, "status-or-source-conflict"],
  ["repeated decision", ({ decisions }: Edit) => { decisions[2] = { ...decisions[3] }; }, "unresolved-decision"],
  ["decision without row", ({ decisions }: Edit) => { delete (decisions[2] as Partial<Decision>).sourceRow; }, "invalid-source-row"],
  ["conflicting source status", ({ source, decisions }: Edit) => { source[0].status = decisions[0].status === "active" ? "inactive" : "active"; }, "status-or-source-conflict"],
  ["duplicate employee", ({ source }: Edit) => { source[0].employeeId = "E-1"; source[1].employeeId = " e1 "; }, "identity-conflict"],
  ["extra row field", ({ source }: Edit) => { (source[0] as Record<string, unknown>).template = null; }, "invalid-fields"],
])("blocks %s", (_, edit, reason) => {
  expect(() => compile(packet(20, { edit }))).toThrow(reason);
});
type Edit = { source: Row[]; decisions: Decision[]; input: Record<string, unknown>; review: Record<string, unknown> };

test("legacy inputs without workbook provenance are only for the 84-row synthetic rehearsal", () => {
  const source = input.replace('"synthetic": true', '"synthetic": false');
  const owner = review.replace('"synthetic": true', '"synthetic": false').replace(hash(input), hash(source));
  expect(() => projectDirectory(source, owner, date, false)).toThrow("legacy-format-synthetic-only");
  const short = JSON.parse(input);
  short.directory.pop();
  const shortBody = JSON.stringify(short);
  const shortReview = JSON.parse(review);
  shortReview.decisions = shortReview.decisions.filter((d: { sourceId: string }) => d.sourceId !== "sim-084");
  shortReview.inputSha256 = hash(shortBody);
  expect(() => reviewedBatch(shortBody, JSON.stringify(shortReview), date)).toThrow("wrong-count");
  // A v3 review cannot drop its count to fall back to the legacy path.
  const p = packet(84, { edit: ({ review: r }) => { delete r.source; delete r.count; } });
  expect(() => compile(p)).toThrow("invalid-fields");
});

test("v3 receipts are bound to the reviewed rows and a different review cannot resume", () => {
  const a = packet(30);
  rehearse(a.body, a.signed, date, "init", file, hash(a.signed));
  expect(() => rehearse(a.body, a.signed, date, "apply", file, hash(a.signed), (phase, n) => {
    if (phase === "afterCommit" && n === 5) throw Error("stop");
  })).toThrow("stop");
  const b = packet(31);
  expect(() => rehearse(b.body, b.signed, date, "apply", file, hash(b.signed))).toThrow("batch-changed");
  expect(receipts()).toHaveLength(5);
});
