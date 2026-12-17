// The offline reviewer supplies one canonical projection. A raw export is never a packet.
import { canonicalJson } from "./digest";
import { directoryDigest, SHIFTBOARD_SIZE, type ImportTarget, type ReviewedDirectory } from "./shiftBoardImport";
import { isFactoryDate } from "./time";

function requireValid(ok: unknown): asserts ok {
  if (!ok) throw Error("Invalid reviewed directory");
}
function fields(value: unknown, allowed: string): asserts value is Record<string, unknown> {
  requireValid(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(k => allowed.split(" ").includes(k)));
}
function clean(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && !!value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value);
}
export function readPacket(raw: string, target: ImportTarget) {
  requireValid(raw.length <= 512000 && /^https:\/\/[a-z0-9][a-z0-9-]*\.convex\.cloud$/.test(target.deployment));
  const packet: unknown = JSON.parse(raw);
  // Require canonical bytes so duplicate keys, rounded numbers and hidden fields cannot disappear.
  requireValid(canonicalJson(packet) === raw.trim());
  fields(packet, "inputHash reviewHash reviewer asOf rows");
  for (const hash of [packet.inputHash, packet.reviewHash]) requireValid(typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash));
  requireValid(clean(packet.reviewer) && clean(packet.asOf) && isFactoryDate(packet.asOf));
  requireValid(Array.isArray(packet.rows) && packet.rows.length === SHIFTBOARD_SIZE);
  const ids = new Set<string>(), employees = new Set<string>();
  for (const row of packet.rows) {
    fields(row, "sourceId name active sourceActive employeeId department");
    requireValid(clean(row.name) && clean(row.sourceId) && row.sourceId === row.sourceId.trim() && !ids.has(row.sourceId));
    ids.add(row.sourceId);
    requireValid(typeof row.active === "boolean" && (row.sourceActive === null || row.sourceActive === row.active));
    for (const value of [row.employeeId, row.department]) {
      requireValid(value == null || (typeof value === "string" && value.length <= 200 && (!value.trim() || clean(value))));
    }
    if (typeof row.employeeId === "string" && row.employeeId.trim()) {
      const key = row.employeeId.trim().toUpperCase().normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      requireValid(key && !employees.has(key));
      employees.add(key);
    }
  }
  const batch = packet as ReviewedDirectory;
  return { batch, digest: directoryDigest(batch, target), active: batch.rows.filter(r => r.active).length };
}
