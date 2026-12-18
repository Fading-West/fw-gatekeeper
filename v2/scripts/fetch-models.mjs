// Download the pinned buffalo_s models into web/public/models/ and verify SHA-256.
// Owner: builder B. Usage: npm run models:fetch [-- --dir <path>]
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const C = JSON.parse(await readFile(join(root, "spec/constants.json"), "utf8"));
const dirArg = process.argv.indexOf("--dir");
const outDir = dirArg > 0 ? resolve(process.argv[dirArg + 1]) : join(root, "web/public/models");
await mkdir(outDir, { recursive: true });

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

for (const model of [C.face.detector, C.face.recognizer]) {
  const target = join(outDir, model.file);
  try {
    if (sha256(await readFile(target)) === model.sha256) {
      console.log(`ok      ${model.file}`);
      continue;
    }
    console.warn(`corrupt ${model.file}; re-downloading`);
  } catch {
    /* missing */
  }
  const res = await fetch(model.url);
  if (!res.ok) throw new Error(`${model.url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const digest = sha256(buf);
  if (digest !== model.sha256) throw new Error(`MODEL_DIGEST_MISMATCH ${model.file}: ${digest}`);
  const staged = `${target}.${randomUUID()}.part`;
  try {
    await writeFile(staged, buf);
    try {
      await rename(staged, target);
    } catch (error) {
      // Windows can refuse replacing a file another fetch just published.
      // Accept that winner only after verifying its complete pinned bytes.
      const published = await readFile(target).catch(() => null);
      if (!published || sha256(published) !== model.sha256) throw error;
      await rm(staged, { force: true });
    }
  } catch (error) {
    await rm(staged, { force: true }).catch(() => undefined);
    throw error;
  }
  console.log(`fetched ${model.file} (${buf.length} bytes)`);
}
await rm(join(outDir, ".keep"), { force: true });
