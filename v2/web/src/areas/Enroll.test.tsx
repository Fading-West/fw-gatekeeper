import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { C, type WorkerDetail } from "../../../domain";
import Enroll from "./Enroll";
import Worker from "./Worker";

const worker = { workerId: "sample", name: "Worker A", active: true, assignmentToday: "none" } as WorkerDetail;
const mocks = vi.hoisted(() => ({ save: vi.fn(), load: vi.fn() }));
vi.mock("convex/react", () => ({
  useQuery: (_ref: unknown, args: { date?: string }) => args.date ? worker : [],
  useMutation: () => mocks.save,
}));
vi.mock("../lib/session", () => ({ useSession: () => ({ canEdit: true }), useToday: () => "2026-12-16" }));
vi.mock("../lib/router", () => ({
  useLocation: () => ({ query: new URLSearchParams("enroll=1") }),
  Link: "a",
}));
vi.mock("../../../face/web", async () => ({
  loadFaceEngine: mocks.load,
  imageDataToRgb: () => ({ width: 1, height: 1, data: new Uint8Array(3) }),
  consistencyGate: (await import("../../../face/web/math")).consistencyGate,
}));

let tree: ReactTestRenderer;
afterEach(async () => {
  await act(async () => tree.unmount());
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("keeps old enrollment links on the worker page when models were omitted", async () => {
  vi.stubEnv("FWG_FACE_MODELS", "absent");
  await act(async () => { tree = create(<Worker workerId={worker.workerId} />); });
  expect(JSON.stringify(tree.toJSON())).toContain("Face enrollment is unavailable");
  expect(tree.root.findAllByType(Enroll)).toHaveLength(0);
  expect(JSON.stringify(tree.toJSON())).not.toContain("Enroll face");
});

it.each([
  ["model recognition.onnx: HTTP 404", "model is missing"],
  ["MODEL_DIGEST_MISMATCH", "didn't download correctly"],
])("does not request camera access when model loading fails (%s)", async (error, message) => {
  mocks.load.mockRejectedValue(new Error(error));
  const getUserMedia = vi.fn();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  await act(async () => { tree = create(<Enroll worker={worker} onClose={vi.fn()} />); });
  await act(async () => tree.root.findByType("input").props.onChange({ target: { checked: true } }));
  await act(async () => tree.root.findAllByType("button").find(b => b.children.includes("Start camera"))!.props.onClick());
  await vi.waitFor(() => expect(JSON.stringify(tree.toJSON())).toContain(message));
  expect(getUserMedia).not.toHaveBeenCalled();
});

it.each(["consistent", "inconsistent"])("checks consent and handles %s synthetic captures", async (quality) => {
  const stop = vi.fn();
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop }] }));
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  const ctx = { drawImage: vi.fn(), getImageData: () => ({}) };
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ctx }) });
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => queueMicrotask(callback));
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  let frame = 0;
  const analyze = vi.fn(async () => {
    now += C.enrollment.captureSpacingMs;
    const embedding = new Float32Array(C.face.recognizer.embeddingDim);
    embedding[quality === "consistent" ? 0 : frame++] = 1;
    return { issue: null, embedding };
  });
  mocks.load.mockResolvedValue({ modelVersion: "synthetic", analyze });
  const video = { readyState: 2, videoWidth: 1, videoHeight: 1, play: async () => {} };
  await act(async () => {
    tree = create(<Enroll worker={worker} onClose={vi.fn()} />, {
      createNodeMock: (el) => el.type === "video" ? video : null,
    });
  });
  const button = (name: string) => tree.root.findAllByType("button").find(b => b.children.includes(name))!;
  expect(button("Start camera").props.disabled).toBe(true);
  expect(mocks.load).not.toHaveBeenCalled();
  expect(getUserMedia).not.toHaveBeenCalled();
  await act(async () => tree.root.findByType("input").props.onChange({ target: { checked: true } }));
  await act(async () => button("Start camera").props.onClick());
  await vi.waitFor(() => expect(JSON.stringify(tree.toJSON())).toContain(quality === "consistent" ? "Face saved" : "look enough alike"));
  expect(mocks.load).toHaveBeenCalledBefore(getUserMedia);
  expect(analyze).toHaveBeenCalledTimes(C.enrollment.captureFrames);
  if (quality === "consistent") {
    const unit = Array(C.face.recognizer.embeddingDim).fill(0);
    unit[0] = 1;
    expect(mocks.save).toHaveBeenCalledExactlyOnceWith({
      workerId: worker.workerId, modelVersion: "synthetic",
      embeddings: Array(C.enrollment.captureFrames).fill(unit),
      consentAgeMs: C.enrollment.captureFrames * C.enrollment.captureSpacingMs,
    });
  } else {
    expect(mocks.save).not.toHaveBeenCalled();
    await act(async () => button("Cancel").props.onClick());
  }
  expect(stop).toHaveBeenCalledTimes(1);
});
