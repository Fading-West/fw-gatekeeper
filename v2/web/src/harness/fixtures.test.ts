import { expect, it } from "vitest";
import type { CloseoutView, ExceptionDetail, HoursPage, HoursRow, PunchRow } from "../../../domain";
import { FIXTURES, TODAY } from "./fixtures";

it("the warning, original scans, exception and hours agree on the repeated clock-in", () => {
  const date = TODAY;
  const { punches, exception } = FIXTURES["exceptions:get"]({ exceptionId: "x3" }) as ExceptionDetail;
  const { workerId } = exception;
  const scans = FIXTURES["records:punches"]({ date, workerId }) as PunchRow[];
  // records:hours is paged (HoursPage); follow the cursor like the dashboard does.
  const hours: HoursRow[] = [];
  for (let cursor: string | null = null, n = 0; n === 0 || cursor !== null; n++) {
    const page = FIXTURES["records:hours"]({ from: date, to: date, cursor }) as HoursPage;
    hours.push(...page.rows);
    cursor = page.cursor;
  }
  const [first, second] = punches.filter(p => p.factoryDate === date);
  expect(scans).toHaveLength(2);
  expect(scans[0]).toMatchObject(second);
  expect(scans[1]).toMatchObject(first);
  expect(scans.every(p => !p.voided && p.punchId)).toBe(true);
  const event = (p: PunchRow) => ({ ref: p.ref, at: p.occurredAt, name: p.kioskName, date, type: p.type });
  expect(FIXTURES["records:reviewWarnings"]({ date })).toMatchObject({
    total: 1, rows: [{ workerId, first: event(scans[1]), second: event(scans[0]) }],
  });
  expect(hours.find(r => r.workerId === workerId)).toMatchObject({
    firstInAt: first.occurredAt, withheld: ["repeated_in"], hoursMs: null,
  });
});

it("the changed day links to the counted rows without carrying over today's corrections", () => {
  const date = "2026-12-09";
  const day = FIXTURES["closeouts:get"]({ date }) as CloseoutView;
  const scans = FIXTURES["records:punches"]({ date }) as PunchRow[];
  expect(scans.every(p => p.punchId && !p.correctionId && p.factoryDate === date)).toBe(true);
  expect(day.evidence).toMatchObject({
    status: "changed", signed: { punches: scans.length - 1 }, current: { punches: scans.length, corrections: 0 },
  });
});
