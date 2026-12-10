// CONTRACT 7.9: the TS pipeline (onnxruntime-web wasm, in Node) must match fwg_face on the same pixels.
// References: spec/fixtures/face/parity.json (`fwg-face parity`). Inputs: eval/samples/rgb (gitignored).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { C } from "../../domain/constants";
import { cosine, loadFaceEngine, type FaceEngine } from "./index";
import { MODEL_BASE, modelsPresent, readRgb, RGB_DIR, serveModels, V2_ROOT } from "./testing";

interface ParityCase {
  name: string;
  issue: string | null;
  rgbSha256: string;
  box: number[];
  landmarks: [number, number][];
  embedding: number[];
}

const refPath = join(V2_ROOT, "spec/fixtures/face/parity.json");
const cases: ParityCase[] = existsSync(refPath) ? JSON.parse(readFileSync(refPath, "utf8")).cases : [];
const haveInputs = cases.length > 0 && cases.every((c) => existsSync(join(RGB_DIR, `${c.name}.rgb`)));
const ready = modelsPresent() && haveInputs;
if (!ready) {
  console.warn(
    "skipping face parity: needs models (`npm run models:fetch`) and samples " +
      "(`uv run --project face/python python scripts/fetch-samples.py`, then " +
      "`cd face/python && uv run fwg-face parity --prefix-parent --out ../../spec/fixtures/face/parity.json ../../eval/samples/*/*/*.png`)",
  );
}

describe.skipIf(!ready)("Python/TS parity", () => {
  let engine: FaceEngine;
  beforeAll(async () => {
    serveModels();
    engine = await loadFaceEngine({ modelBaseUrl: MODEL_BASE });
  }, 60_000);
  afterAll(() => vi.unstubAllGlobals());

  it("covers at least 5 images", () => expect(cases.length).toBeGreaterThanOrEqual(5));

  for (const c of cases) {
    it(c.name, async () => {
      const img = readRgb(c.name)!;
      expect(createHash("sha256").update(img.data).digest("hex"), "RGB input differs from the reference; regenerate parity.json").toBe(c.rgbSha256);
      const t0 = performance.now();
      const a = await engine.analyze(img);
      const ms = performance.now() - t0;
      expect(a.issue).toBe(c.issue);
      const dist = Math.max(...a.detection!.landmarks.map(([x, y], i) => Math.hypot(x - c.landmarks[i][0], y - c.landmarks[i][1])));
      const cos = cosine(a.embedding!, c.embedding);
      console.log(`parity ${c.name}: ${img.width}x${img.height} cosine ${cos.toFixed(5)} max landmark ${dist.toFixed(3)} px, analyze ${ms.toFixed(0)} ms`);
      expect(dist).toBeLessThanOrEqual(C.face.parity.maxLandmarkPx);
      expect(cos).toBeGreaterThanOrEqual(C.face.parity.minCosine);
    });
  }
});
