// Local synthetic ShiftBoard rehearsal. There is deliberately no remote transport.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { planDirectory } from "./import-directory";

const SIZE = 84;
const APPLICATION_ID = 0x47524b31; // dedicated local rehearsal store
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
class Blocked extends Error {}
function requireThat(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Blocked(reason);
}

function object(value: unknown, allowed: string): asserts value is Record<string, unknown> {
  requireThat(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(k => allowed.split(" ").includes(k)), "invalid-fields");
}

// JSON.parse alone silently keeps the last of two conflicting status fields.
function readJson(raw: string): unknown {
  const value: unknown = JSON.parse(raw);
  const db = new DatabaseSync(":memory:");
  try {
    const duplicate = db.prepare("SELECT 1 FROM json_tree(?) GROUP BY parent, key HAVING count(*) > 1 LIMIT 1").get(raw);
    requireThat(!duplicate, "duplicate-json-field");
  } finally { db.close(); }
  return value;
}

function sourceKey(value: unknown, synthetic: boolean): string {
  requireThat(typeof value === "string" && value.length > 0 && (!synthetic || (value.startsWith("sim-") && value.length > 4)) && value.trim() === value, "invalid-synthetic-source");
  return value;
}

export function reviewedBatch(input: string, review: string, asOf: string) {
  return projectDirectory(input, review, asOf, true);
}

// Shared validation only. The SQLite rehearsal above always requires synthetic fixtures.
export function projectDirectory(input: string, review: string, asOf: string, synthetic: boolean) {
  const source = readJson(input);
  const owner = readJson(review);
  object(source, "synthetic asOf directory");
  object(owner, "synthetic asOf inputSha256 reviewedBy ownerApproved decisions");
  requireThat(source.synthetic === synthetic && owner.synthetic === synthetic && owner.ownerApproved === true
    && typeof owner.reviewedBy === "string" && owner.reviewedBy.trim(), "owner-review-required");
  requireThat(source.asOf === asOf && owner.asOf === asOf && owner.inputSha256 === hash(input), "stale-review");
  requireThat(Array.isArray(source.directory) && source.directory.length === SIZE
    && Array.isArray(owner.decisions) && owner.decisions.length === SIZE, "wrong-count");

  const choices = new Map<string, string>();
  const decisions = owner.decisions.map((d: unknown) => {
    object(d, "sourceId action status");
    const sourceId = sourceKey(d.sourceId, synthetic);
    requireThat(!choices.has(sourceId) && d.action === "create"
      && (d.status === "active" || d.status === "inactive"), "unresolved-decision");
    choices.set(sourceId, d.status);
    return { sourceId, action: d.action };
  });
  const sourceStatus = new Map<string, boolean | null>();
  const directory = source.directory.map((row: unknown) => {
    object(row, "sourceId name department employeeId status");
    const sourceId = sourceKey(row.sourceId, synthetic);
    requireThat(choices.has(sourceId) && (row.status === undefined || row.status === choices.get(sourceId)), "status-or-source-conflict");
    sourceStatus.set(sourceId, row.status === undefined ? null : row.status === "active");
    requireThat(typeof row.name === "string" && row.name.trim().length <= 200, "invalid-name");
    return { sourceId, name: row.name, department: row.department, employeeId: row.employeeId };
  });

  // Validate the status-free projection with the existing identity planner.
  // The receipt below binds the ORIGINAL bytes, including all status choices.
  const projected = JSON.stringify({ asOf, directory, workers: [] });
  const mapping = JSON.stringify({ asOf, decisions, reviewedBy: owner.reviewedBy, inputSha256: hash(projected) });
  const { candidate } = planDirectory(projected, mapping, asOf);
  requireThat(candidate?.additions.length === SIZE, "identity-conflict");
  const rows = candidate.additions.map(({ sourceId, ...fields }) => {
    requireThat(sourceId && choices.has(sourceId), "unresolved-source");
    return { sourceId, ...fields, active: choices.get(sourceId) === "active", sourceActive: sourceStatus.get(sourceId)! };
  });
  return { rows, inputHash: hash(input), reviewHash: hash(review), asOf, reviewer: owner.reviewedBy };
}

