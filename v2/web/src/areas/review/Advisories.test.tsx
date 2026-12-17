import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { PunchRow } from "../../../../domain";
import { sha256HexSync } from "../../../../domain/digest";
import { renderToStaticMarkup } from "react-dom/server";
import { getFunctionName } from "convex/server";
import { beforeEach, expect, it, vi } from "vitest";
import { EvidenceBanner, PairContext, ReviewAdvisories } from "./Advisories";
import { AdvisorySlot } from "./AdvisorySlot";

const mock = vi.hoisted(() => ({ query: vi.fn(), edit: true }));
vi.mock("convex/react", () => ({ useQuery: mock.query }));
vi.mock("../../lib/session", () => ({ useSession: () => ({ tz: "America/Chicago", canEdit: mock.edit }) }));
const date = "2026-12-17";
const signed = { version: 3 as const, digest: "one", punches: 2, corrections: 0, crossDay: 0 };
const changed = { status: "changed" as const, signed, current: { ...signed, digest: "two" } };
const range = { from: "2026-12-11", to: date };
beforeEach(() => {
  mock.query.mockReset();
  mock.edit = true;
  mock.query.mockImplementation((ref, args) => {
    const name = getFunctionName(ref);
    if (name === "closeouts:list") return [{ date, status: "completed" }];
    if (name === "closeouts:get") return { date: args.date, status: "completed", evidence: changed };
    if (name === "records:reviewWarnings") {
      const event = { at: Date.parse("2026-12-17T15:00Z"), name: "Entry", type: "in", date };
      return { status: "ready", revision: "test", total: 1, offset: 0, size: 20, rows: [{
        ref: "p:two", workerId: "synthetic", workerName: "Test worker", reason: "quickRepeat",
        first: { ...event, ref: "p:one", received: event.at + 600_000 }, second: { ...event, ref: "p:two", at: event.at + 60_000, received: event.at + 60_000 },
      }] };
    }
    throw Error(name);
  });
});

it("mounts no checks when disabled", () => {
  expect(renderToStaticMarkup(<AdvisorySlot {...range} date={date} />)).toBe("");
  expect(mock.query).not.toHaveBeenCalled();
});
it("shows a digest change even when counts match, with actionable links and no write controls", () => {
  const html = renderToStaticMarkup(<ReviewAdvisories {...range} date={date} />);
  expect(html).toContain("Attendance changed after sign-off");
  expect(html).toContain("underlying records changed");
  expect(html).toContain("panel=closeout");
  expect(html).toContain("worker=synthetic");
  expect(html).toContain("Received Thu Dec 17, 9:10 AM");
  expect(html).toContain("Entry (B)");
  expect(html).toMatch(/pair=0\.0\.[0-9a-f]{64}/);
  expect(html).not.toContain("p%3Aone");
  expect(html).not.toContain("<button");
  expect(mock.query).toHaveBeenCalledTimes(3);
});
it("checks signed evidence on export and for viewers without requesting kiosk pairs", () => {
  const exports = renderToStaticMarkup(<ReviewAdvisories {...range} />);
  mock.edit = false;
  const viewer = renderToStaticMarkup(<ReviewAdvisories {...range} date={date} />);
  expect(exports).toContain("Attendance changed after sign-off");
  expect(viewer).toBe(exports);
  expect(mock.query).toHaveBeenCalledTimes(4);
});
it("does not flag a reopened or unchanged day and distinguishes missing evidence", () => {
  const render = (day: Parameters<typeof EvidenceBanner>[0]["day"]) => renderToStaticMarkup(<EvidenceBanner day={day} />);
  expect(render({ date, status: "reopened", evidence: changed })).toBe("");
  expect(render({ date, status: "completed", evidence: { ...changed, status: "unchanged", current: signed } })).toBe("");
  expect(render({ date, status: "completed", evidence: { status: "not_applicable" } })).toContain("Signed evidence unavailable");
});

