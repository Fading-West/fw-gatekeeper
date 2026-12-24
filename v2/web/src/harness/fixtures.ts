// TEST HARNESS ONLY. Fixture answers for every function in web/src/convex.ts, typed by domain/api.ts.
// Synthetic names; factory clock pinned by the screenshot script to 2026-12-10 09:42 factory time.
import { type FunctionReference, type FunctionType, getFunctionName } from "convex/server";
import {
  C,
  type AttemptRow,
  type CloseoutView,
  type CorrectionView,
  type EvidencePunch,
  type ExceptionDetail,
  type ExceptionView,
  type FactoryDate,
  type HoursPage,
  type HoursRow,
  type Id,
  type KioskRow,
  type PunchRow,
  type ScheduleRow,
  type ShiftView,
  type TodayWorkerRow,
  type WorkerDetail,
  type WorkerRow,
} from "../../../domain";
import { api } from "../convex";
import { addDays, wallTimeToInstant } from "../lib/time";
import { harnessParam } from "./params";

export const TZ = C.factory.defaultTimezone;
export const TODAY: FactoryDate = "2026-12-10";
const YDAY = addDays(TODAY, -1);
const at = (date: FactoryDate, t: string) => wallTimeToInstant(date, t, TZ);
const NOW = at(TODAY, "09:42");
const id = <T extends string>(s: string) => s as Id<T>;

// ---------------------------------------------------------------- workers

type W = [key: string, name: string, dept: string, empId: string | null, enrolled: boolean, extra?: Partial<WorkerRow>];
const W_ROWS: W[] = [
  ["w1", "Marcus Bell", "Framing", "E1001", true],
  ["w2", "Priya Nair", "Electrical", "E1002", true],
  ["w3", "Tomás Ortega", "Drywall", "E1003", true],
  ["w4", "Ana Ruiz", "Framing", "E1004", true],
  ["w5", "Dee Walker", "Framing", "E1005", true],
  ["w6", "Jordan Kim", "Plumbing", "E1006", true],
  ["w7", "Sam Okafor", "Yard", null, true],
  ["w8", "Lena Fischer", "Finish", "E1008", true],
  ["w9", "Ray Castillo", "Finish", "E1009", false],
  ["w10", "Hannah Price", "Paint", "E1010", true],
  ["w11", "Omar Haddad", "Paint", "E1011", true],
  ["w12", "Grace Liu", "Electrical", "E1012", true],
  ["w13", "Victor Mensah", "Drywall", "E1013", true, { needsReenroll: true }],
  ["w14", "Beth Turner", "Framing", "E1014", false, { active: false, biometricsPurgedAt: at("2026-11-20", "10:15") }],
];
const WORKERS: WorkerRow[] = W_ROWS.map(([k, name, department, employeeId, enrolled, extra]) => ({
  workerId: id<"workers">(k),
  name,
  employeeId,
  department,
  active: true,
  enrolled,
  needsReenroll: false,
  templateUpdatedAt: enrolled ? at("2026-11-03", "08:20") : null,
  biometricsPurgedAt: null,
  ...extra,
}));
const worker = (k: string) => WORKERS.find((w) => w.workerId === k)!;

// ---------------------------------------------------------------- schedules

const SCHEDULES: ScheduleRow[] = [
  { scheduleId: id("s1"), name: "Day shift", days: [1, 2, 3, 4, 5], start: "07:00", end: "15:30", department: null, supported: true, assignedWorkers: 7 },
  { scheduleId: id("s2"), name: "Paint early", days: [1, 2, 3, 4, 5], start: "06:00", end: "14:30", department: "Paint", supported: true, assignedWorkers: 2 },
  { scheduleId: id("s3"), name: "Finish late", days: [1, 2, 3, 4, 5], start: "10:00", end: "18:30", department: "Finish", supported: true, assignedWorkers: 2 },
  { scheduleId: id("s4"), name: "Saturday crew", days: [6], start: "08:00", end: "12:00", department: "Framing", supported: true, assignedWorkers: 4 },
  { scheduleId: id("s5"), name: "Night clean", days: [0, 1, 2, 3, 4], start: "22:00", end: "06:00", department: "Yard", supported: false, assignedWorkers: 1 },
];
const scheduleFor = (dept: string) =>
  dept === "Yard" ? null : (SCHEDULES.find((s) => s.supported && s.department === dept && s.days.includes(4)) ?? SCHEDULES[0]);

// ---------------------------------------------------------------- today

