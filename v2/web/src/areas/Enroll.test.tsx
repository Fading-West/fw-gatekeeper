import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import { C, type WorkerDetail } from "../../../domain";
import Enroll from "./Enroll";
import Worker from "./Worker";

const worker = { workerId: "sample", rosterSequence: 7, name: "Worker A", active: true, assignmentToday: "none" } as WorkerDetail;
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
  vi.useRealTimers();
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
  const getUserMedia = vi.fn(async () => Object.assign(new EventTarget(), { getTracks: () => [{ stop }] }));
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
  const video = { readyState: 2, videoWidth: 1, videoHeight: 1, get currentTime() { return now / 1000; }, play: async () => {} };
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
      workerId: worker.workerId, expectedSequence: 7, modelVersion: "synthetic",
      embeddings: Array(C.enrollment.captureFrames).fill(unit),
      consentAgeMs: C.enrollment.captureFrames * C.enrollment.captureSpacingMs,
    });
  } else {
    expect(mocks.save).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledTimes(1);
    await act(async () => button("Cancel").props.onClick());
  }
  expect(stop).toHaveBeenCalledTimes(1);
});

it("offers the next person only after the face is saved", async () => {
  const onNext = vi.fn(), onDone = vi.fn(), onClose = vi.fn();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia: async () => Object.assign(new EventTarget(), { getTracks: () => [{ stop: vi.fn() }] }) } });
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({ drawImage: vi.fn(), getImageData: () => ({}) }) }) });
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => queueMicrotask(callback));
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const embedding = new Float32Array(C.face.recognizer.embeddingDim);
  embedding[0] = 1;
  mocks.load.mockResolvedValue({ modelVersion: "synthetic", analyze: async () => { now += C.enrollment.captureSpacingMs; return { issue: null, embedding }; } });
  const video = { readyState: 2, videoWidth: 1, videoHeight: 1, get currentTime() { return now / 1000; }, play: async () => {} };
  await act(async () => {
    tree = create(<Enroll worker={worker} onClose={onClose} onDone={onDone} onNext={onNext} />, { createNodeMock: el => el.type === "video" ? video : null });
  });
  const button = (name: string) => tree.root.findAllByType("button").find(b => b.children.includes(name));
  expect(button("Enroll next person")).toBeUndefined();
  await act(async () => tree.root.findByType("input").props.onChange({ target: { checked: true } }));
  await act(async () => button("Start camera")!.props.onClick());
  await vi.waitFor(() => expect(button("Enroll next person")).toBeTruthy());
  await act(async () => button("Enroll next person")!.props.onClick());
  await act(async () => button("Done")!.props.onClick());
  expect([onNext, onDone, onClose].map(f => f.mock.calls.length)).toEqual([1, 1, 0]);
});

async function setupCamera() {
  const stop = vi.fn();
  const camera = Object.assign(new EventTarget(), { getTracks: () => [{ stop }] });
  const getUserMedia = vi.fn(async () => camera);
  const analyze = vi.fn(async () => ({ issue: "no_face" }));
  mocks.load.mockResolvedValue({ analyze });
  const video = {
    readyState: 2, videoWidth: 1, videoHeight: 1, currentTime: 0,
    play: vi.fn(async () => {}),
    requestVideoFrameCallback: vi.fn((_callback: () => void) => 1),
    cancelVideoFrameCallback: vi.fn(),
  };
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  vi.stubGlobal("document", { createElement: () => ({ getContext: () => ({ drawImage: vi.fn(), getImageData: () => ({}) }) }) });
  await act(async () => {
    tree = create(<Enroll worker={worker} onClose={vi.fn()} />, {
      createNodeMock: el => el.type === "video" ? video : null,
    });
  });
  const click = (label: string) => act(async () => {
    tree.root.findAllByType("button").find(b => b.children.includes(label))!.props.onClick();
  });
  await act(async () => tree.root.findByType("input").props.onChange({ target: { checked: true } }));
  return { camera, getUserMedia, stop, analyze, video, click };
}

