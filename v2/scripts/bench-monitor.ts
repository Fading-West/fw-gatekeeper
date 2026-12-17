// Isolated launcher only. The operator pins the child's public fingerprint before authorization.
import { spawn } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

type Scenario = "clean" | "queue" | "clock" | "camera" | "idle" | "local" | "stall" | "late";
type Binding = { device: string; grant: string; kioskId: string };
type Proof = { at: number; digest: string; header: string };

export async function offlineMonitor(scenario: Scenario = "clean") {
  if (process.env.FWG_OFFLINE_TEST !== "seccomp-v2" || process.env.VITEST !== "true") throw Error("offline only");
  const child = spawn(process.execPath, [resolve("offline/v1_monitor/signer.mjs"), scenario],
    { env: {}, stdio: ["pipe", "pipe", "ignore"] });
  const input = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let claimed = false, failed = false;
  let onLoss: ((owner: string) => Promise<unknown>) | undefined;
  let active: string | undefined;
  // The synthetic operator owns this hook, independently of device status.
  let notification: Promise<unknown> | undefined;
  function lost() {
    if (active && onLoss) notification = onLoss(active).catch(() => { /* admission lease remains */ });
    active = undefined;
    failed = true;
  }
  const closed = new Promise<void>(done => {
    child.on("error", () => { lost(); done(); });
    child.on("close", () => { lost(); done(); });
  });
  function interrupt() {
    failed = true;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  child.stdin.on("error", interrupt);
  async function read() {
    const timer = setTimeout(interrupt, 1200);
    try {
      const line = await input.next();
      if (failed || line.done || line.value.length > 1024) throw Error("monitor lost");
      return JSON.parse(line.value);
    } finally { clearTimeout(timer); }
  }
  try {
    const { fingerprint } = await read();
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw Error("monitor pin");
    return {
      fingerprint: String(fingerprint), get failed() { return failed; },
      interrupt, async close() { interrupt(); await closed; await notification; },
      bindOperator(notify: (owner: string) => Promise<unknown>) {
        if (onLoss || claimed) throw Error("already bound");
        onLoss = notify;
      },
      async attest(pins: Binding, owner: string, op: string, body?: string): Promise<Proof> {
        if (op === "baseline") {
          if (claimed) throw Error("monitor claimed");
          if (!onLoss) throw Error("missing operator");
          claimed = true;
          active = owner;
        }
        if (failed || !claimed) throw Error("monitor unavailable");
        const { device, grant, kioskId } = pins;
        child.stdin.write(JSON.stringify({ device, grant, kioskId, owner, op, body }) + "\n");
        const proof: Proof = await read();
        const age = Date.now() - proof.at;
        if (!Number.isSafeInteger(proof.at) || age < 0 || age >= 2000 || !/^[a-f0-9]{64}$/.test(proof.digest) ||
            typeof proof.header !== "string") throw Error("invalid observation");
        const [point, stamp, digest, signature] = proof.header.split(".");
        const raw = Buffer.from(point, "base64");
        const hash = (v: Buffer | string) => createHash("sha256").update(v).digest("hex");
        const request = op === "worker" ? hash(JSON.stringify([device, owner, grant, kioskId]) + op + body) : body ? hash(["fwg-bench-v2", "POST", "https://some.convex.site",
          "/kiosk/v1/bench/" + op, body].join("\n")) : hash(JSON.stringify([device, owner, grant, kioskId]) + op);
        const text = ["fwg-v1-observer-v1", device, request, stamp, digest].join("\n");
        const key = createPublicKey({ key: { kty: "EC", crv: "P-256",
          x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33).toString("base64url") }, format: "jwk" });
        if (hash(raw) !== fingerprint || stamp !== String(proof.at) || digest !== proof.digest ||
            !verify("sha256", Buffer.from(text), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(signature, "base64"))) {
          throw Error("bad observer signature");
        }
        if (op === "restored") active = undefined;
        return proof;
      },
    };
  } catch (e) { interrupt(); throw e; }
}
export type Monitor = Awaited<ReturnType<typeof offlineMonitor>>;
