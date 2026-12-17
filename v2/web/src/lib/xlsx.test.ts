// .xlsx reader: a workbook written by openpyxl (spec/fixtures/roster/messy-roster.xlsx) end to end through the roster
// parser, and an Excel-shaped one (shared strings, rich text, escapes) built here.
import { strToU8, zipSync } from "fflate";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { detectMapping, extractRows, planImport } from "../../../domain/roster";
import { readXlsx, XlsxError } from "./xlsx";

const FIXTURE = new URL("../../../spec/fixtures/roster/messy-roster.xlsx", import.meta.url);

describe("readXlsx", () => {
  test("messy roster fixture: sheets, positions, numbers as text, then rows and a plan", () => {
    const sheets = readXlsx(new Uint8Array(readFileSync(FIXTURE)));
    expect(sheets.map((s) => [s.name, s.hidden])).toEqual([["Roster", false], ["Notes", false]]);
    const grid = sheets[0].rows;
    expect(grid[0]).toEqual(["Main Plant - Employee Roster"]);
    expect(grid[2]).toEqual([]);
    expect(grid[4]).toEqual(["1001", "Bell, Marcus", "Paint", "45355"]);
    expect(grid[10][0]).toBe("123456789012");

    const m = detectMapping(grid);
    expect(m).toEqual({ headerRow: 3, columns: { name: 1, first: null, last: null, employeeId: 0, department: 2 } });
    const rows = extractRows(grid, m);
    expect(rows).toEqual([
      { line: 5, name: "Marcus Bell", employeeId: "1001", department: "Paint" },
      { line: 6, name: "Rosa Delgado", employeeId: "1015", department: "Paint" },
      { line: 8, name: "Linh Nguyen", employeeId: "1016", department: "framing" },
      { line: 9, name: "Jae Park", employeeId: "1017", department: "Paint & Finish" },
      { line: 10, name: "Rosa Delgado", employeeId: "1015", department: "Paint" },
      { line: 11, name: "Sam Okafor", employeeId: "123456789012", department: "Yard" },
      { line: 12, name: "Kate O'Brien", employeeId: null, department: "" },
      { line: 13, name: "Omar Haddad", employeeId: "1019", department: "Paint" },
    ]);
    const plan = planImport(rows, [{ workerId: "w1", name: "Marcus Bell", employeeId: "1001", department: "Framing", active: true }], {
      defaultDepartment: "Yard", canChangeExisting: true, departments: ["Framing", "Paint"],
    });
    expect(plan.rows.map((r) => [r.line, r.kind, r.department])).toEqual([
      [5, "update", "Paint"], [6, "new", "Paint"], [8, "new", "Framing"], [9, "new", "Paint & Finish"], [10, "problem", "Paint"],
      [11, "new", "Yard"], [12, "new", "Yard"], [13, "new", "Paint"],
    ]);
  });

  test("Excel-shaped workbook: shared strings, rich text runs, phonetic runs, escapes, hidden sheet, missing cell refs", () => {
    const files = {
      "[Content_Types].xml": strToU8("<Types/>"),
      "xl/workbook.xml": strToU8(
        '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
        '<sheet name="Hidden" sheetId="2" state="hidden" r:id="rId2"/><sheet name="Staff &amp; Crew" sheetId="1" r:id="rId1"/></sheets></workbook>'),
      "xl/_rels/workbook.xml.rels": strToU8(
        '<Relationships><Relationship Id="rId1" Type="ws" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="ws" Target="/xl/worksheets/sheet2.xml"/></Relationships>'),
      "xl/sharedStrings.xml": strToU8(
        '<sst count="4"><si><t>Employee ID</t></si><si><t xml:space="preserve"> Full name </t></si>' +
        '<si><r><rPr><b/></rPr><t>Ruiz, </t></r><r><t>Ana</t></r><rPh><t>ルイス</t></rPh></si><si><t>Line_x000D_two</t></si></sst>'),
      "xl/worksheets/sheet1.xml": strToU8(
        '<x:worksheet xmlns:x="main"><x:sheetData><x:row r="1"><x:c r="A1" t="s"><x:v>0</x:v></x:c><x:c r="B1" t="s"><x:v>1</x:v></x:c></x:row>' +
        '<x:row r="3"><x:c r="A3"><x:v>1.0E3</x:v></x:c><x:c t="s"><x:v>2</x:v></x:c><x:c r="D3" t="s"><x:v>3</x:v></x:c><x:c r="E3" t="b"><x:v>1</x:v></x:c></x:row>' +
        '</x:sheetData></x:worksheet>'),
      "xl/worksheets/sheet2.xml": strToU8("<worksheet><sheetData/></worksheet>"),
    };
    const sheets = readXlsx(zipSync(files));
    expect(sheets.map((s) => [s.name, s.hidden])).toEqual([["Hidden", true], ["Staff & Crew", false]]);
    expect(sheets[1].rows).toEqual([["Employee ID", " Full name "], [], ["1000", "Ruiz, Ana", "", "Line\rtwo", "TRUE"]]);
    expect(extractRows(sheets[1].rows, detectMapping(sheets[1].rows))).toEqual([{ line: 3, name: "Ana Ruiz", employeeId: "1000", department: "" }]);
  });

  test("not a workbook: a plain error, not a crash", () => {
    expect(() => readXlsx(strToU8("Name,ID\n"))).toThrow(XlsxError);
    expect(() => readXlsx(zipSync({ "a.txt": strToU8("x") }))).toThrow(/isn't an Excel workbook/);
  });
});
