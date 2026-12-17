// Offline only. The CLI emits counts, never the candidate rows or parser errors.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isFactoryDate } from "../domain/time";

type Identity = { sourceId?: string; employeeId: string | null };
type Entry = Identity & { name: string; department: string };
type Worker = Entry & { workerId: string; legacyId: string | null; active: boolean };
type Decision = Identity & ({ action: "create" } | { action: "exclude" } | { action: "keep"; workerId: string });

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid directory import input");
}

// Exact shape at every level. Reject raw exports, extra columns and type coercion.
function fields(value: unknown, keys: string, optional: string[] = []): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value));
  const expected = keys.split(" ");
  const actual = Object.keys(value).filter(k => !optional.includes(k));
  check(actual.length === expected.length && expected.every(k => actual.includes(k)));
}

function text(value: unknown, allowEmpty = false) {
  check(typeof value === "string" && !/\p{Cc}/u.test(value));
  const trimmed = value.trim();
  check(allowEmpty || trimmed);
  return trimmed;
}

// Match V2 normalizeEmployeeId. Never parse IDs as numbers or strip punctuation.
function employeeKey(value: unknown) {
  if (value == null) return null;
  check(typeof value === "string");
  return text(value.trim(), true).toUpperCase() || null;
}
const identityFields = ["sourceId", "employeeId"];

function identity(row: Record<string, unknown>): Identity {
  const employeeId = employeeKey(row.employeeId);
  return row.sourceId === undefined ? { employeeId } : { sourceId: text(row.sourceId), employeeId };
}

// Keep source references local to the reviewed batch and its receipt. Never
// fall back to a name, a position in the file, or a generated employee ID.
function reviewKey(row: Identity) {
  if (row.sourceId) return "source:" + row.sourceId;
  check(row.employeeId);
  return "employee:" + row.employeeId;
}

// Conservative collision check only. Never use this key to assign an identity.
function loose(value: string) {
  const key = value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  check(key);
  return key;
}

function department(value: unknown) {
  if (value == null) return "";
  check(typeof value === "string");
  return text(value.trim(), true);
}

function entry(row: unknown): Entry {
  fields(row, "name", [...identityFields, "department"]);
  return { ...identity(row), name: text(row.name), department: department(row.department) };
}

function worker(row: unknown): Worker {
  fields(row, "workerId legacyId name active", [...identityFields, "department"]);
  check(row.sourceId === undefined || row.legacyId === null);
  check(typeof row.active === "boolean");
  return {
    workerId: text(row.workerId), legacyId: row.legacyId === null ? null : text(row.legacyId),
    ...identity(row),
    name: text(row.name), department: department(row.department), active: row.active,
  };
}

function decision(row: unknown): Decision {
  check(row && typeof row === "object");
  fields(row, "action" in row && row.action === "keep" ? "action workerId" : "action", identityFields);
  if (row.action === "keep") {
    return { action: "keep", ...identity(row), workerId: text(row.workerId) };
  }
  check(row.action === "create" || row.action === "exclude");
  return { action: row.action, ...identity(row) };
}

function duplicateGroups(keys: string[]) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) duplicates.add(key);
    seen.add(key);
  }
  return duplicates.size;
}

function indexWorkers(workers: Worker[], keyOf: (worker: Worker) => string | null) {
  const groups = new Map<string, Worker[]>();
  for (const w of workers) {
    const value = keyOf(w);
    if (!value) continue;
    const key = loose(value);
    const group = groups.get(key);
    if (group) group.push(w);
    else groups.set(key, [w]);
  }
  return {
    duplicates: [...groups.values()].filter(group => group.length > 1).length,
    find: (key: string) => groups.get(loose(key)) ?? [],
  };
}

