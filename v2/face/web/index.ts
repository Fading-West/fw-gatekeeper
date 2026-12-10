// Browser face module (onnxruntime-web). Owner: builder B. Consumer: builder D (People > Enroll).
// SIGNATURES ARE FROZEN (CONTRACT.md section 7.8). Bodies are scaffold stubs until B implements them.
// Must produce embeddings that match fwg_face (Python) on the same image: cosine >= face.parity.minCosine.
import { C } from "../../domain/constants";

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

/** Load + SHA-256-verify both models. Rejects with Error("MODEL_DIGEST_MISMATCH") on a bad file. */
export async function loadFaceEngine(_options: LoadOptions = {}): Promise<FaceEngine> {
  throw new Error("not implemented (builder B)");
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
