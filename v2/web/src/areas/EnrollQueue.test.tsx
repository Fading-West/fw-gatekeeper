import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import EnrollQueue from "./EnrollQueue";

const mocks = vi.hoisted(() => ({ rows: undefined as unknown, query: "", canEdit: true, setQuery: vi.fn() }));
vi.mock("convex/react", () => ({ useQuery: () => mocks.rows }));
vi.mock("../lib/session", () => ({ useSession: () => ({ canEdit: mocks.canEdit }) }));
vi.mock("../lib/router", async (original) => ({
  ...await original<typeof import("../lib/router")>(),
  useLocation: () => ({ query: new URLSearchParams(mocks.query) }),
  setQuery: mocks.setQuery,
  Link: "a",
}));

const person = (workerId: string, name: string, department: string, extra = {}) =>
  ({ workerId, name, department, employeeId: null, active: true, enrolled: false, needsReenroll: false, ...extra });
const ROWS = [
  person("w1", "Ana Ruiz", "Framing"), person("w2", "Ben Cole", "Paint"), person("w3", "Cal Diaz", "framing"),
  person("w4", "Dee Fox", "Framing", { enrolled: true }), person("w5", "Eli Gray", "Paint", { enrolled: true, needsReenroll: true }),
  person("w6", "Fay Hill", "Framing", { active: false }), person("w7", "Gus Iver", ""),
];

let tree: ReactTestRenderer;
beforeEach(() => {
  vi.stubEnv("FWG_FACE_MODELS", "ready");
  Object.assign(mocks, { rows: ROWS, query: "", canEdit: true });
});
afterEach(async () => {
  await act(async () => tree.unmount());
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});
const show = () => act(async () => { tree = create(<EnrollQueue />); });
const links = () => tree.root.findAllByType("a").map((a) => a.props.href as string).filter((h) => h !== "/people");
const text = () => JSON.stringify(tree.toJSON());

it("lists only active workers who need a face and opens each one's enrollment", async () => {
  await show();
  expect(links()).toEqual(["w1", "w2", "w3", "w5", "w7"].map((id) => `/people/${id}?enroll=1&queue=1`));
  expect(text()).toContain("5 people still need a face");
});

it("keeps the chosen department for the next person, ignoring letter case", async () => {
  mocks.query = "dept=Framing";
  await show();
  expect(links()).toEqual(["/people/w1?enroll=1&queue=1&dept=Framing", "/people/w3?enroll=1&queue=1&dept=Framing"]);
  const select = tree.root.findByType("select");
  expect(select.findAllByType("option").map((o) => o.children.join(""))).toHaveLength(4); // all, Framing, Paint, Unknown department
  await act(async () => select.props.onChange({ target: { value: "unknown department" } }));
  expect(mocks.setQuery).toHaveBeenCalledWith({ dept: "Unknown department" });
});

it("narrows by name without leaving the department", async () => {
  mocks.query = "dept=Framing";
  await show();
  await act(async () => tree.root.findByType("input").props.onChange({ target: { value: "cal" } }));
  expect(links()).toEqual(["/people/w3?enroll=1&queue=1&dept=Framing"]);
  await act(async () => tree.root.findByType("input").props.onChange({ target: { value: "ben" } }));
  expect(links()).toEqual([]);
  expect(text()).toContain("No one who needs a face matches");
});

it("offers the other departments when one is finished, and says when everyone is", async () => {
  mocks.query = "dept=Yard";
  await show();
  expect(text()).toContain("Everyone in Yard has a face.");
  await act(async () => tree.root.findByType("button").props.onClick());
  expect(mocks.setQuery).toHaveBeenCalledWith({ dept: null });
  await act(async () => tree.unmount());
  mocks.rows = [ROWS[3]];
  await show();
  expect(text()).toContain("Every active worker has a face.");
});

it.each(["viewer", "no models"])("offers no one to enroll to a dashboard that can't (%s)", async (why) => {
  if (why === "viewer") mocks.canEdit = false;
  else vi.stubEnv("FWG_FACE_MODELS", "absent");
  await show();
  expect(links()).toEqual([]);
  expect(tree.root.findByProps({ role: "alert" })).toBeTruthy();
});
