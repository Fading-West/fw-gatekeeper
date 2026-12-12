// v1 -> v2 import and re-import (CONTRACT 10, docs/CUTOVER.md). Owner: builder A.
// Usage: npm run import:v1 -- --export DIR --actor-email E [--dry-run] [--report FILE] [--url URL --confirm-target HOST]
// DIR is an unzipped `npx convex export` (<table>/documents.jsonl). Without --url the target is the local backend
// (`npx convex run`). With --url the admin key comes from env CONVEX_DEPLOY_KEY (never argv), and any host other
// than localhost also needs --confirm-target <that host>. Rerunning updates what changed in v1 (v1 is authoritative)
// and never deletes v2-only rows. --dry-run runs the same backend checks and writes, rolled back per batch.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ConvexHttpClient } from "convex/browser";
import { isSupportedSchedule, resolveSchedule } from "../domain/engine";
import { addDays, factoryDateOf, wallTimeOf } from "../domain/time";
import type { ScheduleDef } from "../domain/types";
import { parseV1Days, parseV1Timestamp, V1_KIOSK_DIRECTION } from "../domain/v1";

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Call = (fn: string, args: Record<string, unknown>) => Promise<any>;
type Row = Record<string, any>;

const MAX_ROWS = 100;
const MAX_BYTES = 90_000; // stays under the OS limit for one `npx convex run` argument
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

const size = (x: unknown) => JSON.stringify(x).length;

/**
 * Batches of <= 100 rows and <= MAX_BYTES (rows plus dry-run context). A dry run sends each small table
 * (workers, schedules, kiosks) in as few batches as fit, so checks across rows (employee ID collisions) still see each other.
 */
