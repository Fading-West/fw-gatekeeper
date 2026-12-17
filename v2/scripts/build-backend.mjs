// Offline ESM compilation for local execution with convex-test. No CLI, push or deployment config.
import { build } from "esbuild";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const outdir = process.argv[2];
if (!outdir) throw new Error("Missing backend output directory");
const entries = readdirSync("convex").filter(f => /^[\w-]+\.ts$/.test(f) || f === "auth.config.ts");
for (const f of ["http", "schema", "workers", "shiftBoardImport", "kioskApi", "kiosks", "kioskEnrollments", "today", "closeouts"]) {
  if (!entries.includes(f + ".ts")) throw new Error("Missing backend entry " + f);
}
const result = await build({
  entryPoints: [...entries.map(f => "convex/" + f), "convex/_generated/api.js"],
  outbase: "convex", outdir, bundle: true, splitting: true, platform: "browser",
  conditions: ["convex", "module"], target: "esnext", format: "esm",
  define: { "process.env.NODE_ENV": '"production"', "process.env.VITEST": "undefined" },
  keepNames: true, chunkNames: "_deps/[hash]", metafile: true,
});
if (Object.keys(result.metafile.inputs).some(f => /\.test\.|\.helpers\.|\/harness\//.test(f))) {
  throw new Error("Test code in backend graph");
}
writeFileSync(join(outdir, "package.json"), '{"type":"module","private":true}\n');
console.log("Built", entries.length, "backend entries with synthetic bench gates disabled");
