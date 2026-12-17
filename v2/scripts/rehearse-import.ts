// Local synthetic ShiftBoard rehearsal. There is deliberately no remote transport.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  aliasKey, cleanText, LEGACY_SHIFTBOARD_SIZE, PACKET_VERSION, SHIFTBOARD_MAX_ROWS, SHIFTBOARD_MAX_SOURCE_ROW,
  structuralProblem, validSheet, type ReviewedDirectory, type WorkbookSource,
  locatorProblem, validNamedRoster,
} from "../domain/shiftBoardImport";
import { canonicalJson } from "../domain/digest";
import { planDirectory } from "./import-directory";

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

function provenance(value: unknown): WorkbookSource {
  object(value, "workbookSha256 sheet namedRoster");
  requireThat(typeof value.workbookSha256 === "string" && /^[a-f0-9]{64}$/.test(value.workbookSha256)
    && validSheet(value.sheet), "invalid-provenance");
  const { namedRoster } = value;
  requireThat(namedRoster === undefined || validNamedRoster(namedRoster), "invalid-named-roster");
  return { workbookSha256: value.workbookSha256, sheet: value.sheet, ...(namedRoster ? { namedRoster } : {}) };
}

function sourceRow(value: unknown): number {
  requireThat(typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    && value <= SHIFTBOARD_MAX_SOURCE_ROW, "invalid-source-row");
  return value;
}

// A source ID written as a sheet reference must be the canonical reference for its own row.
// This catches "Sheet 1!02" style renumbering that the fold below treats as distinct.
function sheetReference(sourceId: string, row: number, source: WorkbookSource) {
  requireThat(!locatorProblem(sourceId, source.sheet, row), "source-reference-mismatch");
}

export function reviewedBatch(input: string, review: string, asOf: string) {
  return projectDirectory(input, review, asOf, true);
}

// Synthetic v3 packet for tests and local checks. Refuses the legacy 84-row format.
export function syntheticPacket(input: string, review: string, asOf: string): ReviewedDirectory {
  const batch = reviewedBatch(input, review, asOf);
  requireThat("version" in batch, "legacy-format");
  return batch;
}

type LegacyBatch = {
  rows: { sourceId: string; name: string; department: string; employeeId: string | null; active: boolean; sourceActive: boolean | null }[];
  inputHash: string; reviewHash: string; asOf: string; reviewer: string;
};
export type ProjectedBatch = LegacyBatch | ReviewedDirectory;

