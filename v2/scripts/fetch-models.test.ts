import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

test.each([true, false])("competing publication only accepts verified winner (%s)", (validWinner) => {
  const root = mkdtempSync(join(tmpdir(), "gatekeeper-model-fetch-"));
  const payload = "synthetic model bytes";
  const model = { url: "https://example.invalid/model", sha256: createHash("sha256").update(payload).digest("hex") };
  const detector = { ...model, file: "detector.onnx" };
  const recognizer = { ...model, file: "recognizer.onnx" };
  const out = join(root, "models");
  mkdirSync(join(root, "spec"));
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, "spec", "constants.json"), JSON.stringify({ face: { detector, recognizer } }));
  for (const name of ["first", "second"]) {
    copyFileSync(new URL("./fetch-models.mjs", import.meta.url), join(root, "scripts", name + ".mjs"));
  }

  // Hold both detector renames until each invocation has staged its download.
  const runner = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.rename;
    const { promise, resolve } = Promise.withResolvers();
    let staged = 0;
    const published = Promise.withResolvers();
    fs.rename = async (from, to) => {
      if (to.endsWith("detector.onnx")) {
        const invocation = ++staged;
        if (invocation === 2) resolve();
        await promise;
        if (invocation === 2) {
          await published.promise;
          if (!${validWinner}) await fs.writeFile(to, "corrupt competing file");
          throw Object.assign(new Error("destination in use"), { code: "EPERM" });
        }
        await rename(from, to);
        published.resolve();
        return;
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    globalThis.fetch = async () => new Response(${JSON.stringify(payload)});
    process.argv = [process.execPath, "fetch-models.mjs", "--dir", ${JSON.stringify(out)}];
    const results = await Promise.allSettled([import("./scripts/first.mjs"), import("./scripts/second.mjs")]);
    const failed = results.filter(r => r.status === "rejected");
    if (${validWinner}) {
      if (failed.length) throw failed[0].reason;
    } else if (failed.length !== 1 || failed[0].reason.code !== "EPERM") {
      throw new Error("invalid competing publication must preserve the rename failure");
    }
  `;
  execFileSync(process.execPath, ["--input-type=module", "--eval", runner], {
    cwd: root, encoding: "utf8", timeout: 5000,
  });
  if (validWinner) {
    for (const { file } of [detector, recognizer]) {
      expect(readFileSync(join(out, file), "utf8")).toBe(payload);
    }
  }
  expect(readdirSync(out).filter(name => name.endsWith(".part"))).toEqual([]);
});
