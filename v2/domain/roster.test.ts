// Roster import parsing and matching (domain/roster.ts): header detection, name forms, numeric IDs, blank rows,
// duplicates, mapping overrides, CSV quoting, pasted cells, and the preview plan.
import { describe, expect, test } from "vitest";
import {
  columnLabels, detectDelimiter, detectMapping, employeeIdOf, extractRows, flipName, idText, matchWorker, parseDelimited, parseText, planImport,
  SAME_NAME, templateCsv, type ExistingWorker, type Grid, type PlanOptions,
} from "./roster";

const rowsOf = (grid: Grid) => extractRows(grid, detectMapping(grid));
const OPTS: PlanOptions = { defaultDepartment: "", canChangeExisting: true, departments: [] };
const W = (workerId: string, name: string, employeeId: string | null, department: string, active = true): ExistingWorker =>
  ({ workerId, name, employeeId, department, active });

describe("delimited text", () => {
  test("CSV quoting: commas, doubled quotes, line breaks inside quotes, CRLF, BOM", () => {
    const csv = '\ufeffName,Employee ID,Department\r\n"Ruiz, Ana",E1,"Paint ""A"""\r\n"Line\nBreak",E2,Yard\r\n';
    expect(parseText(csv, "file")).toEqual([
      ["Name", "Employee ID", "Department"], ["Ruiz, Ana", "E1", 'Paint "A"'], ["Line\nBreak", "E2", "Yard"],
    ]);
  });

  test("semicolon CSV (European Excel) is detected from the first line", () => {
    expect(parseText("Name;Dept\nAna Ruiz;Paint", "file")).toEqual([["Name", "Dept"], ["Ana Ruiz", "Paint"]]);
  });

  test("a file's delimiter is the one that splits its rows most consistently, outside quotes", () => {
    // One stray tab inside a CSV cell does not make the file TSV.
    expect(detectDelimiter("Name,ID,Dept\nAna Ruiz,1001,Paint\tA\nMarcus Bell,1002,Yard\n", "file")).toBe(",");
    // A title row above a semicolon CSV, with commas inside names and a quoted semicolon.
    const semi = 'Main Plant, Roster\nName;ID;Dept\n"Ruiz, Ana";1001;Paint\n"Bell, Marcus";1002;"Yard;North"\n';
    expect(detectDelimiter(semi, "file")).toBe(";");
    expect(parseText(semi, "file")[3]).toEqual(["Bell, Marcus", "1002", "Yard;North"]);
    // Commas inside every quoted cell of a comma CSV don't count.
    expect(detectDelimiter('Name,Dept\n"Ruiz; Ana",Paint\n"Bell; Marcus",Yard\n', "file")).toBe(",");
    expect(detectDelimiter("Name\tID\nAna Ruiz\t1001\nMarcus Bell\t1002\n", "file")).toBe("\t");
    // Pasted cells stay TSV whatever else they hold.
    expect(detectDelimiter("Ruiz, Ana;1001\nBell, Marcus;1002", "paste")).toBe("\t");
  });

  test("pasted Excel cells split on tabs; a pasted list without tabs keeps 'Last, First' in one cell", () => {
    expect(parseText("Name\tID\nAna Ruiz\t1001\n", "paste")).toEqual([["Name", "ID"], ["Ana Ruiz", "1001"]]);
    expect(parseText("Ruiz, Ana\nBell, Marcus", "paste")).toEqual([["Ruiz, Ana"], ["Bell, Marcus"]]);
    expect(parseDelimited('"a\tb"\tc', "\t")).toEqual([["a\tb", "c"]]);
  });
});

describe("cells", () => {
  test("text IDs are kept as written: never read as numbers, leading zeros kept", () => {
    // Text cells (CSV, paste, .xlsx strings) that look like scientific notation are real IDs.
    expect(idText("1E02")).toBe("1E02");
    expect(idText("0E123")).toBe("0E123");
    expect(employeeIdOf("1e02")).toBe("1E02");
    expect(idText(" 007 ")).toBe("007");
    expect(employeeIdOf(" e-12 ")).toBe("E-12");
    expect(employeeIdOf("  ")).toBeNull();
  });

  test("'Last, First' names flip; suffixes and plain names do not", () => {
    expect(flipName("Ruiz,  Ana")).toBe("Ana Ruiz");
    expect(flipName("Ruiz Lopez, Ana Maria")).toBe("Ana Maria Ruiz Lopez");
    expect(flipName("John Smith, Jr.")).toBe("John Smith, Jr.");
    expect(flipName("Ana Ruiz")).toBe("Ana Ruiz");
  });
});

