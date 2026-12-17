import { expect, test } from "vitest";
import { C, type KioskSummary } from "../../../domain";
import { rosterNotice } from "./labels";

const now = 2 * C.kioskHealth.onlineMs;
const kiosk: KioskSummary = {
  kioskId: "synthetic" as KioskSummary["kioskId"], name: "Test", warnings: [], status: "online",
  lastSeenAt: now, rosterStatus: "current", rosterAppliedSequence: 2, rosterSequence: 2, rejectedPunches: [],
};

test("online alone or a contradictory snapshot cannot establish roster acknowledgment", () => {
  expect(rosterNotice(kiosk, now)).toBe("");
  for (const change of [
    { rosterStatus: undefined }, { rosterSequence: undefined }, { rosterAppliedSequence: null },
    { rosterAppliedSequence: 1 }, { rosterAppliedSequence: 3 }, { rosterAppliedSequence: -1, rosterSequence: -1 },
    { status: "stale" }, { lastSeenAt: null }, { lastSeenAt: now - C.kioskHealth.onlineMs - 1 },
  ] satisfies Partial<KioskSummary>[]) {
    expect(rosterNotice({ ...kiosk, ...change }, now)).not.toBe("");
  }
  expect(rosterNotice({ ...kiosk, rosterStatus: "conflict", status: "offline" }, now)).toContain("conflict");
});
