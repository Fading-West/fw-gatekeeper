// Per-day exception reads are capped at records.maxDayRows (CONTRACT 5); within the open and the settled rows the cap
// drops less severe rows first (R-EXC-05 order), and the counts read the same capped open rows.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { C } from "../domain/constants";
import { api } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { addMember, setup, type T } from "./test.helpers";

const D = "2026-12-09";
const MORNING = Date.parse("2026-12-09T13:00:00Z");
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-09T22:00:00Z"));
});
afterEach(() => vi.useRealTimers());

type Status = Doc<"exceptions">["status"];
type Severity = Doc<"exceptions">["severity"];
async function insert(t: T, rows: { n: number; status: Status; severity: Severity; tag: string; at: number }[]) {
  await t.run(async (ctx) => {
    for (const r of rows) {
      for (let i = 0; i < r.n; i++) {
        await ctx.db.insert("exceptions", {
          key: `${D}:recognition_review:${r.tag}${i}`, factoryDate: D, type: "recognition_review", severity: r.severity, status: r.status,
          statusBeforeClear: null, evidenceKey: `${r.tag}${i}`, workerId: null, kioskId: null, facts: {},
          suggestion: { action: "review_only", why: "recognition_review" }, firstSeenAt: r.at + i, lastSeenAt: null,
          openedAt: r.at + i, clearedAt: null, review: null, updatedAt: r.at + i,
        });
      }
    }
  });
}

test("a critical opened after a full day of warnings is listed first and counted", async () => {
  const t = setup();
  const sup = await addMember(t, "supervisor");
  // A busy door's near-miss reviews all morning, then a critical later in the day.
  await insert(t, [
    { n: C.records.maxDayRows + 5, status: "open", severity: "warning", tag: "w", at: MORNING },
    { n: 1, status: "open", severity: "critical", tag: "c", at: MORNING + 8 * 3_600_000 },
  ]);
  const list = await sup.as.query(api.exceptions.list, { date: D });
  expect(list).toHaveLength(C.records.maxDayRows);
  expect(list[0].severity).toBe("critical");
  const counts = await sup.as.query(api.exceptions.counts, { date: D });
  expect(counts).toMatchObject({ open: C.records.maxDayRows, critical: 1 });
  const [day] = await sup.as.query(api.closeouts.list, { from: D, to: D });
  expect(day).toMatchObject({ openExceptions: C.records.maxDayRows, criticalExceptions: 1 });
});

test("status all fills what the open rows leave with the most severe settled rows, whatever their status", async () => {
  const t = setup();
  const sup = await addMember(t, "supervisor");
  await insert(t, [
    { n: 2, status: "open", severity: "warning", tag: "o", at: MORNING },
    // Enough warnings to fill the page in both the first and the last status read: filling by status, in either
    // direction, would hide criticals of the other statuses.
    { n: C.records.maxDayRows, status: "reviewed", severity: "warning", tag: "x", at: MORNING },
    { n: C.records.maxDayRows, status: "cleared", severity: "warning", tag: "y", at: MORNING },
    { n: 1, status: "reviewed", severity: "critical", tag: "r", at: MORNING + 1 * 3_600_000 },
    { n: 1, status: "ignored", severity: "critical", tag: "g", at: MORNING + 2 * 3_600_000 },
    { n: 1, status: "cleared", severity: "critical", tag: "c", at: MORNING + 3 * 3_600_000 },
  ]);
  const list = await sup.as.query(api.exceptions.list, { date: D, status: "all" });
  expect(list).toHaveLength(C.records.maxDayRows);
  expect(list.slice(0, 2).map((e) => e.status)).toEqual(["open", "open"]);
  expect(list.slice(2, 6).map((e) => `${e.status}/${e.severity}`)).toEqual([
    "reviewed/critical", "ignored/critical", "cleared/critical", "reviewed/warning",
  ]);
});

test("a quiet day still lists every row in R-EXC-05 order", async () => {
  const t = setup();
  const sup = await addMember(t, "supervisor");
  await insert(t, [
    { n: 1, status: "reviewed", severity: "critical", tag: "r", at: MORNING },
    { n: 2, status: "open", severity: "info", tag: "i", at: MORNING },
    { n: 1, status: "open", severity: "warning", tag: "w", at: MORNING + 1 },
    { n: 1, status: "ignored", severity: "warning", tag: "g", at: MORNING },
    { n: 1, status: "open", severity: "critical", tag: "c", at: MORNING + 2 },
  ]);
  const open = await sup.as.query(api.exceptions.list, { date: D });
  expect(open.map((e) => e.severity)).toEqual(["critical", "warning", "info", "info"]);
  const all = await sup.as.query(api.exceptions.list, { date: D, status: "all" });
  expect(all.map((e) => `${e.status}/${e.severity}`)).toEqual([
    "open/critical", "open/warning", "open/info", "open/info", "reviewed/critical", "ignored/warning",
  ]);
  expect(await sup.as.query(api.exceptions.counts, { date: D })).toMatchObject({ open: 4, critical: 1 });
});