// Shared validation only. The SQLite rehearsal always requires synthetic fixtures. The private
// packet compiler passes synthetic=false and accepts only the v3 workbook-bound format.
// Legacy inputs (no `source`) exist only for the historical 84-row synthetic rehearsal.
export function projectDirectory(input: string, review: string, asOf: string, synthetic: true): ProjectedBatch;
export function projectDirectory(input: string, review: string, asOf: string, synthetic: false): ReviewedDirectory;
export function projectDirectory(input: string, review: string, asOf: string, synthetic: boolean): ProjectedBatch {
  const source = readJson(input);
  const owner = readJson(review);
  const v3 = !!source && typeof source === "object" && "source" in source;
  requireThat(v3 || synthetic, "legacy-format-synthetic-only");
  object(source, v3 ? "synthetic asOf source directory" : "synthetic asOf directory");
  object(owner, v3 ? "synthetic asOf inputSha256 reviewedBy ownerApproved source count decisions"
    : "synthetic asOf inputSha256 reviewedBy ownerApproved decisions");
  requireThat(source.synthetic === synthetic && owner.synthetic === synthetic && owner.ownerApproved === true
    && typeof owner.reviewedBy === "string" && owner.reviewedBy.trim(), "owner-review-required");
  requireThat(source.asOf === asOf && owner.asOf === asOf && owner.inputSha256 === hash(input), "stale-review");

  // The cohort size comes only from the owner review. Never pad, truncate, split or choose rows here.
  let workbook: WorkbookSource | undefined;
  let size = LEGACY_SHIFTBOARD_SIZE;
  if (v3) {
    workbook = provenance(source.source);
    const reviewed = provenance(owner.source);
    requireThat(canonicalJson(reviewed) === canonicalJson(workbook), "source-mismatch");
    requireThat(typeof owner.count === "number" && Number.isSafeInteger(owner.count)
      && owner.count >= 1 && owner.count <= SHIFTBOARD_MAX_ROWS, "invalid-count");
    size = owner.count;
  }
  requireThat(Array.isArray(source.directory) && source.directory.length === size
    && Array.isArray(owner.decisions) && owner.decisions.length === size, "wrong-count");

  // v3 decisions are keyed by the exact (sourceId, sourceRow) pair.
  const pair = (id: string, row: number | undefined) => row === undefined ? id : row + "\u0000" + id;
  const choices = new Map<string, string>();
  const decisions = owner.decisions.map((d: unknown) => {
    object(d, v3 ? "sourceId sourceRow action status" : "sourceId action status");
    const sourceId = sourceKey(d.sourceId, synthetic);
    const key = pair(sourceId, v3 ? sourceRow(d.sourceRow) : undefined);
    requireThat(!choices.has(key) && d.action === "create"
      && (d.status === "active" || d.status === "inactive"), "unresolved-decision");
    choices.set(key, d.status);
    return { sourceId, action: d.action };
  });
  const sourceStatus = new Map<string, boolean | null>();
  const rowOf = new Map<string, number>();
  const aliases = new Set<string>();
  let last = 0;
  const directory = source.directory.map((row: unknown) => {
    object(row, v3 ? "sourceId sourceRow name department employeeId status" : "sourceId name department employeeId status");
    const sourceId = sourceKey(row.sourceId, synthetic);
    if (v3) {
      if (workbook?.namedRoster) requireThat(row.employeeId == null, "omit-workbook-number");
      // Original sheet order, as reviewed. Never reorder silently.
      const at = sourceRow(row.sourceRow);
      requireThat(at > last, "source-row-order");
      last = at;
      sheetReference(sourceId, at, workbook!);
      const alias = aliasKey(sourceId);
      requireThat(alias && !aliases.has(alias), "source-id-alias");
      aliases.add(alias);
      rowOf.set(sourceId, at);
    }
    const key = pair(sourceId, rowOf.get(sourceId));
    requireThat(choices.has(key) && (row.status === undefined || row.status === choices.get(key)), "status-or-source-conflict");
    sourceStatus.set(sourceId, row.status === undefined ? null : row.status === "active");
    requireThat(typeof row.name === "string" && row.name.trim().length <= 200 && (!v3 || cleanText(row.name)), "invalid-name");
    return { sourceId, name: row.name, department: row.department, employeeId: row.employeeId };
  });

  // Validate the status-free projection with the existing identity planner.
  // The receipt below binds the ORIGINAL bytes, including all status choices.
  const projected = JSON.stringify({ asOf, directory, workers: [] });
  const mapping = JSON.stringify({ asOf, decisions, reviewedBy: owner.reviewedBy, inputSha256: hash(projected) });
  const { candidate } = planDirectory(projected, mapping, asOf);
  requireThat(candidate?.additions.length === size, "identity-conflict");
  const header = { inputHash: hash(input), reviewHash: hash(review), asOf, reviewer: owner.reviewedBy };
  if (!v3) {
    const rows = candidate.additions.map(({ sourceId, ...fields }) => {
      const key = pair(sourceId!, undefined);
      requireThat(sourceId && choices.has(key), "unresolved-source");
      return { sourceId, ...fields, active: choices.get(key) === "active", sourceActive: sourceStatus.get(sourceId)! };
    });
    return { rows, ...header };
  }
  const rows = candidate.additions.map(({ sourceId, ...fields }) => {
    const at = sourceId === undefined ? undefined : rowOf.get(sourceId);
    const key = pair(sourceId!, at);
    requireThat(sourceId && at !== undefined && choices.has(key), "unresolved-source");
    return { sourceId, sourceRow: at, ...fields, active: choices.get(key) === "active", sourceActive: sourceStatus.get(sourceId)! };
  });
  const batch: ReviewedDirectory = { version: PACKET_VERSION, ...header, source: workbook!, count: size, rows };
  const problem = structuralProblem(batch);
  requireThat(!problem, "packet-" + problem);
  return batch;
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
  requireThat(receipts.length === header.committed && receipts.length <= batch.rows.length
    && db.prepare("SELECT count(*) AS n FROM workers").get()?.n === receipts.length, "unresolved-records");
  for (const [i, r] of receipts.entries()) {
    const expected = batch.rows[i];
    requireThat(r.ordinal === i + 1 && r.sourceId === expected.sourceId && typeof r.workerId === "string"
      && r.fingerprint === fingerprint(batch, i, r.workerId) && r.name === expected.name
      && r.department === (expected.department ?? "") && r.employeeId === (expected.employeeId ?? null)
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
  // Legacy batches are exactly 84 rows. v3 batches take their size from the reviewed count.
  const size = batch.rows.length;
  const approvedActive = batch.rows.filter(w => w.active).length;
  return {
    state: closed ? "rolled-back" : confirmed === size ? "complete" : "pending",
    approvedActive, approvedInactive: size - approvedActive, confirmed, created, deactivated,
    active: closed ? 0 : batch.rows.slice(0, confirmed).filter(w => w.active).length,
    remaining: closed ? 0 : size - confirmed,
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
        if (i === batch.rows.length) return report(batch, i, false, created, 0);
        const row = batch.rows[i];
        const workerId = randomUUID();
        db.prepare("INSERT INTO workers(workerId,name,department,employeeId,active) VALUES(?,?,?,?,?)")
          .run(workerId, row.name, row.department ?? "", row.employeeId ?? null, Number(row.active));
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
