import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { C } from "../../domain/constants";
import { imageDataToRgb, loadFaceEngine, MODEL_VERSION, type FaceEngine, type RgbImage } from "./index";
import { MODEL_BASE, MODEL_DIR, modelsPresent, serveModels } from "./testing";

if (!modelsPresent()) console.warn(`skipping face/web engine tests: models not in ${MODEL_DIR}; run \`npm run models:fetch\``);

describe.skipIf(!modelsPresent())("face engine in Node (onnxruntime-web wasm)", () => {
  const badBase = "http://bad-models.test/";
  let engine: FaceEngine;
  beforeAll(async () => {
    const bad = mkdtempSync(join(tmpdir(), "fwg-models-"));
    copyFileSync(join(MODEL_DIR, C.face.recognizer.file), join(bad, C.face.recognizer.file));
    writeFileSync(join(bad, C.face.detector.file), "not a model");
    serveModels([[MODEL_BASE, MODEL_DIR], [badBase, bad]]);
    engine = await loadFaceEngine({ modelBaseUrl: MODEL_BASE });
  }, 60_000);
  afterAll(() => vi.unstubAllGlobals());

  it("loads once and shares the sessions per base URL", async () => {
    expect(await loadFaceEngine({ modelBaseUrl: MODEL_BASE })).toBe(engine);
    expect(engine.modelVersion).toBe(MODEL_VERSION);
  });

  it("rejects a model whose SHA-256 does not match the pin", async () => {
    await expect(loadFaceEngine({ modelBaseUrl: badBase })).rejects.toThrow("MODEL_DIGEST_MISMATCH");
  });

  it("reports no_face on a blank frame", async () => {
    const blank: RgbImage = { width: 640, height: 480, data: new Uint8Array(640 * 480 * 3) };
    expect(await engine.analyze(blank)).toEqual({ issue: "no_face", detection: null, embedding: null });
  });

  it("embeds an aligned crop to a unit 512-d vector", async () => {
    const face: RgbImage = { width: 112, height: 112, data: new Uint8Array(112 * 112 * 3).map((_, i) => (i * 7) % 256) };
    const e = await engine.embedAligned(face);
    expect(e).toHaveLength(C.face.recognizer.embeddingDim);
    expect(Math.hypot(...e)).toBeCloseTo(1, 5);
  });
});

describe("imageDataToRgb", () => {
  it("drops alpha", () => {
    const rgb = imageDataToRgb({ width: 2, height: 1, data: Uint8ClampedArray.from([1, 2, 3, 255, 4, 5, 6, 0]) });
    expect(Array.from(rgb.data)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
