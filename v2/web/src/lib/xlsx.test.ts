// .xlsx reader: a workbook written by openpyxl (spec/fixtures/roster/messy-roster.xlsx) end to end through the roster
// parser, and an Excel-shaped one (shared strings, rich text, escapes) built here.
import { strToU8, Zip, ZipDeflate, zipSync } from "fflate";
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

  test("malformed refs never land on negative or NaN positions: they take the next position", () => {
    const sheet = '<worksheet><sheetData>' +
      '<row r="0"><c r="A0" t="inlineStr"><is><t>Name</t></is></c><c r="123" t="inlineStr"><is><t>ID</t></is></c></row>' +
      '<row r="abc"><c r="abc" t="inlineStr"><is><t>Ana Ruiz</t></is></c><c r="B" t="inlineStr"><is><t>E1</t></is></c></row>' +
      '<row><c t="inlineStr"><is><t>Marcus Bell</t></is></c><c><v>1002</v></c></row></sheetData></worksheet>';
    const [s] = readXlsx(book({ "xl/worksheets/sheet1.xml": sheet }));
    expect(s.rows).toEqual([["Name", "ID"], ["Ana Ruiz", "E1"], ["Marcus Bell", "1002"]]);
    expect(Object.keys(s.rows)).toEqual(["0", "1", "2"]);
    for (const r of s.rows) expect(Object.keys(r)).toEqual(r.map((_, i) => String(i)));
  });

  test("an out-of-range character reference is a workbook error, not a RangeError", () => {
    for (const ref of ["&#x110000;", "&#99999999999;"]) {
      const sheet = `<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Ana${ref}</t></is></c></row></sheetData></worksheet>`;
      expect(() => readXlsx(book({ "xl/worksheets/sheet1.xml": sheet }))).toThrow(XlsxError);
    }
    const ok = '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Jos&#xe9; &#128512;</t></is></c></row></sheetData></worksheet>';
    expect(readXlsx(book({ "xl/worksheets/sheet1.xml": ok }))[0].rows).toEqual([["José 😀"]]);
  });

  test("relationship targets with ./ and ../ resolve against xl/", () => {
    const files = {
      "xl/workbook.xml": strToU8('<workbook><sheets><sheet name="A" sheetId="1" r:id="rId1"/><sheet name="B" sheetId="2" r:id="rId2"/></sheets></workbook>'),
      "xl/_rels/workbook.xml.rels": strToU8(
        '<Relationships><Relationship Id="rId1" Target="../xl/worksheets/a.xml"/><Relationship Id="rId2" Target="./worksheets/../worksheets/b.xml"/></Relationships>'),
      "xl/worksheets/a.xml": strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c></row></sheetData></worksheet>'),
      "xl/worksheets/b.xml": strToU8('<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>b</t></is></c></row></sheetData></worksheet>'),
    };
    expect(readXlsx(zipSync(files)).map((s) => [s.name, s.rows])).toEqual([["A", [["a"]]], ["B", [["b"]]]]);
  });

  test("streamed archives (sizes in data descriptors, as some writers make) read the same", () => {
    const parts: Uint8Array[] = [];
    const zip = new Zip((err, chunk) => { if (err) throw err; parts.push(chunk); });
    const sheet = '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Ana Ruiz</t></is></c><c r="B1"><v>10231</v></c></row></sheetData></worksheet>';
    for (const [name, body] of Object.entries(bookFiles({ "xl/worksheets/sheet1.xml": sheet }))) {
      const f = new ZipDeflate(name);
      zip.add(f);
      f.push(body, true);
    }
    zip.end();
    const data = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    parts.reduce((at, p) => (data.set(p, at), at + p.length), 0);
    expect(readXlsx(data)[0].rows).toEqual([["Ana Ruiz", "10231"]]);
  });

  test("the unpacked-size limit is enforced while inflating, whatever the ZIP headers declare", () => {
    const huge = `<worksheet><sheetData>${"<row/>".repeat(12 * 1024 * 1024)}</sheetData></worksheet>`; // 72 MB of XML
    const data = book({ "xl/worksheets/sheet1.xml": huge });
    // Rewrite every declared uncompressed size (local and central headers) to 100 bytes.
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    for (let i = 0; i + 4 <= data.length; i++) {
      const sig = view.getUint32(i, true);
      if (sig === 0x04034b50) view.setUint32(i + 22, 100, true);
      if (sig === 0x02014b50) view.setUint32(i + 24, 100, true);
    }
    expect(() => readXlsx(data)).toThrow("This workbook is too large to import.");
  }, 60_000);

  test("not a workbook: a plain error, not a crash", () => {
    expect(() => readXlsx(strToU8("Name,ID\n"))).toThrow(XlsxError);
    expect(() => readXlsx(zipSync({ "a.txt": strToU8("x") }))).toThrow(/isn't an Excel workbook/);
  });
});

/** A one-sheet workbook ("Sheet1" -> xl/worksheets/sheet1.xml), with any part replaced. */
function bookFiles(parts: Record<string, string>): Record<string, Uint8Array> {
  const files: Record<string, string> = {
    "xl/workbook.xml": '<workbook><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels": '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    ...parts,
  };
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]));
}
const book = (parts: Record<string, string>) => zipSync(bookFiles(parts));
