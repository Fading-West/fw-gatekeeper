// Manual-punch PIN sealing (CONTRACT 6.3/6.4, R-PUNCH-04). Pure; no Convex imports. Owner: builder A.
//
// A kiosk never stores a supervisor PIN. For a manual punch it encrypts {bind, pin} to the server's
// RSA-OAEP-256 public key and queues only the ciphertext; `bind` ties it to that one punch row on that
// one kiosk, so a ciphertext copied from a stolen kiosk's outbox cannot vouch for any other punch.
// The server opens it at upload and checks the PIN against its full PBKDF2 hash.
import { C } from "./constants";
import { base64ToBytes, bytesToBase64, canonicalJson, sha256HexSync } from "./digest";

export interface SealingPublicKey {
  alg: "RSA-OAEP-256";
  /** SHA-256 hex of the RFC 7638 thumbprint input `{"e":…,"kty":"RSA","n":…}`. */
  keyId: string;
  /** JWK modulus and exponent (base64url). */
  n: string;
  e: string;
}

export interface PinSeal {
  keyId: string;
  /** Standard padded base64 of the RSA-OAEP-256 ciphertext. */
  ciphertext: string;
}

export interface SealedRow {
  kioskId: string;
  key: string;
  workerId: string;
  type: string;
  occurredAt: number;
  supervisorId: string;
  /** Bound so an outbox holder cannot flip it to hide a clock_suspect punch. */
  clockSynced: boolean;
}

type PrivateJwk = { kty: "RSA"; n: string; e: string; d: string; p: string; q: string; dp: string; dq: string; qi: string };
export type SealingKey = { ok: true; jwk: PrivateJwk; publicKey: SealingPublicKey } | { ok: false; problem: "missing" | "invalid" | "too_small" };

const PRIVATE_FIELDS = ["n", "e", "d", "p", "q", "dp", "dq", "qi"] as const;
const OAEP = { name: "RSA-OAEP", hash: "SHA-256" } as const;

export const sealingKeyId = (n: string, e: string) => sha256HexSync(canonicalJson({ e, kty: "RSA", n }));

const b64urlToBytes = (s: string) => base64ToBytes(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));

/** Big-endian unsigned integer of a JWK base64url field; throws on bad base64 (callers catch). */
function b64urlToBig(s: string): bigint {
  const b = b64urlToBytes(s);
  let hex = "";
  for (const x of b) hex += x.toString(16).padStart(2, "0");
  return hex ? BigInt(`0x${hex}`) : 0n;
}

const bitLength = (x: bigint) => (x > 0n ? x.toString(2).length : 0);

/**
 * The private key is consistent: n = p·q, e·d ≡ 1 mod (p−1) and (q−1), and the CRT values match d, p and q.
 * Cheap BigInt arithmetic (no WebCrypto), so queries and mutations can run it; any corrupted component fails.
 */
function consistentPrivateKey(j: PrivateJwk): boolean {
  const [n, e, d, p, q, dp, dq, qi] = PRIVATE_FIELDS.map((f) => b64urlToBig(j[f]));
  if (p <= 2n || q <= 2n || e <= 1n || e % 2n === 0n || d <= 1n || d >= n || p * q !== n) return false;
  const [p1, q1] = [p - 1n, q - 1n];
  return dp === d % p1 && dq === d % q1 && (e * dp) % p1 === 1n && (e * dq) % q1 === 1n && qi > 0n && qi < p && (qi * q) % p === 1n;
}

let parsed: { raw: string; key: SealingKey } | null = null;

/**
 * Parses and checks the private key env var (a JSON private JWK, see scripts/pin-sealing-key.ts). Total: never
 * throws, so a corrupted value fails closed instead of breaking /heartbeat or /supervisors. Cached per value.
 */
export function parseSealingKey(raw: string | undefined): SealingKey {
  if (!raw || !raw.trim()) return { ok: false, problem: "missing" };
  if (parsed?.raw === raw) return parsed.key;
  let key: SealingKey;
  try {
    key = parseUncached(raw);
  } catch {
    key = { ok: false, problem: "invalid" };
  }
  parsed = { raw, key };
  return key;
}

