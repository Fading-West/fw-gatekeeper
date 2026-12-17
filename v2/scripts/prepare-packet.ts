// Offline only. No client, deployment lookup, status defaults or automatic approvals.
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { canonicalJson } from "../domain/digest";
import { readPacket } from "../domain/reviewedPacket";
import { projectDirectory } from "./rehearse-import";

function read(path: string) {
  const bytes = readFileSync(path);
  if (bytes.length > 1024000) throw Error();
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}
try {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    input: { type: "string" }, review: { type: "string" }, "as-of": { type: "string" },
    output: { type: "string" }, deployment: { type: "string" }, timezone: { type: "string" },
  } });
  const { input, review, output, deployment, timezone } = values;
  if (!input || !review || !output || !deployment || !timezone || !values["as-of"] || tokens.length !== 6 ||
      deployment === "https://deafening-marlin-724.convex.cloud") throw Error();
  new Intl.DateTimeFormat("en", { timeZone: timezone });
  const batch = projectDirectory(read(input), read(review), values["as-of"], false);
  const raw = canonicalJson(batch);
  const { active, digest } = readPacket(raw, { deployment, timezone });
  writeFileSync(output, raw, { mode: 0o600, flag: "wx" });
  console.log(JSON.stringify({ digest, active, inactive: batch.rows.length - active, asOf: batch.asOf }));
} catch {
  console.error("Packet blocked. Verify the exact source, owner decisions, date, target and unused private output path.");
  process.exitCode = 1;
}
