import { expect, it } from "vitest";
import { signedEvidence } from "./closeout";
import type { Id } from "./types";

const input = {
  punches: [{ _id: "p1", workerId: "w1", type: "in", occurredAt: 1, kioskId: "k1", source: "face", idempotencyKey: "a" }],
  corrections: [],
  crossDay: [{ workerId: "w1", inRef: "p:p1", outRef: "p:p9", outAt: 100 }],
};

it("retains the historical v2 byte encoding", () => {
  expect(signedEvidence(input, "legacy")).toEqual({
    version: 2, digest: "8447d8e1fb73711e1f90206dfcde3df737a07202d7e2efbab1d933a30617adf4",
    punches: 1, corrections: 0, crossDay: 1,
  });
});

it("binds hours to workers and ignores read order, recompute time and rows excluded from export", () => {
  const a = {
    workerId: "w1" as Id<"workers">, punchCount: 1, firstInAt: 1, lastOutAt: 100,
    hoursMs: 99, withheld: [], overnightFrom: null, computedAt: 10,
  };
  const b = { ...a, workerId: "w2" as Id<"workers">, hoursMs: 50 };
  const signed = signedEvidence(input, [a, b]);
  const refreshed = { ...a, computedAt: 20 };
  expect(signedEvidence(input, [b, refreshed, { ...a, punchCount: 0 }])).toEqual(signed);
  expect(signedEvidence(input, [{ ...a, hoursMs: 50 }, { ...b, hoursMs: 99 }])).not.toEqual(signed);
  expect(signedEvidence(input, [{ ...a, overnightFrom: "2026-12-16" }, b])).not.toEqual(signed);
  const withheld = signedEvidence(input, [{ ...a, hoursMs: null, withheld: ["orphan_out"] }, b]);
  expect(signedEvidence(input, [{ ...a, hoursMs: null, withheld: ["repeated_in"] }, b])).not.toEqual(withheld);
});
