// View logic: Today filters/status, exception explanations, client-side validation, error text.
import { ConvexError } from "convex/values";
import { describe, expect, it } from "vitest";
import { C, type ExceptionType, type ExceptionView, type Id, type TodayWorkerRow } from "../../../domain";
import { cameraErrorText, modelErrorText } from "../areas/Enroll";
import { errorText, signInErrorText } from "./errors";
import { departmentChoices, departmentText, EXCEPTION_TITLE, exceptionHeadline, exceptionWhy, suggestionHelp, suggestionLabel } from "./labels";
import { daysBetween, wallTimeToInstant } from "./time";
import { filterWorkers, matchesFilter, workerStatus } from "./today";
import { passwordProblem, pinProblem, rangeProblem, scheduleProblem } from "./validate";

const TZ = "America/Chicago";
const at = (t: string) => wallTimeToInstant("2026-12-10", t, TZ);

const w = (over: Partial<TodayWorkerRow>): TodayWorkerRow => ({
  workerId: "w" as Id<"workers">,
  name: "Ana Ruiz",
  department: "Framing",
  scheduleName: "Day",
  scheduledStart: "07:00",
  scheduledEnd: "15:30",
  arrival: "on_time",
  minutesLate: null,
  presence: "in",
  firstInAt: at("06:55"),
  lastPunchAt: at("06:55"),
  lastPunchType: "in",
  openExceptions: 0,
  enrolled: true,
  ...over,
});

describe("Today worker list", () => {
  const rows = [
    w({ name: "In" }),
    w({ name: "Late", arrival: "late", minutesLate: 12, firstInAt: at("07:12") }),
    w({ name: "Missing", arrival: "missing", presence: "none", firstInAt: null }),
    w({ name: "Due", arrival: "not_yet_due", presence: "none", firstInAt: null, scheduledStart: "10:00" }),
    w({ name: "Out", presence: "out", lastPunchAt: at("09:10") }),
    w({ name: "Paint Sam", department: "Paint" }),
  ];
  it("filters by status and search", () => {
    expect(filterWorkers(rows, "all", "").length).toBe(6);
    expect(filterWorkers(rows, "missing", "").map((r) => r.name)).toEqual(["Missing"]);
    expect(filterWorkers(rows, "in", "").map((r) => r.name)).toEqual(["In", "Late", "Paint Sam"]);
    expect(filterWorkers(rows, "all", "paint").map((r) => r.name)).toEqual(["Paint Sam"]);
    expect(matchesFilter(rows[4], "out")).toBe(true);
  });
  it("a worker without a department shows and searches as \"No department\"; \"\" is never a department choice", () => {
    const none = [...rows, w({ name: "New Hire", department: "" })];
    expect(filterWorkers(none, "all", "no depart").map((r) => r.name)).toEqual(["New Hire"]);
    expect(departmentText("")).toBe("No department");
    expect(departmentText(" Paint ")).toBe("Paint");
    expect(departmentChoices(["Paint", "", " ", "Framing", "Paint", null])).toEqual(["Framing", "Paint"]);
  });
  it("gives one status per worker with the time that matters", () => {
    expect(workerStatus(rows[0], TZ)).toEqual({ label: "In", tone: "ok", detail: "In since 6:55 AM" });
    expect(workerStatus(rows[1], TZ)).toEqual({ label: "Late 12 min", tone: "warn", detail: "In since 7:12 AM" });
    expect(workerStatus(rows[2], TZ)).toEqual({ label: "Missing", tone: "crit", detail: "Due 7:00 AM" });
    expect(workerStatus(rows[3], TZ)).toEqual({ label: "Not due yet", tone: "info", detail: "Due 10:00 AM" });
    expect(workerStatus(rows[4], TZ)).toEqual({ label: "Out", tone: "info", detail: "Left 9:10 AM" });
  });
});

const ex = (over: Partial<ExceptionView> & Pick<ExceptionView, "type">): ExceptionView => ({
  exceptionId: "x" as Id<"exceptions">,
  factoryDate: "2026-12-10",
  severity: "warning",
  status: "open",
  evidenceKey: "k",
  workerId: "w" as Id<"workers">,
  workerName: "Ana Ruiz",
  department: "Framing",
  kioskId: null,
  kioskName: "Main Entry",
  facts: { scheduledStart: "07:00", scheduledEnd: "15:30" },
  suggestion: { action: "review_only", why: "schedule_config" },
  firstSeenAt: at("07:34"),
  lastSeenAt: null,
  reviewNote: null,
  reviewedByName: null,
  reviewedAt: null,
  ...over,
});

