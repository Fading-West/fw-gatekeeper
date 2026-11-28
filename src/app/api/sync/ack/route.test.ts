import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { POST } from './route';

// Only kiosk authentication is stubbed: the real secured-ingest client turns
// Convex's HTTP responses into results or SecuredIngestErrors for the route.
vi.mock('@/lib/auth', () => ({ hasDeviceKeyFormat: () => true, unauthorizedApiResponse: () => Response.json({ error: 'Unauthorized' }, { status: 401 }) }));
vi.mock('@/lib/kiosk-device-auth', () => ({
  authenticateKiosk: vi.fn(async () => ({ documentId: 'kiosk-document', kioskId: 'entry', aliases: ['entry'] })),
}));

let convex: ReturnType<typeof vi.fn>;
const ack = () => POST(new NextRequest('http://localhost/api/sync/ack', {
  method: 'POST', body: JSON.stringify({ kiosk_id: 'entry', roster_receipt: 'receipt-1' }),
}));

beforeEach(() => {
  vi.stubEnv('CONVEX_INGEST_URL', 'https://ingest.example.test');
  vi.stubEnv('CONVEX_INGEST_KEY', 'synthetic-ingest-key');
  convex = vi.fn();
  vi.stubGlobal('fetch', convex);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it('reports a receipt Convex will not acknowledge as a 409 rejection, not an outage', async () => {
  // convex/http.ts rosterReceiptAck answers acknowledged:false with HTTP 409.
  convex.mockResolvedValue(Response.json({ error: 'Receipt is not pending for this kiosk' }, { status: 409 }));
  const response = await ack();
  expect(convex).toHaveBeenCalledWith('https://ingest.example.test/api/ingest/kiosks/roster-receipt/ack', expect.objectContaining({
    body: JSON.stringify({ documentId: 'kiosk-document', receipt: 'receipt-1' }),
  }));
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ error: 'Roster receipt was not acknowledged' });
  expect(console.error).not.toHaveBeenCalled();
});

it.each([
  // convex/http.ts also answers unexpected mutation failures with this 400.
  ['a Convex 400, which may be a failed mutation', () => convex.mockResolvedValue(Response.json({ error: 'Invalid roster receipt' }, { status: 400 }))],
  ['a Convex server error', () => convex.mockResolvedValue(Response.json({ error: 'Server error' }, { status: 500 }))],
  ['a rejected ingest credential', () => convex.mockResolvedValue(Response.json({ error: 'Unauthorized' }, { status: 401 }))],
  ['a network failure', () => convex.mockRejectedValue(new TypeError('fetch failed'))],
])('keeps %s as a retryable 503', async (_label, arrange) => {
  arrange();
  const response = await ack();
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ error: 'Roster acknowledgement unavailable' });
  expect(console.error).toHaveBeenCalledWith('Roster acknowledgement failed:', expect.anything());
});

it('returns the applied time for an acknowledged receipt', async () => {
  convex.mockResolvedValue(Response.json({ acknowledged: true, appliedAt: '2026-11-28T12:00:00.000Z' }));
  const response = await ack();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ acknowledged: true, applied_at: '2026-11-28T12:00:00.000Z' });
});
