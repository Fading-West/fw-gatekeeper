// HTTP routes: Convex Auth + kiosk API under /kiosk/v1/* (CONTRACT 6). Owner: builder A.
import { httpRouter, type FunctionReference } from "convex/server";
import { C } from "../domain/constants";
import { isValidPin, pbkdf2Pin, sha256HexSync, verifyPin } from "../domain/digest";
import { openSeal } from "../domain/sealing";
import { embeddingFromBase64 } from "../face/web/math";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { auth } from "./auth";
import { convexErrorResult, isSeal, type HttpResult, type PinCheck } from "./kioskApi";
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
 * Manual-punch PINs (CONTRACT 6.4, R-PUNCH-04): open each sealed PIN, reserve checks per (kiosk, supervisor)
 * in a mutation, run PBKDF2 here (too slow for a mutation), and hand the results to the writing mutation,
 * which decides every row. Rows without a result there are rejected, never trusted.
 */
async function manualPinChecks(ctx: ActionCtx, env: Envelope): Promise<PinCheck[]> {
  const rows = env.body.punches;
  if (!Array.isArray(rows) || rows.length > C.kioskProtocol.maxBatch) return [];
  const key = sealingKey();
  const checks: PinCheck[] = [];
  const seals: { index: number; guess: number; bind: string }[] = [];
  const guesses = new Map<string, number>();
  const pins: string[] = [];
  for (const [index, r] of rows.entries()) {
    if (r?.source !== "manual" || typeof r.supervisorId !== "string" || !isSeal(r.pinSeal)) continue;
    if (!key.ok) { checks.push({ index, result: "unavailable" }); continue; }
    const opened = await openSeal(key, r.pinSeal);
    if (!opened) { checks.push({ index, result: "unreadable" }); continue; }
    if (!isValidPin(opened.pin)) { checks.push({ index, result: "wrong" }); continue; } // never a PIN: nothing to count
    const id = `${r.supervisorId}\u0000${opened.pin}`;
    let guess = guesses.get(id);
    if (guess === undefined) guesses.set(id, (guess = pins.push(opened.pin) - 1));
    seals.push({ index, guess, bind: opened.bind });
  }
  if (!seals.length) return checks;
  const plan = await ctx.runMutation(internal.kioskApi.punchPinBegin, { tokenHash: env.tokenHash, body: env.body, seals });
  if (!plan) return checks; // unauthorized: the writing mutation answers 401
  const matched = new Map<number, string | null>();
  for (const { guess, pins: stored } of plan.verify) {
    let salt: string | null = null;
    for (const p of stored) {
      if (await verifyPin(pins[guess], { algorithm: "pbkdf2-sha256", ...p })) { salt = p.salt; break; }
    }
    matched.set(guess, salt);
  }
  for (const { index, status, guess } of plan.rows) {
    const salt = matched.get(guess);
    checks.push(status !== "verify" ? { index, result: status } : salt ? { index, result: "ok", salt } : { index, result: "wrong" });
  }
  return checks;
}

http.route({
  path: `${C.kioskProtocol.apiPrefix}/punches`, method: "POST",
  handler: httpAction(async (ctx, req) => {
    const env = await envelope(req);
    if (env instanceof Response) return env;
    const pinChecks = await manualPinChecks(ctx, env);
    const r = await ctx.runMutation(internal.kioskApi.punches, { ...env, pinChecks });
    return json(r.status, r.body);
  }),
});
route("/attempts", internal.kioskApi.attempts);

// Enroll: the PBKDF2 PIN check runs here, between two mutations (R-PIN-04).
http.route({
  path: `${C.kioskProtocol.apiPrefix}/enroll`, method: "POST",
  handler: httpAction(async (ctx, req) => {
    const env = await envelope(req);
    if (env instanceof Response) return env;
    // Parsed before enrollBegin reserves a PIN check, so a malformed body never costs the supervisor a try.
    let embeddings: number[][];
    try {
      const list = env.body.embeddings;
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
      const r = await ctx.runMutation(internal.kioskApi.enrollFinish, { ...env, pinOk, embeddings });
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