type T = [key: string, arrival: TodayWorkerRow["arrival"], presence: TodayWorkerRow["presence"], firstIn: string | null, last: [string, "in" | "out"] | null, late: number | null, open: number];
const T_ROWS: T[] = [
  ["w1", "missing", "none", null, null, null, 1],
  ["w2", "late", "in", "07:34", ["07:34", "in"], 34, 1],
  ["w10", "late", "in", "06:08", ["06:08", "in"], 8, 0],
  ["w3", "on_time", "in", "06:58", ["07:01", "in"], null, 1],
  ["w4", "on_time", "in", "06:51", ["06:51", "in"], null, 0],
  ["w5", "on_time", "in", "06:55", ["06:55", "in"], null, 0],
  ["w6", "on_time", "in", "06:47", ["06:47", "in"], null, 0],
  ["w12", "on_time", "in", "06:55", ["06:55", "in"], null, 1],
  ["w13", "on_time", "in", "06:59", ["06:59", "in"], null, 0],
  ["w7", "unscheduled", "in", "06:50", ["06:50", "in"], null, 1],
  ["w8", "not_yet_due", "none", null, null, null, 0],
  ["w9", "not_yet_due", "none", null, null, null, 0],
  ["w11", "on_time", "out", "05:56", ["09:10", "out"], null, 0],
];
const TODAY_WORKERS: TodayWorkerRow[] = T_ROWS.map(([k, arrival, presence, firstIn, last, late, open]) => {
  const w = worker(k);
  const s = scheduleFor(w.department);
  return {
    workerId: w.workerId,
    name: w.name,
    department: w.department,
    scheduleName: s?.name ?? null,
    scheduledStart: s?.start ?? null,
    scheduledEnd: s?.end ?? null,
    arrival,
    minutesLate: late,
    presence,
    firstInAt: firstIn ? at(TODAY, firstIn) : null,
    lastPunchAt: last ? at(TODAY, last[0]) : null,
    lastPunchType: last?.[1] ?? null,
    openExceptions: open,
    enrolled: w.enrolled && !w.needsReenroll,
  };
});

// ---------------------------------------------------------------- kiosks

const health = (over: Partial<NonNullable<KioskRow["health"]>> = {}): KioskRow["health"] => ({
  cameraOk: true,
  modelOk: true,
  livenessAvailable: false,
  rosterSize: 13,
  queuedPunches: 0,
  queuedAttempts: 0,
  quarantinedPunches: 0,
  lastScanAt: NOW - 4 * 60_000,
  degraded: [],
  softwareVersion: "2.0.0",
  modelVersion: C.face.modelVersion,
  reportedAt: NOW - 40_000,
  ...over,
});
const KIOSKS: KioskRow[] = [
  {
    kioskId: id("k1"), name: "Main Entry", location: "North door", direction: "auto", active: true, status: "online", warnings: [],
    lastSeenAt: NOW - 25_000, credential: "active", credentialIssuedAt: at("2026-11-02", "14:05"), health: health(),
    clock: { offsetMs: -310, ntpSynced: true, observedAt: NOW - 25_000 }, rosterAppliedSequence: 4530, purgePending: false,
    settings: { livenessRequired: false, matchThreshold: null, minMargin: null },
  },
  {
    kioskId: id("k2"), name: "Shop Floor East", location: "East bay", direction: "in", active: true, status: "online", warnings: ["queued_punches", "clock_skew"],
    lastSeenAt: NOW - 50_000, credential: "active", credentialIssuedAt: at("2026-11-02", "14:20"), health: health({ queuedPunches: 14, queuedAttempts: 6 }),
    clock: { offsetMs: 184_000, ntpSynced: false, observedAt: NOW - 50_000 }, rosterAppliedSequence: 4530, purgePending: false,
    settings: { livenessRequired: false, matchThreshold: 0.5, minMargin: null },
  },
  {
    kioskId: id("k3"), name: "Side Door", location: "Loading dock", direction: "out", active: true, status: "offline", warnings: ["offline", "device_fault"],
    lastSeenAt: NOW - 3 * 3_600_000, credential: "active", credentialIssuedAt: at("2026-11-04", "09:00"),
    health: health({
      cameraOk: false, degraded: ["camera_error", "upload_quarantine"], lastScanAt: NOW - 5 * 3_600_000, quarantinedPunches: 4,
      rejectedPunches: [{ code: "PIN_INVALID", source: "manual", count: 3, lastAt: NOW - 3 * 3_600_000 }, { code: "IMPLAUSIBLE_TIME", source: "face", count: 1, lastAt: NOW - 30 * 3_600_000 }],
    }),
    clock: { offsetMs: 900, ntpSynced: true, observedAt: NOW - 3 * 3_600_000 }, rosterAppliedSequence: 4519, purgePending: true,
    settings: { livenessRequired: false, matchThreshold: null, minMargin: null },
  },
  {
    kioskId: id("k4"), name: "Paint Booth", location: "Paint shop", direction: "auto", active: true, status: "never", warnings: ["never"],
    lastSeenAt: null, credential: "none", credentialIssuedAt: null, health: null, clock: null, rosterAppliedSequence: null, purgePending: false,
    settings: { livenessRequired: false, matchThreshold: null, minMargin: null },
  },
  {
    kioskId: id("k5"), name: "Old Gate", location: "South gate", direction: "in", active: false, status: "offline", warnings: [],
    lastSeenAt: null, credential: "revoked", credentialIssuedAt: null, health: null, clock: null, rosterAppliedSequence: null, purgePending: false,
    settings: { livenessRequired: false, matchThreshold: null, minMargin: null },
  },
];

