// Pure face-pipeline steps (no onnxruntime): CONTRACT.md 7.2-7.6. Owner: builder B.
// Python twin: face/python/src/fwg_face/{detect,align,quality}.py. Parity: face/web/parity.test.ts.
import { C } from "../../domain/constants";
import type { Detection, Point, QualityIssue, RgbImage } from "./index";

const DET = C.face.detector;
const REC = C.face.recognizer;
const ALIGN = C.face.alignment;
type Matrix = [number, number, number, number, number, number]; // [a, b, c, d, e, f]: x' = a x + b y + c

export function letterboxSize(h: number, w: number, size: number): { newH: number; newW: number; scale: number } {
  let newH: number, newW: number;
  if (h / w > 1) {
    newH = size;
    newW = Math.trunc(size / (h / w));
  } else {
    newW = size;
    newH = Math.trunc(size * (h / w));
  }
  return { newH, newW, scale: newH / h };
}

/** Bilinear resize with half-pixel centres, clamped to the edge (cv2.INTER_LINEAR), rounded to uint8. */
export function resizeBilinear(img: RgbImage, outW: number, outH: number): RgbImage {
  if (outW === img.width && outH === img.height) return img;
  const { width: w, height: h, data } = img;
  const out = new Uint8Array(outW * outH * 3);
  const sx = w / outW, sy = h / outH;
  const axis = (dst: number, s: number, n: number): [number, number, number] => {
    let f = (dst + 0.5) * s - 0.5;
    let i = Math.floor(f);
    f -= i;
    if (i < 0) { i = 0; f = 0; }
    if (i >= n - 1) { i = n - 1; f = 0; }
    return [i, Math.min(i + 1, n - 1), f];
  };
  const xs = Array.from({ length: outW }, (_, x) => axis(x, sx, w));
  for (let y = 0; y < outH; y++) {
    const [y0, y1, fy] = axis(y, sy, h);
    for (let x = 0; x < outW; x++) {
      const [x0, x1, fx] = xs[x];
      const p00 = (y0 * w + x0) * 3, p01 = (y0 * w + x1) * 3, p10 = (y1 * w + x0) * 3, p11 = (y1 * w + x1) * 3;
      const o = (y * outW + x) * 3;
      for (let c = 0; c < 3; c++) {
        const top = data[p00 + c] * (1 - fx) + data[p01 + c] * fx;
        const bot = data[p10 + c] * (1 - fx) + data[p11 + c] * fx;
        out[o + c] = Math.round(top * (1 - fy) + bot * fy);
      }
    }
  }
  return { width: outW, height: outH, data: out };
}

/** RGB image -> [1,3,S,S] float32 detector blob (top-left letterbox) and det_scale. */
export function detectorInput(img: RgbImage): { blob: Float32Array; scale: number } {
  const size = DET.inputSize[0];
  const { newH, newW, scale } = letterboxSize(img.height, img.width, size);
  const r = resizeBilinear(img, newW, newH);
  const plane = size * size;
  const blob = new Float32Array(3 * plane).fill((0 - DET.mean) / DET.std);
  for (let y = 0; y < newH; y++) {
    for (let x = 0; x < newW; x++) {
      const i = (y * newW + x) * 3, o = y * size + x;
      for (let c = 0; c < 3; c++) blob[c * plane + o] = (r.data[i + c] - DET.mean) / DET.std;
    }
  }
  return { blob, scale };
}

const anchorCache = new Map<number, Float32Array>();
/** Anchor centres (x, y) interleaved, row-major (y outer, x inner), each repeated anchorsPerLocation times. */
export function anchorCenters(stride: number): Float32Array {
  let a = anchorCache.get(stride);
  if (!a) {
    const n = DET.inputSize[0] / stride, k = DET.anchorsPerLocation;
    a = new Float32Array(n * n * k * 2);
    let j = 0;
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) for (let r = 0; r < k; r++) { a[j++] = x * stride; a[j++] = y * stride; }
    anchorCache.set(stride, a);
  }
  return a;
}

/** Decode the 9 detector outputs in graph order (scores, boxes, landmarks per stride), then NMS. */
export function decodeDetections(outputs: ArrayLike<number>[], scale: number): Detection[] {
  const strides = DET.strides, k = strides.length;
  const found: Detection[] = [];
  strides.forEach((s, si) => {
    const scores = outputs[si], boxes = outputs[si + k], kps = outputs[si + 2 * k];
    const centers = anchorCenters(s);
    for (let i = 0; i < scores.length; i++) {
      const score = scores[i];
      if (!(score >= DET.scoreThreshold)) continue;
      const cx = centers[2 * i], cy = centers[2 * i + 1];
      const b = 4 * i, p = 10 * i;
      const landmarks = [0, 1, 2, 3, 4].map(
        (q) => [(cx + kps[p + 2 * q] * s) / scale, (cy + kps[p + 2 * q + 1] * s) / scale] as Point,
      ) as Detection["landmarks"];
      found.push({
        box: [(cx - boxes[b] * s) / scale, (cy - boxes[b + 1] * s) / scale, (cx + boxes[b + 2] * s) / scale, (cy + boxes[b + 3] * s) / scale],
        score,
        landmarks,
      });
    }
  });
  return nms(found, DET.nmsIouThreshold);
}