describe("exception explanations", () => {
  const types: ExceptionType[] = [
    "missing_arrival",
    "late_arrival",
    "missing_clock_out",
    "scan_sequence",
    "ambiguous_schedule",
    "unassigned_schedule",
    "unsupported_schedule",
    "inactive_worker_scan",
    "clock_suspect",
    "recognition_review",
  ];
  it("has a title, headline, and plain reason for every type, with no internal words", () => {
    for (const type of types) {
      const e = ex({ type });
      const text = [EXCEPTION_TITLE[type], exceptionHeadline(e), exceptionWhy(e, TZ), suggestionHelp(e)].join(" ");
      expect(text).not.toMatch(/undefined|null|evidence key|roster|_/i);
    }
  });
  it("explains late arrivals with times and the critical cutoff", () => {
    const e = ex({ type: "late_arrival", severity: "critical", facts: { scheduledStart: "07:00", minutesLate: 34 } });
    expect(exceptionHeadline(e)).toBe("Late by 34 min");
    expect(exceptionWhy(e, TZ)).toBe(`First clock-in at 7:34 AM was 34 min after the 7:00 AM start. ${C.shift.lateCriticalMinutes} min or more counts as critical.`);
  });
  it("names scan-order problems by reason", () => {
    expect(exceptionHeadline(ex({ type: "scan_sequence", facts: { scanReason: "repeated" } }))).toBe("Scanned twice in a row");
    expect(exceptionHeadline(ex({ type: "scan_sequence", facts: { scanReason: "orphan_out" } }))).toBe("Clock-out without a clock-in");
    expect(exceptionHeadline(ex({ type: "scan_sequence", facts: { scanReason: "overlong" } }))).toBe(`Clock-out over ${C.shift.maxShiftHours} h after clock-in`);
  });
  it("times a repeated scan by the second scan, not the first", () => {
    const e = ex({ type: "scan_sequence", facts: { scanReason: "repeated" }, firstSeenAt: at("07:01"), lastSeenAt: at("07:04") });
    expect(exceptionWhy(e, TZ)).toMatch(/^Two scans of the same kind in a row \(second at 7:04 AM\)\. /);
  });
  it("turns suggestions into one-button labels", () => {
    expect(suggestionLabel(ex({ type: "missing_arrival", suggestion: { action: "add_in", at: at("07:00") } }), TZ)).toBe("Add clock-in at 7:00 AM");
    expect(suggestionLabel(ex({ type: "missing_clock_out", suggestion: { action: "add_out", at: at("15:30") } }), TZ)).toBe("Add clock-out at 3:30 PM");
    expect(suggestionLabel(ex({ type: "scan_sequence", suggestion: { action: "void", punchId: "p" as Id<"punches"> } }), TZ)).toBe("Remove this scan");
    expect(suggestionLabel(ex({ type: "late_arrival" }), TZ)).toBeNull();
  });
});

describe("validation mirrors server rules", () => {
  it("passwords", () => {
    expect(passwordProblem("Short1")).toMatch(/at least 8/);
    expect(passwordProblem("alllowercase1")).toMatch(/uppercase/);
    expect(passwordProblem("NoDigitsHere")).toMatch(/uppercase/);
    expect(passwordProblem("Good-pass1")).toBeNull();
  });
  it("PINs", () => {
    expect(pinProblem("12345")).toBe("Use 6 to 8 digits.");
    expect(pinProblem("123456789")).not.toBeNull();
    expect(pinProblem("12a456")).not.toBeNull();
    expect(pinProblem("482913")).toBeNull();
  });
  it("same-day schedules only (R-SCHED-01)", () => {
    const s = { name: "Day", days: [1], start: "07:00", end: "15:30" };
    expect(scheduleProblem(s)).toBeNull();
    expect(scheduleProblem({ ...s, end: "06:00" })).toMatch(/Overnight/);
    expect(scheduleProblem({ ...s, end: "07:00" })).toMatch(/later/);
    expect(scheduleProblem({ ...s, days: [] })).toMatch(/day/);
    expect(scheduleProblem({ ...s, name: " " })).toMatch(/name/);
  });
  it("export ranges", () => {
    expect(rangeProblem("2026-12-01", "2026-12-31", 31, daysBetween)).toBeNull();
    expect(rangeProblem("2026-12-01", "2027-01-01", 31, daysBetween)).toMatch(/31 days/);
    expect(rangeProblem("2026-12-05", "2026-12-01", 31, daysBetween)).toMatch(/before/);
  });
});

describe("error text", () => {
  it("maps API codes to plain sentences and keeps server text for argument errors", () => {
    expect(errorText(new ConvexError({ code: "LAST_ADMIN", message: "x" }))).toBe("There must always be at least one active admin.");
    expect(errorText(new ConvexError({ code: "INVALID_ARGUMENT", message: "The time is in the future." }))).toBe("The time is in the future.");
    expect(errorText(new Error("fetch failed: network"))).toMatch(/Can't reach the server/);
    expect(errorText("weird")).toBe("Something went wrong. Try again.");
  });
  it("tells a locked or disabled account apart from a wrong password at sign-in (messages as the dev backend sends them)", () => {
    const server = (name: string) =>
      new Error(`[CONVEX A(auth:signIn)] [Request ID: 4728bddaccc82114] Server Error\nUncaught Error: ${name}\n    at retrieveAccount (../../node_modules/@convex-dev/auth/src/server/implementation/index.ts:611:9)`);
    expect(signInErrorText(server("TooManyFailedAttempts"))).toMatch(/^Too many wrong passwords/);
    expect(signInErrorText(server("InvalidSecret"))).toBe("That email and password don't match an account.");
    expect(signInErrorText(server("InvalidAccountId"))).toBe("That email and password don't match an account.");
    expect(signInErrorText(new ConvexError({ code: "FORBIDDEN", message: "This account is turned off. Ask an admin to turn it back on." }))).toMatch(/turned off/);
    expect(signInErrorText(new Error("[Request ID: 1] Server Error"))).toBe("That email and password don't match an account.");
  });
  it("explains camera and model failures", () => {
    expect(cameraErrorText(new DOMException("", "NotAllowedError"))).toMatch(/blocked the camera/);
    expect(cameraErrorText(new DOMException("", "NotFoundError"))).toMatch(/No camera/);
    expect(cameraErrorText(new DOMException("", "NotReadableError"))).toMatch(/Another app/);
    expect(modelErrorText(new Error("MODEL_DIGEST_MISMATCH"))).toMatch(/didn't download correctly/);
    expect(modelErrorText(new Error("boom"))).toMatch(/didn't load/);
  });
});
