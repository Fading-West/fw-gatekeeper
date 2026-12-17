// Runs every JSON fixture in spec/fixtures/engine (format: spec/fixtures/engine/README.md).
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { decideCloseout, closeoutBlockers, signedEvidence } from "./closeout";
import { validateCorrection } from "./corrections";
import { hoursCsv } from "./csv";
import { attemptException, compareExceptions, computeWorkerDay, effectivePunches, reconcileStatus, type StoredExceptionState } from "./engine";
import { factoryDateOf, wallTimeToInstant } from "./time";
import { departmentCoverage } from "./today";
import type { Correction, ExceptionStatus, Punch, ScheduleDef } from "./types";

/* eslint-disable @typescript-eslint/no-explicit-any */
const dir = new URL("../spec/fixtures/engine/", import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
const RULE_ID = /^R-[A-Z]+(-[A-Z]+)?-\d\d$|^R-EXC-(MA|LA|SCHED|INACTIVE|CLOCK|RECOG)$/;

/** ISO strings under keys named `at` / `*At` (and suggestion `at`) become epoch ms. */
function times(value: any, key = ""): any {
  if (typeof value === "string" && (key === "at" || key.endsWith("At")) && /T/.test(value)) return Date.parse(value);
  if (Array.isArray(value)) return value.map((v) => times(v, key));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, times(v, k)]));
  return value;
}

function worker(f: any) {
  const w = f.worker ?? {};
  return {
    id: w.id ?? "w1", department: w.department ?? "", active: w.active ?? true,
    joinedAt: Date.parse(w.joinedAt ?? "2020-01-01T00:00:00Z"),
    deactivatedAt: w.deactivatedAt ? Date.parse(w.deactivatedAt) : null,
  } as any;
}

const schedules = (list: any[] = []): ScheduleDef[] => list.map((s) => ({
  _id: s._id, name: s.name ?? s._id, days: s.days ?? [0, 1, 2, 3, 4, 5, 6], start: s.start, end: s.end,
  department: s.department ?? null, active: s.active ?? true,
} as ScheduleDef));

function rawPunches(list: any[] = [], tz: string, workerId: string): Punch[] {
  return list.map((p) => ({
    _id: p.ref.slice(2), workerId, kioskId: p.kioskId ?? null, type: p.type, source: p.source ?? "face",
    occurredAt: Date.parse(p.at), receivedAt: Date.parse(p.at), factoryDate: p.date ?? factoryDateOf(Date.parse(p.at), tz),
    idempotencyKey: p.ref, score: null, margin: null, liveness: "not_checked", supervisorId: null,
    clockTrust: p.clockTrust ?? "ok", modelVersion: null,
  } as unknown as Punch));
}

function corrections(list: any[] = [], tz: string, workerId: string, punches: Punch[]): Correction[] {
  return list.map((c) => {
    const punch = c.punch ? punches.find((p) => `p:${p._id}` === c.punch) : undefined;
    const occurredAt = c.at ? Date.parse(c.at) : null;
    return {
      _id: c.id, workerId, action: c.action, occurredAt, punchId: punch?._id ?? null,
      factoryDate: c.date ?? (occurredAt !== null ? factoryDateOf(occurredAt, tz) : punch!.factoryDate),
      reason: "fixture", exceptionId: null, actorId: "m1", createdAt: 0,
      reversal: c.reversed ? { reason: "fixture", actorId: "m1", at: 0 } : null,
    } as unknown as Correction;
  });
}

function checkWorkerDay(result: ReturnType<typeof computeWorkerDay>, exp: any) {
  if (exp.shift) expect(result.shift).toMatchObject(times(exp.shift));
  if (exp.exceptions) {
    expect(result.exceptions.map((e) => e.key).sort()).toEqual(exp.exceptions.map((e: any) => e.key).sort());
    for (const e of exp.exceptions) {
      const got = result.exceptions.find((x) => x.key === e.key)!;
      const rest = { ...e };
      delete rest.key;
      delete rest.status;
      expect(got, e.key).toMatchObject(times(rest));
    }
  }
}

function runWorkerDay(f: any) {
  const w = worker(f);
  const raw = rawPunches(f.punches, f.timezone, w.id);
  const result = computeWorkerDay({
    worker: w, date: f.date, timezone: f.timezone, now: Date.parse(f.now),
    punches: effectivePunches(raw, corrections(f.corrections, f.timezone, w.id, raw)), schedules: schedules(f.schedules),
  });
  checkWorkerDay(result, f.expect);
}