/** insightface NMS: +1 pixel areas, suppress IoU > threshold; result sorted by score desc (stable). */
export function nms(dets: Detection[], iouThreshold: number): Detection[] {
  const order = dets.map((d, i) => ({ d, i })).sort((a, b) => b.d.score - a.d.score || a.i - b.i).map((o) => o.d);
  const area = (d: Detection) => (d.box[2] - d.box[0] + 1) * (d.box[3] - d.box[1] + 1);
  const keep: Detection[] = [];
  let rest = order;
  while (rest.length) {
    const [top, ...others] = rest;
    keep.push(top);
    rest = others.filter((o) => {
      const w = Math.max(0, Math.min(top.box[2], o.box[2]) - Math.max(top.box[0], o.box[0]) + 1);
      const h = Math.max(0, Math.min(top.box[3], o.box[3]) - Math.max(top.box[1], o.box[1]) + 1);
      const inter = w * h;
      return inter / (area(top) + area(o) - inter) <= iouThreshold;
    });
  }
  return keep;
}

type Box = readonly [number, number, number, number] | readonly number[];
const boxArea = (b: Box) => (b[2] - b[0]) * (b[3] - b[1]);

/** Index of the largest box (first on ties), or -1. */
export function primaryIndex(boxes: Box[]): number {
  let best = -1;
  boxes.forEach((b, i) => { if (best < 0 || boxArea(b) > boxArea(boxes[best])) best = i; });
  return best;
}

/** R-ENROLL-01 / CONTRACT 7.4, in order: no_face, multiple_faces, face_too_small. */
export function qualityIssue(boxes: Box[]): QualityIssue | null {
  if (boxes.length === 0) return "no_face";
  const areas = boxes.map(boxArea).sort((a, b) => b - a);
  if (areas.length > 1 && areas[1] >= C.enrollment.competingFaceAreaRatio * areas[0]) return "multiple_faces";
  const p = boxes[primaryIndex(boxes)];
  if (Math.min(p[2] - p[0], p[3] - p[1]) < C.enrollment.minFacePx) return "face_too_small";
  return null;
}

/** Least-squares 2-D similarity src -> dst (closed-form Umeyama, no reflection). */
export function similarityTransform(src: readonly Point[], dst: readonly Point[]): Matrix {
  const n = src.length;
  let smx = 0, smy = 0, dmx = 0, dmy = 0;
  for (let i = 0; i < n; i++) { smx += src[i][0]; smy += src[i][1]; dmx += dst[i][0]; dmy += dst[i][1]; }
  smx /= n; smy /= n; dmx /= n; dmy /= n;
  let v = 0, pa = 0, pb = 0;
  for (let i = 0; i < n; i++) {
    const x = src[i][0] - smx, y = src[i][1] - smy, u = dst[i][0] - dmx, w = dst[i][1] - dmy;
    v += x * x + y * y; pa += x * u + y * w; pb += x * w - y * u;
  }
  if (v === 0) throw new Error("degenerate landmarks");
  const a = pa / v, b = pb / v;
  return [a, -b, dmx - (a * smx - b * smy), b, a, dmy - (b * smx + a * smy)];
}

/** Warp to outW x outH: each output pixel samples M^-1 [u, v, 1] bilinearly; outside pixels contribute borderValue. */
export function warpAffine(img: RgbImage, m: Matrix, outW: number, outH: number): RgbImage {
  const [a, b, c, d, e, f] = m;
  const det = a * e - b * d;
  const ia = e / det, ib = -b / det, id = -d / det, ie = a / det;
  const ic = -(ia * c + ib * f), iF = -(id * c + ie * f);
  const { width: w, height: h, data } = img;
  const border = ALIGN.borderValue;
  const out = new Uint8Array(outW * outH * 3);
  const px = (x: number, y: number, ch: number) => (x < 0 || y < 0 || x >= w || y >= h ? border : data[(y * w + x) * 3 + ch]);
  for (let v = 0; v < outH; v++) {
    for (let u = 0; u < outW; u++) {
      // Snap to cv2's 1/32-pixel source grid (AB_BITS=10, INTER_BITS=5) so crops match fwg_face closely.
      const sx = ((Math.round((ib * v + ic) * 1024) + Math.round(ia * u * 1024) + 16) >> 5) / 32;
      const sy = ((Math.round((ie * v + iF) * 1024) + Math.round(id * u * 1024) + 16) >> 5) / 32;
      const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
      const o = (v * outW + u) * 3;
      for (let ch = 0; ch < 3; ch++) {
        const top = px(x0, y0, ch) * (1 - fx) + px(x0 + 1, y0, ch) * fx;
        const bot = px(x0, y0 + 1, ch) * (1 - fx) + px(x0 + 1, y0 + 1, ch) * fx;
        out[o + ch] = Math.round(top * (1 - fy) + bot * fy);
      }
    }
  }
  return { width: outW, height: outH, data: out };
}

/** 5-point alignment of a detection to the ArcFace template, 112x112 RGB. */
export function alignFace(img: RgbImage, det: Detection): RgbImage {
  const m = similarityTransform(det.landmarks, ALIGN.template as Point[]);
  return warpAffine(img, m, ALIGN.size[0], ALIGN.size[1]);
}

/** Aligned RGB crops -> [N,3,112,112] float32 recognizer blob. */
export function recognizerInput(faces: RgbImage[]): Float32Array {
  const [w, h] = REC.inputSize, plane = w * h;
  const blob = new Float32Array(faces.length * 3 * plane);
  faces.forEach((f, n) => {
    if (f.width !== w || f.height !== h) throw new Error("aligned face must be 112x112");
    for (let i = 0; i < plane; i++) {
      for (let c = 0; c < 3; c++) blob[(n * 3 + c) * plane + i] = (f.data[i * 3 + c] - REC.mean) / REC.std;
    }
  });
  return blob;
}
