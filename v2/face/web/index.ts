// Browser face module (onnxruntime-web). Owner: builder B. Consumer: builder D (People > Enroll).
// SIGNATURES ARE FROZEN (CONTRACT.md section 7.8). Pure steps live in ./pipeline.ts.
// Must produce embeddings that match fwg_face (Python) on the same image: cosine >= face.parity.minCosine.
import * as ort from "onnxruntime-web";
import { C } from "../../domain/constants";
import { l2normalize } from "./math";
import { alignFace, decodeDetections, detectorInput, primaryIndex, qualityIssue, recognizerInput } from "./pipeline";

export { consistencyGate, cosine, embeddingFromBase64, embeddingToBase64, l2normalize, meanTemplate } from "./math";
export type { ConsistencyResult, Embedding } from "./math";

/** Tightly packed RGB8, row-major, length = width * height * 3. */
export interface RgbImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export type Point = [number, number];

export interface Detection {
  /** [x1, y1, x2, y2] in source-image pixels. */
  box: [number, number, number, number];
  score: number;
  /** left_eye, right_eye, nose, mouth_left, mouth_right (source-image pixels). */
  landmarks: [Point, Point, Point, Point, Point];
}

export type QualityIssue = "no_face" | "multiple_faces" | "face_too_small";

export interface FrameAnalysis {
  issue: QualityIssue | null;
  /** Primary (largest) face, or null when issue === "no_face". */
  detection: Detection | null;
  /** 512-d L2-normalized; null whenever issue !== null. */
  embedding: Float32Array | null;
}

export interface FaceEngine {
  readonly modelVersion: string;
  /** All faces with score >= detector.scoreThreshold after NMS, sorted by score desc. */
  detect(image: RgbImage): Promise<Detection[]>;
  /** 112x112 aligned RGB crop (exposed for parity tests and UI preview). */
  align(image: RgbImage, detection: Detection): RgbImage;
  /** Embedding of an aligned 112x112 RGB crop, L2-normalized. */
  embedAligned(face: RgbImage): Promise<Float32Array>;
  /** detect -> quality gate (R-ENROLL-01) -> align -> embed. */
  analyze(image: RgbImage): Promise<FrameAnalysis>;
  dispose(): Promise<void>;
}

export interface LoadOptions {
  /** Base URL serving detection.onnx and recognition.onnx. Default "/models/". */
  modelBaseUrl?: string;
  /** Verify SHA-256 of fetched models against constants (default true). */
  verify?: boolean;
}

export const MODEL_VERSION: string = C.face.modelVersion;

async function sha256Hex(buf: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function loadSession(base: string | null, spec: { file: string; sha256: string; url: string }, verify: boolean) {
  // Fetch only the pinned binaries. Never send dashboard URLs, credentials or camera data upstream.
  const res = base === null
    ? await fetch(spec.url, { credentials: "omit", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(60_000) })
    : await fetch(base + spec.file);
  if (!res.ok) throw new Error(`model ${spec.file}: HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  if (verify && (await sha256Hex(buf)) !== spec.sha256) throw new Error("MODEL_DIGEST_MISMATCH");
  return ort.InferenceSession.create(new Uint8Array(buf), { executionProviders: ["wasm"] });
}

class Engine implements FaceEngine {
  readonly modelVersion = MODEL_VERSION;
  constructor(private det: ort.InferenceSession, private rec: ort.InferenceSession, private onDispose: () => void) {}

  async detect(image: RgbImage): Promise<Detection[]> {
    const size = C.face.detector.inputSize[0];
    const { blob, scale } = detectorInput(image);
    const results = await this.det.run({ [C.face.detector.inputName]: new ort.Tensor("float32", blob, [1, 3, size, size]) });
    // Graph order by outputNames: names like "443" are integer-like keys, so object order is numeric.
    const outputs = this.det.outputNames.map((name) => results[name].data as Float32Array);
    return decodeDetections(outputs, scale);
  }

  align(image: RgbImage, detection: Detection): RgbImage {
    return alignFace(image, detection);
  }

  async embedAligned(face: RgbImage): Promise<Float32Array> {
    const [w, h] = C.face.recognizer.inputSize;
    const input = new ort.Tensor("float32", recognizerInput([face]), [1, 3, h, w]);
    const results = await this.rec.run({ [C.face.recognizer.inputName]: input });
    return l2normalize(results[this.rec.outputNames[0]].data as Float32Array);
  }

  async analyze(image: RgbImage): Promise<FrameAnalysis> {
    const dets = await this.detect(image);
    const boxes = dets.map((d) => d.box);
    const issue = qualityIssue(boxes);
    const detection = dets.length ? dets[primaryIndex(boxes)] : null;
    if (issue !== null || detection === null) return { issue, detection, embedding: null };
    return { issue: null, detection, embedding: await this.embedAligned(this.align(image, detection)) };
  }

  async dispose(): Promise<void> {
    this.onDispose();
    await Promise.all([this.det.release(), this.rec.release()]);
  }
}

const engines = new Map<string, Promise<FaceEngine>>();

/**
 * Load + SHA-256-verify both models. Rejects with Error("MODEL_DIGEST_MISMATCH") on a bad file.
 * Sessions are created once per (modelBaseUrl, verify) and shared until dispose().
 */
export async function loadFaceEngine(options: LoadOptions = {}): Promise<FaceEngine> {
  const base = options.modelBaseUrl ?? (import.meta.env?.FWG_UPSTREAM_MODELS ? null : "/models/");
  const verify = base === null || (options.verify ?? true);
  const key = `${base}|${verify}`;
  let engine = engines.get(key);
  if (!engine) {
    // Single-threaded wasm: works without COOP/COEP headers (CONTRACT 7.8).
    ort.env.wasm.numThreads = 1;
    let failed = false;
    const loaded: ort.InferenceSession[] = [];
    const release = (session: ort.InferenceSession) => {
      // Cleanup must not replace or delay the original load failure.
      try { void session.release().catch(() => {}); } catch { /* preserve load error */ }
    };
    const trackedLoad = async (spec: { file: string; sha256: string; url: string }) => {
      const session = await loadSession(base, spec, verify);
      if (failed) release(session); else loaded.push(session);
      return session;
    };
    engine = Promise.all([trackedLoad(C.face.detector), trackedLoad(C.face.recognizer)]).then(
      ([det, rec]) => new Engine(det, rec, () => engines.delete(key)),
      (error: unknown) => {
        failed = true;
        loaded.forEach(release);
        throw error;
      },
    );
    engines.set(key, engine);
    engine.catch(() => engines.delete(key));
  }
  return engine;
}

/** Convert a canvas ImageData (RGBA) to RgbImage. */
export function imageDataToRgb(img: { width: number; height: number; data: Uint8ClampedArray }): RgbImage {
  const out = new Uint8Array(img.width * img.height * 3);
  for (let i = 0, j = 0; i < img.data.length; i += 4, j += 3) {
    out[j] = img.data[i];
    out[j + 1] = img.data[i + 1];
    out[j + 2] = img.data[i + 2];
  }
  return { width: img.width, height: img.height, data: out };
}
