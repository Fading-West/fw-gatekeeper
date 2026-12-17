// v1 -> v2 import and re-import (CONTRACT 10, docs/CUTOVER.md). Owner: builder A.
// Usage: npm run import:v1 -- --export DIR --actor-email E [--dry-run] [--check-rollback] [--report FILE] [--url URL --confirm-target HOST]
// DIR is an unzipped `npx convex export` (<table>/documents.jsonl). Without --url the target is the local backend
// (`npx convex run`). With --url the admin key comes from env CONVEX_DEPLOY_KEY (never argv), and any host other
// than localhost also needs --confirm-target <that host>. Rerunning updates what changed in v1 (v1 is authoritative)
// and never deletes v2-only rows. --dry-run runs the same backend checks and writes, rolled back per batch.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ConvexHttpClient } from "convex/browser";
import { comparePunches, isSupportedSchedule, pairPunches, resolveSchedule } from "../domain/engine";
import { addDays, factoryDateOf, wallTimeOf } from "../domain/time";
import type { EffectivePunch, Id, PunchRef, ScheduleDef } from "../domain/types";
import { IMPORT_MAX_BYTES as MAX_BYTES, IMPORT_MAX_ROWS as MAX_ROWS, IMPORT_PROTOCOL, type ImportRoster, parseV1Days, parseV1Timestamp, V1_KIOSK_DIRECTION } from "../domain/v1";

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Call = (fn: string, args: Record<string, unknown>) => Promise<any>;
type Row = Record<string, any>;

/**
 * Rows per batch, the same for a dry run and a real run so their results agree. Bounded by the work a row causes,
 * not its size: each row recomputes D-1..D+1 for its worker, and a dry run also replays its worker, kiosk and punch
 * first (a department change recomputes that worker's today, and schedules its later dates in pages). Measured worst
 * case is about 50 index ranges per row (a dry-run punch after a department change), so 25 rows use about 1,300 of
 * Convex's 4,096 per transaction. Connected employee ID transfers must fit in one batch.
 */
