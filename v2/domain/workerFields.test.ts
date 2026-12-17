import { expect, test } from "vitest";
import { hoursCsv } from "./csv";
import { resolveSchedule } from "./engine";
import { departmentCoverage } from "./today";
import type { Id, ScheduleDef } from "./types";
import { departmentLabel } from "./workerFields";

const date = "2026-12-09";
const team: ScheduleDef = { _id: "team" as Id<"schedules">, active: true, name: "Day", days: [3],
  department: "Assembly", start: "07:00", end: "15:00" };
const general = { ...team, _id: "general" as Id<"schedules">, department: null };

test.each([undefined, null, "", " \t "])("unknown department %s never selects a specific team", department => {
  expect(departmentLabel(department)).toBe("Unknown department");
  expect(resolveSchedule(department, [team], date)).toMatchObject({ kind: "none", schedule: null });
  expect(resolveSchedule(department, [team, general], date)).toMatchObject({ tier: "default", schedule: general });
  expect(resolveSchedule(department, [general, { ...general, _id: team._id }], date)).toMatchObject({ kind: "ambiguous", schedule: null });
  const row = { scheduleId: "general", scheduleName: "Day", start: "07:00", end: "15:00", arrival: "on_time", presence: "in" } as const;
  const groups = departmentCoverage([{ ...row, department }, { ...row, department: "Assembly" }], () => false);
  expect(groups.map(g => [g.department, g.expected])).toEqual([["", 1], ["Assembly", 1]]);
});

test("hours CSV keeps distinct worker IDs and empty cells for missing metadata", () => {
  const row = { factoryDate: date, name: "Synthetic", firstInAt: null, lastOutAt: null, hoursMs: 0, withheld: [], overnightFrom: null };
  const rows = [{}, { employeeId: null, department: null }, { employeeId: " ", department: "  " }]
    .map((fields, i) => ({ ...row, ...fields, workerId: ("w" + i) as Id<"workers"> }));
  expect(hoursCsv(rows, "UTC", "with-worker-ids").split("\r\n").slice(1, 4)).toEqual(
    ["w0", "w1", "w2"].map(id => date + ",,Synthetic,,,,0.00,," + id));
});

test("the default hours export keeps the original eight fields with Note last", () => {
  const rows = [{ factoryDate: date, name: "Same, Name", firstInAt: null, lastOutAt: null, hoursMs: null,
    withheld: ["unclosed_in" as const], overnightFrom: null, workerId: "w1" as Id<"workers"> }];
  const legacy = hoursCsv(rows, "UTC").split("\r\n");
  const extended = hoursCsv(rows, "UTC", "with-worker-ids").split("\r\n");
  expect(legacy[0]).toBe("Date,Employee ID,Name,Department,First in,Last out,Hours,Note");
  expect(legacy[1]).toMatch(/hours withheld$/);
  expect(extended).toEqual([legacy[0] + ",Worker ID", legacy[1] + ",w1", ""]);
});
