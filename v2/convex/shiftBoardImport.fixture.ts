// Synthetic v3 ShiftBoard packets for convex tests (not deployed: the file name has two dots).
// Independent of scripts/: built directly from the restartable fixture or generated.
import { readFileSync } from "node:fs";
import { sha256HexSync } from "../domain/digest";
import {
  directoryDigest, packetHeader, rowsDigest, scheduleDigest, type ImportTarget, type ReviewedDirectory, type ReviewedRow,
} from "../domain/shiftBoardImport";
import { activeSchedules } from "./engine";
import type { T } from "./test.helpers";

export const target: ImportTarget = { deployment: "https://synthetic-a.convex.cloud", timezone: "America/Chicago" };
export const date = "2026-12-16"; // a Wednesday
export const NO_SCHEDULES = scheduleDigest([]);
const provenance = { workbookSha256: sha256HexSync("synthetic workbook"), sheet: "Synthetic" };

const read = (file: string) => readFileSync(new URL("../spec/fixtures/restartable/" + file, import.meta.url), "utf8");

type InputRow = { sourceId: string; name: string; department?: string | null; employeeId?: string | null; status?: string };

/** The 84-row restartable fixture (72 active) as a v3 packet. sourceRow = position + 2 (header in row 1). */
export function fixture(): ReviewedDirectory {
  const input = read("input.json");
  const review = read("review.json");
  const source = JSON.parse(input) as { directory: InputRow[] };
  const owner = JSON.parse(review) as { reviewedBy: string; decisions: { sourceId: string; status: string }[] };
  const status = new Map(owner.decisions.map(d => [d.sourceId, d.status === "active"]));
  const rows = source.directory.map((r, i): ReviewedRow => {
    const row: ReviewedRow = {
      sourceId: r.sourceId, sourceRow: i + 2, name: r.name, active: status.get(r.sourceId)!,
      sourceActive: r.status === undefined ? null : r.status === "active",
    };
    if (r.department !== undefined) row.department = r.department;
    if (r.employeeId !== undefined) row.employeeId = r.employeeId;
    return row;
  });
  return {
    version: 3, inputHash: sha256HexSync(input), reviewHash: sha256HexSync(review), asOf: date, reviewer: owner.reviewedBy,
    source: { ...provenance }, count: rows.length, rows,
  };
}

/** N generated rows without employee IDs. */
export function synthetic(n: number, row: (i: number) => Partial<ReviewedRow> = () => ({})): ReviewedDirectory {
  const rows = Array.from({ length: n }, (_, i): ReviewedRow => ({
    sourceId: "Synthetic!" + (i + 2), sourceRow: i + 2, name: "Synthetic person " + i, active: true, sourceActive: null, ...row(i),
  }));
  return {
    version: 3, inputHash: sha256HexSync("synthetic input " + n), reviewHash: sha256HexSync("synthetic review " + n),
    asOf: date, reviewer: "Synthetic owner", source: { ...provenance }, count: n, rows,
  };
}

export function approval(batch: ReviewedDirectory, expectedScheduleDigest = NO_SCHEDULES, to = target) {
  return { batch, digest: directoryDigest(batch, to), ownerApproved: true as const, expectedScheduleDigest };
}

export const readinessArgs = (batch: ReviewedDirectory) => ({ header: packetHeader(batch), rowsHash: rowsDigest(batch.rows) });

export const schedulesNow = (t: T) => t.run(async ctx => scheduleDigest(await activeSchedules(ctx)));