type Batch = ReturnType<typeof reviewedBatch>;
type Mode = "preview" | "init" | "apply" | "rollback";
type Hook = (phase: "beforeCommit" | "afterCommit", ordinal: number) => void;

function initialize(db: DatabaseSync, batch: Batch) {
  db.exec(`
    PRAGMA application_id=${APPLICATION_ID};
    CREATE TABLE batch (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1), inputHash TEXT NOT NULL, reviewHash TEXT NOT NULL,
      asOf TEXT NOT NULL, reviewer TEXT NOT NULL, startedAt TEXT NOT NULL,
      committed INTEGER NOT NULL DEFAULT 0, rolledBackAt TEXT
    ) STRICT;
    CREATE TABLE workers (
      workerId TEXT PRIMARY KEY, name TEXT NOT NULL, department TEXT NOT NULL, employeeId TEXT UNIQUE,
      active INTEGER NOT NULL CHECK(active IN (0,1))
    ) STRICT;
    CREATE TABLE receipts (
      ordinal INTEGER PRIMARY KEY, sourceId TEXT UNIQUE NOT NULL,
      workerId TEXT UNIQUE NOT NULL REFERENCES workers(workerId), fingerprint TEXT NOT NULL,
      approvedActive INTEGER NOT NULL, committedAt TEXT NOT NULL
    ) STRICT;
  `);
  db.prepare("INSERT INTO batch(singleton,inputHash,reviewHash,asOf,reviewer,startedAt) VALUES(1,?,?,?,?,?)")
    .run(batch.inputHash, batch.reviewHash, batch.asOf, batch.reviewer, new Date().toISOString());
}

const fingerprint = (batch: Batch, i: number, workerId: string) =>
  // Keep the existing local SQLite receipt format. The original file hashes already bind source status.
  hash(JSON.stringify([batch.reviewHash, i, workerId, { ...batch.rows[i], sourceActive: undefined }]));

// The only permissible baseline is an empty store or an exact committed prefix
// of this reviewed batch. Even a perfect name/ID match is insufficient.
function inspect(db: DatabaseSync, batch: Batch) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table','trigger','view') ORDER BY name").all();
  requireThat(db.prepare("PRAGMA application_id").get()?.application_id === APPLICATION_ID
    && tables.map(row => row.name).join(",") === "batch,receipts,workers", "unexpected-store");
  const header = db.prepare("SELECT * FROM batch WHERE singleton=1").get();
  requireThat(header && header.reviewHash === batch.reviewHash && header.inputHash === batch.inputHash
    && header.reviewer === batch.reviewer && header.asOf === batch.asOf, "batch-changed");
  const closed = header.rolledBackAt !== null;
  const receipts = db.prepare(`SELECT r.*,w.name,w.department,w.employeeId,w.active FROM receipts r
    LEFT JOIN workers w ON w.workerId=r.workerId ORDER BY r.ordinal`).all();
  requireThat(receipts.length === header.committed && receipts.length <= SIZE
    && db.prepare("SELECT count(*) AS n FROM workers").get()?.n === receipts.length, "unresolved-records");
  for (const [i, r] of receipts.entries()) {
    const expected = batch.rows[i];
    requireThat(r.ordinal === i + 1 && r.sourceId === expected.sourceId && typeof r.workerId === "string"
      && r.fingerprint === fingerprint(batch, i, r.workerId) && r.name === expected.name
      && r.department === expected.department && r.employeeId === expected.employeeId
      && r.approvedActive === Number(expected.active) && r.active === Number(expected.active && !closed), "divergent-receipt-or-worker");
  }
  return { confirmed: receipts.length, closed };
}