const TABLES = ["workers", "schedules", "kiosks", "attendance", "corrections"] as const;
type Table = (typeof TABLES)[number];
const SUNDAY = "2026-01-04";
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function readTable(dir: string, table: string): Row[] {
  const file = join(dir, table, "documents.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

const pick = (row: Row, keys: string[]) => Object.fromEntries(keys.filter((k) => row[k] !== undefined).map((k) => [k, row[k]]));

/** v1 attendance.kioskId may be the kiosk _id, its name, or its configured kioskId (v1 kioskLookup.ts). */
function kioskResolver(kiosks: Row[]) {
  const aliases = new Map<string, string[]>();
  for (const k of kiosks) {
    for (const alias of [k._id, k.name, k.kioskId].filter(Boolean).map((x: string) => x.trim().toLowerCase())) {
      aliases.set(alias, [...new Set([...(aliases.get(alias) ?? []), k._id])]);
    }
  }
  return (ref: unknown): { id: string | null; problem: "unknown" | "ambiguous" | null } => {
    const ids = typeof ref === "string" ? aliases.get(ref.trim().toLowerCase()) : undefined;
    if (ids?.length === 1) return { id: ids[0], problem: null };
    return { id: null, problem: ids?.length ? "ambiguous" : "unknown" };
  };
}

/** Reads the export and shapes rows for the importV1 mutations (no photos, templates or unused fields). */
export function prepare(dir: string): Record<Table, Row[]> {
  const kiosks = readTable(dir, "kiosks");
  const kioskOf = kioskResolver(kiosks);
  const reversals = new Map(readTable(dir, "attendanceCorrectionReversals").map((r) => [r.correctionId, r]));
  return {
    workers: readTable(dir, "workers").map((w) => pick(w, ["_id", "_creationTime", "name", "employeeId", "department", "active", "updatedAt", "biometricsPurgedAt"])),
    schedules: readTable(dir, "schedules").map((s) => pick(s, ["_id", "name", "days", "startTime", "endTime", "department", "active"])),
    kiosks: kiosks.map((k) => pick(k, ["_id", "name", "type", "location", "active"])),
    attendance: readTable(dir, "attendance").map((a) => ({
      ...pick(a, ["_id", "_creationTime", "workerId", "eventType", "timestamp", "confidence", "livenessConfirmed", "note"]),
      kioskId: kioskOf(a.kioskId).id,
    })),
    corrections: readTable(dir, "attendanceCorrections").map((c) => ({
      ...pick(c, ["_id", "_creationTime", "date", "workerId", "action", "correctedTimestamp", "originalAttendanceId", "reason", "actorUserId", "createdAt"]),
      ...(reversals.has(c._id) ? { reversal: pick(reversals.get(c._id)!, ["_creationTime", "reason", "actorUserId", "createdAt"]) } : {}),
    })),
  };
}

type Context = { workers: Map<string, Row>; kiosks: Map<string, Row>; attendance: Map<string, Row> };
type Dep = [keyof Context, Row];

/** Dry run: rows a batch depends on, since earlier tables' rows are rolled back instead of stored. */
function dependencies(table: Table, data: Record<Table, Row[]>): (row: Row) => Dep[] {
  const index = (rows: Row[]) => new Map(rows.map((r) => [r._id, r]));
  const workers = index(data.workers);
  const kiosks = index(data.kiosks);
  const attendance = index(data.attendance);
  const punchDeps = (a: Row | undefined): Dep[] => a
    ? [["attendance", a], ...(workers.has(a.workerId) ? [["workers", workers.get(a.workerId)!] as Dep] : []), ...(kiosks.has(a.kioskId) ? [["kiosks", kiosks.get(a.kioskId)!] as Dep] : [])]
    : [];
  if (table === "attendance") return (a) => punchDeps(a).slice(1);
  if (table === "corrections") {
    return (c) => [...(workers.has(c.workerId) ? [["workers", workers.get(c.workerId)!] as Dep] : []), ...punchDeps(attendance.get(c.originalAttendanceId))];
  }
  return () => [];
}

const size = (x: unknown) => Buffer.byteLength(JSON.stringify(x));

/**
 * Batches of <= MAX_ROWS rows and <= MAX_BYTES (rows plus dry-run context). Employee ID collisions are planned
 * across the whole export (planEmployeeIds), so worker batches do not need to see each other.
 */
function* batches(table: Table, data: Record<Table, Row[]>, dryRun: boolean): Generator<{ rows: Row[]; context?: Record<string, Row[]> }> {
  const depsOf = dryRun ? dependencies(table, data) : () => [];
  let rows: Row[] = [];
  let context: Context = { workers: new Map(), kiosks: new Map(), attendance: new Map() };
  let bytes = 0;
  const out = () => Object.values(context).some((m) => m.size)
    ? { rows, context: Object.fromEntries(Object.entries(context).map(([k, m]) => [k, [...m.values()]])) }
    : { rows };
  for (const row of data[table]) {
    const deps = depsOf(row);
    const cost = () => size(row) + deps.filter(([k, d]) => !context[k].has(d._id)).reduce((n, [, d]) => n + size(d), 0);
    if (rows.length && (rows.length >= MAX_ROWS || bytes + cost() > MAX_BYTES)) {
      yield out();
      rows = [];
      context = { workers: new Map(), kiosks: new Map(), attendance: new Map() };
      bytes = 0;
    }
    bytes += cost();
    rows.push(row);
    for (const [k, d] of deps) context[k].set(d._id, d);
  }
  if (rows.length) yield out();
}

// ------------------------------------------------------------------ preflight (pure, from the export)

const employeeKey = (id: unknown) => (typeof id === "string" ? id.trim().toUpperCase() : "") || null; // = convex/lib normalizeEmployeeId

export interface EmployeeIdPlan {
  /** v1 worker id -> the employee ID to import. */
  final: Map<string, string | null>;
  /** v1 worker id -> the ID it gives up to another imported worker; released before any ID is assigned. */
  release: Record<string, string>;
  /** Workers imported without their v1 ID (kept their v2 ID, or none): imported rows, so warnings, not skipped. */
  warnings: Array<{ table: string; id: string; reason: string }>;
}

/**
 * Employee ID ownership across the whole export, so transfers and swaps do not depend on row order. Each v1 worker
 * gets its v1 ID unless that is a genuine collision: the ID is held by a worker not in the export (v2-only, or no
 * longer in v1), or another v1 worker claims it too. Then it keeps its current v2 ID (none if new) and is reported,
 * and whoever wanted that kept ID falls back in turn. `holders` is every v2 worker with an employee ID.
 */
export function planEmployeeIds(workers: Row[], holders: Array<{ legacyId: string | null; employeeId: string }>): EmployeeIdPlan {
  const inExport = new Set(workers.map((w) => w._id as string));
  if (inExport.size !== workers.length || workers.some(w => typeof w._id !== "string" || !w._id.trim())) {
    throw new Error("Missing or duplicate V1 worker identity. Check the export before importing.");
  }
  // Validate the whole export before releasing any employee ID.
  if (workers.some(w => (w.employeeId != null && typeof w.employeeId !== "string")
      || (w.department != null && typeof w.department !== "string"))) {
    throw new Error("Worker department and employee ID must be text or null.");
  }
  const old = new Map<string, string>();
  const outside = new Map<string, string>(); // ID -> who holds it outside the export
  for (const h of holders) {
    if (h.legacyId && inExport.has(h.legacyId)) old.set(h.legacyId, h.employeeId);
    else outside.set(h.employeeId, h.legacyId ? `worker ${h.legacyId}, which is not in this export` : "a v2-only worker");
  }
  const final = new Map(workers.map((w) => [w._id as string, employeeKey(w.employeeId) ?? old.get(w._id) ?? null]));
  const reasons = new Map<string, string>();
  // ID -> the v1 workers whose planned ID it currently is.
  const claims = () => {
    const by = new Map<string, string[]>();
    for (const [w, id] of final) if (id) by.set(id, [...(by.get(id) ?? []), w]);
    return by;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, ws] of claims()) {
      const keeper = ws.find((w) => old.get(w) === id);
      const owner = outside.get(id) ?? (keeper ? `worker ${keeper}` : null);
      if (!owner && ws.length === 1) continue;
      for (const w of ws.filter((x) => old.get(x) !== id)) {
        final.set(w, old.get(w) ?? null);
        reasons.set(w, `employee ID ${id} already used by ${owner ?? ws.filter((x) => x !== w).map((x) => `worker ${x}`).join(", ")}${owner ? "" : " in v1"}`);
        changed = true;
      }
    }
  }
  const taken = claims();
  const release = Object.fromEntries([...old].filter(([w, id]) => final.get(w) !== id && taken.has(id)));
  const warnings = [...reasons].sort(([a], [b]) => a.localeCompare(b)).map(([id, reason]) => ({
    table: "workers", id, reason: `${reason}; ${old.has(id) ? `kept ${old.get(id)}` : "imported without an employee ID"}`,
  }));
  return { final, release, warnings };
}

