// Exercise the ordinary kiosk protocol through the packaged Python process.
// The listener is confined to loopback in the builder's private network namespace.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getFunctionName } from "convex/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test, vi } from "vitest";
import { api } from "../convex/_generated/api";
import { convexTest } from "convex-test";
import type schema from "../convex/schema";
import { addMember, kioskFetch } from "../convex/test.helpers";
import { C } from "../domain/constants";
import { deviceFreeDigest, directoryDigest } from "../domain/shiftBoardImport";
import { canonicalJson } from "../domain/digest";
import { readPacket } from "../domain/reviewedPacket";
import { syntheticPacket } from "./rehearse-import";
import Kiosks from "../web/src/areas/Kiosks";
import Today from "../web/src/areas/Today";
import { makeSession, SessionContext } from "../web/src/lib/session";

const query = vi.hoisted(() => vi.fn());
vi.mock("convex/react", () => ({ useQuery: query, useAction: () => vi.fn(), useMutation: () => vi.fn() }));

async function python(input: object) {
  const child = spawn(process.env.KIOSK_DEV_PYTHON!, ["-I", "-B", "scripts/product-kiosk.py"],
    { stdio: ["pipe", "pipe", "inherit"], timeout: 15000 });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", s => { output += s; });
  child.stdin.end(JSON.stringify(input));
  const [status] = await once(child, "close");
  if (status !== 0) throw new Error("Candidate kiosk exited before returning evidence");
  return JSON.parse(output);
}