// ---------------------------------------------------------------- exceptions

const base = (over: Partial<ExceptionView> & Pick<ExceptionView, "exceptionId" | "type" | "severity" | "suggestion">): ExceptionView => ({
  factoryDate: TODAY,
  status: "open",
  evidenceKey: "ek",
  workerId: null,
  workerName: null,
  department: null,
  kioskId: null,
  kioskName: null,
  facts: {},
  firstSeenAt: null,
  lastSeenAt: null,
  reviewNote: null,
  reviewedByName: null,
  reviewedAt: null,
  ...over,
});
const forWorker = (k: string) => ({ workerId: worker(k).workerId, workerName: worker(k).name, department: worker(k).department });
const day = { scheduleName: "Day shift", scheduledStart: "07:00", scheduledEnd: "15:30" };

const EXCEPTIONS: ExceptionView[] = [
  base({ exceptionId: id("x1"), type: "missing_arrival", severity: "critical", ...forWorker("w1"), facts: day, suggestion: { action: "add_in", at: at(TODAY, "07:00") } }),
  base({ exceptionId: id("x2"), type: "late_arrival", severity: "critical", ...forWorker("w2"), facts: { ...day, minutesLate: 34 }, firstSeenAt: at(TODAY, "07:34"), suggestion: { action: "review_only", why: "late_arrival_evidence" } }),
  base({ exceptionId: id("x3"), type: "scan_sequence", severity: "warning", ...forWorker("w3"), facts: { scanReason: "repeated", punchRefs: ["p:p32"] }, firstSeenAt: at(TODAY, "07:01"), suggestion: { action: "void", punchId: id("p32") } }),
  base({ exceptionId: id("x4"), type: "recognition_review", severity: "warning", kioskId: id("k2"), kioskName: "Shop Floor East", facts: { decision: "near_miss", margin: 0.21 }, firstSeenAt: at(TODAY, "07:12"), suggestion: { action: "review_only", why: "recognition_review" } }),
  base({ exceptionId: id("x5"), type: "unassigned_schedule", severity: "warning", ...forWorker("w7"), facts: {}, firstSeenAt: at(TODAY, "06:50"), suggestion: { action: "review_only", why: "schedule_config" } }),
  base({ exceptionId: id("x6"), type: "clock_suspect", severity: "warning", ...forWorker("w12"), kioskId: id("k2"), kioskName: "Shop Floor East", facts: { punchRefs: ["p:p40"] }, firstSeenAt: at(TODAY, "06:55"), suggestion: { action: "review_only", why: "clock_review" } }),
  base({ exceptionId: id("x7"), type: "late_arrival", severity: "warning", status: "reviewed", ...forWorker("w10"), facts: { scheduleName: "Paint early", scheduledStart: "06:00", scheduledEnd: "14:30", minutesLate: 8 }, firstSeenAt: at(TODAY, "06:08"), suggestion: { action: "review_only", why: "late_arrival_evidence" }, reviewNote: "Truck blocked the lot. Fine.", reviewedByName: "Dana Lee", reviewedAt: at(TODAY, "08:15") }),
  base({ exceptionId: id("x8"), factoryDate: YDAY, type: "missing_clock_out", severity: "warning", ...forWorker("w5"), facts: day, firstSeenAt: at(YDAY, "06:54"), suggestion: { action: "add_out", at: at(YDAY, "15:30") } }),
];

