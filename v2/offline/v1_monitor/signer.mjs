// Separate, single-run offline authority. Never accept samples from the device.
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { strict as assert } from "node:assert";

const hash = value => createHash("sha256").update(value).digest("hex");
const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const point = publicKey.export({ type: "spki", format: "der" }).subarray(-65);
const report = value => process.stdout.write(JSON.stringify(value) + "\n");
const requests = createInterface({ input: process.stdin });
let observer, waiting, timer, binding, run, complete = false;
function stop() {
  if (observer && observer.exitCode === null) observer.kill("SIGKILL");
  process.exit(1);
}
function arm() {
  clearTimeout(timer);
  timer = setTimeout(stop, 1000);
}
function start() {
  observer = spawn("/usr/bin/python3", ["-I", "-B", fileURLToPath(new URL("./stream.py", import.meta.url)),
    process.argv[2]], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
  observer.on("error", stop);
  observer.stdin.on("error", stop);
  observer.on("close", code => { if (code !== 0 || !complete) stop(); });
  createInterface({ input: observer.stdout }).on("line", line => {
    arm();
    if (line === "alive") return;
    if (!waiting) stop();
    const resolve = waiting;
    waiting = undefined;
    resolve(JSON.parse(line));
  });
  arm();
}
report({ fingerprint: hash(point) });
try {
  for await (const line of requests) {
    assert(line.length < 8192 && !complete);
    const { op, device, owner, grant, kioskId, body } = JSON.parse(line);
    const id = JSON.stringify([device, owner, grant, kioskId]);
    assert(/^[a-f0-9]{64}$/.test(device) && /^[a-f0-9]{32}$/.test(owner));
    if (!binding) {
      assert(op === "baseline");
      binding = id;
      run = hash(id);
      start();
    }
    assert(id === binding);
    const local = ["baseline", "worker", "after_finish", "restored"].includes(op);
    if (!local) {
      const parsed = JSON.parse(body);
      assert(parsed.owner === owner && parsed.grant === grant && parsed.kioskId === kioskId);
    }
    if (op === "worker") assert(/^[0-9a-f]{96}$/.test(body));
    const request = local ? hash(id + op + (body ?? "")) :
      hash(["fwg-bench-v2", "POST", "https://some.convex.site", "/kiosk/v1/bench/" + op, body].join("\n"));
    const before = Date.now();
    const mono = performance.now();
    const { age, digest, remaining } = await new Promise(resolve => {
      waiting = resolve;
      observer.stdin.write(JSON.stringify({ run, op, request }) + "\n");
    });
    const elapsed = Date.now() - before;
    assert(elapsed >= 0 && elapsed < 1000 && Math.abs(performance.now() - mono - elapsed) < 100);
    assert(remaining > elapsed && Number.isSafeInteger(age) && age >= 0 && age + elapsed < 2000);
    assert(/^[a-f0-9]{64}$/.test(digest));
    // Charge the entire IPC round trip in addition to age at acquisition.
    const at = before - age;
    const text = ["fwg-v1-observer-v1", device, request, at, digest].join("\n");
    const signature = sign("sha256", Buffer.from(text), { key: privateKey, dsaEncoding: "ieee-p1363" });
    const header = [point.toString("base64"), at, digest, signature.toString("base64")].join(".");
    complete = op === "restored";
    if (complete) clearTimeout(timer);
    report({ at, digest, header });
  }
} finally {
  if (!complete) stop();
}
