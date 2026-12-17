// HTTP routes: Convex Auth + kiosk API under /kiosk/v1/* (CONTRACT 6). Owner: builder A.
import { httpRouter, type FunctionReference } from "convex/server";
import { C } from "../domain/constants";
import { base64ToBytes, isValidPin, pbkdf2Pin, sha256BytesHexSync, sha256HexSync, verifyPin } from "../domain/digest";
import { openSeal, sealingKeyWorks } from "../domain/sealing";
import { embeddingFromBase64 } from "../face/web/math";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { auth } from "./auth";
import { enabled, operations, syntheticRuntime } from "./bench";
import { convexErrorResult, isSeal, type HttpResult, type PinCheck, type PinSettle } from "./kioskApi";
import { sealingKey } from "./pinSealing";

const http = httpRouter();
auth.addHttpRoutes(http);

const MAX_BYTES = 1_000_000;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const error = (status: number, code: string, message: string) => json(status, { error: { code, message } });

type Envelope = { tokenHash: string; clockMs: number; body: any }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Bearer token, clock header, size limit and JSON parsing shared by every kiosk route. */
async function envelope(req: Request): Promise<Envelope | Response> {
  // A misrouted signed bench request may never reach ordinary begin(), even
  // if an intermediary also attached a valid kiosk bearer.
  if (req.headers.has("x-bench-monitor") || req.headers.has("x-bench-key") || req.headers.has("x-bench-signature")) {
    return error(401, "UNAUTHORIZED", "Kiosk not authorized.");
  }
  const m = /^Bearer (\S+)$/.exec(req.headers.get("Authorization") ?? "");
  if (!m || !m[1].startsWith(C.kioskProtocol.credentialPrefix)) return error(401, "UNAUTHORIZED", "Kiosk not authorized.");
  const clock = req.headers.get(C.kioskProtocol.clockHeader);
  const clockMs = clock !== null && /^\d{1,16}$/.test(clock.trim()) ? Number(clock) : NaN;
  if (!Number.isFinite(clockMs)) return error(400, "INVALID_REQUEST", `${C.kioskProtocol.clockHeader} header is required.`);
  if (Number(req.headers.get("Content-Length") ?? 0) > MAX_BYTES) return error(413, "TOO_LARGE", "Request is larger than 1 MB.");
  const text = await req.text();
  if (text.length > MAX_BYTES) return error(413, "TOO_LARGE", "Request is larger than 1 MB.");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return error(400, "INVALID_REQUEST", "Body must be JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return error(400, "INVALID_REQUEST", "Body must be a JSON object.");
  return { tokenHash: sha256HexSync(m[1]), clockMs, body };
}

function route(path: string, fn: FunctionReference<"mutation", "internal", Envelope, HttpResult>) {
  http.route({
    path: `${C.kioskProtocol.apiPrefix}${path}`, method: "POST",
    handler: httpAction(async (ctx, req) => {
      const env = await envelope(req);
      if (env instanceof Response) return env;
      const r = await ctx.runMutation(fn, env);
      return json(r.status, r.body);
    }),
  });
}

route("/heartbeat", internal.kioskApi.heartbeat);
route("/roster", internal.kioskApi.roster);
route("/roster/ack", internal.kioskApi.rosterAck);
route("/supervisors", internal.kioskApi.supervisors);

/**
 * Manual-punch PINs (CONTRACT 6.4, R-PUNCH-04). A query authenticates the kiosk and names the sealed rows
 * the PIN decides (nothing is decrypted before that); this action opens at most pin.sealing.maxOpensPerRequest
 * of their seals with the key imported once, a mutation reserves checks per (kiosk, supervisor), PBKDF2 runs
 * here (too slow for a mutation), and the writing mutation decides every row and settles the checks.
 * Rows without a result there are never trusted.
 */
async function manualPinChecks(ctx: ActionCtx, env: Envelope): Promise<{ pinChecks: PinCheck[]; pinSettle: PinSettle[] }> {
  const none = { pinChecks: [], pinSettle: [] };
  const rows = env.body.punches;
  if (!Array.isArray(rows) || rows.length > C.kioskProtocol.maxBatch || !rows.some((r) => r?.source === "manual" && isSeal(r.pinSeal))) return none;
  const plan0 = await ctx.runQuery(internal.kioskApi.punchPinCandidates, { tokenHash: env.tokenHash, body: env.body });
  if (!plan0) return none; // unauthorized: the writing mutation answers 401
  const checks: PinCheck[] = plan0.locked.map((index) => ({ index, result: "locked" }));
  if (!plan0.candidates.length) return { pinChecks: checks, pinSettle: [] };
  const key = sealingKey();
  if (!key.ok || !(await sealingKeyWorks(key))) {
    return { pinChecks: [...checks, ...plan0.candidates.map(({ index }) => ({ index, result: "unavailable" as const }))], pinSettle: [] };
  }
  const seals: { index: number; guess: number; bind: string }[] = [];
  const guesses = new Map<string, number>();
  const pins: string[] = [];
  for (const [n, { index, bind }] of plan0.candidates.entries()) {
    if (n >= C.pin.sealing.maxOpensPerRequest) { checks.push({ index, result: "deferred" }); continue; }
    const r = rows[index];
    const opened = await openSeal(key, r.pinSeal);
    if (!opened || opened.bind !== bind) { checks.push({ index, result: "unreadable" }); continue; }
    if (!isValidPin(opened.pin)) { checks.push({ index, result: "wrong" }); continue; } // never a PIN: nothing to count
    const id = `${r.supervisorId}\u0000${opened.pin}`;
    let guess = guesses.get(id);
    if (guess === undefined) guesses.set(id, (guess = pins.push(opened.pin) - 1));
    seals.push({ index, guess, bind: opened.bind });
  }
  if (!seals.length) return { pinChecks: checks, pinSettle: [] };
  const plan = await ctx.runMutation(internal.kioskApi.punchPinBegin, { tokenHash: env.tokenHash, body: env.body, seals });
  if (!plan) return none;
  const matched = new Map<number, string | null>();
  const pinSettle: PinSettle[] = [];
  for (const { guess, memberId, startedLock, pins: stored } of plan.verify) {
    let salt: string | null = null;
    for (const p of stored) {
      if (await verifyPin(pins[guess], { algorithm: "pbkdf2-sha256", ...p })) { salt = p.salt; break; }
    }
    matched.set(guess, salt);
    if (salt) pinSettle.push({ memberId, salt, startedLock });
  }
  for (const { index, status, guess } of plan.rows) {
    const salt = matched.get(guess);
    checks.push(status !== "verify" ? { index, result: status } : salt ? { index, result: "ok", salt } : { index, result: "wrong" });
  }
  return { pinChecks: checks, pinSettle };
}

http.route({
  path: `${C.kioskProtocol.apiPrefix}/punches`, method: "POST",
  handler: httpAction(async (ctx, req) => {
    const env = await envelope(req);
    if (env instanceof Response) return env;
    const pin = await manualPinChecks(ctx, env);
    const r = await ctx.runMutation(internal.kioskApi.punches, { ...env, ...pin });
    return json(r.status, r.body);
  }),
});
route("/attempts", internal.kioskApi.attempts);

// An independent P-256 key signs the device fingerprint, exact request
// digest and fresh observer record. A failed check is passed as null so the
// mutation can seal only an authenticated, current grant/owner/step.
async function monitorProof(header: string | null, device: string, message: Uint8Array) {
  if (!header || header.length > 320) return null;
  try {
    const parts = header.split(".");
    const [key, stamp, digest, signature] = parts;
    if (parts.length !== 4 || !/^[1-9][0-9]{12}$/.test(stamp) || !/^[a-f0-9]{64}$/.test(digest)) return null;
    const point = base64ToBytes(key);
    const sig = base64ToBytes(signature);
    if (point.length !== 65 || point[0] !== 4 || sig.length !== 64) return null;
    const monitor = sha256BytesHexSync(point);
    if (monitor === device) return null;
    const publicKey = await crypto.subtle.importKey("raw", point as BufferSource,
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const text = ["fwg-v1-observer-v1", device, sha256BytesHexSync(message), stamp, digest].join("\n");
    if (await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey,
        sig as BufferSource, new TextEncoder().encode(text))) return { monitor, at: Number(stamp), digest };
  } catch { /* Invalid or unsupported proof. */ }
  return null;
}

// Separate device proof. Never accept an ordinary bearer or call envelope/begin.
// Verify the exact bytes, target origin and route before any mutation. The
// transaction independently checks the verified key against the pinned grant.
for (const op of operations) {
  const path = `${C.kioskProtocol.apiPrefix}/bench/${op}`;
  http.route({
    method: "POST", path,
    handler: httpAction(async (ctx, req) => {
      const url = new URL(req.url);
      const hidden = () => error(404, "NOT_FOUND", "Not found.");
      if (!syntheticRuntime(url.origin)) return hidden();
      // Latch before the first await. Even if restored during verification, a
      // disabled request can only seal a valid current grant, never advance it.
      const gateClosed = !enabled(url.origin);
      const monitorPin = process.env.FWG_BENCH_MONITOR_SHA256;
      const denied = () => gateClosed ? hidden() : error(403, "BENCH_DENIED", "Bench request denied.");
      if (url.href !== url.origin + path || req.headers.has("authorization") ||
          req.headers.get("content-type") !== "application/json" ||
          Number(req.headers.get("content-length")) > 4096) return denied();
      try {
        const bytes = new Uint8Array(await req.arrayBuffer());
        if (bytes.length > 4096) return denied();
        const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        const point = base64ToBytes(req.headers.get("x-bench-key") ?? "");
        const sig = base64ToBytes(req.headers.get("x-bench-signature") ?? "");
        if (point.length !== 65 || point[0] !== 4 || sig.length !== 64) return denied();
        const device = sha256BytesHexSync(point);
        // Verify first. Only the grant's original key can report a rotated
        // device pin, which permanently stops that grant in the transaction.
        const publicKey = await crypto.subtle.importKey("raw", point as BufferSource,
          { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
        const message = new TextEncoder().encode(`fwg-bench-v2\nPOST\n${url.origin}\n${path}\n${raw}`);
        if (!(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey,
          sig as BufferSource, message))) return denied();
        const proof = op === "status" ? null : await monitorProof(req.headers.get("x-bench-monitor"), device, message);
        const signed = { gateClosed, origin: url.origin, device, raw,
          proof: proof && proof.monitor === monitorPin ? proof : null };
        const reply = op === "preflight" || op === "status"
          ? await ctx.runMutation(internal.bench.observe, { ...signed, op })
          : await ctx.runMutation(internal.bench.advance, { ...signed, op });
        return gateClosed || reply === null ? denied() : json(200, reply);
      } catch {
        // A missing reply can also follow a commit. Reconcile instead of retrying.
        return denied();
      }
    }),
  });
}

// Older kiosks cannot show a request reference. Never submit to an older server's direct-write route.
for (const path of ["/enroll", "/enroll/verified"]) http.route({
  path: C.kioskProtocol.apiPrefix + path, method: "POST",
  handler: httpAction(async () => error(409, "UPDATE_REQUIRED", "Update the kiosk before enrolling.")),
});

// Enroll: the PBKDF2 PIN check runs here, between two mutations (R-PIN-04).
http.route({
  path: `${C.kioskProtocol.apiPrefix}/enroll/revision`, method: "POST",
  handler: httpAction(async (ctx, req) => {
    const env = await envelope(req);
    if (env instanceof Response) return env;
    // Parsed before enrollBegin reserves a PIN check, so a malformed body never costs the supervisor a try.
    let embeddings: number[][];
    try {
      const list = env.body.recover === true ? [] : env.body.embeddings;
      if (!Array.isArray(list) || list.length > C.enrollment.maxEmbeddings) throw new Error();
      embeddings = list.map((b64: unknown) => Array.from(embeddingFromBase64(String(b64))));
    } catch {
      return error(400, "INVALID_REQUEST", "embeddings must be 2 to 5 base64 vectors of 2048 bytes.");
    }
    const begin = await ctx.runMutation(internal.kioskApi.enrollBegin, env);
    if (!("pin" in begin)) return json(begin.status, begin.body);
    const { pin } = begin;
    const actual = await pbkdf2Pin(String(env.body.supervisorPin), Uint8Array.from(atob(pin.salt), (c) => c.charCodeAt(0)), pin.iterations);
    const pinOk = actual.length === pin.hash.length && [...actual].reduce((d, c, i) => d | (c.charCodeAt(0) ^ pin.hash.charCodeAt(i)), 0) === 0;
    try {
      const r = await ctx.runMutation(internal.kioskApi.enrollFinish, { ...env, pinOk, checkedPinHash: pin.hash, embeddings });
      return json(r.status, r.body);
    } catch (e) {
      const r = convexErrorResult(e);
      if (r) return json(r.status, r.body);
      throw e;
    }
  }),
});

// Command Center activity feed (CONTRACT 6.8). Fails closed: unset config → 503, any other token → 401.
const ACTIVITY_TOKEN_MIN_LENGTH = 32;
http.route({
  path: "/activity/v1", method: "GET",
  handler: httpAction(async (ctx, req) => {
    const token = process.env.ACTIVITY_FEED_TOKEN?.trim();
    const memberEmail = process.env.ACTIVITY_FEED_MEMBER_EMAIL?.trim().toLowerCase();
    const site = process.env.SITE_URL?.trim().replace(/\/+$/, "");
    if (!token || token.length < ACTIVITY_TOKEN_MIN_LENGTH || !memberEmail || !site) {
      console.error("[activity] feed not configured");
      return error(503, "NOT_CONFIGURED", "Activity feed is not configured.");
    }
    const presented = /^Bearer (\S+)$/.exec(req.headers.get("Authorization") ?? "")?.[1] ?? "";
    // Compare digests so the check does not leak the token's length or prefix through timing.
    const [a, b] = [sha256HexSync(presented), sha256HexSync(token)];
    if ([...a].reduce((d, c, i) => d | (c.charCodeAt(0) ^ b.charCodeAt(i)), 0) !== 0) return error(401, "UNAUTHORIZED", "Not authorized.");
    const r = await ctx.runQuery(internal.activity.feed, { memberEmail, now: Date.now(), workersUrl: `${site}/people` });
    return r.ok ? json(200, r.feed) : error(r.status, r.code, r.message);
  }),
});

export default http;