describe("columns", () => {
  test("finds the heading row below title rows and maps common names case/space/punctuation-insensitively", () => {
    const grid: Grid = [
      ["Fading West Roster"], ["Printed 12/1/2026"], [],
      ["", "EMP #", "Employee Name", "Dept."],
      ["", "1001", "Ana  Ruiz", " Framing "],
    ];
    const m = detectMapping(grid);
    expect(m).toEqual({ headerRow: 3, columns: { name: 2, first: null, last: null, employeeId: 1, department: 3 } });
    expect(extractRows(grid, m)).toEqual([{ line: 5, name: "Ana Ruiz", employeeId: "1001", department: "Framing" }]);
    expect(columnLabels(grid, 3)).toEqual(["Column A", "EMP # (column B)", "Employee Name (column C)", "Dept. (column D)"]);
  });

  test.each([
    ["Employee ID"], ["ID"], ["Badge"], ["Employee number"], ["Clock number"], ["Emp #"], ["emp_no"],
  ])("'%s' is the employee ID", (h) => {
    expect(detectMapping([["Name", h]]).columns.employeeId).toBe(1);
  });

  test.each([["Department"], ["Dept"], ["Team"], ["Area"]])("'%s' is the department", (h) => {
    expect(detectMapping([["Worker", h]]).columns).toMatchObject({ name: 0, department: 1 });
  });

  test("first + last name columns merge; a full-name column wins when filled", () => {
    const grid: Grid = [["Last Name", "First Name", "Badge"], ["Ruiz", "Ana", "7"], ["Bell", "Marcus", ""]];
    expect(rowsOf(grid)).toEqual([
      { line: 2, name: "Ana Ruiz", employeeId: "7", department: "" },
      { line: 3, name: "Marcus Bell", employeeId: null, department: "" },
    ]);
  });

  test("blank rows are skipped; a names-only list without headings needs no mapping", () => {
    const grid = parseText("Ruiz, Ana\n\n  \nMarcus   Bell\n", "paste");
    expect(rowsOf(grid)).toEqual([
      { line: 1, name: "Ana Ruiz", employeeId: null, department: "" },
      { line: 4, name: "Marcus Bell", employeeId: null, department: "" },
    ]);
  });

  test("headingless cells: the ID-like column, the name column, and a repetitive text column as department", () => {
    const grid: Grid = [["1001", "Ana Ruiz", "Paint"], ["1002", "Marcus Bell", "Paint"], ["1003", "Dee Walker", "Paint"], ["1004", "Sam Lee", "Yard"]];
    expect(detectMapping(grid)).toEqual({ headerRow: -1, columns: { name: 1, first: null, last: null, employeeId: 0, department: 2 } });
  });

  test("a mapping override changes which columns are read", () => {
    const grid: Grid = [["Name", "Team", "Area"], ["Ana Ruiz", "Blue", "Paint"]];
    const m = detectMapping(grid);
    expect(extractRows(grid, m)[0].department).toBe("Blue");
    expect(extractRows(grid, { ...m, columns: { ...m.columns, department: 2 } })[0].department).toBe("Paint");
    expect(extractRows(grid, { ...m, columns: { ...m.columns, department: null } })[0].department).toBe("");
  });
});

