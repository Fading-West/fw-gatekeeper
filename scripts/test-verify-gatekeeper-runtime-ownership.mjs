import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repo = process.cwd();
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const run = fs.mkdtempSync(path.join(os.tmpdir(), 'gk-doctor-stopped-runtime-'));
fs.mkdirSync(path.join(run, 'evidence'));
fs.symlinkSync(repo, path.join(run, 'app'), 'dir');

const stale = { pid: process.pid, startTicks: 'stale' };
fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({
  package: 'verify-gatekeeper', run, runId: path.basename(run),
  candidate: { repo, sha }, preparedAt: 'synthetic',
  backend: {
    proc: stale, bin: process.execPath, ports: [1, 2],
    url: 'http://127.0.0.1:1', db: path.join(run, 'backend', 'db.sqlite3'),
  },
  app: { proc: stale, port: 3, url: 'http://127.0.0.1:3' },
}));

// A stopped run can have its former ports reused. Intercept all requests so
// even the unfixed verifier cannot contact any listening service.
const interceptor = 'globalThis.fetch = () => { console.log("unexpected HTTP request"); return Promise.reject(new Error("blocked by test")); };';
const result = spawnSync(process.execPath, [
  '--import', `data:text/javascript,${encodeURIComponent(interceptor)}`,
  '.agents/skills/verify-gatekeeper/run.mjs', 'doctor', '--run', run,
], { encoding: 'utf8', timeout: 10_000 });
assert.ifError(result.error);
assert.doesNotMatch(result.stdout, /unexpected HTTP request/);
assert.equal(result.status, 1, result.stderr);
assert.match(result.stdout, /FAIL backend-process-owned/);
assert.match(result.stdout, /FAIL app-process-owned/);
const evidenceDir = path.join(run, 'evidence');
const evidence = fs.readdirSync(evidenceDir).find(file => file.startsWith('doctor-'));
assert.ok(evidence);
assert.equal(JSON.parse(fs.readFileSync(path.join(evidenceDir, evidence), 'utf8')).passed, false);
console.log('Doctor rejected the stopped run before its first HTTP request');
