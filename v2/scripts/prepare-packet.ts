// Offline only. No client, deployment lookup, status defaults or automatic approvals.
// The workbook is only hashed. There is no spreadsheet parser here: the owner review attests
// that the extract's rows match the pinned workbook bytes, sheet and original row numbers.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { canonicalJson } from "../domain/digest";
import { readPacket } from "../domain/reviewedPacket";
import { projectDirectory } from "./rehearse-import";

const MAX_JSON = 1024000;
const MAX_WORKBOOK = 64 * 1024 * 1024;

function bytes(path: string, limit: number) {
  const data = readFileSync(path);
  if (data.length === 0 || data.length > limit) throw Error();
  return data;
}
function text(path: string) {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes(path, MAX_JSON));
}

function main() {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    input: { type: "string" }, review: { type: "string" }, workbook: { type: "string" }, "as-of": { type: "string" },
    output: { type: "string" }, deployment: { type: "string" }, timezone: { type: "string" },
  } });
  const { input, review, workbook, output, deployment, timezone } = values;
  if (!input || !review || !workbook || !output || !deployment || !timezone || !values["as-of"] || tokens.length !== 7 ||
      deployment === "https://deafening-marlin-724.convex.cloud") throw Error();
  new Intl.DateTimeFormat("en", { timeZone: timezone });
  // Refuses the legacy 84-row synthetic format and any synthetic fixture.
  const batch = projectDirectory(text(input), text(review), values["as-of"], false);
  // Input and review already state the same source. The raw workbook bytes must match it.
  const workbookSha256 = createHash("sha256").update(bytes(workbook, MAX_WORKBOOK)).digest("hex");
  if (workbookSha256 !== batch.source.workbookSha256) throw Error();
  const raw = canonicalJson(batch);
  const { active, digest } = readPacket(raw, { deployment, timezone });
  writeFileSync(output, raw, { mode: 0o600, flag: "wx" });
  console.log(JSON.stringify({
    digest, count: batch.count, active, inactive: batch.count - active, asOf: batch.asOf,
    sheet: batch.source.sheet, workbookSha256,
  }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try { main(); }
  catch {
    console.error("Packet blocked. Verify the exact workbook, source extract, owner decisions, count, date, target and unused private output path.");
    process.exitCode = 1;
  }
}
