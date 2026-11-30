import { NextRequest } from 'next/server';
import { ConvexError } from 'convex/values';
import { beforeEach, expect, it, vi } from 'vitest';
import convex from '@/lib/convex';
import { hasValidPortalSession } from '@/lib/portal-auth';
import { GET, POST } from './route';

// Attendance stores workerId as a plain string, so legacy rows can carry IDs
// that are not Convex worker IDs. The Activity Log still lists them with a
// Correct action, but the corrections functions validate v.id(...) arguments.
vi.mock('@/lib/convex', () => ({ default: { mutation: vi.fn(), query: vi.fn() } }));
vi.mock('@/lib/portal-auth', () => ({ hasValidPortalSession: vi.fn() }));

// Messages captured from a local convex-local-backend running this
// repository's functions, as thrown by ConvexHttpClient.
const validatorError = (path: string, value: string, table: string) => new Error(
  `[Request ID: 7bfcb15d78e715fc] Server Error\nArgumentValidationError: Value does not match validator.\nPath: .${path}\nValue: "${value}"\nValidator: v.id("${table}")\n\n`,
);

const legacyAdd = { date: '2026-09-03', worker_id: 'malformed-legacy-id', action: 'add_clock_out', corrected_timestamp: '2026-09-03T14:30:00', reason: 'Forgot to clock out', request_id: 'legacy-add-1' };
const legacyVoid = { date: '2026-09-03', worker_id: 'malformed-legacy-id', action: 'void_event', original_attendance_id: 'legacy-attendance-1', reason: 'Wrong person', request_id: 'legacy-void-1' };

function post(body: object) {
  return new NextRequest('https://example.test/api/attendance-corrections', { method: 'POST', body: JSON.stringify(body) });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.mocked(hasValidPortalSession).mockResolvedValue(true);
});

it('rejects a correction for a legacy worker ID as a definitive 400', async () => {
  vi.mocked(convex.mutation).mockRejectedValue(validatorError('workerId', 'malformed-legacy-id', 'workers'));
  const response = await POST(post(legacyAdd));
  // The correction dialog only releases a request on 4xx; a 5xx freezes it.
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'Worker not found.' });
});

it('rejects a void of a legacy attendance ID as a definitive 400', async () => {
  vi.mocked(convex.mutation).mockRejectedValue(validatorError('originalAttendanceId', 'legacy-attendance-1', 'attendance'));
  const response = await POST(post(legacyVoid));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'Original attendance event not found.' });
});

it('returns no corrections for a legacy worker filter instead of failing the Activity Log', async () => {
  vi.mocked(convex.query).mockRejectedValue(validatorError('workerId', 'legacy-17', 'workers'));
  const response = await GET(new NextRequest('https://example.test/api/attendance-corrections?date=2026-09-01&worker_id=legacy-17'));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ date: '2026-09-01', corrections: [] });
});

it.each([
  ['a validator failure on another argument', validatorError('correctedTimestamp', 'x', 'workers')],
  ['a different validator on the same argument', new Error('[Request ID: 7bfcb15d78e715fc] Server Error\nArgumentValidationError: Value does not match validator.\nPath: .workerId\nValue: 1\nValidator: v.string()\n\n')],
  ['validator text inside an uncaught handler error', new Error('[Request ID: 7bfcb15d78e715fc] Server Error\nUncaught Error: ArgumentValidationError: Value does not match validator.\nPath: .workerId\nValue: "x"\nValidator: v.id("workers")\n')],
  ['validator text inside ConvexError data', new ConvexError('ArgumentValidationError: Value does not match validator.\nPath: .workerId\nValue: "x"\nValidator: v.id("workers")')],
])('keeps %s as a generic 500', async (_label, error) => {
  vi.mocked(convex.mutation).mockRejectedValue(error);
  vi.mocked(convex.query).mockRejectedValue(error);
  const created = await POST(post(legacyAdd));
  expect(created.status).toBe(500);
  expect(await created.json()).toEqual({ error: 'Failed to create attendance correction' });
  const listed = await GET(new NextRequest('https://example.test/api/attendance-corrections?date=2026-09-01&worker_id=legacy-17'));
  expect(listed.status).toBe(500);
  expect(await listed.json()).toEqual({ error: 'Failed to fetch attendance corrections' });
});