/** Pack connected transfers together. Refuse oversized chains before writing any table. */
function workerBatches(workers: Row[], plan: EmployeeIdPlan) {
  const byId = new Map(workers.map(w => [w._id, w]));
  const claimant = new Map(workers.filter(w => w.employeeId).map(w => [w.employeeId, w._id]));
  const neighbors = new Map<string, string[]>();
  for (const [owner, id] of Object.entries(plan.release)) {
    const next = claimant.get(id);
    if (!next) throw new Error("Unresolved employee ID transfer.");
    neighbors.set(owner, [...(neighbors.get(owner) ?? []), next]);
    neighbors.set(next, [...(neighbors.get(next) ?? []), owner]);
  }
  const batches: { rows: Row[]; release: Record<string, string>; context?: never }[] = [];
  let batch = { rows: [] as Row[], release: {} as Record<string, string> };
  for (const worker of workers) {
    if (!byId.has(worker._id)) continue;
    const group: Row[] = [];
    const pending = [worker._id];
    while (pending.length) {
      const id = pending.pop()!;
      const row = byId.get(id);
      if (!row) continue;
      byId.delete(id);
      group.push(row);
      pending.push(...neighbors.get(id) ?? []);
    }
    const release = Object.fromEntries(group.filter(w => Object.prototype.hasOwnProperty.call(plan.release, w._id)).map(w => [w._id, plan.release[w._id]]));
    if (group.length > MAX_ROWS || size({ rows: group, release }) > MAX_BYTES) {
      throw new Error("Employee ID transfer exceeds one atomic batch. Reconcile before importing.");
    }
    if (batch.rows.length + group.length > MAX_ROWS || size(batch) + size({ rows: group, release }) > MAX_BYTES) {
      batches.push(batch);
      batch = { rows: [], release: {} };
    }
    batch.rows.push(...group);
    Object.assign(batch.release, release);
  }
  if (batch.rows.length) batches.push(batch);
  return batches;
}

export interface Preflight {
  retainedMetadata: { id: string; fields: string[] }[];
  unsupportedSchedules: Array<{ id: string; name: string; days: string; start: string; end: string; department: string | null; active: boolean; activeWorkers: Array<{ id: string; name: string }> }>;
  overnightPairs: Array<{ workerId: string; name: string; inId: string; outId: string; inAt: string; outAt: string; inDate: string; outDate: string; hours: number }>;
  /**
   * Punches of one worker at the same instant. v2 orders them by its own generated ids, not v1's, so their pairing
   * (and any overnight pair that spans them or depends on their order, which overnightPairs leaves out) is
   * ambiguous: check these by hand.
   */
  timestampTies: Array<{ workerId: string; name: string; at: string; date: string; punches: Array<{ id: string; type: "in" | "out" }> }>;
  duplicateEmployeeIds: Array<{ employeeId: string; workers: Array<{ id: string; name: string; active: boolean }> }>;
  unknownKioskRefs: Array<{ ref: string; problem: "unknown" | "ambiguous"; rows: number; examples: string[] }>;
  unknownKioskTypes: Array<{ id: string; name: string; type: unknown }>;
  unknownEventTypes: Array<{ eventType: string; rows: number; examples: string[] }>;
}

