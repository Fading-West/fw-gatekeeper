import { afterEach, describe, expect, it, vi } from "vitest";
import type { HoursRow, Id } from "../../../domain";
import { csvField, downloadCsv, hoursCsv, toCsv } from "./csv";

const row = (over: Partial<HoursRow>): HoursRow => ({
  factoryDate: "2026-12-09",
  workerId: "w1" as Id<"workers">,
  employeeId: "E1",
  name: "Ana Ruiz",
  department: "Framing",
  firstInAt: Date.parse("2026-12-09T12:55:00Z"),
  lastOutAt: Date.parse("2026-12-09T21:32:00Z"),
  hoursMs: (8 * 60 + 37) * 60_000,
  withheld: [],
  overnightFrom: null,
  ...over,
});

describe("csvField", () => {
  it("neutralizes formula-like text (R-HOURS-04)", () => {
    expect(csvField("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvField("+1")).toBe("'+1");
    expect(csvField("-2")).toBe("'-2");
    expect(csvField("@x")).toBe("'@x");
    expect(csvField("  =x")).toBe("'  =x");
    expect(csvField("＝x")).toBe("'＝x");
    expect(csvField("\tx")).toBe("'\tx");
  });
  it("quotes separators and leaves numbers alone", () => {
    expect(csvField('a,"b"')).toBe('"a,""b"""');
    expect(csvField("line\nbreak")).toBe('"line\nbreak"');
    expect(csvField(-2)).toBe("-2");
    expect(csvField(null)).toBe("");
    expect(toCsv([["a", "b"], [1, 2]])).toBe("a,b\r\n1,2\r\n");
  });
});

describe("hoursCsv", () => {
  it("writes factory times, decimal hours, and why hours were withheld", () => {
    const text = hoursCsv(
      [
        row({}),
        row({ name: "=cmd", hoursMs: null, lastOutAt: null, withheld: ["unclosed_in", "repeated_in"] }),
        row({ hoursMs: 0, overnightFrom: "2026-12-08", firstInAt: null }),
      ],
      "America/Chicago",
    );
    const lines = text.trim().split("\r\n");
    expect(lines[0]).toBe("Date,Employee ID,Name,Department,First in,Last out,Hours,Note");
    expect(lines[1]).toBe("2026-12-09,E1,Ana Ruiz,Framing,6:55 AM,3:32 PM,8.62,");
    expect(lines[2]).toBe("2026-12-09,E1,'=cmd,Framing,6:55 AM,,,Needs review: no clock-out; clocked in twice");
    expect(lines[3]).toBe("2026-12-09,E1,Ana Ruiz,Framing,,3:32 PM,0.00,Hours counted on 2026-12-08");
  });
});

describe("downloadCsv", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("clicks a temporary link to a CSV blob and cleans up", async () => {
    const clicked: { href: string; download: string }[] = [];
    const a = { href: "", download: "", click: () => clicked.push({ href: a.href, download: a.download }), remove: vi.fn() };
    const doc = { createElement: vi.fn(() => a), body: { appendChild: vi.fn() } } as unknown as Document;
    const created: Blob[] = [];
    const revoke = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: (b: Blob) => (created.push(b), "blob:1"), revokeObjectURL: revoke });

    downloadCsv("hours-2026-12-01-to-2026-12-07", "a,b\r\n", doc);

    expect(clicked).toEqual([{ href: "blob:1", download: "hours-2026-12-01-to-2026-12-07.csv" }]);
    expect(a.remove).toHaveBeenCalled();
    expect(created[0].type).toBe("text/csv;charset=utf-8");
    const bytes = new Uint8Array(await created[0].arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // UTF-8 BOM keeps Excel from garbling names
    expect(new TextDecoder().decode(bytes.slice(3))).toBe("a,b\r\n");
    await new Promise((r) => setTimeout(r, 0));
    expect(revoke).toHaveBeenCalledWith("blob:1");
  });
});
