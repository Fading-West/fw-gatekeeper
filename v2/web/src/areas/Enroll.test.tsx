import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkerDetail } from "../../../domain";
import Enroll from "./Enroll";
import Worker from "./Worker";

const worker = { workerId: "sample", name: "Worker A", active: true, assignmentToday: "none" } as WorkerDetail;
vi.mock("convex/react", () => ({
  useQuery: (_ref: unknown, args: { date?: string }) => args.date ? worker : [],
  useMutation: () => vi.fn(),
}));
vi.mock("../lib/session", () => ({ useSession: () => ({ canEdit: true }), useToday: () => "2026-12-16" }));
vi.mock("../lib/router", () => ({
  useLocation: () => ({ query: new URLSearchParams("enroll=1") }),
  Link: "a",
}));
vi.mock("../../../face/web", () => ({
  loadFaceEngine: async () => { throw new Error("model recognition.onnx: HTTP 404"); },
}));

let tree: ReactTestRenderer;
afterEach(async () => {
  await act(async () => tree.unmount());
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

it("does not request camera access when a deployed model is missing", async () => {
  const getUserMedia = vi.fn();
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  await act(async () => { tree = create(<Enroll worker={worker} onClose={vi.fn()} />); });
  await act(async () => tree.root.findByType("input").props.onChange({ target: { checked: true } }));
  await act(async () => tree.root.findAllByType("button").find(b => b.children.includes("Start camera"))!.props.onClick());
  await vi.waitFor(() => expect(JSON.stringify(tree.toJSON())).toContain("model is missing"));
  expect(getUserMedia).not.toHaveBeenCalled();
});
