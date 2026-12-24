import { getFunctionName } from "convex/server";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Id } from "../../../domain";
import { MissedTime } from "./MissedTime";

const TZ = "America/Denver";
const at = (iso: string) => Date.parse(iso);
const mocks = vi.hoisted(() => ({ scans: [] as unknown[] | undefined, corrections: [] as unknown[], create: vi.fn(), args: [] as unknown[] }));
vi.mock("convex/react", () => ({
  useMutation: () => mocks.create,
  useQuery: (ref: Parameters<typeof getFunctionName>[0], args: unknown) => {
    if (args === "skip") return undefined;
    mocks.args.push(args);
    return getFunctionName(ref) === "records:punches" ? mocks.scans : mocks.corrections;
  },
}));
vi.mock("../lib/session", () => ({ useSession: () => ({ canEdit: true, tz: TZ }), useToday: () => "2026-12-23" }));
vi.mock("../ui", async (original) => ({ ...await original<typeof import("../ui")>(), Confirm: () => null }));

const scan = (type: "in" | "out", iso: string, voided = false) => ({ ref: iso, type, occurredAt: at(iso), voided });
let tree: ReactTestRenderer;
beforeEach(async () => {
  vi.useFakeTimers({ now: at("2026-12-23T17:00:00Z") }); // 10:00 AM at the plant
  Object.assign(mocks, { scans: [], corrections: [], args: [] });
  mocks.create.mockReset().mockResolvedValue({ correctionId: "c1" });
  await act(async () => { tree = create(<MissedTime workerId={"w1" as Id<"workers">} onClose={() => {}} />); });
});
afterEach(async () => {
  await act(async () => tree.unmount());
  vi.useRealTimers();
});
const text = () => JSON.stringify(tree.toJSON());
const [DAY, IN, OUT] = [0, 1, 2];
const input = (i: number) => tree.root.findAllByType("input")[i];
const type = (i: number, value: string) => act(async () => input(i).props.onChange({ target: { value } }));
const save = () => act(async () => tree.root.findByType("form").props.onSubmit({ preventDefault() {} }));

it("adds a whole missed day in plant time, clock-in first, and says what it added", async () => {
  expect(text()).toContain("Nothing is recorded on ");
  await type(DAY, "2026-12-22");
  await type(IN, "07:00");
  await type(OUT, "15:30");
  await save();
  const same = { workerId: "w1", date: "2026-12-22", reason: "The kiosk didn't record it." };
  expect(mocks.create.mock.calls).toEqual([
    [{ ...same, action: "add_in", occurredAt: at("2026-12-22T14:00:00Z") }],
    [{ ...same, action: "add_out", occurredAt: at("2026-12-22T22:30:00Z") }],
  ]);
  expect(text()).toContain("Added clock-in at 7:00 AM and clock-out at 3:30 PM on Tue Dec 22.");
  expect([input(IN).props.value, input(OUT).props.value]).toEqual(["", ""]);
  await save(); // a second press has nothing left to add
  expect(mocks.create).toHaveBeenCalledTimes(2);
});

it("does not add the clock-in again when only the clock-out failed", async () => {
  mocks.create.mockResolvedValueOnce({ correctionId: "c1" }).mockRejectedValueOnce(new Error("offline"));
  await type(IN, "07:00");
  await type(OUT, "09:30");
  await save();
  expect(text()).toContain("Added clock-in at 7:00 AM on Wed Dec 23.");
  expect(tree.root.findAllByProps({ role: "alert" }).length).toBeGreaterThan(0);
  expect([input(IN).props.value, input(OUT).props.value]).toEqual(["", "09:30"]);
  await save();
  expect(mocks.create.mock.calls.map(([a]) => a.action)).toEqual(["add_in", "add_out", "add_out"]);
});

it("refuses bad entries before saving anything", async () => {
  const refused = async (message: string) => {
    await save();
    expect(text()).toContain(message);
    expect(mocks.create).not.toHaveBeenCalled();
  };
  await refused("Enter a clock-in time, a clock-out time, or both.");
  await type(IN, "09:00");
  await type(OUT, "08:00");
  await refused("The clock-out must be later than the clock-in.");
  await type(OUT, "15:30"); // still ahead: the good clock-in isn't saved on its own either
  await refused("The time cannot be in the future.");
  await type(OUT, "");
  await act(async () => tree.root.findByType("textarea").props.onChange({ target: { value: "  " } }));
  await refused("A reason is required.");
  await type(DAY, "");
  await refused("Pick a day.");
});

it("shows what the day already has, ignores removed scans, and refuses the same minute twice", async () => {
  mocks.scans = [scan("out", "2026-12-23T16:00:00Z"), scan("in", "2026-12-23T14:02:31Z"), scan("in", "2026-12-23T13:00:00Z", true)];
  await type(IN, "07:02");
  expect(text()).toContain("Already recorded: in 7:02 AM, out 9:00 AM.");
  await save();
  expect(text()).toContain("A clock-in at 7:02 AM is already recorded.");
  expect(mocks.create).not.toHaveBeenCalled();
  await type(IN, "06:00"); // the scan at 6:00 was removed, so the time can be added back
  await save();
  expect(mocks.create).toHaveBeenCalledOnce();
});

it("lists that day's corrections with a way to undo each", async () => {
  mocks.corrections = [{ correctionId: "c1", action: "add_in", occurredAt: at("2026-12-22T14:00:00Z"), reason: "Phoned in", actorName: "Dana", createdAt: at("2026-12-22T18:00:00Z"), reversed: false }];
  await type(DAY, "2026-12-22");
  expect(mocks.args.at(-1)).toEqual({ date: "2026-12-22", workerId: "w1" });
  expect(text()).toContain("Added clock-in at 7:00 AM");
  expect(tree.root.findAllByType("button").some((b) => b.children.includes("Undo"))).toBe(true);
});
