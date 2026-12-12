/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, expect, it, vi } from "vitest";
import { internal } from "./_generated/api";
import { getFactoryLocalDateKey, getFactoryLocalTimestamp } from "./localDate";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
afterEach(() => vi.useRealTimers());

it.each([
  ["2026-12-05T02:00:00Z", "2026-12-04", "2026-12-04T11:52:00.000Z"],
  ["2026-07-11T02:00:00Z", "2026-07-10", "2026-07-10T10:52:00.000Z"],
])("seeds sample punches around the factory shift start at %s", async (now, date, firstInstant) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(now));
  const t = convexTest(schema, modules);

  expect(await t.mutation(internal.seed.run, {})).toMatchObject({ seeded: true });
  const snapshot = () => t.run(ctx => ctx.db.query("attendance").collect());
  const punches = await snapshot();
  const timestamps = punches.map(punch => punch.timestamp);

  expect(timestamps.map(timestamp => getFactoryLocalDateKey(timestamp))).toEqual(Array(4).fill(date));
  expect(timestamps.map(timestamp => getFactoryLocalTimestamp(timestamp))).toEqual([
    `${date}T05:52:00`,
    `${date}T06:01:00`,
    `${date}T05:48:00`,
    `${date}T12:30:00`,
  ]);
  expect(timestamps[0]).toBe(firstInstant);
  expect(await t.mutation(internal.seed.run, {})).toMatchObject({ seeded: false });
  expect(await snapshot()).toEqual(punches);
});
