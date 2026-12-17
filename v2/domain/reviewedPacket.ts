// The offline reviewer supplies one canonical projection. A raw export is never a packet.
import { canonicalJson } from "./digest";
import {
  aliasKey, cleanText, directoryDigest, packetHeader, rowsDigest, structuralProblem,
  type ImportTarget, type ReviewedDirectory,
} from "./shiftBoardImport";
import { isFactoryDate } from "./time";

export class InvalidPacket extends Error {
  readonly reason: string;
  constructor(reason: string) { super("Invalid reviewed directory: " + reason); this.reason = reason; }
}
function requireValid(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new InvalidPacket(reason);
}
function fields(value: unknown, allowed: string, reason: string): asserts value is Record<string, unknown> {
  requireValid(value && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(k => allowed.split(" ").includes(k)), reason);
}
export function readPacket(raw: string, target: ImportTarget) {
  requireValid(raw.length <= 512000 && /^https:\/\/[a-z0-9][a-z0-9-]*\.convex\.cloud$/.test(target.deployment), "target");
  let packet: unknown;
  try { packet = JSON.parse(raw); } catch { throw new InvalidPacket("json"); }
  // Require canonical bytes so duplicate keys, rounded numbers and hidden fields cannot disappear.
  requireValid(canonicalJson(packet) === raw.trim(), "canonical");
  fields(packet, "version inputHash reviewHash reviewer asOf source count rows", "fields");
  requireValid(packet.version === 3, "version");
  fields(packet.source, "workbookSha256 sheet namedRoster", "provenance");
  requireValid(cleanText(packet.asOf) && isFactoryDate(packet.asOf), "date");
  requireValid(Array.isArray(packet.rows), "rows");
  const employees = new Set<string>();
  for (const row of packet.rows) {
    fields(row, "sourceId sourceRow name active sourceActive employeeId department", "row-fields");
    requireValid(cleanText(row.name), "name");
    requireValid(typeof row.active === "boolean" && (row.sourceActive === null || row.sourceActive === row.active), "status");
    for (const value of [row.employeeId, row.department]) {
      requireValid(value == null || (typeof value === "string" && value.length <= 200 && (!value.trim() || cleanText(value))), "optional-field");
    }
    if (typeof row.employeeId === "string" && row.employeeId.trim()) {
      const key = aliasKey(row.employeeId.trim().toUpperCase());
      requireValid(key && !employees.has(key), "employee-id");
      employees.add(key);
    }
  }
  const batch = packet as unknown as ReviewedDirectory;
  const problem = structuralProblem(batch);
  requireValid(!problem, problem ?? "structure");
  return {
    batch, digest: directoryDigest(batch, target), header: packetHeader(batch), rowsHash: rowsDigest(batch.rows),
    active: batch.rows.filter(r => r.active).length,
  };
}
