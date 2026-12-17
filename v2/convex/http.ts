// HTTP routes: Convex Auth + kiosk API under /kiosk/v1/* (CONTRACT 6). Owner: builder A.
import { httpRouter, type FunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { C } from "../domain/constants";
import { pbkdf2Pin, sha256HexSync } from "../domain/digest";
import { embeddingFromBase64 } from "../face/web/math";
import { internal } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { auth } from "./auth";
import type { HttpResult } from "./kioskApi";

const http = httpRouter();
auth.addHttpRoutes(http);

const MAX_BYTES = 1_000_000;
const STATUS: Record<string, number> = {
  MODEL_VERSION_MISMATCH: 409, EMPLOYEE_ID_TAKEN: 409, QUALITY_REJECTED: 422, CONSENT_STALE: 422, INVALID_ARGUMENT: 400, NOT_FOUND: 400,
};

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
route("/punches", internal.kioskApi.punches);
route("/attempts", internal.kioskApi.attempts);

// Older kiosks cannot show a request reference. Never submit to an older server's direct-write route.
http.route({
  path: `${C.kioskProtocol.apiPrefix}/enroll`, method: "POST",
  handler: httpAction(async () => error(409, "UPDATE_REQUIRED", "Update the kiosk before enrolling.")),
});

// Enroll: the PBKDF2 PIN check runs here, between two mutations (R-PIN-04).
http.route({
  path: `${C.kioskProtocol.apiPrefix}/enroll/verified`, method: "POST",
  handler: httpAction(async (ctx, req) => {
    const env = await envelope(req);
    if (env instanceof Response) return env;
    const begin = await ctx.runMutation(internal.kioskApi.enrollBegin, env);
    if (!("pin" in begin)) return json(begin.status, begin.body);
    const { pin } = begin;
    let embeddings: number[][];
    try {
      const list = env.body.embeddings;
      if (!Array.isArray(list) || list.length > C.enrollment.maxEmbeddings) throw new Error();
      embeddings = list.map((b64: unknown) => Array.from(embeddingFromBase64(String(b64))));
    } catch {
      return error(400, "INVALID_REQUEST", "embeddings must be 2 to 5 base64 vectors of 2048 bytes.");
    }
    const actual = await pbkdf2Pin(String(env.body.supervisorPin), Uint8Array.from(atob(pin.salt), (c) => c.charCodeAt(0)), pin.iterations);
    const pinOk = actual.length === pin.hash.length && [...actual].reduce((d, c, i) => d | (c.charCodeAt(0) ^ pin.hash.charCodeAt(i)), 0) === 0;
    try {
      const r = await ctx.runMutation(internal.kioskApi.enrollFinish, { ...env, pinOk, embeddings });
      return json(r.status, r.body);
    } catch (e) {
      if (e instanceof ConvexError && typeof e.data?.code === "string" && STATUS[e.data.code]) {
        const { code, message, details } = e.data;
        const status = STATUS[code];
        return json(status, { error: status === 400 ? { code: "INVALID_REQUEST", message } : details ? { code, message, details } : { code, message } });
      }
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