function runSteps(f: any) {
  const w = worker(f);
  let punchSpecs: any[] = [...(f.punches ?? [])];
  let correctionSpecs: any[] = [...(f.corrections ?? [])];
  let scheduleSpecs: any[] = f.schedules ?? [];
  const stored = new Map<string, StoredExceptionState>();
  for (const [i, step] of f.steps.entries()) {
    punchSpecs = [...punchSpecs, ...(step.punches ?? [])];
    correctionSpecs = [...correctionSpecs.map((c) => (step.reverse?.includes(c.id) ? { ...c, reversed: true } : c)), ...(step.corrections ?? [])];
    if (step.schedules) scheduleSpecs = step.schedules;
    const now = Date.parse(step.now ?? f.now);
    const raw = rawPunches(punchSpecs, f.timezone, w.id);
    const result = computeWorkerDay({
      worker: w, date: f.date, timezone: f.timezone, now,
      punches: effectivePunches(raw, corrections(correctionSpecs, f.timezone, w.id, raw)), schedules: schedules(scheduleSpecs),
    });
    const computed = new Map(result.exceptions.map((e) => [e.key, e]));
    for (const [key, row] of stored) {
      const patch = reconcileStatus(row, computed.get(key) ?? null, now);
      stored.set(key, { ...row, ...patch, evidenceKey: computed.get(key)?.evidenceKey ?? row.evidenceKey });
    }
    for (const [key, e] of computed) {
      if (!stored.has(key)) stored.set(key, { status: "open", statusBeforeClear: null, evidenceKey: e.evidenceKey, clearedAt: null, review: null });
    }
    for (const r of step.review ?? []) {
      const row = stored.get(r.key);
      expect(row, `step ${i} review ${r.key}`).toBeDefined();
      stored.set(r.key, { ...row!, status: r.status as ExceptionStatus, review: { note: null, by: "m1" as any, at: now } });
    }
    checkWorkerDay(result, step.expect);
    for (const [key, status] of Object.entries(step.expect.statuses ?? {})) {
      expect(stored.get(key)?.status, `step ${i} status of ${key}`).toBe(status);
    }
  }
}

function runCorrection(f: any) {
  for (const c of f.cases) {
    const verdict = validateCorrection(times({ timezone: f.timezone, now: Date.parse(f.now), ...c.input }));
    expect(verdict.ok ? "ok" : verdict.code, c.name).toBe(c.expect);
  }
}

function runCloseout(f: any) {
  if (f.blockers) {
    const b = closeoutBlockers(f.blockers);
    expect(Object.fromEntries(b.counts.map((c) => [c.id, c.count]))).toEqual(f.blockers.expectCounts);
    if (f.blockers.sameDigestAs) {
      expect(closeoutBlockers({ ...f.blockers, ...f.blockers.sameDigestAs }).digest === b.digest).toBe(f.blockers.expectSameDigest);
    }
  }
  for (const c of f.cases ?? []) {
    const d = decideCloseout(c.existing ?? null, c.args, c.current);
    if (!d.ok) expect(d.code, c.name).toBe(c.expect.code);
    else if (d.noop) expect({ noop: true, status: d.status, revision: d.revision }, c.name).toMatchObject(c.expect);
    else expect(d.next, c.name).toMatchObject(c.expect);
  }
  if (f.evidence) {
    const [a, b] = f.evidence.inputs.map((x: any) => signedEvidence(x, "legacy"));
    expect(a.digest === b.digest).toBe(f.evidence.expectSame);
    expect(b).toMatchObject(f.evidence.expectSecond ?? {});
  }
}

function runAttempt(f: any) {
  for (const c of f.cases) {
    const e = attemptException(times(c.attempt));
    if (c.expect === null) expect(e, c.name).toBeNull();
    else expect(e, c.name).toMatchObject(times(c.expect));
  }
}

function runCoverage(f: any) {
  const now = Date.parse(f.now);
  const ended = (end: string) => now > wallTimeToInstant(f.date, end, f.timezone);
  expect(departmentCoverage(f.rows, ended)).toEqual(f.expect);
}

function runOrder(f: any) {
  const rows = times(f.rows) as any[];
  expect([...rows].sort(compareExceptions).map((r) => r.key)).toEqual(f.expect);
}

function runCsv(f: any) {
  expect(hoursCsv(times(f.rows), f.timezone)).toBe(f.expect.join("\r\n") + "\r\n");
}

describe("engine fixtures", () => {
  test("fixtures exist and cite rule ids", () => {
    expect(files.length).toBeGreaterThan(0);
  });
  for (const file of files) {
    const f = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
    test(`${file} [${(f.rules ?? []).join(" ")}]`, () => {
      expect(f.rules?.length, "fixture must cite rules").toBeGreaterThan(0);
      for (const r of f.rules) expect(r).toMatch(RULE_ID);
      const kind = f.kind ?? (f.steps ? "steps" : "workerDay");
      ({ workerDay: runWorkerDay, steps: runSteps, correction: runCorrection, closeout: runCloseout, attempt: runAttempt, csv: runCsv, coverage: runCoverage, order: runOrder } as Record<string, (f: any) => void>)[kind](f);
    });
  }
});

/** Every rule id in rules.md sections 4-10 is cited by at least one fixture. */
test("rule coverage (rules.md sections 4-10)", () => {
  const rules = readFileSync(new URL("../spec/rules.md", import.meta.url), "utf8");
  const section = rules.slice(rules.indexOf("## 4."), rules.indexOf("## 11."));
  const ids = new Set([...section.matchAll(/\*\*(R-[A-Z0-9-]+)/g)].map((m) => m[1]));
  const cited = new Set(files.flatMap((file) => JSON.parse(readFileSync(new URL(file, dir), "utf8")).rules ?? []));
  expect([...ids].filter((id) => !cited.has(id))).toEqual([]);
});
