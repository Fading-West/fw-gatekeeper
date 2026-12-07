import assert from 'node:assert/strict';
import { CheckFailure } from '../.agents/skills/verify-gatekeeper/lib/common.mjs';
import { deployedModuleHashes } from '../.agents/skills/verify-gatekeeper/lib/convex-admin.mjs';

const state = { backend: { url: 'http://127.0.0.1:43210' }, secrets: { adminKey: 'synthetic' } };
let payload;
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url) => {
  assert.equal(url, 'http://127.0.0.1:43210/api/get_config_hashes');
  return Response.json(payload);
};
try {
  for (payload of [
    {},
    { moduleHashes: [] },
    { moduleHashes: [{ path: 'health.js' }] },
    { moduleHashes: [{ path: 'health.js', hash: 'one' }, { path: 'health.js', hash: 'two' }] },
  ]) {
    await assert.rejects(deployedModuleHashes(state), CheckFailure,
      'An incomplete hash response must not provide deployment identity evidence');
  }

  payload = {
    moduleHashes: [{ path: 'workers.js', hash: 'second' }, { path: 'health.js', hash: 'first' }],
  };
  assert.deepEqual(Object.entries(await deployedModuleHashes(state)), [
    ['health.js', 'first'],
    ['workers.js', 'second'],
  ]);

  payload.moduleHashes[1].hash = 'changed';
  assert.equal((await deployedModuleHashes(state))['health.js'], 'changed');
} finally {
  globalThis.fetch = originalFetch;
}
console.log('Verifier requires usable deployed module hash evidence');
