// Advisory only. No direction inference, suppression, or changes to the hours engine.
import { C, MAX_SHIFT_MS } from "./constants";
import { comparePunches } from "./engine";
import type { EffectivePunch, FactoryDate } from "./types";

export type WarningReason = "clock" | "tie" | "quickRepeat" | "repeat" | "short";

export function crossKioskPairs(events: readonly EffectivePunch[], date: FactoryDate) {
  const last = new Map<string, EffectivePunch>();
  const pairs: { first: EffectivePunch; second: EffectivePunch; reason: WarningReason }[] = [];
  const shortMs = C.recognition.debounceMinutes * 60_000;
  for (const second of [...events].sort(comparePunches)) {
    const first = last.get(second.workerId);
    // An added correction or historical import breaks adjacency. Never guess its device.
    last.set(second.workerId, second);
    if (!first || second.factoryDate !== date || !first.kioskId || !second.kioskId ||
        first.source === "import" || second.source === "import" || first.kioskId === second.kioskId) continue;
    const gap = second.occurredAt - first.occurredAt;
    if (gap > MAX_SHIFT_MS) continue;
    let reason: WarningReason;
    if (first.clockTrust === "suspect" || second.clockTrust === "suspect") reason = "clock";
    else if (gap === 0) reason = "tie";
    else if (first.type === second.type) reason = gap < shortMs ? "quickRepeat" : "repeat";
    else if (gap < shortMs) reason = "short";
    else continue;
    pairs.push({ first, second, reason });
  }
  return pairs;
}