/** Export-wide checks that no single batch can see. `tz` is the target's factory time zone. */
export function preflight(dir: string, tz: string, roster: ImportRoster["workers"] = [], source = readTable(dir, "workers")): Preflight {
  const prior = new Map(roster.map(w => [w.legacyId, w]));
  const retainedMetadata: Preflight["retainedMetadata"] = [];
  const workers = source.map((w): Row => {
    const old = prior.get(w._id);
    const fields = [];
    if (!employeeKey(w.employeeId) && old?.employeeId) fields.push("employeeId");
    if (!w.department?.trim() && old?.department) fields.push("department");
    if (fields.length) retainedMetadata.push({ id: w._id, fields });
    return { ...w, department: w.department?.trim() || old?.department || "" };
  });
  const kiosks = readTable(dir, "kiosks");
  const attendance = readTable(dir, "attendance");
  const corrections = readTable(dir, "attendanceCorrections");
  const reversed = new Set(readTable(dir, "attendanceCorrectionReversals").map((r) => r.correctionId));
  const nameOf = new Map(workers.map((w) => [w._id, String(w.name ?? "")]));

  const byEmployeeId = new Map<string, Row[]>();
  for (const w of workers) {
    const key = employeeKey(w.employeeId);
    if (key) byEmployeeId.set(key, [...(byEmployeeId.get(key) ?? []), w]);
  }
  const duplicateEmployeeIds = [...byEmployeeId].filter(([, ws]) => ws.length > 1)
    .map(([employeeId, ws]) => ({ employeeId, workers: ws.map((w) => ({ id: w._id, name: String(w.name ?? ""), active: w.active === true })) }));

  const defs: ScheduleDef[] = readTable(dir, "schedules").map((s) => ({
    _id: s._id, name: String(s.name ?? ""), days: parseV1Days(s.days), start: String(s.startTime ?? ""), end: String(s.endTime ?? ""),
    department: String(s.department ?? "").trim() || null, active: s.active === true,
  } as unknown as ScheduleDef));
  const activeWorkers = workers.filter((w) => w.active === true);
  const unsupportedSchedules = defs.filter((s) => !isSupportedSchedule(s)).map((s) => ({
    id: s._id as string, name: s.name, days: s.days.map((d) => WEEKDAYS[d]).join(","), start: s.start, end: s.end, department: s.department, active: s.active,
    activeWorkers: s.active
      ? activeWorkers.filter((w) => s.days.some((d) => resolveSchedule(String(w.department ?? ""), defs, addDays(SUNDAY, d)).candidates.some((c) => c._id === s._id)))
        .map((w) => ({ id: w._id, name: String(w.name ?? "") }))
      : [],
  }));

  const kioskOf = kioskResolver(kiosks);
  const refs = new Map<string, Preflight["unknownKioskRefs"][number]>();
  const events = new Map<string, Preflight["unknownEventTypes"][number]>();
  for (const a of attendance) {
    const k = kioskOf(a.kioskId);
    if (k.problem) {
      const ref = String(a.kioskId ?? "(none)");
      const e = refs.get(ref) ?? { ref, problem: k.problem, rows: 0, examples: [] };
      e.rows++;
      if (e.examples.length < 5) e.examples.push(a._id);
      refs.set(ref, e);
    }
    if (a.eventType !== "clock_in" && a.eventType !== "clock_out") {
      const type = String(a.eventType);
      const e = events.get(type) ?? { eventType: type, rows: 0, examples: [] };
      e.rows++;
      if (e.examples.length < 5) e.examples.push(a._id);
      events.set(type, e);
    }
  }

  // v1's effective events (raw minus active voids, plus active added events), paired per worker by the engine's
  // own pairing (domain/engine.ts pairPunches: first clock-in of a group, 16-hour maximum).
  const voided = new Set(corrections.filter((c) => c.action === "void_event" && !reversed.has(c._id)).map((c) => c.originalAttendanceId));
  const effective = new Map<string, EffectivePunch[]>();
  const add = (ref: string, workerId: string, type: "in" | "out", ms: number, source: EffectivePunch["source"]) => effective.set(workerId, [
    ...(effective.get(workerId) ?? []),
    { ref: ref as PunchRef, workerId: workerId as Id<"workers">, type, occurredAt: ms, factoryDate: factoryDateOf(ms, tz), source, kioskId: null, clockTrust: "ok" },
  ]);
  for (const a of attendance) {
    const t = parseV1Timestamp(a.timestamp, tz);
    const type = a.eventType === "clock_in" ? "in" : a.eventType === "clock_out" ? "out" : null;
    if (t.ok && type && !voided.has(a._id)) add(`p:${a._id}`, a.workerId, type, t.ms, "import");
  }
  for (const c of corrections) {
    const type = c.action === "add_clock_in" ? "in" : c.action === "add_clock_out" ? "out" : null;
    const t = parseV1Timestamp(c.correctedTimestamp, tz);
    if (type && t.ok && !reversed.has(c._id)) add(`c:${c._id}`, c.workerId, type, t.ms, "correction");
  }
  const overnightPairs: Preflight["overnightPairs"] = [];
  const timestampTies: Preflight["timestampTies"] = [];
  // v2 orders punches at one instant by its own ids. A pair is reported only if it comes out the same with every
  // tied group ordered ins-first and outs-first, and no tie falls inside it. That is exact: with no tie inside, the
  // pair depends only on the punch just before its clock-in (an in on the same date joins it, R-PAIR-03), and the
  // two orders are the extremes for that punch. Pairs dropped here involve a tie listed in timestampTies.
  const tieOrder = (first: "in" | "out") => (a: EffectivePunch, b: EffectivePunch) =>
    a.occurredAt - b.occurredAt || (a.type === b.type ? 0 : a.type === first ? -1 : 1) || comparePunches(a, b);
  const pairKey = (x: { start: EffectivePunch; end: EffectivePunch }) => `${x.start.ref}|${x.end.ref}`;
  for (const workerId of [...effective.keys()].sort()) {
    const punches = effective.get(workerId)!.sort(comparePunches);
    const outsFirst = new Set(pairPunches([...punches].sort(tieOrder("out"))).intervals.map(pairKey));
    const tied = [...new Set(punches.filter((p, i) => i > 0 && p.occurredAt === punches[i - 1].occurredAt).map((p) => p.occurredAt))];
    for (const at of tied) {
      const group = punches.filter((p) => p.occurredAt === at);
      timestampTies.push({
        workerId, name: nameOf.get(workerId) ?? "", at: `${group[0].factoryDate} ${wallTimeOf(at, tz)}`, date: group[0].factoryDate,
        punches: group.map((p) => ({ id: p.ref.slice(2), type: p.type })),
      });
    }
    for (const pair of pairPunches([...punches].sort(tieOrder("in"))).intervals) {
      const { start, end } = pair;
      if (start.factoryDate === end.factoryDate) continue;
      if (!outsFirst.has(pairKey(pair)) || tied.some((at) => at >= start.occurredAt && at <= end.occurredAt)) continue; // ambiguous: in timestampTies
      overnightPairs.push({
        workerId, name: nameOf.get(workerId) ?? "", inId: start.ref.slice(2), outId: end.ref.slice(2),
        inAt: `${start.factoryDate} ${wallTimeOf(start.occurredAt, tz)}`, outAt: `${end.factoryDate} ${wallTimeOf(end.occurredAt, tz)}`,
        inDate: start.factoryDate, outDate: end.factoryDate, hours: Math.round(((end.occurredAt - start.occurredAt) / 3_600_000) * 100) / 100,
      });
    }
  }

  return {
    retainedMetadata, unsupportedSchedules, overnightPairs, timestampTies, duplicateEmployeeIds,
    unknownKioskRefs: [...refs.values()],
    unknownKioskTypes: kiosks.filter((k) => !V1_KIOSK_DIRECTION[String(k.type)]).map((k) => ({ id: k._id, name: String(k.name ?? ""), type: k.type ?? null })),
    unknownEventTypes: [...events.values()],
  };
}

