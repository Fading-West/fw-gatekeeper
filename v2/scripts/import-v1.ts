// One-time v1 -> v2 import (CONTRACT 10). Owner: builder A.
// Usage: node scripts/import-v1.ts --export DIR --actor-email E [--dry-run]
// DIR is an unzipped `npx convex export` (<table>/documents.jsonl). Local backends only.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Call = (fn: string, args: Record<string, unknown>) => Promise<any>;
type Row = Record<string, any>;

const MAX_ROWS = 100;
const MAX_BYTES = 90_000; // stays under the OS limit for one `npx convex run` argument

export function readTable(dir: string, table: string): Row[] {
  const file = join(dir, table, "documents.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
}

const pick = (row: Row, keys: string[]) => Object.fromEntries(keys.filter((k) => row[k] !== undefined).map((k) => [k, row[k]]));

/** Reads the export and shapes rows for the importV1 mutations (no photos, templates or unused fields). */
export function prepare(dir: string) {
  const kiosks = readTable(dir, "kiosks");
  // v1 attendance.kioskId may be the kiosk _id, its name, or its configured kioskId (v1 kioskLookup.ts).
  const aliases = new Map<string, string[]>();
  for (const k of kiosks) {
    for (const alias of [k._id, k.name, k.kioskId].filter(Boolean).map((x: string) => x.trim().toLowerCase())) {
      aliases.set(alias, [...new Set([...(aliases.get(alias) ?? []), k._id])]);
    }
  }
  const kioskOf = (ref: unknown) => {
    const ids = typeof ref === "string" ? aliases.get(ref.trim().toLowerCase()) : undefined;
    return ids?.length === 1 ? ids[0] : null;
  };
  const reversals = new Map(readTable(dir, "attendanceCorrectionReversals").map((r) => [r.correctionId, r]));
  return {
    workers: readTable(dir, "workers").map((w) => pick(w, ["_id", "_creationTime", "name", "employeeId", "department", "active", "updatedAt", "biometricsPurgedAt"])),
    schedules: readTable(dir, "schedules").map((s) => pick(s, ["_id", "name", "days", "startTime", "endTime", "department", "active"])),
    kiosks: kiosks.map((k) => pick(k, ["_id", "name", "type", "location", "active"])),
    attendance: readTable(dir, "attendance").map((a) => ({
      ...pick(a, ["_id", "_creationTime", "workerId", "eventType", "timestamp", "confidence", "livenessConfirmed", "note"]),
      kioskId: kioskOf(a.kioskId),
    })),
    corrections: readTable(dir, "attendanceCorrections").map((c) => ({
      ...pick(c, ["_id", "_creationTime", "date", "workerId", "action", "correctedTimestamp", "originalAttendanceId", "reason", "actorUserId", "createdAt"]),
      ...(reversals.has(c._id) ? { reversal: pick(reversals.get(c._id)!, ["_creationTime", "reason", "actorUserId", "createdAt"]) } : {}),
    })),
  };
}

function* batches<T>(rows: T[]): Generator<T[]> {
  let batch: T[] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = JSON.stringify(row).length;
    if (batch.length && (batch.length >= MAX_ROWS || bytes + size > MAX_BYTES)) {
      yield batch;
      batch = [];
      bytes = 0;
    }
    batch.push(row);
    bytes += size;
  }
  if (batch.length) yield batch;
}

export interface ImportReport {
  dryRun: boolean;
  counts: Record<string, { rows: number; created: number; existing: number; skipped: number }>;
  skipped: Array<{ table: string; id: string; reason: string }>;
  recomputed: number;
}

export async function runImport(opts: { dir: string; actorEmail: string; dryRun?: boolean; call: Call }): Promise<ImportReport> {
  const data = prepare(opts.dir);
  const report: ImportReport = { dryRun: Boolean(opts.dryRun), counts: {}, skipped: [], recomputed: 0 };
  const touched = new Map<string, { workerId: string; date: string }>();
  for (const table of ["workers", "schedules", "kiosks", "attendance", "corrections"] as const) {
    const c = (report.counts[table] = { rows: data[table].length, created: 0, existing: 0, skipped: 0 });
    if (opts.dryRun) continue;
    for (const rows of batches<Row>(data[table])) {
      const r = await opts.call(`importV1:${table}`, { rows, actorEmail: opts.actorEmail });
      c.created += r.created;
      c.existing += r.existing;
      c.skipped += r.skipped.length;
      report.skipped.push(...r.skipped);
      for (const t of r.touched) touched.set(`${t.workerId}|${t.date}`, t);
    }
  }
  for (const items of batches([...touched.values()])) report.recomputed += await opts.call("importV1:recompute", { items });
  return report;
}

/** CONTRACT 10: refuse unless the target deployment is local. */
export function localDeployment(env: NodeJS.ProcessEnv, cwd: string): string | null {
  let target = env.CONVEX_DEPLOYMENT;
  const envFile = join(cwd, ".env.local");
  if (!target && existsSync(envFile)) target = /^CONVEX_DEPLOYMENT=(\S+)/m.exec(readFileSync(envFile, "utf8"))?.[1];
  if (env.CONVEX_SELF_HOSTED_URL || env.CONVEX_DEPLOY_KEY) return null;
  return target && /^(anonymous|local):/.test(target) ? target : null;
}

async function main(argv: string[]) {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const dir = arg("--export");
  const actorEmail = arg("--actor-email");
  if (!dir || !actorEmail) {
    console.error("Usage: node scripts/import-v1.ts --export DIR --actor-email EMAIL [--dry-run]");
    process.exit(2);
  }
  const dryRun = argv.includes("--dry-run");
  const target = localDeployment(process.env, process.cwd());
  if (!dryRun && !target) {
    console.error("Refusing to import: CONVEX_DEPLOYMENT must be a local backend (anonymous:... or local:...).");
    process.exit(1);
  }
  const call: Call = async (fn, args) =>
    JSON.parse(execFileSync("npx", ["convex", "run", fn, JSON.stringify(args)], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }));
  const report = await runImport({ dir, actorEmail, dryRun, call });
  console.log(JSON.stringify({ target, ...report }, null, 2));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
}