function transaction<T>(db: DatabaseSync, write: boolean, run: () => T) {
  db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function report(batch: Batch, confirmed: number, closed: boolean, created: number, deactivated: number) {
  const approvedActive = batch.rows.filter(w => w.active).length;
  return {
    state: closed ? "rolled-back" : confirmed === SIZE ? "complete" : "pending",
    approvedActive, approvedInactive: SIZE - approvedActive, confirmed, created, deactivated,
    active: closed ? 0 : batch.rows.slice(0, confirmed).filter(w => w.active).length,
    remaining: closed ? 0 : SIZE - confirmed,
  };
}

// Only tests use the hook. A real backend must make the worker and receipt
// atomic at the target. A local log after workers.create cannot ensure this.
export function rehearse(input: string, review: string, asOf: string, mode: Mode, state?: string, approval?: string, hook?: Hook) {
  const batch = reviewedBatch(input, review, asOf);
  const write = mode !== "preview";
  if (write) requireThat(approval === batch.reviewHash, "confirm-exact-review");
  if (state === undefined && !write) return report(batch, 0, false, 0, 0);
  requireThat(state && state.endsWith(".rehearsal.sqlite"), "invalid-state-path");
  const file = resolve(state);
  const parent = lstatSync(dirname(file));
  requireThat(parent.isDirectory() && !(parent.mode & 0o077), "private-directory-required");
  if (mode === "init") closeSync(openSync(file, "wx", 0o600));
  const stat = lstatSync(file);
  requireThat(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077), "private-file-required");
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000");
    if (write) db.exec("PRAGMA synchronous=FULL");
    if (mode === "init") transaction(db, true, () => initialize(db, batch));
    if (mode === "rollback") {
      return transaction(db, true, () => {
        const { confirmed, closed } = inspect(db, batch);
        if (closed) return report(batch, confirmed, true, 0, 0);
        const changed = db.prepare(`UPDATE workers SET active=0 WHERE active=1 AND workerId IN
          (SELECT workerId FROM receipts WHERE approvedActive=1)`).run();
        db.prepare("UPDATE batch SET rolledBackAt=? WHERE singleton=1").run(new Date().toISOString());
        inspect(db, batch);
        return report(batch, confirmed, true, 0, Number(changed.changes));
      });
    }
    let created = 0;
    while (true) {
      const result = transaction(db, mode === "apply", () => {
        const { confirmed: i, closed } = inspect(db, batch);
        if (mode !== "apply") return report(batch, i, closed, 0, 0);
        requireThat(!closed, "batch-retired");
        if (i === SIZE) return report(batch, i, false, created, 0);
        const row = batch.rows[i];
        const workerId = randomUUID();
        db.prepare("INSERT INTO workers(workerId,name,department,employeeId,active) VALUES(?,?,?,?,?)")
          .run(workerId, row.name, row.department, row.employeeId, Number(row.active));
        hook?.("beforeCommit", i + 1);
        db.prepare("INSERT INTO receipts(ordinal,sourceId,workerId,fingerprint,approvedActive,committedAt) VALUES(?,?,?,?,?,?)")
          .run(i + 1, row.sourceId, workerId, fingerprint(batch, i, workerId), Number(row.active), new Date().toISOString());
        db.exec("UPDATE batch SET committed=committed+1 WHERE singleton=1");
        return i + 1;
      });
      if (typeof result !== "number") return result;
      created++;
      hook?.("afterCommit", result);
    }
  } finally { db.close(); }
}

function main() {
  const { values: v, tokens } = parseArgs({ tokens: true, options: {
    input: { type: "string" }, review: { type: "string" }, "as-of": { type: "string" }, state: { type: "string" },
    "dry-run": { type: "boolean" }, "init-local": { type: "string" }, "apply-local": { type: "string" },
    "rollback-local": { type: "string" },
  } });
  const flags = [v["dry-run"], v["init-local"], v["apply-local"], v["rollback-local"]];
  requireThat(tokens.length === Object.keys(v).length && flags.filter(f => f !== undefined).length <= 1
    && v.input && v.review && v["as-of"], "invalid-flags");
  const mode = v["init-local"] !== undefined ? "init" : v["apply-local"] !== undefined ? "apply"
    : v["rollback-local"] !== undefined ? "rollback" : "preview";
  const approval = v["init-local"] ?? v["apply-local"] ?? v["rollback-local"];
  console.log(JSON.stringify(rehearse(readFileSync(v.input, "utf8"), readFileSync(v.review, "utf8"), v["as-of"], mode, v.state, approval)));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try { main(); }
  catch (err) {
    console.error(JSON.stringify({ blocked: true, reason: err instanceof Blocked ? err.message : "invalid-input-or-state" }));
    process.exitCode = 1;
  }
}
