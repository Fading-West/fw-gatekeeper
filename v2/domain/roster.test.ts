// Roster import parsing and matching (domain/roster.ts): header detection, name forms, numeric IDs, blank rows,
// duplicates, mapping overrides, CSV quoting, pasted cells, and the preview plan.
import { describe, expect, test } from "vitest";
import {
  columnLabels, detectDelimiter, detectMapping, employeeIdOf, extractRows, flipName, idText, parseDelimited, parseText, planImport, stripRoleTags, templateCsv,
  type ExistingWorker, type Grid, type PlanOptions,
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

  test("a placeholder ID (a prefix and a dash, nothing after) is no ID", () => {
    for (const p of ["F-", "x-", "T-", "-", " AB - ", "--"]) expect(employeeIdOf(p)).toBeNull();
    expect(employeeIdOf("F-12")).toBe("F-12");
    expect(employeeIdOf("F-A")).toBe("F-A");
    expect(employeeIdOf("12-")).toBe("12-");
  });

  test("trailing role tags come off names; quoted nicknames and inner parentheses stay", () => {
    expect(stripRoleTags("Quentin Harlow (SL)")).toBe("Quentin Harlow");
    expect(stripRoleTags("Xavi Yuste (AM / Assist. Super)")).toBe("Xavi Yuste");
    expect(stripRoleTags("Alma Pickett (CEO)")).toBe("Alma Pickett");
    expect(stripRoleTags("Alma Pickett (CEO) (Yard)  ")).toBe("Alma Pickett");
    expect(stripRoleTags("Alma Pickett(CEO)")).toBe("Alma Pickett");
    expect(stripRoleTags("(D)")).toBe("");
    expect(stripRoleTags(" ( D ) (X) ")).toBe("");
    expect(stripRoleTags('Bartholomew "Bart" Ashdown Quill')).toBe('Bartholomew "Bart" Ashdown Quill');
    expect(stripRoleTags('Bartholomew "Bart" Ashdown Quill (SL)')).toBe('Bartholomew "Bart" Ashdown Quill');
    expect(stripRoleTags("Ana (Annie) Ruiz")).toBe("Ana (Annie) Ruiz");
    // An all-capitals tag ends the name, with the trade written after it.
    expect(stripRoleTags("Alma Pickett (TL) HVAC")).toBe("Alma Pickett");
    expect(stripRoleTags("Alma Pickett (TL) Dry Wall")).toBe("Alma Pickett");
    expect(stripRoleTags('Bartholomew "Bart" Ashdown Quill (TL) Plumbing')).toBe('Bartholomew "Bart" Ashdown Quill');
    expect(stripRoleTags("Ana (Annie) Ruiz (SL)")).toBe("Ana (Annie) Ruiz");
    expect(stripRoleTags("Ana Ruiz")).toBe("Ana Ruiz");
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
    ["Employee ID #"], ["ID #"], ["Emp ID #"], ["Employee No."], ["Badge #"], ["Badge ID No."], ["Employee Num"], ["Emp. Nbr"], ["ID No"],
  ])("'%s' is the employee ID", (h) => {
    expect(detectMapping([["Name", h]]).columns.employeeId).toBe(1);
  });

  test("headings that are not an ID stay unmapped", () => {
    expect(detectMapping([["Name", "Phone #", "Number", "No."]]).columns).toMatchObject({ name: 0, employeeId: null });
  });

  test.each([["Department"], ["Dept"], ["Team"], ["Area"], ["Station"]])("'%s' is the department", (h) => {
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

  test("role tags come off the name before 'Last, First' flips, and the sheet's text is kept for the preview", () => {
    const grid: Grid = [
      ["", "Employee Name"], ["", "Quentin Harlow (SL)"], ["", "Ruiz, Ana (D)"], ["", '"Bart" Quill'], ["", "(D)"], ["", "Marcus Bell"],
    ];
    expect(rowsOf(grid)).toEqual([
      { line: 2, name: "Quentin Harlow", original: "Quentin Harlow (SL)", employeeId: null, department: "" },
      { line: 3, name: "Ana Ruiz", original: "Ruiz, Ana (D)", employeeId: null, department: "" },
      { line: 4, name: '"Bart" Quill', employeeId: null, department: "" },
      { line: 5, name: "", original: "(D)", employeeId: null, department: "" },
      { line: 6, name: "Marcus Bell", employeeId: null, department: "" },
    ]);
    expect(rowsOf(grid)[4]).not.toHaveProperty("original");
    // First and last name columns lose their tags too.
    expect(rowsOf([["First", "Last"], ["Ana", "Ruiz (SL)"]])).toEqual([{ line: 2, name: "Ana Ruiz", original: "Ana Ruiz (SL)", employeeId: null, department: "" }]);
    // A nickname in the first-name column stays inside the full name (and matches a worker stored that way).
    expect(rowsOf([["First", "Last"], ["Ana (Annie)", "Ruiz"], ["Ana (SL)", "Ruiz"]])).toEqual([
      { line: 2, name: "Ana (Annie) Ruiz", employeeId: null, department: "" },
      { line: 3, name: "Ana Ruiz", original: "Ana (SL) Ruiz", employeeId: null, department: "" },
    ]);
    expect(planImport(rowsOf([["First", "Last"], ["Ana (Annie)", "Ruiz"]]), [W("n1", "Ana (Annie) Ruiz", null, "Paint")], OPTS).rows[0]).toMatchObject({ kind: "unchanged", workerId: "n1" });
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
      ["priya nair", "E1002", ""], // by unique name: gains an ID, keeps department
      ["Grace Liu", "E1012", "electrical"], // unchanged (case only)
      ["Beth Turner", "E1014", "Framing"], // inactive: reactivate, off by default
      ["Sam Lee", null, "Yard"], // two Sam Lees
      ["", "E3000", "Paint"], // no name
    ]), existing, { ...OPTS, departments: ["Paint", "Framing"] });
    expect(rows.map((r) => [r.kind, r.include])).toEqual([
      ["new", true], ["update", true], ["update", true], ["unchanged", false], ["update", false], ["problem", false], ["problem", false],
    ]);
    expect(rows[0]).toMatchObject({ department: "Paint", sendDepartment: "Paint", workerId: null });
    expect(rows[1].changes).toEqual([{ field: "department", from: "Framing", to: "Paint" }]);
    expect(rows[2]).toMatchObject({ workerId: "w2", sendDepartment: null, changes: [{ field: "employeeId", from: "", to: "E1002" }] });
    expect(rows[4]).toMatchObject({ reactivate: true, changes: [{ field: "active", from: "Inactive", to: "Active" }] });
    expect(rows[5].problem).toBe("2 workers are named Sam Lee. Add their employee IDs to the sheet.");
    expect(rows[6].problem).toBe("No name for employee ID E3000.");
    expect(notInSheet.map((w) => w.name)).toEqual(["Sam Lee", "Sam Lee"]);
  });

  test("an ID that belongs to a different existing worker, or a name whose worker has another ID, is a problem", () => {
    const { rows } = planImport(sheet([["Grace Liu", "E1001", "Paint"], ["Marcus Bell", "E9", "Paint"]]), existing, OPTS);
    expect(rows.map((r) => r.problem)).toEqual([
      "Employee ID E1001 belongs to Marcus Bell, but Grace Liu is a different worker.",
      "Marcus Bell already has employee ID E1001. Fix the ID in the sheet, or change it on the worker's page first.",
    ]);
  });

  test("duplicates in the sheet: exact copies skip quietly, conflicting copies stop every copy", () => {
    const { rows } = planImport(sheet([
      ["Nia Okoro", "E7", "Paint"], ["nia okoro", "E7", "paint"], // exact copy
      ["Ana Ruiz", "E8", "Paint"], ["Dee Walker", "E8", "Paint"], // one ID, two people
      ["Lee Park", null, "Paint"], ["Lee Park", null, "Yard"], // one name, no IDs
      ["Marcus Bell", null, "Paint"], ["Marcus Bell", "E1001", "Yard"], // two rows for one worker
    ]), existing, OPTS);
    expect(rows.map((r) => [r.kind, r.problem])).toEqual([
      ["new", null], ["problem", "Same as row 2."],
      ["problem", "Employee ID is on rows 4, 5 with different details. Keep one."], ["problem", "Employee ID is on rows 4, 5 with different details. Keep one."],
      ["problem", "Same name on rows 6, 7 without employee IDs to tell them apart."], ["problem", "Same name on rows 6, 7 without employee IDs to tell them apart."],
      ["problem", "Rows 8 and 9 both match Marcus Bell. Keep one of them."], ["problem", "Rows 8 and 9 both match Marcus Bell. Keep one of them."],
    ]);
  });

  test("an employee ID Excel shortened to its display form is a problem, not a guessed number", () => {
    const { rows } = planImport(sheet([["Sam Okafor", "1.23457E+11", "Yard"], ["Ana Ruiz", "1E02", "Paint"]]), existing, OPTS);
    expect(rows.map((r) => [r.kind, r.employeeId, r.problem])).toEqual([
      ["problem", "1.23457E+11", "Employee ID 1.23457E+11 was shortened by Excel. Save the sheet as .xlsx, or format the ID column as Text, and try again."],
      ["new", "1E02", null],
    ]);
  });

  test("department is optional: a new row without one imports with none; the default applies to new workers only", () => {
    const rows = sheet([["Nia Okoro", null, ""], ["Priya Nair", null, ""]]);
    expect(planImport(rows, existing, OPTS).rows.map((r) => [r.kind, r.department, r.sendDepartment, r.include, r.problem])).toEqual([
      ["new", "", null, true, null], ["unchanged", "Electrical", null, false, null],
    ]);
    expect(planImport(rows, existing, { ...OPTS, defaultDepartment: "framing", departments: ["Framing"] }).rows.map((r) => [r.kind, r.department])).toEqual([
      ["new", "Framing"], ["unchanged", "Electrical"],
    ]);
    // "" is never a department name: blank spellings in the known list change nothing.
    expect(planImport(rows, existing, { ...OPTS, defaultDepartment: "  ", departments: ["", " "] }).rows[0]).toMatchObject({ kind: "new", department: "", sendDepartment: null });
  });

  test("rows with neither a name nor an ID are skipped quietly; a row with an ID but no name is a problem", () => {
    const rows = [
      { line: 2, name: "Ana Ruiz", employeeId: null, department: "" },
      { line: 3, name: "", original: "(D)", employeeId: null, department: "" },
      { line: 4, name: "", employeeId: null, department: "Paint" },
      { line: 5, name: "", original: "(D)", employeeId: "E77", department: "" },
    ];
    const plan = planImport(rows, existing, OPTS);
    expect(plan.skipped).toEqual([3, 4]);
    expect(plan.rows.map((r) => [r.line, r.kind, r.problem])).toEqual([[2, "new", null], [5, "problem", "No name for employee ID E77."]]);
  });

  test("a cleaned name matches the existing worker; the sheet's text rides along for the preview", () => {
    const grid: Grid = [["Name"], ["Marcus Bell (SL)"], ["Nia Okoro (CEO)"]];
    const { rows } = planImport(rowsOf(grid), existing, OPTS);
    expect(rows.map((r) => [r.kind, r.name, r.original, r.workerId])).toEqual([
      ["unchanged", "Marcus Bell", "Marcus Bell (SL)", "w1"], ["new", "Nia Okoro", "Nia Okoro (CEO)", null],
    ]);
  });

  test("role tags are ignored on both sides when matching names; a tag-only difference never renames anyone", () => {
    const stored = [W("a1", "Quentin Harlow (SL)", null, "Framing"), W("a2", "Lena Fischer", null, "Paint")];
    const { rows } = planImport(rowsOf([["Name", "Dept"], ["Quentin Harlow", ""], ["Lena Fischer (SL)", ""], ["quentin  harlow (TL) HVAC", ""]]), stored, OPTS);
    // Row 4 cleans to row 2's name: reported as a copy, so Quentin is still matched once.
    expect(rows.map((r) => [r.line, r.kind, r.workerId])).toEqual([[2, "unchanged", "a1"], [3, "unchanged", "a2"], [4, "problem", null]]);
    const one = planImport(rowsOf([["Name"], ["Quentin Harlow"]]), stored, OPTS).rows[0];
    expect(one).toMatchObject({ kind: "unchanged", workerId: "a1", name: "Quentin Harlow (SL)", department: "Framing", changes: [] });
    const two = planImport(rowsOf([["Name"], ["Lena Fischer (SL)"]]), stored, { ...OPTS, canChangeExisting: false }).rows[0];
    expect(two).toMatchObject({ kind: "unchanged", workerId: "a2", name: "Lena Fischer", department: "Paint", changes: [] });
  });

  test("two existing workers whose names clean to the same name: a problem, not a guess", () => {
    const stored = [W("a1", "Quentin Harlow (SL)", null, "Framing"), W("a2", "Quentin Harlow", null, "Paint")];
    const { rows, notInSheet } = planImport(rowsOf([["Name"], ["Quentin Harlow (TL)"]]), stored, OPTS);
    expect(rows.map((r) => [r.kind, r.problem])).toEqual([["problem", "2 workers are named Quentin Harlow (SL). Add their employee IDs to the sheet."]]);
    expect(notInSheet).toHaveLength(2);
  });

  test("a names-only sheet never changes an existing worker's department and never deactivates anyone", () => {
    const { rows, notInSheet } = planImport(rowsOf([["Name"], ["Marcus Bell"], ["Priya Nair (SL)"], ["Nia Okoro"]]), existing, { ...OPTS, defaultDepartment: "Yard" });
    expect(rows.map((r) => [r.kind, r.department, r.sendDepartment, r.changes])).toEqual([
      ["unchanged", "Framing", null, []], ["unchanged", "Electrical", null, []], ["new", "Yard", "Yard", []],
    ]);
    expect(notInSheet.every((w) => w.active)).toBe(true);
  });

  test("the same name twice without IDs (also once tagged) is reported, never created twice", () => {
    const { rows } = planImport(rowsOf([["Name"], ["Lee Park (SL)"], ["Lee Park"]]), existing, OPTS);
    expect(rows.map((r) => [r.kind, r.problem])).toEqual([
      ["new", null], ["problem", "Same as row 2. If they are two people, add employee IDs to tell them apart."],
    ]);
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