const punch = (ref: string, k: string, type: "in" | "out", date: FactoryDate, t: string, over: Partial<EvidencePunch> = {}): EvidencePunch => ({
  ref: `p:${ref}`,
  punchId: id(ref),
  correctionId: null,
  type,
  occurredAt: at(date, t),
  factoryDate: date,
  source: "face",
  kioskName: type === "in" ? "Main Entry" : "Side Door",
  score: 0.68,
  voided: false,
  clockSuspect: false,
  ...over,
});

const CORRECTIONS: CorrectionView[] = [
  {
    correctionId: id("c1"), workerId: id("w1"), workerName: "Marcus Bell", factoryDate: TODAY, action: "add_in", occurredAt: at(TODAY, "07:00"), punchId: null, punchOccurredAt: null,
    reason: "Said he came in through the side door.", exceptionId: id("x1"), actorName: "Chris Moreno", createdAt: at(TODAY, "08:02"),
    reversed: true, reversalReason: "Wrong worker; it was Ana on camera.", reversedByName: "Dana Lee", reversedAt: at(TODAY, "08:40"),
  },
];

// The warning, its scan links and the existing x3 exception share these exact events.
const repeated = {
  worker: worker("w3"),
  first: punch("p31", "w3", "in", TODAY, "06:58", { score: 0.71 }),
  second: punch("p32", "w3", "in", TODAY, "07:01", { kioskName: "Shop Floor East", score: 0.66 }),
};

function detail(exceptionId: string): ExceptionDetail {
  const ex = EXCEPTIONS.find((e) => e.exceptionId === exceptionId) ?? EXCEPTIONS[0];
  const k = ex.workerId ?? "w6";
  const prev = [punch(`${k}a`, k, "in", addDays(ex.factoryDate, -1), "06:57"), punch(`${k}b`, k, "out", addDays(ex.factoryDate, -1), "15:34")];
  const punches: Record<string, EvidencePunch[]> = {
    x1: prev,
    x2: [...prev, punch("p20", k, "in", TODAY, "07:34", { score: 0.74 })],
    x3: [...prev, repeated.first, repeated.second],
    x6: [punch("p40", k, "in", TODAY, "06:55", { kioskName: "Shop Floor East", clockSuspect: true })],
    x8: [punch("p50", k, "in", YDAY, "06:54"), punch("p51", k, "in", TODAY, "06:55")],
  };
  const shift: ShiftView | null = ex.workerId
    ? { workerId: ex.workerId, factoryDate: ex.factoryDate, intervals: [], openInAt: null, hoursMs: null, withheld: ex.type === "scan_sequence" ? ["repeated_in"] : ["unclosed_in"], overnightFrom: null, arrival: "on_time", minutesLate: null }
    : null;
  return { exception: ex, punches: punches[exceptionId] ?? [], corrections: exceptionId === "x1" ? CORRECTIONS : [], shift: ex.type === "missing_arrival" ? null : shift };
}

// ---------------------------------------------------------------- closeouts

const SNAP = { expected: 12, attended: 10, late: 2, missing: 1, notYetDue: 2, openExceptions: 6, criticalExceptions: 2, kioskWarnings: 3, corrections: 1 };
function closeout(date: FactoryDate): CloseoutView {
  if (date === TODAY)
    return {
      date, status: "open", revision: 2, notes: null, acknowledged: false, acknowledgementStale: false,
      blockers: [
        { id: "critical_exceptions", count: 2, acknowledged: false, href: "/review" },
        { id: "not_yet_due", count: 2, acknowledged: false, href: "/" },
        { id: "kiosk_warnings", count: 3, acknowledged: false, href: "/kiosks" },
        { id: "recognition_reviews", count: 1, acknowledged: false, href: "/review?exception=x4" },
        { id: "schedule_coverage", count: 1, acknowledged: false, href: "/review?exception=x5" },
      ],
      blockerDigest: "d1", reviewDigest: "fixture-review", canComplete: false, current: SNAP, signed: null, evidence: { status: "not_applicable" }, completedAt: null, completedByName: null, history: [],
    };
  const changed = date === YDAY;
  const count = punchRows(date).length;
  const signed = { version: 3 as const, digest: "a", punches: count - Number(changed), corrections: 0, crossDay: 0 };
  return {
    date, status: "completed", revision: 3, notes: "Dee forgot to clock out; confirmed 3:30 PM with her lead.", acknowledged: true, acknowledgementStale: false,
    blockers: [], blockerDigest: "d0", canComplete: true, current: { ...SNAP, corrections: 0, openExceptions: 0, criticalExceptions: 0, missing: 0, notYetDue: 0 },
    signed: { ...SNAP, corrections: 0 }, evidence: changed ? { status: "changed", signed, current: { ...signed, digest: "b", punches: count } } : { status: "unchanged", signed, current: signed },
    completedAt: at(date, "16:05"), completedByName: "Dana Lee",
    history: [
      { action: "complete", actorName: "Dana Lee", at: at(date, "16:05"), notes: "Dee forgot to clock out; confirmed 3:30 PM with her lead." },
      { action: "reopen", actorName: "Chris Moreno", at: at(date, "15:50"), notes: null },
      { action: "complete", actorName: "Chris Moreno", at: at(date, "15:40"), notes: null },
    ],
  };
}

