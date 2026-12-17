// Real HTTP router and registered Convex functions via t.fetch. Synthetic inputs only.
import { createHash } from "node:crypto";
import { expect, vi } from "vitest";
import { C } from "../domain/constants";
import { canonicalJson } from "../domain/digest";
import { internal } from "./_generated/api";
import { addKiosk, addMember, setup, type T, unit } from "./test.helpers";

const site = "https://some.convex.site"; // convex-test's in-memory request origin

const fixture = {
  negative: "561ccdc0a2b0602ed810f6a52bc15a25348d59f02b9f59f67f8917824656af22",
  enrolled: "6c008d3ad0725a65f643113164349dd1dc560b39037ed509de7162c0b10ec634",
  sequence: 53, employee: "SIM-FACE-17",
};
const templateSha = "c71873f6f3105b15ca6cd4b1db85011b4339558a0e0d912527da8a7011988b40";
const hash = (s: Uint8Array | string) => createHash("sha256").update(s).digest("hex");

export async function signer() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  const point = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    device: hash(point),
    async sign(path: string, raw: string, origin = site) {
      const data = Buffer.from(`fwg-bench-v2\nPOST\n${origin}\n${path}\n${raw}`);
      const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, data);
      return { "content-type": "application/json", "x-bench-key": point.toString("base64"),
        "x-bench-signature": Buffer.from(sig).toString("base64") };
    },
  };
}

export async function seed() {
  const t = setup({ transactionLimits: true });
  const device = await signer();
  const { kioskId, token } = await addKiosk(t);
  const { memberId } = await addMember(t, "admin");
  const rows = await t.run(async ctx => {
    await ctx.db.patch(kioskId, { rosterAppliedSequence: 7 });
    await ctx.db.insert("rosterCounter", { key: "roster", value: 53, lastPurgeSequence: 12 });
    const rows = [];
    for (let i = 1; i <= 52; i++) {
      const ref = i === 52;
      const active = i <= 49 || ref;
      const worker = {
        name: "Simulation", employeeId: ref ? fixture.employee : null, department: "Fixture", active,
        rosterSequence: ref ? 53 : i, joinedAt: 0, deactivatedAt: active ? null : 1, biometricsPurgedAt: null,
        enrollRequestKey: null, legacyId: null, template: ref ? { embedding: unit(0), modelVersion: C.face.modelVersion,
          updatedAt: 0, via: "dashboard" as const, consentAt: 0, consentBy: memberId, kioskId: null } : null,
      };
      const id = await ctx.db.insert("workers", worker);
      rows.push({ id, name: worker.name, employeeId: worker.employeeId, department: worker.department,
        active, sequence: worker.rosterSequence, template: ref ? { modelVersion: C.face.modelVersion,
          embedding: Buffer.from(Float32Array.from(unit(0)).buffer).toString("base64") } : null });
    }
    return rows;
  });
  const manifestSha = hash(canonicalJson({ fixture, rows, policy: C.recognition }));
  const pins = { origin: site, device: device.device, kioskId, workerId: rows[51].id, templateSha, manifestSha };
  function enable() {
    vi.stubEnv("CONVEX_SITE_URL", site);
    vi.stubEnv("FWG_BENCH_STAGING_ORIGIN", site);
    vi.stubEnv("FWG_BENCH_DEVICE_SHA256", device.device);
    vi.stubEnv("FWG_BENCH_KIOSK_ID", kioskId);
    vi.stubEnv("FWG_BENCH_ENABLED", "synthetic-only-v2");
  }
  const authorize = () => t.mutation(internal.bench.authorize, { pins });
  return { t, device, kioskId, token, memberId, rows, pins, enable, authorize };
}


export async function ordinary(t: T) {
  return t.run(async ctx => {
    const result: Record<string, unknown> = {};
    for (const table of ["kiosks", "workers", "members", "rosterCounter", "punches", "recognitionAttempts",
      "alertEpisodes", "alertEmails", "auditLog", "pendingEnrollments", "shifts", "exceptions"] as const) {
      result[table] = await ctx.db.query(table).take(100);
    }
    result.jobs = await ctx.db.system.query("_scheduled_functions").take(10);
    return result;
  });
}


export function fields<D extends { _id: string; _creationTime: number }>({ _id, _creationTime, ...rest }: D) {
  return rest;
}

// Simulate restart by reconstructing a new convex-test store solely from
// committed documents in insertion order. Its ID allocator is deterministic.
export async function restart(t: T) {
  const docs = await t.run(async ctx => {
    const entries = [];
    for (const table of ["kiosks", "users", "authSessions", "members", "rosterCounter", "workers", "benchGrants"] as const) {
      for (const doc of await ctx.db.query(table).take(100)) entries.push({ table, doc });
    }
    return entries.sort((a, b) => a.doc._creationTime - b.doc._creationTime);
  });
  const fresh = setup({ transactionLimits: true });
  await fresh.run(async ctx => {
    for (const { table, doc } of docs) {
      const id = await ctx.db.insert(table, fields(doc));
      expect(id).toBe(doc._id);
      expect((await ctx.db.get(id))!._creationTime).toBe(doc._creationTime);
    }
  });
  return fresh;
}
