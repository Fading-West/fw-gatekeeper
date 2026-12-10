import { describe, expect, it } from "vitest";
import { C } from "../../domain/constants";
import fixtures from "../../spec/fixtures/face/consistency.json";
import resample from "../../spec/fixtures/face/resample.json";
import type { Detection, Point, RgbImage } from "./index";
import { consistencyGate } from "./math";
import {
  anchorCenters, decodeDetections, detectorInput, letterboxSize, nms, primaryIndex, qualityIssue, resizeBilinear,
  similarityTransform, warpAffine,
} from "./pipeline";

const DET = C.face.detector;
const SIZE = DET.inputSize[0];
const TEMPLATE = C.face.alignment.template as Point[];

const apply = (m: number[], [x, y]: Point): Point => [m[0] * x + m[1] * y + m[2], m[3] * x + m[4] * y + m[5]];

function vec(spec: number[][]): Float32Array {
  const v = new Float64Array(512);
  for (const [i, w] of spec) v[i] = w;
  const n = Math.hypot(...v);
  return Float32Array.from(v, (x) => x / n);
}

describe("shared consistency cases (spec/fixtures/face/consistency.json)", () => {
  for (const c of fixtures.consistency) {
    it(c.name, () => {
      const got = consistencyGate(
        c.embeddings.map(vec),
        "minPairwise" in c ? (c.minPairwise as number) : undefined,
        "minGood" in c ? (c.minGood as number) : undefined,
      );
      expect(got).toEqual(c.expect);
    });
  }
});

describe("shared quality-gate cases", () => {
  for (const c of fixtures.quality) {
    it(c.name, () => {
      expect(qualityIssue(c.boxes)).toBe(c.expect);
      expect(primaryIndex(c.boxes)).toBe(c.primary ?? -1);
    });
  }
});

describe("detector preprocessing", () => {
  it.each([
    [480, 640, 480, 640],
    [640, 480, 640, 480],
    [1000, 500, 640, 320],
    [720, 1280, 360, 640],
    [333, 1000, 213, 640],
  ])("letterbox %ix%i -> %ix%i", (h, w, nh, nw) => {
    const r = letterboxSize(h, w, SIZE);
    expect([r.newH, r.newW]).toEqual([nh, nw]);
    expect(r.scale).toBeCloseTo(nh / h, 12);
  });

  it("pastes top-left, RGB order, (p - 127.5) / 128, zero padding", () => {
    const img: RgbImage = { width: 640, height: 480, data: new Uint8Array(640 * 480 * 3) };
    for (let i = 0; i < img.data.length; i += 3) img.data.set([30, 20, 10], i);
    const { blob, scale } = detectorInput(img);
    const plane = SIZE * SIZE;
    expect(scale).toBe(1);
    expect(blob.length).toBe(3 * plane);
    expect([blob[0], blob[plane], blob[2 * plane]]).toEqual([30, 20, 10].map((p) => Math.fround((p - 127.5) / 128)));
    expect(blob[480 * SIZE]).toBe(Math.fround(-127.5 / 128));
  });

  it("bilinear resize uses half-pixel centres and clamps edges", () => {
    const img: RgbImage = { width: 4, height: 1, data: Uint8Array.from([0, 0, 0, 100, 100, 100, 200, 200, 200, 255, 255, 255]) };
    const r = resizeBilinear(img, 2, 1);
    // dst 0 -> src 0.5: (0 + 100) / 2; dst 1 -> src 2.5: (200 + 255) / 2
    expect(Array.from(r.data)).toEqual([50, 50, 50, 228, 228, 228]);
    const up = resizeBilinear({ width: 2, height: 1, data: Uint8Array.from([0, 0, 0, 100, 100, 100]) }, 4, 1);
    expect(Array.from(up.data.filter((_, i) => i % 3 === 0))).toEqual([0, 25, 75, 100]);
  });
});

