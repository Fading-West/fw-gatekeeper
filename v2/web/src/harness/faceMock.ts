// TEST HARNESS ONLY (aliased for face/web in `vite --mode harness`): a fake engine so the enrollment
// screen can be exercised without models. ?face=small keeps reporting "face too small".
import { C } from "../../../domain/constants";
// "face/web/index" (not "face/web") so the harness alias does not point this file at itself.
import type { Detection, FaceEngine, FrameAnalysis, RgbImage } from "../../../face/web/index";
import { harnessParam } from "./params";

export { consistencyGate, imageDataToRgb, MODEL_VERSION } from "../../../face/web/index";

const dim = C.face.recognizer.embeddingDim;
const base = Float32Array.from({ length: dim }, (_, i) => Math.sin(i + 1));

function embedding(): Float32Array {
  const v = base.map((x) => x + (Math.random() - 0.5) * 0.1);
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}

export async function loadFaceEngine(): Promise<FaceEngine> {
  await new Promise((r) => setTimeout(r, 300));
  const analyze = async (img: RgbImage): Promise<FrameAnalysis> => {
    await new Promise((r) => setTimeout(r, 150));
    const w = img.width, h = img.height;
    const small = harnessParam("face") === "small";
    const s = small ? 0.12 : 0.36;
    const box: [number, number, number, number] = [w * (0.5 - s / 2), h * (0.45 - s / 1.5), w * (0.5 + s / 2), h * (0.45 + s / 1.5)];
    const detection: Detection = { box, score: 0.9, landmarks: [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]] };
    return small ? { issue: "face_too_small", detection, embedding: null } : { issue: null, detection, embedding: embedding() };
  };
  return {
    modelVersion: C.face.modelVersion,
    detect: async () => [],
    align: (img) => img,
    embedAligned: async () => embedding(),
    analyze,
    dispose: async () => undefined,
  };
}
