import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, it, vi } from 'vitest';
import Dashboard from './page';

vi.mock('@/hooks/usePortalRole', () => ({ usePortalRole: () => 'admin' }));
vi.mock('next/link', () => ({ default: ({ children }: { children: React.ReactNode }) => children }));

const text = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(text).join('');
let tree: ReactTestRenderer | undefined;
afterEach(async () => {
  if (tree) await act(async () => tree!.unmount());
  tree = undefined;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(['America/Los_Angeles', 'UTC'])('shows cached-signal and refresh times in factory time for a %s viewer', async (timezone) => {
  vi.stubEnv('TZ', timezone);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-24T16:50:00Z')); // 10:50 AM in the factory (America/Chicago)
  let refresh!: () => void;
  vi.stubGlobal('document', {
    hidden: false,
    addEventListener: (event: string, handler: () => void) => { if (event === 'visibilitychange') refresh = handler; },
    removeEventListener: vi.fn(),
  });
  let statsDown = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.startsWith('/api/stats')) return statsDown
      ? Response.json({ error: 'Synthetic stats outage' }, { status: 503 })
      : Response.json({ totalWorkers: 1, clockedIn: 0, clockedOut: 0, notArrived: 1, avgArrival: null });
    if (url.startsWith('/api/workers')) return Response.json([{ id: 'worker', name: 'Synthetic worker', department: 'Mill', encoding_status: 'valid' }]);
    if (url.startsWith('/api/attendance')) return Response.json([]);
    if (url.startsWith('/api/system-health')) return Response.json({
      checked_at: '2026-11-24T16:50:00Z', face_service: { status: 'online', model_ready: true },
      kiosks: { total: 1, counts: { online: 1, stale: 0, offline: 0, never_synced: 0 }, rows: [] }, warnings: [],
    });
    return Response.json({ backend_unavailable: true, exceptions: [], summary: { open: 0 }, blockers: [] });
  }));

  await act(async () => { tree = create(<Dashboard />); });
  expect(text(tree!.root)).toContain('Refresh attempted 10:50:00 AM');

  vi.setSystemTime(new Date('2026-11-24T16:52:00Z'));
  statsDown = true;
  await act(async () => { refresh(); });
  const page = text(tree!.root);
  expect(page).toContain('Stats cached from 10:50 AM');
  expect(page).toContain('Refresh attempted 10:52:00 AM');
});