describe("detector decoding", () => {
  it("generates 16800 anchors, x inner, each twice", () => {
    const counts = DET.strides.map((s) => anchorCenters(s).length / 2);
    expect(counts).toEqual([12800, 3200, 800]);
    expect(counts.reduce((a, b) => a + b)).toBe(16800);
    expect(Array.from(anchorCenters(8).slice(0, 10))).toEqual([0, 0, 0, 0, 8, 0, 8, 0, 16, 0]);
    expect(Array.from(anchorCenters(8).slice(320, 322))).toEqual([0, 8]);
  });

  it("decodes boxes and landmarks, divides by det_scale, applies the score threshold", () => {
    const outs: Float32Array[] = [];
    for (const width of [1, 4, 10]) for (const s of DET.strides) outs.push(new Float32Array((SIZE / s) ** 2 * 2 * width));
    // stride 16 is index 1; anchor 420 = location (x=10, y=5) -> centre (160, 80)
    outs[1][420] = 0.9;
    outs[4].set([2, 3, 4, 5], 420 * 4);
    outs[7].set([-1, -1, 1, -1, 0, 0, -1, 1, 1, 1], 420 * 10);
    outs[0][0] = 0.49;
    const dets = decodeDetections(outs, 0.5);
    expect(dets).toHaveLength(1);
    expect(dets[0].box).toEqual([256, 64, 448, 320]);
    expect(dets[0].landmarks[0]).toEqual([288, 128]);
    expect(dets[0].landmarks[4]).toEqual([352, 192]);
  });

  const d = (box: number[], score: number): Detection => ({ box: box as Detection["box"], score, landmarks: [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]] });
  it("NMS suppresses IoU > 0.4 and sorts by score", () => {
    const kept = nms([d([0, 0, 99, 99], 0.8), d([10, 0, 109, 99], 0.9), d([200, 200, 299, 299], 0.7), d([0, 0, 99, 99], 0.6)], 0.4);
    expect(kept.map((k) => k.score)).toEqual([0.9, 0.7]);
    expect(nms([d([0, 0, 99, 99], 0.9), d([0, 0, 99, 39], 0.8)], 0.4)).toHaveLength(2); // IoU exactly 0.4 survives
    expect(nms([d([0, 0, 99, 99], 0.9), d([0, 0, 99, 40], 0.8)], 0.4)).toHaveLength(1);
  });
});

describe("alignment", () => {
  it("maps the template to itself", () => {
    const m = similarityTransform(TEMPLATE, TEMPLATE);
    [1, 0, 0, 0, 1, 0].forEach((v, i) => expect(m[i]).toBeCloseTo(v, 12));
  });

  it.each([[25, 2.7, 300, 140], [-40, 0.6, -5, 12], [180, 1.3, 50, 60]])(
    "maps a face rotated %i deg, scaled %f back within 0.5 px",
    (deg, scale, tx, ty) => {
      const t = (deg * Math.PI) / 180;
      const face = TEMPLATE.map(([x, y]) => [scale * (Math.cos(t) * x - Math.sin(t) * y) + tx, scale * (Math.sin(t) * x + Math.cos(t) * y) + ty] as Point);
      const m = similarityTransform(face, TEMPLATE);
      face.forEach((p, i) => {
        const q = apply(m, p);
        expect(Math.hypot(q[0] - TEMPLATE[i][0], q[1] - TEMPLATE[i][1])).toBeLessThan(0.5);
      });
    },
  );

  it("never reflects", () => {
    const mirrored = TEMPLATE.map(([x, y]) => [-x, y] as Point);
    const m = similarityTransform(mirrored, TEMPLATE);
    expect(m[0] * m[4] - m[1] * m[3]).toBeGreaterThan(0);
  });

  it("warps with zero border outside the source", () => {
    const img: RgbImage = { width: 50, height: 50, data: new Uint8Array(50 * 50 * 3).fill(200) };
    const out = warpAffine(img, [1, 0, 0, 0, 1, 0], 112, 112);
    expect(out.data[(10 * 112 + 10) * 3]).toBe(200);
    expect(out.data[(80 * 112 + 80) * 3]).toBe(0);
    // half a pixel past the edge blends with the zero border
    const shifted = warpAffine(img, [1, 0, 0.5, 0, 1, 0], 112, 112);
    expect(shifted.data[(10 * 112 + 50) * 3]).toBe(100);
  });
});

describe("resampling matches OpenCV (spec/fixtures/face/resample.json, written by cv2)", () => {
  const src: RgbImage = { width: resample.src.width, height: resample.src.height, data: Uint8Array.from(resample.src.data) };
  const maxDiff = (a: Uint8Array, b: number[]) => a.reduce((m, v, i) => Math.max(m, Math.abs(v - b[i])), 0);
  // cv2 uses fixed-point weights; the float formula may differ by one grey level.
  for (const r of resample.resize) {
    it(`resize to ${r.width}x${r.height} within 1 level of cv2.INTER_LINEAR`, () => {
      expect(maxDiff(resizeBilinear(src, r.width, r.height).data, r.data)).toBeLessThanOrEqual(1);
    });
  }
  it("warpAffine within 1 level of cv2.warpAffine (constant 0 border)", () => {
    const w = resample.warp;
    const out = warpAffine(src, w.matrix as [number, number, number, number, number, number], w.width, w.height);
    expect(maxDiff(out.data, w.data)).toBeLessThanOrEqual(1);
  });
});
