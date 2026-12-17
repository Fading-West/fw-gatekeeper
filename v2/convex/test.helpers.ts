/// <reference types="vite/client" />
// convex-test helpers (not deployed: the file name has two dots). Owner: builder A.
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { expect } from "vitest";
import { C } from "../domain/constants";
import { sha256HexSync } from "../domain/digest";
import { sealBinding, sealPin, type SealingPublicKey } from "../domain/sealing";
import pinFixture from "../spec/fixtures/pin.json";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

export const modules = import.meta.glob("./**/*.*s");
/** `transactionLimits` enforces Convex's per-transaction limits (off by default), e.g. `{ databaseQueries: 2048 }`. */
export const setup = (opts: { transactionLimits?: boolean | { databaseQueries?: number; documentsRead?: number } } = {}) => convexTest({ schema, modules, ...opts });
export type T = ReturnType<typeof setup>;
export type Role = "admin" | "supervisor" | "viewer";

/** Insert a member with a live session; `as` calls functions as that member. */
export async function addMember(t: T, role: Role, opts: { mustChangePassword?: boolean; email?: string; name?: string } = {}) {
  const email = opts.email ?? `${role}-${Math.random().toString(36).slice(2, 8)}@example.com`;
  const ids = await t.run(async (ctx) => {
    const userId = await ctx.db.insert("users", { email });
    const sessionId = await ctx.db.insert("authSessions", { userId, expirationTime: Date.now() + 86_400_000 });
    const memberId = await ctx.db.insert("members", {
      userId, email, name: opts.name ?? `${role} ${email.slice(0, 4)}`, role, active: true, mustChangePassword: opts.mustChangePassword ?? false,
      sessionRevokedAt: null, kioskPin: null, pinFailures: null, createdAt: Date.now(),
    });
    return { userId, sessionId, memberId };
  });
  return { ...ids, email, as: t.withIdentity({ subject: `${ids.userId}|${ids.sessionId}`, issuer: "test" }) };
}

/** The ApiError/HTTP code a promise rejects with, or "ok". */
export async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof ConvexError) return (e.data as { code: string }).code;
    const m = /"code":"([A-Z_]+)"/.exec(String((e as Error).message));
    return m ? m[1] : `THROWN: ${(e as Error).message}`;
  }
}

export async function expectCode(p: Promise<unknown>, code: string) {
  expect(await codeOf(p)).toBe(code);
}

export async function addWorker(t: T, a: { name?: string; department?: string; joinedAt?: number; template?: number[] } = {}): Promise<Id<"workers">> {
  return t.run(async (ctx) => {
    const counter = await ctx.db.query("rosterCounter").first();
    const seq = (counter?.value ?? 0) + 1;
    if (counter) await ctx.db.patch(counter._id, { value: seq });
    else await ctx.db.insert("rosterCounter", { key: "roster", value: seq, lastPurgeSequence: null });
    const userId = await ctx.db.insert("users", {});
    const consentBy = await ctx.db.insert("members", {
      userId, email: `c${seq}@example.com`, name: "c", role: "supervisor", active: false, mustChangePassword: false,
      sessionRevokedAt: null, kioskPin: null, pinFailures: null, createdAt: 0,
    });
    return ctx.db.insert("workers", {
      name: a.name ?? `Worker ${seq}`, employeeId: null, department: a.department ?? "", active: true, joinedAt: a.joinedAt ?? 0,
      deactivatedAt: null, rosterSequence: seq, biometricsPurgedAt: null, enrollRequestKey: null, legacyId: null,
      template: a.template ? { embedding: a.template, modelVersion: C.face.modelVersion, updatedAt: 0, via: "dashboard", consentAt: 0, consentBy, kioskId: null } : null,
    });
  });
}

export async function addSchedule(t: T, a: { start: string; end: string; days?: number[]; department?: string | null }) {
  return t.run((ctx) => ctx.db.insert("schedules", {
    name: `${a.start}-${a.end}`, days: a.days ?? [0, 1, 2, 3, 4, 5, 6], start: a.start, end: a.end, department: a.department ?? null,
    active: true, supported: true, legacyId: null,
  }));
}

/** Kiosk with an active credential; returns its id and token. */
export async function addKiosk(t: T, direction: "in" | "out" | "auto" = "in") {
  const token = `${C.kioskProtocol.credentialPrefix}${"A".repeat(40)}${Math.random().toString(36).slice(2, 5)}`;
  const kioskId = await t.run((ctx) => ctx.db.insert("kiosks", {
    name: `Kiosk ${direction}`, location: "Door", direction, active: true, credentialHash: sha256HexSync(token), credentialIssuedAt: 0,
    credentialRevokedAt: null, settings: { livenessRequired: false, matchThreshold: null, minMargin: null }, status: "never", warnings: ["never"],
    lastSeenAt: null, health: null, clock: null, rosterAppliedSequence: null, pendingReceipt: null, legacyId: null,
  }));
  return { kioskId, token };
}

export function kioskFetch(t: T, token: string | null, clockMs: number | null = Date.now()) {
  return async (path: string, body: unknown) => {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (clockMs !== null) headers[C.kioskProtocol.clockHeader] = String(clockMs);
    const res = await t.fetch(`${C.kioskProtocol.apiPrefix}${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
}

let keyCounter = 0;
export function punchRow(workerId: string, type: "in" | "out", occurredAt: number, extra: Record<string, unknown> = {}) {
  return {
    key: `k-${++keyCounter}-${occurredAt}`, workerId, type, occurredAt, source: "face", score: 0.7, margin: 0.2, liveness: "not_checked",
    clockSynced: true, modelVersion: C.face.modelVersion, supervisorId: null, ...extra,
  };
}

/** A unit vector along axis i (+ small noise on axis j) for template tests. */
export function unit(i: number, noise = 0, j = (i + 1) % 512): number[] {
  const v = new Array(512).fill(0);
  v[i] = 1;
  v[j] = noise;
  const n = Math.hypot(1, noise);
  return v.map((x) => x / n);
}

/** The fixture PIN and the repo's public TEST sealing key (spec/fixtures/pin.json). */
export const TEST_PIN = pinFixture.pin;
export const TEST_SEALING_PUBLIC = pinFixture.sealing.publicKey as SealingPublicKey;

/** Sets (or with `false`, removes) the server's PIN sealing key env var for this test process. */
export function useSealingKey(on = true) {
  if (on) process.env[C.pin.sealing.envVar] = JSON.stringify(pinFixture.sealing.privateJwk);
  else delete process.env[C.pin.sealing.envVar];
}

/** A member sets their own kiosk PIN the way the dashboard does. */
export const setPin = (m: Awaited<ReturnType<typeof addMember>>, pin = TEST_PIN) => m.as.action(api.members.setKioskPin, { pin });

/** A manual punch row as the kiosk queues it: the PIN sealed to the server and bound to this row on this kiosk. */
export async function manualRow(
  kioskId: string, workerId: string, type: "in" | "out", occurredAt: number, supervisorId: string, pin = TEST_PIN, extra: Record<string, unknown> = {},
) {
  const row = punchRow(workerId, type, occurredAt, { source: "manual", score: null, margin: null, modelVersion: null, supervisorId, ...extra });
  const bind = sealBinding({ kioskId, key: row.key, workerId, type, occurredAt, supervisorId, clockSynced: row.clockSynced as boolean });
  return { ...row, pinSeal: await sealPin(TEST_SEALING_PUBLIC, pin, bind) };
}
