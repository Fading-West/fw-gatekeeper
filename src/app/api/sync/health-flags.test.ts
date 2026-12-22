/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import schema from '../../../../convex/schema';
import { GET } from './route';

const modules = import.meta.glob('../../../../convex/**/*.ts');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('stores explicit kiosk health flags and keeps malformed flags unknown', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-09T18:00:00Z'));
  vi.stubEnv('KIOSK_API_KEY', 'synthetic-kiosk-key');
  vi.stubEnv('CONVEX_INGEST_KEY', 'synthetic-ingest-key');
  vi.stubEnv('CONVEX_INGEST_URL', 'https://ingest.example.test');
  const backend = convexTest(schema, modules);
  const kiosk = await backend.run(ctx => ctx.db.insert('kiosks', {
    kioskId: 'entry', name: 'Entry', type: 'entry', location: '', active: true,
  }));
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => backend.fetch(new URL(url).pathname, init));
  const ping = (query: string, key = 'synthetic-kiosk-key') => GET(new NextRequest(
    `http://localhost/api/sync?kiosk_id=entry&${query}`,
    { headers: { authorization: `Bearer ${key}` } },
  ));
  const read = () => backend.run(ctx => ctx.db.get(kiosk));

  expect((await ping('camera_ok=1&model_ok=true&liveness_available=0', 'wrong-key')).status).toBe(401);
  expect((await read())?.health).toBeUndefined();

  expect((await ping('camera_ok=1&model_ok=true&liveness_available=0')).status).toBe(200);
  expect((await read())?.health).toMatchObject({ cameraOk: true, modelOk: true, livenessAvailable: false });

  vi.setSystemTime(new Date('2026-12-09T18:00:30Z'));
  expect((await ping('camera_ok=&model_ok=unknown&liveness_available=false')).status).toBe(200);
  const stored = (await read())?.health;
  expect(stored?.livenessAvailable).toBe(false);
  expect(stored?.cameraOk).toBeUndefined();
  expect(stored?.modelOk).toBeUndefined();
});