it("releases a late permission grant after cancel without analyzing video", async () => {
  const { camera, getUserMedia, stop, analyze, click } = await setupCamera();
  let grant!: (s: typeof camera) => void;
  getUserMedia.mockReturnValueOnce(new Promise(resolve => { grant = resolve; }));
  await click("Start camera");
  await vi.waitFor(() => expect(getUserMedia).toHaveBeenCalledOnce());
  expect(JSON.stringify(tree.toJSON())).toContain("Waiting for camera access");
  await click("Cancel");
  await act(async () => grant(camera));
  expect(stop).toHaveBeenCalledOnce();
  expect(analyze).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
});

it("requires new consent if verification outlasts the consent window", async () => {
  vi.useFakeTimers();
  const { getUserMedia, click } = await setupCamera();
  let loaded!: () => void;
  mocks.load.mockReturnValueOnce(new Promise<void>(resolve => { loaded = resolve; }));
  await click("Start camera");
  expect(JSON.stringify(tree.toJSON())).toContain("Loading and verifying");
  vi.advanceTimersByTime(C.enrollment.consentMaxAgeMs + 1);
  await act(async () => loaded());
  expect(getUserMedia).not.toHaveBeenCalled();
  await click("Confirm consent again");
  expect(tree.root.findByType("input").props.checked).toBe(false);
});

it("reopens a fresh camera on retry after disconnect", async () => {
  const { camera, getUserMedia, stop, click } = await setupCamera();
  await click("Start camera");
  await act(async () => { camera.dispatchEvent(new Event("inactive")); });
  expect(stop).toHaveBeenCalledOnce();
  expect(JSON.stringify(tree.toJSON())).toContain("stopped sending video");
  await click("Try again");
  expect(getUserMedia).toHaveBeenCalledTimes(2);
  await click("Cancel");
  expect(stop).toHaveBeenCalledTimes(2);
  expect(mocks.save).not.toHaveBeenCalled();
});

it("treats stalled video as a camera error, not a series of captures", async () => {
  vi.useFakeTimers();
  const { video, stop, analyze, click } = await setupCamera();
  await click("Start camera");
  for (let i = 0; i < 3; i++) {
    await act(async () => video.requestVideoFrameCallback.mock.calls.at(-1)![0]());
  }
  expect(analyze).toHaveBeenCalledOnce();
  await act(async () => { vi.advanceTimersByTime(15_000); });
  expect(stop).toHaveBeenCalledOnce();
  expect(video.cancelVideoFrameCallback).toHaveBeenCalled();
  expect(JSON.stringify(tree.toJSON())).toContain("stopped sending video");
  expect(mocks.save).not.toHaveBeenCalled();
});

it("releases the stream on preview playback failure", async () => {
  const { video, stop, click } = await setupCamera();
  video.play.mockRejectedValueOnce(new Error("blocked"));
  await click("Start camera");
  expect(stop).toHaveBeenCalledOnce();
  expect(JSON.stringify(tree.toJSON())).toContain("preview couldn't start");
  expect(mocks.save).not.toHaveBeenCalled();
});

it("drops consent when a namesake or another revision appears", async () => {
  const show = (w: WorkerDetail) => <Enroll worker={w} onClose={vi.fn()} />;
  await act(async () => { tree = create(show(worker)); });
  for (const next of [{ ...worker, rosterSequence: 8 }, { ...worker, workerId: "other" as WorkerDetail["workerId"], rosterSequence: 8 }]) {
    await act(async () => tree.root.findByType("input").props.onChange({ target: { checked: true } }));
    await act(async () => tree.update(show(next)));
    expect(tree.root.findByType("input").props.checked).toBe(false);
    expect(tree.root.findAllByType("button").find(b => b.children.includes("Start camera"))!.props.disabled).toBe(true);
  }
  expect(mocks.save).not.toHaveBeenCalled();
});