describe("planImport", () => {
  const existing = [
    W("w1", "Marcus Bell", "E1001", "Framing"),
    W("w2", "Priya Nair", null, "Electrical"),
    W("w3", "Beth Turner", "E1014", "Framing", false),
    W("w4", "Sam Lee", null, "Yard"),
    W("w5", "Sam Lee", null, "Paint"),
    W("w6", "Grace Liu", "E1012", "Electrical"),
  ];
  const sheet = (rows: Array<[string, string | null, string]>) => rows.map(([name, employeeId, department], i) => ({ line: i + 2, name, employeeId, department }));

  test("groups rows: new, update (old -> new), unchanged, reactivation (opt-in) and problems", () => {
    const { rows, notInSheet } = planImport(sheet([
      ["Nia Okoro", "E2001", "paint"], // new; department spelled as known
      ["Marcus Bell", "E1001", "Paint"], // by ID: department change
      ["priya nair", "E1002", ""], // a namesake without the ID: checked by hand, never matched
      ["Grace Liu", "E1012", "electrical"], // unchanged (case only)
      ["Beth Turner", "E1014", "Framing"], // inactive: reactivate, off by default
      ["Sam Lee", null, "Yard"], // two Sam Lees
      ["", "E3000", "Paint"], // no name
    ]), existing, { ...OPTS, departments: ["Paint", "Framing"] });
    expect(rows.map((r) => [r.kind, r.include])).toEqual([
      ["new", true], ["update", true], ["problem", false], ["unchanged", false], ["update", false], ["problem", false], ["problem", false],
    ]);
    expect(rows[0]).toMatchObject({ department: "Paint", sendDepartment: "Paint", workerId: null });
    expect(rows[1].changes).toEqual([{ field: "department", from: "Framing", to: "Paint" }]);
    expect(rows[2]).toMatchObject({ problem: SAME_NAME, workerId: null, reactivate: false, changes: [] });
    expect(rows[4]).toMatchObject({ reactivate: true, changes: [{ field: "active", from: "Inactive", to: "Active" }] });
    expect(rows[5].problem).toBe("2 workers are named Sam Lee. Add their employee IDs to the sheet.");
    expect(rows[6].problem).toBe("No name for employee ID E3000.");
    expect(notInSheet.map((w) => w.name)).toEqual(["Priya Nair", "Sam Lee", "Sam Lee"]);
  });

  test("an ID that belongs to a different existing worker, or a name whose worker has another ID, is a problem", () => {
    const { rows } = planImport(sheet([["Grace Liu", "E1001", "Paint"], ["Marcus Bell", "E9", "Paint"]]), existing, OPTS);
    expect(rows.map((r) => r.problem)).toEqual([
      "Employee ID E1001 belongs to Marcus Bell, but Grace Liu is a different worker.",
      SAME_NAME,
    ]);
    expect(rows.map((r) => r.workerId)).toEqual([null, null]);
  });

  test("a name alone never identifies a worker: namesake rows are problems with no change planned", () => {
    const { rows, notInSheet } = planImport(sheet([
      ["Priya Nair", null, "Paint"], // active namesake, no ID either side
      ["PRIYA  NAIR", "E1002", ""], // an ID nobody has, on a namesake without one
      ["Beth Turner", null, "Paint"], // inactive namesake: never reactivated by name
      ["Grace Liu", "E9999", "Paint"], // namesake with a different ID
      ["Marcus Bell", "E1001", "Paint"], // the ID matches: still an update
      ["Nia Okoro", null, "Paint"], // nobody by that name: new
    ]), existing, OPTS);
    expect(rows.map((r) => [r.kind, r.problem, r.workerId, r.include])).toEqual([
      ["problem", SAME_NAME, null, false], ["problem", SAME_NAME, null, false], ["problem", SAME_NAME, null, false],
      ["problem", SAME_NAME, null, false], ["update", null, "w1", true], ["new", null, null, true],
    ]);
    expect(rows.slice(0, 4).every((r) => r.changes.length === 0 && !r.reactivate)).toBe(true);
    expect(notInSheet.map((w) => w.workerId)).toEqual(["w6", "w2", "w4", "w5"]);
  });

  test("matchWorker: an ID match wins; a namesake with no ID match or a different ID never matches", () => {
    const all = [W("w1", "Marcus Bell", "E1001", "Framing"), W("w2", "Priya Nair", null, "Electrical")];
    const lookup = {
      byId: (id: string) => all.find((w) => w.employeeId === id) ?? null,
      byName: (k: string) => all.filter((w) => w.name.toLowerCase() === k),
    };
    expect(matchWorker({ name: "marcus bell", employeeId: "E1001" }, lookup)).toEqual({ kind: "match", worker: all[0], by: "id" });
    expect(matchWorker({ name: "Marcus Bell", employeeId: "E2" }, lookup)).toEqual({ kind: "problem", message: SAME_NAME });
    expect(matchWorker({ name: "Marcus Bell", employeeId: null }, lookup)).toEqual({ kind: "problem", message: SAME_NAME });
    expect(matchWorker({ name: "Priya Nair", employeeId: null }, lookup)).toEqual({ kind: "problem", message: SAME_NAME });
    expect(matchWorker({ name: "Priya Nair", employeeId: "E5" }, lookup)).toEqual({ kind: "problem", message: SAME_NAME });
    expect(matchWorker({ name: "Nia Okoro", employeeId: null }, lookup)).toEqual({ kind: "new" });
  });

  test("duplicates in the sheet: exact copies skip quietly, conflicting copies stop every copy", () => {
    const { rows } = planImport(sheet([
      ["Nia Okoro", "E7", "Paint"], ["nia okoro", "E7", "paint"], // exact copy
      ["Ana Ruiz", "E8", "Paint"], ["Dee Walker", "E8", "Paint"], // one ID, two people
      ["Lee Park", null, "Paint"], ["Lee Park", null, "Yard"], // one name, no IDs
      ["Marcus Bell", null, "Paint"], ["Marcus Bell", "E1001", "Yard"], // a namesake row, and the worker's own row by ID
    ]), existing, OPTS);
    expect(rows.map((r) => [r.kind, r.problem])).toEqual([
      ["new", null], ["problem", "Same as row 2."],
      ["problem", "Employee ID is on rows 4, 5 with different details. Keep one."], ["problem", "Employee ID is on rows 4, 5 with different details. Keep one."],
      ["problem", "Same name on rows 6, 7 without employee IDs to tell them apart."], ["problem", "Same name on rows 6, 7 without employee IDs to tell them apart."],
      ["problem", SAME_NAME], ["update", null],
    ]);
  });

  test("an employee ID Excel shortened to its display form is a problem, not a guessed number", () => {
    const { rows } = planImport(sheet([["Sam Okafor", "1.23457E+11", "Yard"], ["Ana Ruiz", "1E02", "Paint"]]), existing, OPTS);
    expect(rows.map((r) => [r.kind, r.employeeId, r.problem])).toEqual([
      ["problem", "1.23457E+11", "Employee ID 1.23457E+11 was shortened by Excel. Save the sheet as .xlsx, or format the ID column as Text, and try again."],
      ["new", "1E02", null],
    ]);
  });

  test("a department is optional; the department for rows without one applies to new workers only", () => {
    const rows = sheet([["Nia Okoro", null, ""], ["Grace Liu", "E1012", ""]]);
    expect(planImport(rows, existing, OPTS).rows.map((r) => [r.kind, r.problem, r.department, r.sendDepartment, r.include])).toEqual([
      ["new", null, "", null, true], ["unchanged", null, "Electrical", null, false],
    ]);
    expect(planImport(rows, existing, { ...OPTS, defaultDepartment: "framing", departments: ["Framing"] }).rows.map((r) => [r.kind, r.department])).toEqual([
      ["new", "Framing"], ["unchanged", "Electrical"],
    ]);
    expect(planImport(rows, existing, OPTS).rows[0].needsDepartment).toBe(false);
  });

  test("a department new to v2 keeps one spelling: the sheet's first, ignoring case and spaces", () => {
    const rows = sheet([["Ana Ruiz", null, "Plumbing"], ["Ken Ito", null, "plumbing "], ["Nia Okoro", null, "PLUMBING"], ["Jo Park", null, ""]]);
    expect(planImport(rows, existing, OPTS).rows.map((r) => r.department)).toEqual(["Plumbing", "Plumbing", "Plumbing", ""]);
    expect(planImport(rows, existing, { ...OPTS, defaultDepartment: "plumbing" }).rows.map((r) => r.department)).toEqual(["Plumbing", "Plumbing", "Plumbing", "Plumbing"]);
    // A department v2 already knows keeps v2's spelling.
    expect(planImport(sheet([["Ana Ruiz", null, "paint"]]), existing, { ...OPTS, departments: ["Paint"] }).rows[0].department).toBe("Paint");
  });

  test("supervisors: changes to existing workers are problems; new and unchanged rows are fine", () => {
    const { rows } = planImport(sheet([["Marcus Bell", "E1001", "Paint"], ["Grace Liu", "E1012", "Electrical"], ["Nia Okoro", null, "Paint"]]), existing, { ...OPTS, canChangeExisting: false });
    expect(rows.map((r) => r.kind)).toEqual(["problem", "unchanged", "new"]);
    expect(rows[0].problem).toMatch(/Only an admin can change/);
  });
});

test("template CSV has the expected headings", () => {
  expect(templateCsv()).toBe("Name,Employee ID,Department\r\n");
  expect(detectMapping(parseText(templateCsv(), "file"))).toMatchObject({ headerRow: 0, columns: { name: 0, employeeId: 1, department: 2 } });
});