// ---------------------------------------------------------------- records

function punchRows(date: FactoryDate): PunchRow[] {
  const rows: PunchRow[] = [];
  function add(w: WorkerRow, event: EvidencePunch, supervisorName: string | null = null) {
    rows.push({ ...event, workerId: w.workerId, workerName: w.name, employeeId: w.employeeId,
      department: w.department, supervisorName, liveness: "not_checked" });
  }
  if (date === TODAY) {
    for (const w of TODAY_WORKERS) {
      if (!w.firstInAt || w.workerId === repeated.worker.workerId) continue;
      const suspect = w.workerId === "w12";
      add(worker(w.workerId), { ...punch(suspect ? "p40" : w.workerId, w.workerId, "in", date, "00:00"),
        occurredAt: w.firstInAt, clockSuspect: suspect, kioskName: suspect ? "Shop Floor East" : "Main Entry" });
    }
    add(repeated.worker, repeated.first);
    add(repeated.worker, repeated.second);
    add(worker("w1"), { ...punch("c1", "w1", "in", date, "07:00"), ref: "c:c1", punchId: null,
      correctionId: id("c1"), source: "correction", kioskName: null, score: null, voided: true });
    add(worker("w11"), punch("m1", "w11", "out", date, "09:10",
      { source: "manual", kioskName: "Main Entry", score: null }), "Dana Lee");
  } else {
    // Historical scan log and signed evidence must agree with the previewed days.
    for (const r of hours(date, date)) {
      for (const [type, time] of [["in", r.firstInAt], ["out", r.lastOutAt]] as const) {
        if (time !== null) add(worker(r.workerId), {
          ...punch(`${date}-${r.workerId}-${type}`, r.workerId, type, date, "00:00"), occurredAt: time,
        });
      }
    }
  }
  return rows.sort((a, b) => b.occurredAt - a.occurredAt);
}
/** ?recompute=stopped: a schedule-change recompute that failed (R-SYS-01). */
const RECOMPUTE_STOPPED = harnessParam("recompute") === "stopped";

/** Two pages, like a large export: the dashboard follows the cursor and joins them. */
function hoursPage(from: FactoryDate, to: FactoryDate, cursor: string | null): HoursPage {
  const all = hours(from, to);
  const half = Math.ceil(all.length / 2);
  return cursor === null ? { rows: all.slice(0, half), cursor: half < all.length ? "page-2" : null } : { rows: all.slice(half), cursor: null };
}

function hours(from: FactoryDate, to: FactoryDate): HoursRow[] {
  const out: HoursRow[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (wd === 0 || wd === 6) continue;
    if (d === TODAY) {
      for (const w of TODAY_WORKERS) {
        if (w.firstInAt === null) continue;
        const lastOutAt = w.lastPunchType === "out" ? w.lastPunchAt : null;
        out.push({
          factoryDate: d, workerId: w.workerId, employeeId: worker(w.workerId).employeeId, name: w.name, department: w.department,
          firstInAt: w.firstInAt, lastOutAt, hoursMs: lastOutAt === null ? null : lastOutAt - w.firstInAt,
          withheld: w.workerId === repeated.worker.workerId ? ["repeated_in"] : lastOutAt === null ? ["unclosed_in"] : [],
          overnightFrom: null,
          // Still running at 09:42 (R-HOURS-05); the repeated clock-in needs review.
          inProgress: w.workerId !== repeated.worker.workerId && lastOutAt === null,
        });
      }
      continue;
    }
    WORKERS.slice(0, 6).forEach((w, i) => {
      const missing = d === YDAY && i === 4;
      const firstInAt = at(d, `06:5${i}`);
      const lastOutAt = missing ? null : at(d, `15:3${i}`);
      out.push({
        factoryDate: d, workerId: w.workerId, employeeId: w.employeeId, name: w.name, department: w.department,
        firstInAt, lastOutAt, hoursMs: lastOutAt === null ? null : lastOutAt - firstInAt,
        withheld: missing ? ["unclosed_in"] : [], overnightFrom: null,
        inProgress: false, // past days are closed; yesterday's open one needs review
      });
    });
  }
  return out;
}

