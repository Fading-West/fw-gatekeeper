// Workers without a department (stored as ""): create, update and importRoster accept it, the engine gives them the
// default schedules (R-SCHED-02), and Today groups them as one "No department" group listed last (R-ATT-05).
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { RosterImportRow } from "../domain/api";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { addMember, addSchedule, addWorker, codeOf, setup, type T } from "./test.helpers";

const D = "2026-12-09";
const EARLY = Date.parse("2026-12-09T11:00:00Z"); // 05:00 factory time (America/Chicago): new workers are judged today
const LATER = Date.parse("2026-12-09T16:00:00Z"); // 10:00, after both schedules started

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(EARLY);
});
afterEach(() => vi.useRealTimers());

const worker = (t: T, id: Id<"workers">) => t.run((ctx) => ctx.db.get(id));
const shiftOf = (t: T, id: Id<"workers">) =>
  t.run((ctx) => ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", id).eq("factoryDate", D)).unique());
let key = 0;
const row = (a: Partial<RosterImportRow> & { name: string }): RosterImportRow => ({ key: ++key, employeeId: null, department: null, match: null, reactivate: false, ...a });

describe("department is optional", () => {
  test("create stores no department as \"\"; the worker follows the default schedule", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const day = await addSchedule(t, { start: "07:00", end: "15:30" });
    await addSchedule(t, { start: "06:00", end: "14:30", department: "Paint" });
    const a = await admin.as.mutation(api.workers.create, { name: "Ana Ruiz", department: "" });
    const b = await admin.as.mutation(api.workers.create, { name: "Nia Okoro", department: "   " });
    for (const { workerId } of [a, b]) {
      expect((await worker(t, workerId))?.department).toBe("");
      expect((await shiftOf(t, workerId))?.scheduleId).toBe(day);
      const detail = await admin.as.query(api.workers.get, { workerId, date: D });
      expect(detail).toMatchObject({ department: "", assignmentToday: "unique", scheduleToday: { scheduleId: day } });
    }
    // A supervisor can add one too.
    const sup = await addMember(t, "supervisor");
    expect(await codeOf(sup.as.mutation(api.workers.create, { name: "Sam Lee", department: "" }))).toBe("ok");
  });

  test("update clears a department (back to the default schedule) and sets one later", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const day = await addSchedule(t, { start: "07:00", end: "15:30" });
    const paint = await addSchedule(t, { start: "06:00", end: "14:30", department: "Paint" });
    const { workerId } = await admin.as.mutation(api.workers.create, { name: "Ana Ruiz", department: "Paint" });
    expect((await shiftOf(t, workerId))?.scheduleId).toBe(paint);
    await admin.as.mutation(api.workers.update, { workerId, department: "  " });
    expect((await worker(t, workerId))?.department).toBe("");
    expect((await shiftOf(t, workerId))?.scheduleId).toBe(day);
    await admin.as.mutation(api.workers.update, { workerId, department: "Paint" });
    expect((await worker(t, workerId))?.department).toBe("Paint");
    expect((await shiftOf(t, workerId))?.scheduleId).toBe(paint);
    // R-AUTH-01 is unchanged: a supervisor may save the same (empty) value, not change it.
    await admin.as.mutation(api.workers.update, { workerId, department: "" });
    const sup = await addMember(t, "supervisor");
    expect(await codeOf(sup.as.mutation(api.workers.update, { workerId, department: "" }))).toBe("ok");
    expect(await codeOf(sup.as.mutation(api.workers.update, { workerId, department: "Paint" }))).toBe("FORBIDDEN");
  });

  test("importRoster creates workers without a department; a matched worker's department stays when the row has none", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const marcus = await addWorker(t, { name: "Marcus Bell", department: "Framing" });
    const res = await admin.as.mutation(api.workers.importRoster, {
      rows: [row({ name: "Ana Ruiz" }), row({ name: "Nia Okoro", department: "  " }), row({ name: "Marcus Bell", match: marcus })],
    });
    expect(res.map((r) => r.status)).toEqual(["created", "created", "unchanged"]);
    const all = await t.run((ctx) => ctx.db.query("workers").collect());
    expect(all.map((w) => [w.name, w.department]).sort()).toEqual([["Ana Ruiz", ""], ["Marcus Bell", "Framing"], ["Nia Okoro", ""]]);
    // Re-importing the same rows changes nothing.
    const again = await admin.as.mutation(api.workers.importRoster, { rows: [row({ name: "Ana Ruiz", match: res[0].workerId }), row({ name: "Nia Okoro", match: res[1].workerId })] });
    expect(again.map((r) => r.status)).toEqual(["unchanged", "unchanged"]);
  });

  test("importRoster ignores role tags on both sides: no duplicate, no rename, no department change", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    const tagged = await addWorker(t, { name: "Quentin Harlow (SL)", department: "Framing" });
    const plain = await addWorker(t, { name: "Lena Fischer", department: "" });
    const before = await t.run((ctx) => ctx.db.query("workers").collect());
    // The dashboard sends cleaned names; a stored tag still matches, and the reverse too (a client sending a tag).
    const res = await admin.as.mutation(api.workers.importRoster, {
      rows: [row({ name: "Quentin Harlow", match: tagged }), row({ name: "Lena Fischer (SL)", match: plain }), row({ name: "quentin harlow" })],
    });
    // A row planned as new whose cleaned name already exists is that worker (already as asked), never a second one.
    expect(res.map((r) => [r.status, r.workerId])).toEqual([["unchanged", tagged], ["unchanged", plain], ["unchanged", tagged]]);
    const after = await t.run((ctx) => ctx.db.query("workers").collect());
    expect(after).toEqual(before);
  });

  test("importRoster: two existing workers that clean to the same name are a problem, never a guess or a new worker", async () => {
    const t = setup();
    const admin = await addMember(t, "admin");
    await addWorker(t, { name: "Quentin Harlow (SL)", department: "Framing" });
    await addWorker(t, { name: "Quentin Harlow", department: "Paint" });
    const [res] = await admin.as.mutation(api.workers.importRoster, { rows: [row({ name: "Quentin Harlow" })] });
    expect(res).toMatchObject({ status: "skipped", workerId: null, message: "2 workers are named Quentin Harlow (SL). Add their employee IDs to the sheet." });
    expect(await t.run((ctx) => ctx.db.query("workers").collect())).toHaveLength(2);
  });

  test("Today: workers without a department are one group (department \"\"), listed after every named department", async () => {
    vi.setSystemTime(LATER);
    const t = setup();
    const admin = await addMember(t, "admin");
    await addSchedule(t, { start: "07:00", end: "15:30" });
    await addSchedule(t, { start: "06:00", end: "14:30", department: "Paint" });
    for (const department of ["", "", "Framing", "Paint"]) await addWorker(t, { department });
    await t.mutation(internal.engine.recomputeBatch, { dates: [D], cursor: null });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const today = await admin.as.query(api.today.get, { date: D });
    // Everyone is missing; the no-department group has the most, and still comes last.
    expect(today.departments.map((d) => [d.department, d.scheduleName, d.expected, d.missing])).toEqual([
      ["Framing", "07:00-15:30", 1, 1], ["Paint", "06:00-14:30", 1, 1], ["", "07:00-15:30", 2, 2],
    ]);
    expect(today.workers.filter((w) => w.department === "")).toHaveLength(2);
  });
});