export function planDirectory(input: string, review: string | undefined, asOf: string) {
  const source: unknown = JSON.parse(input);
  fields(source, "asOf directory workers");
  check(typeof source.asOf === "string" && isFactoryDate(source.asOf) && isFactoryDate(asOf));
  check(Array.isArray(source.directory) && source.directory.length && Array.isArray(source.workers));
  const directory = source.directory.map(entry);
  const workers = source.workers.map(worker);
  const inputSha256 = createHash("sha256").update(input).digest("hex");
  let decisions: Decision[] = [];
  let reviewSha256: string | undefined;
  if (review !== undefined) {
    const mapping: unknown = JSON.parse(review);
    fields(mapping, "inputSha256 reviewedBy asOf decisions");
    check(text(mapping.reviewedBy) && Array.isArray(mapping.decisions));
    if (mapping.inputSha256 === inputSha256 && mapping.asOf === asOf) {
      reviewSha256 = createHash("sha256").update(review).digest("hex");
    }
    decisions = mapping.decisions.map(decision);
  }

  const ids = new Set(directory.map(reviewKey));
  const byId = new Map(decisions.map(d => [reviewKey(d), d]));
  const sources = new Map(workers.flatMap(w => w.sourceId ? [[w.sourceId, w] as const] : []));
  const legacyNames = new Set(directory.filter(d => !d.sourceId).map(d => loose(d.name)));
  const workerIds = indexWorkers(workers, w => w.employeeId);
  const workerNames = indexWorkers(workers, w => w.name);
  const conflicts = {
    wrongRosterDate: Number(source.asOf !== asOf),
    missingOrStaleReview: Number(!reviewSha256),
    duplicateDirectoryIds: duplicateGroups(directory.flatMap(d => d.employeeId ? [loose(d.employeeId)] : [])),
    duplicateSourceIds: duplicateGroups(directory.flatMap(d => d.sourceId ? [d.sourceId] : [])),
    duplicateExistingSources: workers.filter(w => w.sourceId).length - sources.size,
    duplicateDirectoryNames: duplicateGroups(directory.map(d => loose(d.name)).filter(n => legacyNames.has(n))),
    duplicateWorkerIds: duplicateGroups(workers.map(w => w.workerId)),
    duplicateLegacyIds: duplicateGroups(workers.flatMap(w => w.legacyId ? [w.legacyId] : [])),
    duplicateExistingEmployeeIds: workerIds.duplicates,
    duplicateDecisions: duplicateGroups(decisions.map(reviewKey)),
    reusedTargets: duplicateGroups(decisions.flatMap(d => d.action === "keep" ? [d.workerId] : [])),
    unknownDecisions: decisions.filter(d => !ids.has(reviewKey(d))).length,
    unreviewed: 0, mismatchedIds: 0, createCollisions: 0, invalidKeeps: 0,
  };

  const additions: Entry[] = [];
  let kept = 0, excluded = 0, possibleMatches = 0;
  for (const row of directory) {
    // Only a stable source-to-worker receipt or the original employee ID
    // can identify a target. An unbound name collision can only veto.
    const names = workerNames.find(row.name);
    const supplied = row.employeeId ? workerIds.find(row.employeeId) : [];
    const target = row.sourceId ? sources.get(row.sourceId) : supplied[0];
    if (names.length || supplied.length || target) possibleMatches++;
    const d = byId.get(reviewKey(row));
    if (!d) { conflicts.unreviewed++; continue; }
    if (d.employeeId && d.employeeId !== row.employeeId) { conflicts.mismatchedIds++; continue; }
    if (d.action === "exclude") { excluded++; continue; }
    // A homonym is distinguishable only when both source records have
    // separate stable IDs and the other worker has a reviewed keep.
    const ambiguous = names.some(w => w !== target && !(row.sourceId && w.sourceId
      && byId.get(reviewKey(w))?.action === "keep"));
    if (d.action === "create") {
      if (target || supplied.length || ambiguous) conflicts.createCollisions++;
      else additions.push(row);
      continue;
    }
    if (!target || ambiguous || target.sourceId !== row.sourceId || target.workerId !== d.workerId || !target.active
      || (row.employeeId && target.employeeId !== row.employeeId) || target.name !== row.name
      || (row.department && target.department !== row.department)) {
      conflicts.invalidKeeps++;
    } else kept++;
  }

  const blocked = Object.values(conflicts).some(n => n > 0);
  const summary = {
    blocked, directory: directory.length, existing: workers.length, possibleMatches,
    directoryWithoutId: directory.filter(d => !d.employeeId).length,
    directoryWithoutDepartment: directory.filter(d => !d.department).length,
    existingWithoutId: workers.filter(w => !w.employeeId).length,
    existingDuplicateNameGroups: workerNames.duplicates,
    create: blocked ? 0 : additions.length, kept, excluded, conflicts,
  };
  // Do not expose a partial batch, even to a local caller.
  const version = directory.some(row => row.sourceId) ? 2 : 1;
  const candidate = blocked || !reviewSha256 ? null : { version, asOf, inputSha256, reviewSha256, additions };
  return { summary, candidate };
}

function main(args: string[]) {
  const { values, tokens } = parseArgs({ args, tokens: true, options: {
    input: { type: "string" }, review: { type: "string" }, "as-of": { type: "string" },
    "dry-run": { type: "boolean" }, "apply-local": { type: "boolean" }, output: { type: "string" },
  } });
  check(tokens.length === Object.keys(values).length);
  const apply = values["apply-local"];
  check(values.input && values["as-of"] && !(apply && values["dry-run"]));
  check(apply ? values.output : values.output === undefined);
  const { summary, candidate } = planDirectory(readFileSync(values.input, "utf8"),
    values.review === undefined ? undefined : readFileSync(values.review, "utf8"), values["as-of"]);
  if (!candidate) {
    console.log(JSON.stringify({ result: "blocked", ...summary }));
    return 1;
  }
  let result = "preview";
  if (apply && values.output) {
    const body = JSON.stringify(candidate, null, 2) + "\n";
    // Immutable local batch. Never overwrite a different or partial file.
    if (existsSync(values.output)) {
      const stat = lstatSync(values.output);
      check(stat.isFile() && !(stat.mode & 0o077) && readFileSync(values.output, "utf8") === body);
      result = "unchanged";
    } else {
      writeFileSync(values.output, body, { flag: "wx", mode: 0o600 });
      result = "created";
    }
  }
  console.log(JSON.stringify({ result, ...summary }));
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch {
    console.error("Blocked. Check flags, input and review schemas, and private output location. Existing files must match exactly.");
    process.exitCode = 2;
  }
}
