import type { EvidenceComparison } from "../../../../domain";

// Older backends can report a matching v2 digest as unchanged.
export function evidenceNotice(e: EvidenceComparison) {
  const legacy = e.status === "not_applicable" ? e.reason === "legacy" : e.signed.version === 2;
  if (legacy) return "This older sign-off cannot verify hours affected by the previous day.";
  if (e.status === "not_applicable") return "Signed evidence unavailable.";
  return null;
}