function parseUncached(raw: string): SealingKey {
  const j = JSON.parse(raw.trim()) as Record<string, unknown>;
  if (!j || typeof j !== "object" || j.kty !== "RSA" || !PRIVATE_FIELDS.every((f) => typeof j[f] === "string" && /^[A-Za-z0-9_-]+$/.test(j[f] as string))) {
    return { ok: false, problem: "invalid" };
  }
  const jwk = Object.fromEntries([["kty", "RSA"], ...PRIVATE_FIELDS.map((f) => [f, j[f]])]) as PrivateJwk;
  if (bitLength(b64urlToBig(jwk.n)) < C.pin.sealing.minModulusBits) return { ok: false, problem: "too_small" };
  if (!consistentPrivateKey(jwk)) return { ok: false, problem: "invalid" };
  return { ok: true, jwk, publicKey: { alg: "RSA-OAEP-256", keyId: sealingKeyId(jwk.n, jwk.e), n: jwk.n, e: jwk.e } };
}

type UsableKey = Extract<SealingKey, { ok: true }>;
const imported = new WeakMap<UsableKey, Promise<CryptoKey | null>>();
const roundTrips = new WeakMap<UsableKey, Promise<boolean>>();

/** The WebCrypto private key, imported once per parsed key (so once per request at most); null if it won't import. */
export function sealingPrivateKey(key: UsableKey): Promise<CryptoKey | null> {
  let k = imported.get(key);
  if (!k) {
    k = crypto.subtle.importKey("jwk", { ...key.jwk, alg: "RSA-OAEP-256", ext: true }, OAEP, false, ["decrypt"]).catch(() => null);
    imported.set(key, k);
  }
  return k;
}

/** Seals a test PIN to the key and opens it again (once per parsed key): the key really works. */
export function sealingKeyWorks(key: UsableKey): Promise<boolean> {
  let r = roundTrips.get(key);
  if (!r) {
    const bind = "0".repeat(64);
    r = sealPin(key.publicKey, "000000", bind)
      .then((seal) => openSeal(key, seal))
      .then((o) => o?.pin === "000000" && o.bind === bind, () => false);
    roundTrips.set(key, r);
  }
  return r;
}

/** parseSealingKey plus the round trip: what `npm run pin-sealing-key -- check` reports. */
export async function checkSealingKey(raw: string | undefined): Promise<SealingKey> {
  const k = parseSealingKey(raw);
  return k.ok && !(await sealingKeyWorks(k)) ? { ok: false, problem: "invalid" } : k;
}

/** SHA-256 hex of the canonical JSON of the fields a seal vouches for. */
export const sealBinding = (r: SealedRow) => sha256HexSync(canonicalJson({
  kioskId: r.kioskId, key: r.key, workerId: r.workerId, type: r.type, occurredAt: r.occurredAt, supervisorId: r.supervisorId, clockSynced: r.clockSynced,
}));

export const sealPlaintext = (pin: string, bind: string) => canonicalJson({ bind, pin });

/** Decrypts a seal; null when it is not for this key or not a well-formed {bind, pin}. */
export async function openSeal(key: UsableKey, seal: PinSeal): Promise<{ pin: string; bind: string } | null> {
  if (seal.keyId !== key.publicKey.keyId) return null;
  const k = await sealingPrivateKey(key);
  if (!k) return null;
  try {
    const plain = new TextDecoder().decode(await crypto.subtle.decrypt(OAEP, k, base64ToBytes(seal.ciphertext) as BufferSource));
    const v = JSON.parse(plain);
    if (!v || typeof v.pin !== "string" || typeof v.bind !== "string" || v.pin.length > 16) return null;
    return { pin: v.pin, bind: v.bind };
  } catch {
    return null;
  }
}

/** What a kiosk does (tests, e2e and tooling use this; the kiosk has its own Python copy). */
export async function sealPin(pub: SealingPublicKey, pin: string, bind: string): Promise<PinSeal> {
  const k = await crypto.subtle.importKey("jwk", { kty: "RSA", n: pub.n, e: pub.e, alg: "RSA-OAEP-256", ext: true }, OAEP, false, ["encrypt"]);
  const ct = new Uint8Array(await crypto.subtle.encrypt(OAEP, k, new TextEncoder().encode(sealPlaintext(pin, bind)) as BufferSource));
  return { keyId: pub.keyId, ciphertext: bytesToBase64(ct) };
}