const ATTEMPTS: AttemptRow[] = [
  ["07:12", "near_miss", "Jordan Kim", 0.41],
  ["06:58", "rejected_unknown", null, 0.22],
  ["06:46", "rejected_ambiguous", "Ana Ruiz", 0.58],
  ["06:31", "rejected_quality", null, null],
].map(([t, decision, name, score], i) => ({
  attemptId: id(`a${i}`), kioskId: id("k2"), kioskName: "Shop Floor East", occurredAt: at(TODAY, t as string), decision: decision as AttemptRow["decision"],
  candidateWorkerId: name ? id("w6") : null, candidateName: name as string | null, bestScore: score as number | null, secondScore: null, margin: null,
  threshold: C.recognition.matchThreshold, minMargin: C.recognition.minMargin, liveness: "not_checked", punchId: null,
}));

// ---------------------------------------------------------------- tables

type Api = typeof api;
type Handler<R> = R extends FunctionReference<FunctionType, "public", infer A, infer Ret> ? (args: A) => Ret : never;
type Fx = { [M in keyof Api]?: { [F in keyof Api[M]]?: Handler<Api[M][F]> } };

const role = (harnessParam("as") ?? "admin") as "admin" | "supervisor" | "viewer";

const queries: Fx = {
  members: {
    me: () => ({ memberId: id("m1"), email: "dana@example.com", name: "Dana Lee", role, mustChangePassword: harnessParam("mustchange") === "1", hasKioskPin: true,
      kioskPinMustBeReset: harnessParam("pinreset") === "1" }),
    list: () => [
      { memberId: id("m1"), email: "dana@example.com", name: "Dana Lee", role: "admin", active: true, hasKioskPin: true, kioskPinMustBeReset: false, createdAt: at("2026-10-01", "09:00") },
      { memberId: id("m2"), email: "chris@example.com", name: "Chris Moreno", role: "supervisor", active: true, hasKioskPin: true, kioskPinMustBeReset: true, createdAt: at("2026-10-03", "09:00") },
      { memberId: id("m3"), email: "pat@example.com", name: "Pat Singh", role: "supervisor", active: true, hasKioskPin: false, kioskPinMustBeReset: false, createdAt: at("2026-10-20", "09:00") },
      { memberId: id("m4"), email: "payroll@example.com", name: "Payroll Office", role: "viewer", active: true, hasKioskPin: false, kioskPinMustBeReset: false, createdAt: at("2026-11-01", "09:00") },
      { memberId: id("m5"), email: "lee@example.com", name: "Lee Grant", role: "supervisor", active: false, hasKioskPin: false, kioskPinMustBeReset: false, createdAt: at("2026-10-05", "09:00") },
    ],
  },
  settings: { get: () => ({ factoryName: "Main plant", timezone: TZ, timezoneEditable: false, modelVersion: C.face.modelVersion }) },
  today: {
    get: ({ date }) => ({
      date, timezone: TZ, computedAt: NOW - 60_000,
      counts: { expected: 12, present: 9, late: 2, missing: 1, notYetDue: 2, clockedOut: 1, attended: 10, unscheduledIn: 1 },
      workers: TODAY_WORKERS,
      departments: [
        { department: "Framing", scheduleName: "Day shift", scheduledStart: "07:00", scheduledEnd: "15:30", expected: 3, present: 2, late: 0, missing: 1, notYetDue: 0, status: "short" },
        { department: "Electrical", scheduleName: "Day shift", scheduledStart: "07:00", scheduledEnd: "15:30", expected: 2, present: 2, late: 1, missing: 0, notYetDue: 0, status: "short" },
        { department: "Drywall", scheduleName: "Day shift", scheduledStart: "07:00", scheduledEnd: "15:30", expected: 2, present: 2, late: 0, missing: 0, notYetDue: 0, status: "covered" },
        { department: "Paint", scheduleName: "Paint early", scheduledStart: "06:00", scheduledEnd: "14:30", expected: 2, present: 1, late: 1, missing: 0, notYetDue: 0, status: "short" },
        { department: "Finish", scheduleName: "Finish late", scheduledStart: "10:00", scheduledEnd: "18:30", expected: 2, present: 0, late: 0, missing: 0, notYetDue: 2, status: "not_yet_due" },
      ],
      attention: [
        ...(RECOMPUTE_STOPPED
          ? [{ kind: "system" as const, severity: "critical" as const, label: "Attendance stopped updating after a schedule change", href: "/settings", count: 1 }]
          : []),
        { kind: "exception", severity: "critical", label: "Marcus Bell hasn't clocked in. Shift started 7:00 AM.", href: "/review?exception=x1", count: 1 },
        { kind: "exception", severity: "critical", label: "Priya Nair clocked in 34 min late", href: "/review?exception=x2", count: 1 },
        { kind: "kiosk", severity: "critical", label: "Side Door is offline and its camera isn't working", href: "/kiosks", count: 1 },
        { kind: "closeout", severity: "warning", label: "Mon Dec 8 isn't signed off yet", href: "/review?date=2026-12-08&panel=closeout", count: 1 },
        { kind: "exception", severity: "warning", label: "More items to review today", href: "/review", count: 4 },
        { kind: "enrollment", severity: "info", label: "Workers who need a face enrolled", href: "/people?show=needs_face", count: 2 },
      ],
      kiosks: KIOSKS.filter((k) => k.active).map(({ kioskId, name, status, warnings, lastSeenAt, health: h }) => ({
        kioskId, name, status, warnings, lastSeenAt, rejectedPunches: h?.rejectedPunches ?? [],
      })),
    }),
  },
  exceptions: {
    list: ({ date, status }) => EXCEPTIONS.filter((e) => e.factoryDate === date && (status === "all" || e.status === "open")),
    get: ({ exceptionId }) => detail(exceptionId),
    counts: ({ date }) => ({ date, open: 6, critical: 2, oldestUnclosedDate: "2026-12-08" }),
  },
  corrections: { list: ({ date, workerId }) => CORRECTIONS.filter((c) => c.factoryDate === date && (!workerId || c.workerId === workerId)) },
  closeouts: {
    get: ({ date }) => closeout(date),
    list: ({ from, to }) => {
      const out = [];
      for (let d = from; d <= to; d = addDays(d, 1)) {
        const open = d === TODAY ? 6 : d === "2026-12-08" ? 2 : d === YDAY ? 1 : 0;
        out.push({ date: d, status: d === TODAY || d === "2026-12-08" ? ("open" as const) : ("completed" as const), openExceptions: open, criticalExceptions: d === TODAY ? 2 : 0, completedAt: null });
      }
      return out;
    },
  },
  workers: {
    list: ({ includeInactive }) => includeInactive
      ? WORKERS.map((w, i) => ({ ...w, rosterSequence: i + 1 }))
      : WORKERS.filter(w => w.active),
    get: ({ workerId }): WorkerDetail => {
      const w = worker(workerId) ?? WORKERS[0];
      const s = scheduleFor(w.department);
      return {
        ...w, rosterSequence: 1, joinedAt: at("2026-03-02", "07:00"), deactivatedAt: w.active ? null : at("2026-11-20", "10:15"), consentAt: w.enrolled ? at("2026-11-03", "08:19") : null,
        enrolledVia: w.enrolled ? "dashboard" : null, scheduleToday: s ? { scheduleId: s.scheduleId, name: s.name, start: s.start, end: s.end } : null,
        assignmentToday: s ? "unique" : "none",
      };
    },
    shifts: ({ workerId, from, to }) => {
      const out: ShiftView[] = [];
      for (let d = from; d <= to; d = addDays(d, 1)) {
        const wd = new Date(`${d}T12:00:00Z`).getUTCDay();
        if (wd === 0 || wd === 6) continue;
        const late = d === "2026-12-03";
        const open = d === TODAY;
        out.push({
          workerId, factoryDate: d, overnightFrom: null, arrival: late ? "late" : "on_time", minutesLate: late ? 12 : null,
          intervals: open ? [] : [{ inRef: "p:x", outRef: "p:y", inAt: at(d, late ? "07:12" : "06:55"), outAt: at(d, "15:32"), durationMs: 0 }],
          openInAt: open ? at(d, "06:55") : null, hoursMs: open || d === "2026-12-04" ? null : (late ? 8 * 60 + 20 : 8 * 60 + 37) * 60_000,
          withheld: open ? ["unclosed_in"] : d === "2026-12-04" ? ["repeated_in"] : [],
        });
      }
      return out;
    },
  },
  kioskEnrollments: {
    list: () => [
      {
        pendingId: id("pe1"), workerId: null, isNew: true, name: "Rosa Delgado", employeeId: "E1015", department: "Paint", kioskName: "Main Entry",
        supervisorName: "Chris Moreno", submittedAt: at(TODAY, "06:40"), expiresAt: at(addDays(TODAY, C.enrollment.kioskApprovalDays), "06:40"), canApprove: true,
      },
    ],
  },
  schedules: { list: () => SCHEDULES },
  pinSealing: { status: () => (harnessParam("nosealing") === "1" ? { configured: false, problem: "missing" } : { configured: true, problem: null }) },
  kiosks: {
    list: () => KIOSKS,
    attempts: ({ date }) => ({
      date, attempts: ATTEMPTS, truncated: false,
      stats: {
        total: 63, lowMarginAccepted: 1,
        byDecision: { accepted: 54, near_miss: 3, rejected_unknown: 4, rejected_ambiguous: 1, rejected_liveness: 0, rejected_quality: 1 },
        scoreBuckets: [0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 5, 9, 13, 12, 8, 4, 1, 0, 0, 0],
      },
    }),
  },
  records: {
    reviewWarnings: ({ date }) => {
      const describe = (event: EvidencePunch, received: string) => ({
        ref: event.ref, date: event.factoryDate, type: event.type, at: event.occurredAt,
        received: at(TODAY, received), name: event.kioskName!,
      });
      const rows = date === TODAY ? [{
        ref: repeated.second.ref, workerId: repeated.worker.workerId, workerName: repeated.worker.name, reason: "quickRepeat" as const,
        first: describe(repeated.first, "07:12"), second: describe(repeated.second, "07:01"),
      }] : [];
      return { status: "ready" as const, revision: "fixture-" + date, offset: 0, total: rows.length, size: 20, rows };
    },
    punches: ({ date, workerId }) => punchRows(date).filter((p) => !workerId || p.workerId === workerId),
    hours: ({ from, to, cursor }) => hoursPage(from, to, cursor ?? null),
  },
  jobs: {
    status: () => (RECOMPUTE_STOPPED ? { running: 0, stopped: 2, stoppedSince: NOW - 25 * 60_000 } : { running: 0, stopped: 0, stoppedSince: null }),
  },
};

