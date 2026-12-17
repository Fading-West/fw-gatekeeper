import { describe, expect, it } from "vitest";
import type { HoursPage, HoursRow } from "../../../domain";
import { joinPages, nextCursors } from "./hours";

const row = (factoryDate: string, name: string) => ({ factoryDate, name, workerId: name }) as unknown as HoursRow;
const page = (rows: HoursRow[], cursor: string | null): HoursPage => ({ rows, cursor });

describe("hours export pages (CONTRACT 5.5)", () => {
  it("follows each page's cursor until a page has none", () => {
    const start = [null];
    expect(nextCursors(start, [undefined])).toBe(start); // loading: unchanged
    expect(nextCursors(start, [page([], "c1")])).toEqual([null, "c1"]);
    const two = [null, "c1"];
    expect(nextCursors(two, [page([], "c1"), undefined])).toBe(two);
    expect(nextCursors(two, [page([], "c1"), page([], null)])).toBe(two);
    expect(nextCursors(two, [page([], "c9"), page([], null)])).toEqual([null, "c9"]); // page 1 moved: re-follow
    expect(nextCursors(two, [page([], null), page([], null)])).toEqual([null]); // the export got shorter
  });

  it("joins the pages only once the chain is complete, in export order", () => {
    const cursors = [null, "c1"];
    expect(joinPages(cursors, [page([row("2026-12-02", "B")], "c1"), undefined])).toBeUndefined();
    expect(joinPages([null], [page([row("2026-12-02", "B")], "c1")])).toBeUndefined();
    const rows = joinPages(cursors, [page([row("2026-12-02", "B"), row("2026-12-01", "Z")], "c1"), page([row("2026-12-02", "A")], null)]);
    expect(rows?.map((r) => `${r.factoryDate} ${r.name}`)).toEqual(["2026-12-01 Z", "2026-12-02 A", "2026-12-02 B"]);
  });

  it("does not join a chain whose page moved its cursor until the next page follows it", () => {
    const cursors = [null, "c1", "c2"];
    const last = page([row("2026-12-03", "C")], null);
    // Page 0 now ends at c9 (rows were added to it); page 1 is still the one requested from c1.
    expect(joinPages(cursors, [page([row("2026-12-01", "A")], "c9"), page([row("2026-12-02", "B")], "c2"), last])).toBeUndefined();
    expect(joinPages(cursors, [page([row("2026-12-01", "A")], "c1"), page([row("2026-12-02", "B")], "c8"), last])).toBeUndefined();
    expect(joinPages(cursors, [page([row("2026-12-01", "A")], "c1"), page([row("2026-12-02", "B")], "c2"), last])).toHaveLength(3);
  });
});
