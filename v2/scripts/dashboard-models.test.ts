// Exercise the actual Vite config with an isolated app, synthetic pins and inert byte strings.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

function pin(file: string, contents: string) {
  return { file, bytes: Buffer.byteLength(contents), sha256: createHash("sha256").update(contents).digest("hex") };
}

it("emits verified files only in local model mode and enables enrollment for upstream mode", () => {
  const root = mkdtempSync(join(tmpdir(), "gatekeeper-dashboard-"));
  const cache = join(root, "web/public/models");
  const out = join(root, "dist/models");
  const clientCode = () => {
    const assets = join(root, "dist/assets");
    return readdirSync(assets).filter(file => file.endsWith(".js")).map(file => readFileSync(join(assets, file), "utf8")).join("\n");
  };
  const build = (mode: "1" | "" | "upstream") => spawnSync(process.execPath, ["node_modules/vite/bin/vite.js", "build"], {
    cwd: root, encoding: "utf8", timeout: 10_000, env: { ...process.env, FWG_ENABLE_FACE_MODELS: mode },
  });
  try {
    mkdirSync(cache, { recursive: true });
    mkdirSync(join(root, "spec"));
    symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "junction");
    copyFileSync(new URL("../vite.config.ts", import.meta.url), join(root, "vite.config.ts"));
    writeFileSync(join(root, "package.json"), '{"type":"module"}');
    writeFileSync(join(root, "web/index.html"), '<script type="module">console.log(import.meta.env.FWG_FACE_MODELS)</script>');
    const detector = pin("detection.onnx", "stubA");
    const recognizer = pin("recognition.onnx", "stubB");
    writeFileSync(join(root, "spec/constants.json"), JSON.stringify({ face: { detector, recognizer } }));
    writeFileSync(join(cache, detector.file), "stubA");
    writeFileSync(join(cache, "extra.onnx"), "ignore");
    const upstream = build("upstream");
    expect(upstream.status, upstream.stderr).toBe(0);
    expect(clientCode()).toContain("ready");
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(join(root, "dist"), { recursive: true, encoding: "utf8" }).filter(file => file.endsWith(".onnx"))).toEqual([]);

    const missing = build("1");
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(recognizer.file);

    writeFileSync(join(cache, recognizer.file), "stubX"); // correct size, wrong digest
    const corrupt = build("1");
    expect(corrupt.status).toBe(1);
    expect(corrupt.stderr).toContain("MODEL_DIGEST_MISMATCH");
    expect(existsSync(out)).toBe(false);

    writeFileSync(join(cache, recognizer.file), "stubB");
    const enabled = build("1");
    expect(enabled.status, enabled.stderr).toBe(0);
    expect(clientCode()).toContain("ready");
    expect(readdirSync(out).sort()).toEqual([detector.file, recognizer.file]);
    expect(readFileSync(join(out, detector.file), "utf8")).toBe("stubA");
    expect(readFileSync(join(out, recognizer.file), "utf8")).toBe("stubB");

    const manual = build("");
    expect(manual.status, manual.stderr).toBe(0);
    expect(clientCode()).toContain("absent");
    expect(existsSync(out)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
