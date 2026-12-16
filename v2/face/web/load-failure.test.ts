import { afterEach, beforeEach, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ create: vi.fn(), env: { wasm: { numThreads: 0 } } }));
vi.mock("onnxruntime-web", () => ({ env: runtime.env, InferenceSession: { create: runtime.create } }));
import { loadFaceEngine } from "./index";

beforeEach(() => {
  runtime.create.mockReset();
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1]))));
});
afterEach(() => vi.unstubAllGlobals());

it("releases an initialized session when its peer fails and permits retry", async () => {
  const detector = { release: vi.fn(async () => {}) };
  runtime.create.mockResolvedValueOnce(detector).mockRejectedValueOnce(new Error("recognizer failed"));
  await expect(loadFaceEngine({ modelBaseUrl: "/failed-pair/", verify: false })).rejects.toThrow("recognizer failed");
  expect(detector.release).toHaveBeenCalledOnce();
  const nextDetector = { release: vi.fn(async () => {}) };
  const nextRecognizer = { release: vi.fn(async () => {}) };
  runtime.create.mockResolvedValueOnce(nextDetector).mockResolvedValueOnce(nextRecognizer);
  const engine = await loadFaceEngine({ modelBaseUrl: "/failed-pair/", verify: false });
  expect(nextDetector.release).not.toHaveBeenCalled();
  await engine.dispose();
  expect(nextDetector.release).toHaveBeenCalledOnce();
  expect(nextRecognizer.release).toHaveBeenCalledOnce();
});

it("releases a session that finishes after the engine load already failed", async () => {
  let complete!: (session: { release: ReturnType<typeof vi.fn> }) => void;
  const pending = new Promise(resolve => { complete = resolve; });
  const detector = { release: vi.fn(async () => {}) };
  runtime.create.mockReturnValueOnce(pending).mockRejectedValueOnce(new Error("recognizer failed"));
  await expect(loadFaceEngine({ modelBaseUrl: "/late-pair/", verify: false })).rejects.toThrow("recognizer failed");
  complete(detector);
  await vi.waitFor(() => expect(detector.release).toHaveBeenCalledOnce());
});

it("fetches pinned upstream files without credentials or referrers and always checks hashes", async () => {
  vi.stubEnv("FWG_UPSTREAM_MODELS", "true");
  try {
    const { C } = await import("../../domain/constants");
    await expect(loadFaceEngine({ verify: false })).rejects.toThrow("MODEL_DIGEST_MISMATCH");
    for (const model of [C.face.detector, C.face.recognizer]) {
      expect(fetch).toHaveBeenCalledWith(model.url, expect.objectContaining({ credentials: "omit", referrerPolicy: "no-referrer" }));
    }
    expect(runtime.create).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});
