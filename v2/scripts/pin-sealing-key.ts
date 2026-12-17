// Manual-punch PIN sealing key tooling (CONTRACT 6.4, docs/CUTOVER.md). Run from v2/:
//
//   npm run pin-sealing-key                      # print a new private key (one-line JSON JWK) for
//                                                #   npx convex env set KIOSK_PIN_SEALING_KEY -- "$(npm run --silent pin-sealing-key)"
//   npm run pin-sealing-key -- check             # read the key from stdin; check it all (and seal/open a test
//                                                #   PIN with it); print its key id, or fail
//   npm run pin-sealing-key -- seal PIN ROWJSON  # e2e: seal PIN for a punch row ({kioskId, key, workerId, type,
//                                                #   occurredAt, supervisorId, clockSynced}) with the public key from stdin
//                                                #   (the /supervisors `sealingKey`); prints the pinSeal JSON
import { C } from "../domain/constants";
import { checkSealingKey, sealBinding, sealPin, type SealingPublicKey } from "../domain/sealing";

const stdin = async () => {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s;
};

const [cmd = "generate", ...rest] = process.argv.slice(2);
if (cmd === "generate") {
  const pair = (await crypto.subtle.generateKey(
    { name: "RSA-OAEP", modulusLength: C.pin.sealing.minModulusBits, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["encrypt", "decrypt"],
  )) as CryptoKeyPair;
  const { kty, n, e, d, p, q, dp, dq, qi } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const raw = JSON.stringify({ kty, n, e, d, p, q, dp, dq, qi });
  if (!(await checkSealingKey(raw)).ok) throw new Error("generated key does not work");
  console.log(raw);
} else if (cmd === "check") {
  // Every private component is checked, and a test PIN is sealed and opened with it.
  const k = await checkSealingKey(await stdin());
  if (!k.ok) {
    console.error(`${C.pin.sealing.envVar}: ${k.problem}`);
    process.exit(1);
  }
  console.log(`ok: ${C.pin.sealing.algorithm} key id ${k.publicKey.keyId}`);
} else if (cmd === "seal") {
  const [pin, rowJson] = rest;
  const pub = JSON.parse(await stdin()) as SealingPublicKey;
  console.log(JSON.stringify(await sealPin(pub, pin, sealBinding(JSON.parse(rowJson)))));
} else {
  console.error(`unknown command: ${cmd}`);
  process.exit(2);
}
