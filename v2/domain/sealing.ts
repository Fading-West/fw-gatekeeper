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
}

type PrivateJwk = { kty: "RSA"; n: string; e: string; d: string; p: string; q: string; dp: string; dq: string; qi: string };
export type SealingKey = { ok: true; jwk: PrivateJwk; publicKey: SealingPublicKey } | { ok: false; problem: "missing" | "invalid" | "too_small" };

const PRIVATE_FIELDS = ["n", "e", "d", "p", "q", "dp", "dq", "qi"] as const;
const OAEP = { name: "RSA-OAEP", hash: "SHA-256" } as const;

export const sealingKeyId = (n: string, e: string) => sha256HexSync(canonicalJson({ e, kty: "RSA", n }));

const b64urlToBytes = (s: string) => base64ToBytes(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));

function modulusBits(n: string): number {
  const b = b64urlToBytes(n);
  let i = 0;
  while (i < b.length && b[i] === 0) i++;
  return i === b.length ? 0 : (b.length - i) * 8 - Math.clz32(b[i]) + 24;
}

/** Parses the private key env var (a JSON private JWK, see scripts/pin-sealing-key.mjs). Never throws. */
export function parseSealingKey(raw: string | undefined): SealingKey {
  if (!raw || !raw.trim()) return { ok: false, problem: "missing" };
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(raw.trim());
  } catch {
    return { ok: false, problem: "invalid" };
  }
  if (!j || typeof j !== "object" || j.kty !== "RSA" || !PRIVATE_FIELDS.every((f) => typeof j[f] === "string" && /^[A-Za-z0-9_-]+$/.test(j[f] as string))) {
    return { ok: false, problem: "invalid" };
  }
  const jwk = Object.fromEntries([["kty", "RSA"], ...PRIVATE_FIELDS.map((f) => [f, j[f]])]) as PrivateJwk;
  if (modulusBits(jwk.n) < C.pin.sealing.minModulusBits) return { ok: false, problem: "too_small" };
  return { ok: true, jwk, publicKey: { alg: "RSA-OAEP-256", keyId: sealingKeyId(jwk.n, jwk.e), n: jwk.n, e: jwk.e } };
}

/** SHA-256 hex of the canonical JSON of the fields a seal vouches for. */
export const sealBinding = (r: SealedRow) =>
  sha256HexSync(canonicalJson({ kioskId: r.kioskId, key: r.key, workerId: r.workerId, type: r.type, occurredAt: r.occurredAt, supervisorId: r.supervisorId }));

export const sealPlaintext = (pin: string, bind: string) => canonicalJson({ bind, pin });

/** Decrypts a seal; null when it is not for this key or not a well-formed {bind, pin}. */
export async function openSeal(key: Extract<SealingKey, { ok: true }>, seal: PinSeal): Promise<{ pin: string; bind: string } | null> {
  if (seal.keyId !== key.publicKey.keyId) return null;
  try {
    const k = await crypto.subtle.importKey("jwk", { ...key.jwk, alg: "RSA-OAEP-256", ext: true }, OAEP, false, ["decrypt"]);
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
