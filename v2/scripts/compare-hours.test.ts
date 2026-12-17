// Hours reconciliation helper (docs/CUTOVER.md): v1 hours CSV parsing and the worker-day comparison. Synthetic data only.
import { describe, expect, test } from "vitest";
import { compareHours, parseCsv, readV1Csv, toCsv, type V2Hours } from "./compare-hours";

// Shaped like v1 buildHoursExportCSV (src/lib/attendance-export.ts), including a formula-guarded name.
const V1 = [
  "Worker,Department,First In,Last Out,Hours,Note,Worker ID,Employee ID",
  "Ana Testa,Framing,2026-12-09T07:00:00,2026-12-09T15:30:00,8.50,,w_ana,E100",
  '"Ben, Sample",Paint,2026-12-09T07:00:00,,,"repeated clock-in before clock-out",w_ben,E101',
  "'=Cy,Framing,2026-12-09T07:00:00,2026-12-09T15:00:00,8.00,,w_cy,",
  "Dee Duplicate,Paint,2026-12-09T07:00:00,2026-12-09T11:00:00,4.00,,w_dee,",
].join("\n");

const v2 = (legacyId: string | null, hours: number | null, withheld: string[] = []): V2Hours => ({
  factoryDate: "2026-12-09", workerId: `id_${legacyId ?? "x"}`, legacyId, name: legacyId ?? "Vee Only", employeeId: null,
  hoursMs: hours === null ? null : hours * 3_600_000, withheld,
});

describe("compare-hours", () => {
  test("parses quoted CSV cells and v1's formula guard", () => {
    expect(parseCsv('a,"b ""q"", c"\r\n1,2\n')).toEqual([["a", 'b "q", c'], ["1", "2"]]);
    const rows = readV1Csv(V1, "2026-12-09");
    expect(rows.map((r) => [r.workerId, r.name, r.hours])).toEqual([["w_ana", "Ana Testa", 8.5], ["w_ben", "Ben, Sample", null], ["w_cy", "=Cy", 8], ["w_dee", "Dee Duplicate", 4]]);
    expect(() => readV1Csv("Worker,Hours\n", "2026-12-09")).toThrow(/Note/);
  });

  test("matches worker-days by v1 id and flags every difference", () => {
    const rows = compareHours(readV1Csv(V1, "2026-12-09"), [
      v2("w_ana", 8.5), v2("w_ben", null, ["repeated_in"]), v2("w_cy", 8.25), v2(null, 3),
    ]);
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(by["Ana Testa"]).toMatchObject({ status: "match", diff: 0 });
    expect(by["Ben, Sample"]).toMatchObject({ status: "match", v1: null, v2: null, note: "v1: repeated clock-in before clock-out; v2 withheld: repeated_in; review employee ID (V2: blank)" });
    expect(by["=Cy"]).toMatchObject({ status: "differs", diff: 0.25 });
    expect(by["Dee Duplicate"]).toMatchObject({ status: "only in v1", v1: 4 });
    expect(by["Vee Only"]).toMatchObject({ status: "only in v2", v2: 3 });
    expect(toCsv(rows, "with-worker-ids").split("\n")[0]).toBe("Date,Worker,Employee ID,v1 hours,v2 hours,v2 - v1,Status,Note,V1 Worker ID,V2 Worker ID");
  });

  test("compares elapsed milliseconds at the precision used by the exported hours", () => {
    const rows = readV1Csv(V1.split("\n")[0] + "\n"
      + "Ana Testa,Framing,2026-12-09T07:00:00,2026-12-09T07:00:54,0.01,,w_ana,E100", "2026-12-09");
    const shift = { ...v2("w_ana", 0), hoursMs: 54_000 };

    expect(compareHours(rows, [shift])).toEqual([expect.objectContaining({ status: "match", v1: 0.01, v2: 0.01, diff: 0 })]);
    expect(compareHours(rows, [{ ...shift, hoursMs: 54_001 }])).toEqual([expect.objectContaining({ status: "differs", diff: 0.01 })]);
  });
});

test("namesakes reconcile without either optional column and refuse ambiguous internal keys", () => {
  const rows = readV1Csv("Worker,Hours,Note,Worker ID\nSample,8,,a\nSample,7,,b", "2026-12-09");
  const compared = compareHours(rows, [v2("b", 7), v2("a", 8)]);
  expect(compared.map(r => [r.status, r.employeeId, r.v1WorkerId, r.v2WorkerId])).toEqual([
    ["match", "", "a", "id_a"], ["match", "", "b", "id_b"],
  ]);
  expect(toCsv(compared, "with-worker-ids")).toContain(",a,id_a");
  expect(() => compareHours([rows[0], rows[0]], [])).toThrow(/duplicate/);
  expect(() => compareHours([{ ...rows[0], workerId: "" }], [])).toThrow(/Missing/);
  expect(() => compareHours(rows, [v2("a", 7), v2("a", 8)])).toThrow(/duplicate/);
});

test("an ID transfer cannot give two matching workers the same label or hide a discrepancy", () => {
  const v1 = readV1Csv("Worker,Hours,Note,Worker ID,Employee ID\nSame,8,,a,E101\nSame,8,,b,", "2026-12-09");
  const rows = compareHours(v1, [v2("a", 8), { ...v2("b", 8), employeeId: "E101" }]);
  expect(rows.map(r => [r.status, r.employeeId, r.identityWarning])).toEqual([["match", "E101", true], ["match", "", true]]);
  const legacy = parseCsv(toCsv(rows));
  const extended = parseCsv(toCsv(rows, "with-worker-ids"));
  expect(legacy[0].join(",")).toBe("Date,Worker,Employee ID,v1 hours,v2 hours,v2 - v1,Status,Note");
  expect(legacy[2][7]).toContain("E101");
  expect(legacy.every(row => row.length === 8)).toBe(true);
  expect(extended.every(row => row.length === 10)).toBe(true);
  expect(extended.map(row => row.slice(0, 8))).toEqual(legacy);
  const noIds = readV1Csv("\uFEFFWorker,Hours,Note,Worker ID\nSame,8,,b", "2026-12-09");
  expect(compareHours(noIds, [{ ...v2("b", 8), employeeId: "007" }])[0]).toMatchObject({ employeeId: "", identityWarning: false });
});

test("literal apostrophes survive V1 reconciliation, ambiguous formula guards require review", () => {
  const compare = (raw: string, current: string) => compareHours(
    readV1Csv("Worker,Hours,Note,Worker ID,Employee ID\n'Oak,1,,a," + raw, "2026-12-09"),
    [{ ...v2("a", 1), employeeId: current }])[0];
  expect(compare("'0007", "0007")).toMatchObject({ name: "'Oak", employeeId: "'0007", identityWarning: true });
  expect(compare("'0007", "'0007")).toMatchObject({ employeeId: "'0007", identityWarning: false });
  for (const id of ["'=7", "'+7", "'＠CODE", "'  -7"]) {
    expect(compare(id, id)).toMatchObject({ employeeId: id, identityWarning: true, note: expect.stringContaining("ambiguous") });
    expect(compare(id, id.slice(1))).toMatchObject({ identityWarning: true });
  }
});
