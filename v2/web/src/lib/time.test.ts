import { describe, expect, it } from "vitest";
import {
  addDays,
  daysBetween,
  factoryDateOf,
  formatAgo,
  formatDate,
  formatDateTime,
  formatDays,
  formatDuration,
  formatTime,
  formatTimeOn,
  formatWallTime,
  plural,
  wallTimeOf,
  wallTimeToInstant,
} from "./time";

const CHI = "America/Chicago";
const iso = (s: string) => Date.parse(s);

describe("factory time display", () => {
  it("uses the factory timezone, not UTC or the browser", () => {
    // 05:30 UTC on Dec 10 is still Dec 9 in Chicago.
    const ms = iso("2026-12-10T05:30:00Z");
    expect(factoryDateOf(ms, CHI)).toBe("2026-12-09");
    expect(formatTime(ms, CHI)).toBe("11:30 PM");
    expect(formatTime(ms, "Asia/Tokyo")).toBe("2:30 PM");
    expect(wallTimeOf(ms, CHI)).toBe("23:30");
  });

  it("formats times and dates like the contract examples", () => {
    expect(formatTime(iso("2026-12-09T13:02:00Z"), CHI)).toBe("7:02 AM");
    expect(formatDate("2025-12-09")).toBe("Tue Dec 9");
    expect(formatDate("2026-12-09")).toBe("Wed Dec 9");
    expect(formatDateTime(iso("2026-12-09T13:02:00Z"), CHI)).toBe("Wed Dec 9, 7:02 AM");
    expect(formatWallTime("07:02")).toBe("7:02 AM");
    expect(formatWallTime("00:15")).toBe("12:15 AM");
    expect(formatWallTime("12:00")).toBe("12:00 PM");
    expect(formatWallTime("15:30")).toBe("3:30 PM");
  });

  it("shows the date only when the instant is on another factory day", () => {
    const ms = iso("2026-12-10T12:00:00Z");
    expect(formatTimeOn(ms, CHI, "2026-12-10")).toBe("6:00 AM");
    expect(formatTimeOn(ms, CHI, "2026-12-09")).toBe("Thu Dec 10, 6:00 AM");
  });

  it("formats durations, ages, days, plurals", () => {
    expect(formatDuration(7 * 3_600_000 + 45 * 60_000)).toBe("7h 45m");
    expect(formatDuration(8 * 3_600_000)).toBe("8h");
    expect(formatDuration(5 * 60_000)).toBe("5m");
    const now = iso("2026-12-10T15:00:00Z");
    expect(formatAgo(now - 20_000, now, CHI)).toBe("just now");
    expect(formatAgo(now - 12 * 60_000, now, CHI)).toBe("12 min ago");
    expect(formatAgo(now - 3 * 3_600_000, now, CHI)).toBe("3 h ago");
    expect(formatAgo(now - 3 * 86_400_000, now, CHI)).toBe("Mon Dec 7");
    expect(formatDays([1, 2, 3, 4, 5])).toBe("Mon–Fri");
    expect(formatDays([5, 1, 3])).toBe("Mon, Wed, Fri");
    expect(formatDays([0, 1, 2, 3, 4, 5, 6])).toBe("Every day");
    expect(plural(1, "scan")).toBe("1 scan");
    expect(plural(3, "scan")).toBe("3 scans");
  });
});

describe("date arithmetic", () => {
  it("adds days across months and years", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(daysBetween("2026-12-01", "2026-12-31")).toBe(30);
    expect(daysBetween("2026-03-07", "2026-03-09")).toBe(2); // across DST
  });
});

describe("wallTimeToInstant (R-TIME-03)", () => {
  it("round-trips ordinary times", () => {
    const ms = wallTimeToInstant("2026-12-10", "07:00", CHI);
    expect(ms).toBe(iso("2026-12-10T13:00:00Z"));
    expect(wallTimeToInstant("2026-07-10", "07:00", CHI)).toBe(iso("2026-07-10T12:00:00Z"));
  });

  it("picks the first occurrence of a repeated autumn hour", () => {
    // 2026-11-01 01:30 happens at 06:30Z (CDT) and again at 07:30Z (CST).
    expect(wallTimeToInstant("2026-11-01", "01:30", CHI)).toBe(iso("2026-11-01T06:30:00Z"));
  });

  it("moves a spring gap time to the moment the clocks jump", () => {
    // 2026-03-08 02:30 does not exist in Chicago; clocks jump at 08:00Z (02:00 CST -> 03:00 CDT).
    expect(wallTimeToInstant("2026-03-08", "02:30", CHI)).toBe(iso("2026-03-08T08:00:00Z"));
  });
});