function* batches(table: Table, data: Record<Table, Row[]>, dryRun: boolean): Generator<{ rows: Row[]; context?: Record<string, Row[]> }> {
  const maxRows = dryRun && (table === "workers" || table === "schedules" || table === "kiosks") ? Infinity : MAX_ROWS;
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
    if (rows.length && (rows.length >= maxRows || bytes + cost() > MAX_BYTES)) {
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

function* chunks<T>(items: T[], n = MAX_ROWS): Generator<T[]> {
  for (let i = 0; i < items.length; i += n) yield items.slice(i, i + n);
}

// ------------------------------------------------------------------ preflight (pure, from the export)

const employeeKey = (id: unknown) => (typeof id === "string" ? id.trim().toUpperCase() : "") || null; // = convex/lib normalizeEmployeeId

export interface Preflight {
  unsupportedSchedules: Array<{ id: string; name: string; days: string; start: string; end: string; department: string | null; active: boolean; activeWorkers: Array<{ id: string; name: string }> }>;
  overnightPairs: Array<{ workerId: string; name: string; inId: string; outId: string; inAt: string; outAt: string; inDate: string; outDate: string; hours: number }>;
  duplicateEmployeeIds: Array<{ employeeId: string; workers: Array<{ id: string; name: string; active: boolean }> }>;
  unknownKioskRefs: Array<{ ref: string; problem: "unknown" | "ambiguous"; rows: number; examples: string[] }>;
  unknownKioskTypes: Array<{ id: string; name: string; type: unknown }>;
  unknownEventTypes: Array<{ eventType: string; rows: number; examples: string[] }>;
}

/** Export-wide checks that no single batch can see. `tz` is the target's factory time zone. */
export function preflight(dir: string, tz: string): Preflight {
  const workers = readTable(dir, "workers");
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

  // v1's effective events (raw minus active voids, plus active added events), paired in time order per worker.
  const voided = new Set(corrections.filter((c) => c.action === "void_event" && !reversed.has(c._id)).map((c) => c.originalAttendanceId));
  const effective: Array<{ id: string; workerId: string; type: "in" | "out"; ms: number }> = [];
  for (const a of attendance) {
    const t = parseV1Timestamp(a.timestamp, tz);
    const type = a.eventType === "clock_in" ? "in" : a.eventType === "clock_out" ? "out" : null;
    if (t.ok && type && !voided.has(a._id)) effective.push({ id: a._id, workerId: a.workerId, type, ms: t.ms });
  }
  for (const c of corrections) {
    const type = c.action === "add_clock_in" ? "in" : c.action === "add_clock_out" ? "out" : null;
    const t = parseV1Timestamp(c.correctedTimestamp, tz);
    if (type && t.ok && !reversed.has(c._id)) effective.push({ id: c._id, workerId: c.workerId, type, ms: t.ms });
  }
  effective.sort((a, b) => a.workerId.localeCompare(b.workerId) || a.ms - b.ms);
  const overnightPairs: Preflight["overnightPairs"] = [];
  let open: (typeof effective)[number] | null = null;
  for (const e of effective) {
    if (open && open.workerId !== e.workerId) open = null;
    if (e.type === "in") { open = e; continue; }
    if (open) {
      const inDate = factoryDateOf(open.ms, tz);
      const outDate = factoryDateOf(e.ms, tz);
      if (inDate !== outDate) {
        overnightPairs.push({
          workerId: e.workerId, name: nameOf.get(e.workerId) ?? "", inId: open.id, outId: e.id,
          inAt: `${inDate} ${wallTimeOf(open.ms, tz)}`, outAt: `${outDate} ${wallTimeOf(e.ms, tz)}`, inDate, outDate,
          hours: Math.round(((e.ms - open.ms) / 3_600_000) * 100) / 100,
        });
      }
    }
    open = null;
  }

  return {
    unsupportedSchedules, overnightPairs, duplicateEmployeeIds,
    unknownKioskRefs: [...refs.values()],
    unknownKioskTypes: kiosks.filter((k) => !V1_KIOSK_DIRECTION[String(k.type)]).map((k) => ({ id: k._id, name: String(k.name ?? ""), type: k.type ?? null })),
    unknownEventTypes: [...events.values()],
  };
}

// ------------------------------------------------------------------ import

type Counts = { rows: number; created: number; updated: number; unchanged: number; skipped: number };
type Change = { table: string; id: string; action: "created" | "updated"; fields?: Record<string, { from: unknown; to: unknown }> };

export interface ImportReport {
  target: string;
  dryRun: boolean;
  timezone: string;
  /** false: the time zone can still change, and must be set in Settings before the first real import (R-TZ-02). */
  timezoneLocked: boolean;
  counts: Record<Table, Counts>;
  skipped: Array<{ table: string; id: string; reason: string }>;
  changes: Change[];
  /** Worker-days recomputed (dry run: that would be recomputed). */
  recomputed: number;
  preflight: Preflight;
  /** Rows created in v2 (no v1 id). The importer never changes or deletes them. */
  v2Only: Record<Table, Array<Record<string, unknown>>>;
}

export async function runImport(opts: { dir: string; actorEmail: string; dryRun?: boolean; call: Call; target?: string }): Promise<ImportReport> {
  const dryRun = Boolean(opts.dryRun);
  const data = prepare(opts.dir);
  const { timezone, timezoneLocked } = await opts.call("importV1:status", {});
  const report: ImportReport = {
    target: opts.target ?? "", dryRun, timezone, timezoneLocked, counts: {} as ImportReport["counts"], skipped: [], changes: [], recomputed: 0,
    preflight: preflight(opts.dir, timezone), v2Only: {} as ImportReport["v2Only"],
  };
  const touched = new Map<string, { workerId: string; date: string }>();
  for (const table of TABLES) {
    const c = (report.counts[table] = { rows: data[table].length, created: 0, updated: 0, unchanged: 0, skipped: 0 });
    for (const b of batches(table, data, dryRun)) {
      const batch = { rows: b.rows, actorEmail: opts.actorEmail, ...(b.context ? { context: b.context } : {}) };
      const r = dryRun ? await opts.call("importV1:dryRun", { table, batch }) : await opts.call(`importV1:${table}`, batch);
      c.created += r.created;
      c.updated += r.updated;
      c.unchanged += r.unchanged;
      c.skipped += r.skipped.length;
      report.skipped.push(...r.skipped);
      report.changes.push(...r.changes);
      for (const t of r.touched) touched.set(`${t.workerId}|${t.date}`, t);
    }
  }
  if (dryRun) report.recomputed = touched.size;
  else for (const items of chunks([...touched.values()])) report.recomputed += await opts.call("importV1:recompute", { items });
  for (const table of TABLES) {
    const rows: Array<Record<string, unknown>> = [];
    let cursor: string | null = null;
    do {
      const page: { rows: Array<Record<string, unknown>>; cursor: string | null } = await opts.call("importV1:v2Only", { table, cursor });
      rows.push(...page.rows);
      cursor = page.cursor;
    } while (cursor);
    report.v2Only[table] = rows;
  }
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
  L.push("", "table         rows  created  updated  unchanged  skipped");
  for (const [t, c] of Object.entries(r.counts)) {
    L.push(`${t.padEnd(12)}${[c.rows, c.created, c.updated, c.unchanged, c.skipped].map((n, i) => String(n).padStart([6, 9, 9, 11, 9][i])).join("")}`);
  }
  L.push(`Worker-days ${r.dryRun ? "to recompute" : "recomputed"}: ${r.recomputed}`);
  list("Updated rows", r.changes.filter((c) => c.action === "updated"), (c) =>
    `${c.table} ${c.id}: ${Object.entries(c.fields ?? {}).map(([k, f]) => `${k} ${JSON.stringify(f.from)} -> ${JSON.stringify(f.to)}`).join("; ")}`);
  list("Skipped rows and warnings", r.skipped, (s) => `${s.table} ${s.id}: ${s.reason}`);
  const p = r.preflight;
  list("Unsupported (overnight or 24-hour) schedules", p.unsupportedSchedules, (s) =>
    `${s.name} ${s.start}-${s.end} ${s.days || "no days"}${s.department ? ` [${s.department}]` : ""}${s.active ? "" : " (inactive)"}: ${s.activeWorkers.length} active workers${s.activeWorkers.length ? ` (${s.activeWorkers.slice(0, 5).map((w) => w.name).join(", ")}${s.activeWorkers.length > 5 ? ", ..." : ""})` : ""}`);
  list("Punch pairs that cross midnight", p.overnightPairs, (x) => `${x.name || x.workerId}: ${x.inAt} -> ${x.outAt} (${x.hours} h)`);
  list("Duplicate employee IDs in v1", p.duplicateEmployeeIds, (d) => `${d.employeeId}: ${d.workers.map((w) => `${w.name} (${w.id})`).join(", ")}`);
  list("Unknown or ambiguous kiosk references (punches imported without a kiosk)", p.unknownKioskRefs, (k) => `${k.ref}: ${k.problem}, ${k.rows} punches`);
  list("Kiosks with an unknown type (not imported)", p.unknownKioskTypes, (k) => `${k.name} (${k.id}): ${String(k.type)}`);
  list("Unknown event types (not imported)", p.unknownEventTypes, (e) => `${e.eventType}: ${e.rows} rows`);
  L.push("", `v2-only records (never changed by the importer): ${TABLES.map((t) => `${t} ${r.v2Only[t]?.length ?? 0}`).join(", ")}`);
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

const USAGE = "Usage: npm run import:v1 -- --export DIR --actor-email EMAIL [--dry-run] [--report FILE] [--url URL --confirm-target HOST]";

async function main(argv: string[]) {
  const flags = parseFlags(argv, ["--export", "--actor-email", "--report", "--url", "--confirm-target"], ["--dry-run"]);
  if ("error" in flags || !flags.export || !flags["actor-email"]) {
    console.error("error" in flags ? `${flags.error}\n${USAGE}` : USAGE);
    process.exit(2);
  }
  const target = resolveTarget({ url: flags.url as string | undefined, confirmTarget: flags["confirm-target"] as string | undefined }, process.env, process.cwd());
  if ("error" in target) {
    console.error(target.error);
    process.exit(1);
  }
  const dryRun = flags["dry-run"] === true;
  const reportPath = typeof flags.report === "string" ? flags.report : `import-v1-report${dryRun ? "-dry-run" : ""}.json`;
  console.error(`Target: ${target.label}${dryRun ? " (dry run: every batch is rolled back)" : " (writing)"}`);
  const report = await runImport({ dir: flags.export as string, actorEmail: flags["actor-email"] as string, dryRun, call: callFor(target), target: target.label });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(summarize(report, reportPath));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
