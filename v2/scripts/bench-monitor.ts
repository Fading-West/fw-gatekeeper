// Isolated launcher only. The operator pins the child's public fingerprint before authorization.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

type Scenario = "clean" | "queue" | "clock" | "camera" | "idle" | "stall" | "late";
type Binding = { device: string; grant: string; kioskId: string };
type Proof = { at: number; digest: string; header: string };

export async function offlineMonitor(scenario: Scenario = "clean") {
  if (process.env.FWG_OFFLINE_TEST !== "seccomp-v2" || process.env.VITEST !== "true") throw Error("offline only");
  const child = spawn(process.execPath, [resolve("offline/v1_monitor/signer.mjs"), scenario],
    { env: {}, stdio: ["pipe", "pipe", "ignore"] });
  const input = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let claimed = false, failed = false;
  const closed = new Promise<void>(done => {
    child.on("error", () => { failed = true; done(); });
    child.on("close", () => { failed = true; done(); });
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
      interrupt, async close() { interrupt(); await closed; },
      async attest(pins: Binding, owner: string, op: string, body?: string): Promise<Proof> {
        if (op === "baseline") {
          if (claimed) throw Error("monitor claimed");
          claimed = true;
        }
        if (failed || !claimed) throw Error("monitor unavailable");
        const { device, grant, kioskId } = pins;
        child.stdin.write(JSON.stringify({ device, grant, kioskId, owner, op, body }) + "\n");
        const proof: Proof = await read();
        const age = Date.now() - proof.at;
        if (!Number.isSafeInteger(proof.at) || age < 0 || age >= 2000 || !/^[a-f0-9]{64}$/.test(proof.digest) ||
            typeof proof.header !== "string") throw Error("invalid observation");
        return proof;
      },
    };
  } catch (e) { interrupt(); throw e; }
}
export type Monitor = Awaited<ReturnType<typeof offlineMonitor>>;