// ------------------------------------------------------------------ import

/** rows = created + updated + unchanged + skipped. Warnings are rows already counted in created, updated or unchanged. */
type Counts = { rows: number; created: number; updated: number; unchanged: number; skipped: number; warnings: number };
type Change = { table: string; id: string; action: "created" | "updated"; fields?: Record<string, { from: unknown; to: unknown }> };

export interface ImportReport {
  target: string;
  dryRun: boolean;
  timezone: string;
  /** false: the time zone can still change, and must be set in Settings before the first real import (R-TZ-02). */
  timezoneLocked: boolean;
  counts: Record<Table, Counts>;
  /** Rows not imported. */
  skipped: Array<{ table: string; id: string; reason: string }>;
  /** Rows imported or kept, but with something to check (e.g. imported without their employee ID). */
  warnings: Array<{ table: string; id: string; reason: string }>;
  changes: Change[];
  /** Worker-days recomputed, each in the same transaction as the evidence it depends on (dry run: that would be). */
  recomputed: number;
  preflight: Preflight;
  rollbackBlockers: { workerId: string; reasons: string[] }[];
  /** Rows created in v2 (no v1 id). The importer never changes or deletes them. */
  v2Only: Record<Table, Array<Record<string, unknown>>>;
}

// V1 refuses active namesakes and can reactivate an inactive employee ID owner.
// Only a verified legacy binding permits replay. Metadata can veto, never establish, a match.
function rollbackBlockers(source: Row[], rows: ImportReport["v2Only"], roster: ImportRoster, dryRun: boolean) {
  const nameKey = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
  const legacy = new Map(source.map(w => [w._id, w.active]));
  const names = new Set(source.filter(w => w.active).map(w => nameKey(w.name)));
  const ids = new Set(source.map(w => employeeKey(w.employeeId)));
  const holds = new Map<string, string[]>();
  for (const w of roster.workers) {
    if (w.legacyId === null) continue;
    if (!legacy.has(w.legacyId)) holds.set(w.workerId, ["bound worker missing from V1 export"]);
    else if (dryRun && legacy.get(w.legacyId) !== w.active) holds.set(w.workerId, ["V1 and V2 active status differ"]);
  }
  const counts = new Map<string, number>();
  for (const w of rows.workers) {
    const name = nameKey(String(w.name));
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  for (const w of rows.workers) {
    const name = nameKey(String(w.name));
    const reasons = ["no verified V1 binding"];
    if (names.has(name) || counts.get(name)! > 1) reasons.push("namesake");
    if (w.employeeId && ids.has(employeeKey(w.employeeId))) reasons.push("V1 employee ID already held");
    if (!w.active) reasons.push("must remain inactive");
    holds.set(String(w.id), reasons);
  }
  for (const r of [...rows.attendance, ...rows.corrections]) {
    const id = String(r.workerId);
    if (!holds.has(id) && !legacy.has(r.workerLegacyId)) holds.set(id, ["missing V1 worker for evidence"]);
  }
  return [...holds].map(([workerId, reasons]) => ({ workerId, reasons }));
}

export async function runImport(opts: { dir: string; actorEmail: string; dryRun?: boolean; call: Call; target?: string }): Promise<ImportReport> {
  const dryRun = Boolean(opts.dryRun);
  const data = prepare(opts.dir);
  if (data.workers.some(w => typeof w.name !== "string" || !w.name.trim())) throw new Error("Missing worker name in V1 export.");
  if (data.workers.some(w => typeof w.active !== "boolean")) throw new Error("Missing worker status in V1 export.");
  if (data.workers.some(w => !Number.isFinite(w._creationTime))) throw new Error("Missing worker creation time in V1 export.");
  const { timezone, timezoneLocked, protocol } = await opts.call("importV1:status", {});
  if (protocol !== IMPORT_PROTOCOL) throw new Error("Incompatible import protocol. Use a matching importer and backend.");
  const roster: ImportRoster = await opts.call("importV1:employeeIds", { protocol });
  let expectedSequence = roster.sequence;
  const links = roster.workers.flatMap(w => w.legacyId === null ? [] : [w.legacyId]);
  const held = roster.workers.flatMap(w => w.employeeId === null ? [] : [w.employeeId]);
  if (roster.workers.some(w => !w.workerId?.trim() || typeof w.active !== "boolean") ||
      new Set(roster.workers.map(w => w.workerId)).size !== roster.workers.length ||
      !Number.isSafeInteger(expectedSequence) || expectedSequence < 0 || links.some(id => !id.trim()) ||
      new Set(links).size !== links.length || new Set(held).size !== held.length || held.some(id => employeeKey(id) !== id)) {
    throw new Error("Invalid or ambiguous target roster. Reconcile before importing.");
  }
  const plan = planEmployeeIds(data.workers, roster.workers.flatMap(w =>
    w.employeeId ? [{ legacyId: w.legacyId, employeeId: w.employeeId }] : []));
  const report: ImportReport = {
    target: opts.target ?? "", dryRun, timezone, timezoneLocked, counts: {} as ImportReport["counts"], skipped: [], warnings: [], changes: [], recomputed: 0,
    rollbackBlockers: [], preflight: preflight(opts.dir, timezone, roster.workers, data.workers), v2Only: {} as ImportReport["v2Only"],
  };
  const touched = new Set<string>();
  // Reserve retained IDs in the plan without converting omitted fields into edits.
  const sourceWorkers = data.workers; // Rollback checks need the original V1 owners, including rejected claims.
  data.workers = data.workers.map(w => employeeKey(w.employeeId) ? { ...w, employeeId: plan.final.get(w._id) } : w);
  const groups = workerBatches(data.workers, plan);
  for (const table of TABLES) {
    const c = (report.counts[table] = { rows: data[table].length, created: 0, updated: 0, unchanged: 0, skipped: 0, warnings: 0 });
    if (table === "workers") {
      c.warnings += plan.warnings.length;
      report.warnings.push(...plan.warnings);
    }
    for (const b of table === "workers" ? groups : batches(table, data, dryRun)) {
      const batch = { protocol, expectedSequence, rows: b.rows, actorEmail: opts.actorEmail,
        ...(b.context ? { context: b.context } : {}), ...("release" in b ? { release: b.release } : {}) };
      const r = dryRun ? await opts.call("importV1:dryRun", { table, batch }) : await opts.call(`importV1:${table}`, batch);
      if (!Number.isSafeInteger(r.sequence) || r.sequence < expectedSequence) throw new Error("Missing or invalid roster revision.");
      expectedSequence = r.sequence;
      c.created += r.created;
      c.updated += r.updated;
      c.unchanged += r.unchanged;
      c.skipped += r.skipped.length;
      report.skipped.push(...r.skipped);
      c.warnings += r.warnings.length;
      report.warnings.push(...r.warnings);
      report.changes.push(...r.changes);
      for (const t of r.touched) touched.add(`${t.workerId}|${t.date}`);
    }
  }
  report.recomputed = touched.size;
  for (const table of TABLES) {
    const rows: Array<Record<string, unknown>> = [];
    let cursor: string | null = null;
    do {
      const page: { rows: Array<Record<string, unknown>>; cursor: string | null } = await opts.call("importV1:v2Only", { table, cursor, protocol, expectedSequence });
      rows.push(...page.rows);
      cursor = page.cursor;
    } while (cursor);
    report.v2Only[table] = rows;
  }
  report.rollbackBlockers = rollbackBlockers(sourceWorkers, report.v2Only, roster, dryRun);
  return report;
}

/** A short human summary of the report (the JSON file has every row). */
export function summarize(r: ImportReport, reportPath?: string): string {
  const L: string[] = [];
  const list = <T>(title: string, items: T[], line: (x: T) => string, max = 20) => {
    if (!items.length) return;
    L.push("", `${title} (${items.length}):`, ...items.slice(0, max).map((x) => `  ${line(x)}`));
    if (items.length > max) L.push(`  ... ${items.length - max} more in the JSON report`);
  };
  L.push(`v1 import ${r.dryRun ? "DRY RUN (nothing written)" : "APPLIED"} -> ${r.target}`);
  L.push(`Factory time zone: ${r.timezone}${r.timezoneLocked ? "" : " (not locked yet: set it in Settings before the first real import)"}`);
  L.push("", "table         rows  created  updated  unchanged  skipped  warnings");
  for (const [t, c] of Object.entries(r.counts)) {
    L.push(`${t.padEnd(12)}${[c.rows, c.created, c.updated, c.unchanged, c.skipped, c.warnings].map((n, i) => String(n).padStart([6, 9, 9, 11, 9, 10][i])).join("")}`);
  }
  L.push(`Worker-days ${r.dryRun ? "to recompute" : "recomputed"}: ${r.recomputed}`);
  list("Updated rows", r.changes.filter((c) => c.action === "updated"), (c) =>
    `${c.table} ${c.id}: ${Object.entries(c.fields ?? {}).map(([k, f]) => `${k} ${JSON.stringify(f.from)} -> ${JSON.stringify(f.to)}`).join("; ")}`);
  list("Skipped rows (not imported)", r.skipped, (s) => `${s.table} ${s.id}: ${s.reason}`);
  list("Warnings (rows imported or kept)", r.warnings, (s) => `${s.table} ${s.id}: ${s.reason}`);
  const p = r.preflight;
  list("Retained worker metadata (review intentional clears)", p.retainedMetadata, w => `${w.id}: ${w.fields.join(", ")}`);
  list("Unsupported (overnight or 24-hour) schedules", p.unsupportedSchedules, (s) =>
    `${s.name} ${s.start}-${s.end} ${s.days || "no days"}${s.department ? ` [${s.department}]` : ""}${s.active ? "" : " (inactive)"}: ${s.activeWorkers.length} active workers${s.activeWorkers.length ? ` (${s.activeWorkers.slice(0, 5).map((w) => w.name).join(", ")}${s.activeWorkers.length > 5 ? ", ..." : ""})` : ""}`);
  list("Punch pairs that cross midnight", p.overnightPairs, (x) => `${x.name || x.workerId}: ${x.inAt} -> ${x.outAt} (${x.hours} h)`);
  list("Punches of one worker at the same time (v2 may pair them differently: check by hand)", p.timestampTies, (x) =>
    `${x.name || x.workerId}: ${x.at} ${x.punches.map((q) => `${q.type} ${q.id}`).join(", ")}`);
  list("Duplicate employee IDs in v1", p.duplicateEmployeeIds, (d) => `${d.employeeId}: ${d.workers.map((w) => `${w.name} (${w.id})`).join(", ")}`);
  list("Unknown or ambiguous kiosk references (punches imported without a kiosk)", p.unknownKioskRefs, (k) => `${k.ref}: ${k.problem}, ${k.rows} punches`);
  list("Kiosks with an unknown type (not imported)", p.unknownKioskTypes, (k) => `${k.name} (${k.id}): ${String(k.type)}`);
  list("Unknown event types (not imported)", p.unknownEventTypes, (e) => `${e.eventType}: ${e.rows} rows`);
  L.push("", `v2-only records (never changed by the importer): ${TABLES.map((t) => `${t} ${r.v2Only[t]?.length ?? 0}`).join(", ")}`);
  list("Hold V1 rollback for identity review", r.rollbackBlockers, w => `${w.workerId}: ${w.reasons.join(", ")}`);
  if (reportPath) L.push(`Full report: ${reportPath}`);
  return L.join("\n");
}

// ------------------------------------------------------------------ targets

/** CONTRACT 10: the default target is the local backend; refuse if a cloud key or URL would redirect `npx convex run`. */
export function localDeployment(env: NodeJS.ProcessEnv, cwd: string): string | null {
  let target = env.CONVEX_DEPLOYMENT;
  const envFile = join(cwd, ".env.local");
  if (!target && existsSync(envFile)) target = /^CONVEX_DEPLOYMENT=(\S+)/m.exec(readFileSync(envFile, "utf8"))?.[1];
  if (env.CONVEX_SELF_HOSTED_URL || env.CONVEX_DEPLOY_KEY) return null;
  return target && /^(anonymous|local):/.test(target) ? target : null;
}

export type Target =
  | { kind: "local"; label: string }
  | { kind: "url"; url: string; key: string; label: string };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * --url selects a deployment by URL; its admin or deploy key is read from env CONVEX_DEPLOY_KEY only.
 * Hosts other than localhost need https and --confirm-target <host>; a deploy key naming another deployment is refused.
 */
export function resolveTarget(opts: { url?: string; confirmTarget?: string }, env: NodeJS.ProcessEnv, cwd: string): Target | { error: string } {
  if (!opts.url) {
    if (opts.confirmTarget) return { error: "--confirm-target is only used with --url." };
    const local = localDeployment(env, cwd);
    return local ? { kind: "local", label: `local backend ${local}` }
      : { error: "Refusing to import: CONVEX_DEPLOYMENT must be a local backend (anonymous:... or local:...), with no CONVEX_DEPLOY_KEY or CONVEX_SELF_HOSTED_URL set. Use --url for another deployment." };
  }
  let url: URL;
  try {
    url = new URL(opts.url);
  } catch {
    return { error: `Not a URL: ${opts.url}` };
  }
  const key = env.CONVEX_DEPLOY_KEY?.trim();
  if (!key) return { error: "Set the deployment's deploy key (or admin key) in env CONVEX_DEPLOY_KEY. It is never read from the command line." };
  const host = url.hostname;
  const base = url.origin;
  if (LOCAL_HOSTS.has(host)) return { kind: "url", url: base, key, label: `local backend ${base}` };
  if (url.protocol !== "https:") return { error: `Refusing ${base}: remote deployments must use https.` };
  if (opts.confirmTarget !== host) return { error: `Refusing to use ${host} without confirmation. Re-run with --confirm-target ${host}.` };
  const named = /^(prod|dev|preview):([a-z0-9-]+)\|/.exec(key);
  if (named && host.split(".")[0] !== named[2]) return { error: `CONVEX_DEPLOY_KEY is for ${named[1]} deployment ${named[2]}, not ${host}.` };
  return { kind: "url", url: base, key, label: `${named ? `${named[1]} deployment ${named[2]}` : "deployment"} ${base}` };
}

export function callFor(target: Target): Call {
  if (target.kind === "local") {
    return async (fn, args) =>
      JSON.parse(execFileSync("npx", ["convex", "run", fn, JSON.stringify(args)], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  }
  // The same admin-authenticated call `npx convex run` makes (setAdminAuth/function are internal client APIs).
  const client = new ConvexHttpClient(target.url) as unknown as {
    setAdminAuth(key: string): void; function(name: string, componentPath: undefined, args: unknown): Promise<any>;
  };
  client.setAdminAuth(target.key);
  return (fn, args) => client.function(fn, undefined, args);
}

/** Parses `--flag value` and boolean flags; unknown flags are refused (so a key can never be passed by mistake). */
export function parseFlags(argv: string[], valued: string[], booleans: string[]): Record<string, string | true> | { error: string } {
  const out: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (booleans.includes(a)) out[a.slice(2)] = true;
    else if (valued.includes(a) && argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) out[a.slice(2)] = argv[++i];
    else return { error: `Unknown or incomplete argument: ${a}` };
  }
  return out;
}

const USAGE = "Usage: npm run import:v1 -- --export DIR --actor-email EMAIL [--dry-run] [--check-rollback] [--report FILE] [--url URL --confirm-target HOST]";

async function main(argv: string[]) {
  const flags = parseFlags(argv, ["--export", "--actor-email", "--report", "--url", "--confirm-target"], ["--dry-run", "--check-rollback"]);
  if ("error" in flags || !flags.export || !flags["actor-email"]) {
    console.error("error" in flags ? `${flags.error}\n${USAGE}` : USAGE);
    process.exit(2);
  }
  const target = resolveTarget({ url: flags.url as string | undefined, confirmTarget: flags["confirm-target"] as string | undefined }, process.env, process.cwd());
  if ("error" in target) {
    console.error(target.error);
    process.exit(1);
  }
  const checkRollback = flags["check-rollback"] === true;
  const dryRun = checkRollback || flags["dry-run"] === true;
  const reportPath = typeof flags.report === "string" ? flags.report : `import-v1-report${dryRun ? "-dry-run" : ""}.json`;
  console.error(`Target: ${target.label}${dryRun ? " (dry run: every batch is rolled back)" : " (writing)"}`);
  const report = await runImport({ dir: flags.export as string, actorEmail: flags["actor-email"] as string, dryRun, call: callFor(target), target: target.label });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(summarize(report, reportPath));
  if (checkRollback && report.rollbackBlockers.length) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