const mutations: Fx = {
  members: { create: () => ({ memberId: id("m9") }) },
  kiosks: { issueCredential: ({ kioskId }) => ({ kioskId, token: `${C.kioskProtocol.credentialPrefix}q7Vd2mXkP0aZ3nL8sR5tW1yB4cE6gH9jK2mN5pQ8rS0`, issuedAt: NOW }) },
  workers: {
    create: () => ({ workerId: id("w9") }),
    deactivateReviewed: ({ workerId, expectedRosterSequence }) => {
      const i = WORKERS.findIndex(w => w.workerId === workerId);
      if (i < 0) return "missing";
      if (!WORKERS[i].active) return "inactive";
      return expectedRosterSequence === i + 1 ? "deactivated" : "changed";
    },
    // New rows get fresh ids (no face yet); one row shows how a refused row is reported.
    importRoster: ({ rows }) => rows.map((r) => r.employeeId === "1019"
      ? { key: r.key, status: "failed" as const, workerId: null, reactivated: false, code: "EMPLOYEE_ID_TAKEN" as const, message: "Another worker already has this employee ID." }
      : { key: r.key, status: r.match ? ("updated" as const) : ("created" as const), workerId: r.match ?? id<"workers">(`new-${r.key}`), reactivated: r.reactivate, code: null, message: null }),
    saveTemplate: ({ workerId }) => {
      Object.assign(worker(workerId), { enrolled: true, needsReenroll: false, templateUpdatedAt: NOW }); // so Enroll faces counts down
      return { workerId, templateUpdatedAt: NOW, keptIndexes: [0, 1, 2] };
    },
    purgeBiometrics: () => ({ purgedAt: NOW }),
  },
  kioskEnrollments: { approve: () => ({ workerId: id("w9") }) },
  corrections: { create: () => ({ correctionId: id("c9") }) },
  closeouts: { save: () => ({ revision: 3, status: "completed" }) },
  jobs: { retry: () => ({ restarted: 2 }) },
};

type AnyHandler = (args: never) => unknown;
function flatten(fx: Fx): Record<string, (args: Record<string, unknown>) => unknown> {
  const out: Record<string, (args: Record<string, unknown>) => unknown> = {};
  for (const [m, fns] of Object.entries(fx)) {
    for (const [f, h] of Object.entries(fns as Record<string, AnyHandler>)) {
      const ref = (api as unknown as Record<string, Record<string, FunctionReference<"query">>>)[m][f];
      out[getFunctionName(ref)] = h as unknown as (args: Record<string, unknown>) => unknown;
    }
  }
  return out;
}

export const FIXTURES = flatten(queries);
export const MUTATIONS = flatten(mutations);