test("approved synthetic roster → packaged door client → offline retry → Today → deactivation and revocation", async () => {
  expect(process.env.FWG_PRODUCT_TEST).toBe("isolated");
  const data = mkdtempSync(join(tmpdir(), "product-"));
  const backend = process.env.FWG_PRODUCT_BACKEND!;
  const load = (file: string) => import(/* @vite-ignore */ join(backend, file));
  const files = [...readdirSync(backend).filter(f => f.endsWith(".js")), "_generated/api.js"];
  const modules = Object.fromEntries(files.map(f => ["./" + f, () => load(f)]));
  const compiled: typeof schema = (await load("schema.js")).default;
  const t = convexTest({ schema: compiled, modules, transactionLimits: true });
  const modes: string[] = [], outcomes: string[] = [];
  let drop = true;
  const router = createServer(async (req, res) => {
    try {
      const url = req.url!;
      if (req.method !== "POST" || !/^\/kiosk\/v1\/(heartbeat|supervisors|roster(\/ack)?|punches|attempts)$/.test(url)) {
        res.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      const result = await t.fetch(url, { method: "POST", body, headers: req.headers as Record<string, string> });
      const text = await result.text();
      if (result.ok && url.endsWith("/roster")) modes.push(JSON.parse(text).mode);
      if (result.ok && url.endsWith("/punches")) {
        outcomes.push(JSON.parse(text).results[0].status);
        if (drop) {
          drop = false;
          return res.destroy(); // committed, no reply arrives at the Pi
        }
      }
      res.writeHead(result.status, { "Content-Type": "application/json" }).end(text);
    } catch (error) {
      res.destroy();
      throw error;
    }
  });
  try {
    router.listen(0, "127.0.0.1");
    await once(router, "listening");
    const address = router.address();
    if (!address || typeof address === "string") throw new Error("Loopback failed");
    const date = "2026-12-16";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(date + "T14:00:00Z"));
    const { as } = await addMember(t, "admin");
    const settings = await as.query(api.settings.get, {});
    const target = { deployment: "https://synthetic-a.convex.cloud", timezone: settings.timezone };
    // Same path as the operator: offline compiler -> canonical packet -> dashboard reader -> backend.
    const read = (name: string) => readFileSync("spec/fixtures/shiftboard-v3/" + name + ".json", "utf8");
    const raw = canonicalJson(syntheticPacket(read("input"), read("review"), date));
    const { batch, digest, header, rowsHash } = readPacket(raw, target);
    expect(digest).toBe(directoryDigest(batch, target));
    const ready = () => as.query(api.shiftBoardImport.readiness, { header, rowsHash });
    const phase = async () => (await ready()).phase;
    vi.stubEnv("CONVEX_CLOUD_URL", target.deployment);
    vi.stubEnv("FWG_SHIFTBOARD_APPROVED_SHA256", digest);
    vi.stubEnv("FWG_SHIFTBOARD_DEVICE_FREE_SHA256", deviceFreeDigest(digest, date));
    const preview = await ready();
    expect(preview).toMatchObject({ phase: "ready", digest, target });
    const expectedScheduleDigest = preview.scheduleDigest!;
    const approvalId = await as.mutation(api.shiftBoardImport.approve, { batch, digest, ownerApproved: true, expectedScheduleDigest });
    const key = { approvalId, digest };
    expect(await phase()).toBe("approved");
    expect((await as.mutation(api.shiftBoardImport.apply, { ...key, batch, expectedScheduleDigest })).created).toBe(84);
    const receipt = await as.query(api.shiftBoardImport.receipt, key);
    expect(receipt.intact).toBe(true);
    vi.stubEnv("FWG_SHIFTBOARD_APPROVED_SHA256", undefined);
    vi.stubEnv("FWG_SHIFTBOARD_DEVICE_FREE_SHA256", undefined);
    expect(await phase()).toBe("applied");
    const { workerId } = receipt.bindings.find(r => r.approvedActive)!;
    const worker = async () => (await as.query(api.workers.list, { includeInactive: true })).find(w => w.workerId === workerId)!;
    const initial = await worker();
    expect(initial.enrolled).toBe(false);
    const vector: number[] = await python({ step: "vector" });
    await as.mutation(api.workers.saveTemplate, { workerId, expectedSequence: initial.rosterSequence!,
      modelVersion: C.face.modelVersion, consentAgeMs: 100, embeddings: [vector, vector, vector] });
    const enrolled = await worker();
    const { kioskId } = await as.mutation(api.kiosks.create, { name: "Synthetic door", location: "Test", direction: "auto" });
    let { token } = await as.action(api.kiosks.issueCredential, { kioskId });
    const run = (step: string) => python({ data, step, port: address.port, now: Date.now(), token });
    const status = async () => (await as.query(api.kiosks.list, {}))[0];
    const checkPages = async (message: string) => {
      const session = makeSession((await as.query(api.members.me, {}))!, settings);
      const view = await as.query(api.today.get, { date });
      const rows = await as.query(api.kiosks.list, {});
      query.mockImplementation(ref => {
        switch (getFunctionName(ref)) {
          case "today:get": return view;
          case "kiosks:list": return rows;
          case "kiosks:attempts": return undefined;
          default: throw new Error("Unexpected dashboard query");
        }
      });
      for (const page of [Today, Kiosks]) {
        const html = renderToStaticMarkup(createElement(SessionContext.Provider, { value: session }, createElement(page)));
        expect(html).toContain(message);
        if (message !== "Roster acknowledged at last check") {
          expect(html).not.toContain("Roster acknowledged at last check");
          if (page === Kiosks) expect(html).toContain("Unconfirmed");
        }
      }
    };
    const render = async (presence: "in" | "out", waiting = false) => {
      const session = makeSession((await as.query(api.members.me, {}))!, settings);
      const view = await as.query(api.today.get, { date });
      expect(view.kiosks[0].rosterStatus).toBe(waiting ? "pending" : "current");
      expect(view.workers).toContainEqual(expect.objectContaining({ workerId, presence }));
      expect(view.counts.present).toBe(presence === "in" ? 1 : 0);
      query.mockImplementation((ref, args) => {
        expect(getFunctionName(ref)).toBe("today:get");
        expect(args).toEqual({ date });
        return view;
      });
      const html = renderToStaticMarkup(createElement(SessionContext.Provider, { value: session }, createElement(Today)));
      expect(html.includes("Waiting for the kiosk to confirm")).toBe(waiting);
      expect(html).toContain("/people/" + workerId);
      expect(html).toContain(presence === "in" ? "In since" : "Left ");
    };
    vi.setSystemTime(Date.now() + 60000);
    expect((await status()).rosterStatus).toBe("pending");
    const first = await run("scan");
    expect(first).toMatchObject({ ok: false, error: "NETWORK", roster: 84, matched: [workerId],
      sequence: enrolled.rosterSequence, after: { queuedPunches: 1, queuedAttempts: 1 } });
    expect(await status()).toMatchObject({ rosterAppliedSequence: enrolled.rosterSequence, rosterStatus: "current", status: "online",
      health: { softwareVersion: first.version } });
    const empty = { queuedPunches: 0, queuedAttempts: 0, quarantinedPunches: 0 };
    expect(await run("sync")).toMatchObject({ ok: true, before: first.after, after: empty });
    await render("in");
    vi.setSystemTime(Date.now() + 3600000);
    expect(await run("scan")).toMatchObject({ ok: true, after: empty });
    expect(outcomes).toEqual(["created", "duplicate", "created"]);
    await render("out");
    await checkPages("Roster acknowledged at last check");
    vi.setSystemTime(Date.now() + C.kioskHealth.onlineMs + 1);
    await checkPages("Roster confirmation may be out of date");
    // Interrupt a full refresh at the same revision after issuance, before ack.
    const post = kioskFetch(t, token);
    expect((await post("/roster", { cursor: null, full: true })).body.done).toBe(true);
    await checkPages("Waiting for the kiosk to confirm");
    expect(await run("sync")).toMatchObject({ ok: true, sequence: enrolled.rosterSequence });
    expect(modes).toEqual(["full", "full"]);
    await checkPages("Roster acknowledged at last check");
    await as.mutation(api.kiosks.revokeCredential, { kioskId });
    expect((await status()).rosterStatus).toBe("unauthorized");
    expect(await run("sync")).toMatchObject({ authorized: false, error: "UNAUTHORIZED", after: empty });
    await checkPages("No active credential");
    ({ token } = await as.action(api.kiosks.issueCredential, { kioskId }));
    await checkPages("Waiting for the kiosk to confirm");
    expect(await run("sync")).toMatchObject({ ok: true, sequence: enrolled.rosterSequence });
    await checkPages("Roster acknowledged at last check");
    const another = receipt.bindings.find(r => r.workerId !== workerId && r.approvedActive)!;
    const edit = (await as.query(api.workers.list, { includeInactive: true })).find(w => w.workerId === another.workerId)!;
    await as.mutation(api.workers.update, { workerId: edit.workerId, expectedSequence: edit.rosterSequence!, department: "Synthetic unit" });
    await render("out", true);
    expect(await as.mutation(api.workers.deactivateReviewed, { workerId, expectedRosterSequence: enrolled.rosterSequence! })).toBe("deactivated");
    expect((await status()).rosterStatus).toBe("pending");
    const inactive = await worker();
    expect(inactive).toMatchObject({ active: false, enrolled: true });
    expect(await run("sync")).toMatchObject({ ok: true, sequence: inactive.rosterSequence, matched: [], after: empty });
    expect(modes).toEqual(["full", "full", "full", "delta"]);
    expect((await status()).rosterAppliedSequence).toBe(inactive.rosterSequence);
    const revised = (await as.query(api.workers.list, { includeInactive: true })).find(w => w.workerId === another.workerId)!;
    // No reconnect between the impossible ack and the counter reaching it.
    await t.run(ctx => ctx.db.patch(kioskId, { rosterAppliedSequence: inactive.rosterSequence! + 1 }));
    await checkPages("Roster conflict");
    await as.mutation(api.workers.update, { workerId: another.workerId, expectedSequence: revised.rosterSequence!,
      department: "Synthetic reassignment" });
    await checkPages("Roster conflict");
    expect((await status()).rosterSequence).toBe(inactive.rosterSequence! + 1);
    const punches = await t.run(ctx => ctx.db.query("punches").take(3));
    expect(punches.map(p => [p.workerId, p.type])).toEqual([[workerId, "in"], [workerId, "out"]]);
    expect(await t.run(ctx => ctx.db.query("recognitionAttempts").take(3))).toHaveLength(2);
    expect((await as.query(api.shiftBoardImport.receipt, key)).intact).toBe(false);
    expect(await phase()).toBe("reconcile");
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    router.closeAllConnections();
    router.close();
    rmSync(data, { recursive: true, force: true });
  }
});