it("never treats matching legacy evidence as proof of unchanged hours, including an older server", () => {
  const legacy = { ...signed, version: 2 as const };
  for (const evidence of [
    { status: "not_applicable", reason: "legacy" },
    { status: "unchanged", signed: legacy, current: legacy },
    { status: "changed", signed: legacy, current: { ...legacy, digest: "other" } },
  ] as const) {
    const html = renderToStaticMarkup(<EvidenceBanner day={{ date, status: "completed", evidence }} />);
    expect(html).toContain("older sign-off cannot verify hours");
    expect(html.includes("Attendance changed after sign-off")).toBe(evidence.status === "changed");
  }
});

it.each(["first", "next"])("requires a restart when the ordered result changes on the %s page", async phase => {
  const original = mock.query.getMockImplementation()!;
  let revision = "before";
  mock.query.mockImplementation((ref, args) => {
    const result = original(ref, args);
    if (getFunctionName(ref) !== "records:reviewWarnings") return result;
    return { ...result, total: 21, revision, offset: args.offset };
  });
  const view = () => <ReviewAdvisories {...range} date={date} />;
  let tree!: ReactTestRenderer;
  await act(async () => { tree = create(view()); });
  const button = (name: string) => tree.root.findAllByType("button").find(b => b.children.includes(name))!;
  try {
    revision = "replacement-with-same-total";
    await act(async () => {
      if (phase === "first") tree.update(view());
      else button("Next").props.onClick();
    });
    expect(tree.root.findAllByType("li")).toHaveLength(0);
    // Restoring the original list after a void must not resume the invalid review.
    revision = "before";
    await act(async () => tree.update(view()));
    expect(tree.root.findAllByType("li")).toHaveLength(0);
    await act(async () => button("Restart review").props.onClick());
    expect(button("Previous").props.disabled).toBe(true);
    expect(tree.root.findAllByType("li")).toHaveLength(1);
    await act(async () => button("Next").props.onClick());
    expect(button("Next").props.disabled).toBe(true);
  } finally {
    await act(async () => tree.unmount());
  }
});

it("links each same-minute scan to its exact row across differently named kiosks", () => {
  const workerId = "synthetic" as PunchRow["workerId"];
  const events = ["Entry", "Exit", "Entry"].map((name, i) => ({
    name, date, type: "in" as const, ref: `p:scan-${i}` as const,
    at: Date.parse("2026-12-17T15:00Z") + i * 10_000, received: Date.parse("2026-12-17T15:01Z"),
  }));
  const scans = events.map<PunchRow>(e => ({
    workerId, workerName: "Test worker", ref: e.ref, punchId: e.ref.slice(2) as PunchRow["punchId"], correctionId: null,
    type: e.type, occurredAt: e.at, factoryDate: date, kioskName: e.name, source: "face", supervisorName: null,
    employeeId: null, department: "", score: null, liveness: null, voided: false, clockSuspect: false,
  })).reverse();
  const rows = events.slice(1).map((second, i) => ({
    workerId, workerName: "Test worker", ref: second.ref, first: events[i], second, reason: "quickRepeat",
  }));
  mock.query.mockImplementation(ref => getFunctionName(ref) === "records:reviewWarnings"
    ? { status: "ready", revision: "same-minute", offset: 0, size: 20, total: 2, rows } : getFunctionName(ref) === "closeouts:list" ? [] : undefined);
  const html = renderToStaticMarkup(<ReviewAdvisories {...range} date={date} />);
  const tokens = [...html.matchAll(/pair=([01]\.\d+\.[a-f0-9]{64})"/g)].map(m => m[1]);
  expect(new Set(tokens).size).toBe(4);
  const context = (token: string) => renderToStaticMarkup(
    <PairContext token={token} workerId={workerId} date={date} rows={scans}>
      {(labels, selected) => <span>{labels.size}/{selected ?? "none"}</span>}
    </PairContext>
  );
  tokens.forEach((token, i) => expect(context(token)).toContain("2/" + events[[0, 1, 1, 2][i]].ref));
  const old = sha256HexSync(JSON.stringify([events[0].ref, events[1].ref]));
  expect(context("0.0." + old)).toContain("2/none");
  scans[1].voided = true;
  tokens.forEach(token => expect(context(token)).toContain("0/none"));
});
