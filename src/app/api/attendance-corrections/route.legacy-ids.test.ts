import { NextRequest } from 'next/server';
import { ConvexError } from 'convex/values';
import { getFunctionName } from 'convex/server';
import { beforeEach, expect, it, vi } from 'vitest';
import convex from '@/lib/convex';
import { hasValidPortalSession } from '@/lib/portal-auth';
import { GET, POST } from './route';

// Attendance stores workerId as a plain string, so legacy rows can carry IDs
// that are not Convex worker IDs. The Activity Log still lists them with a
// Correct action, but the corrections functions validate v.id(...) arguments.
vi.mock('@/lib/convex', () => ({ default: { mutation: vi.fn(), query: vi.fn() } }));
vi.mock('@/lib/portal-auth', () => ({ hasValidPortalSession: vi.fn() }));

// Messages captured from convex-local-backend running this repository's
// functions: production (--redact-logs-to-client) and development.
const redacted = () => new Error('[Request ID: ba5a9be9dd9ef526] Server Error');
const development = (path: string, value: string, table: string) => new Error(
  `[Request ID: 7bfcb15d78e715fc] Server Error\nArgumentValidationError: Value does not match validator.\nPath: .${path}\nValue: "${value}"\nValidator: v.id("${table}")\n\n`,
);

const legacyAdd = { date: '2026-09-03', worker_id: 'malformed-legacy-id', action: 'add_clock_out', corrected_timestamp: '2026-09-03T14:30:00', reason: 'Forgot to clock out', request_id: 'legacy-add-1' };
const legacyVoid = { date: '2026-09-03', worker_id: 'jd7worker', action: 'void_event', original_attendance_id: 'legacy-attendance-1', reason: 'Wrong person', request_id: 'legacy-void-1' };

let classify: (args: { workerId: string; originalAttendanceId?: string; requestId?: string; date?: string }) => Promise<unknown>;
let storedReceipts: string[];
let listError: unknown;
// Day-wide attendanceCorrections.list rows; a worker-filtered list rejects a
// non-Convex worker ID, so only the day-wide read can reach legacy-key rows.
let dayRows: unknown;
let dayError: unknown;
const legacyCorrection = { id: 'c-legacy', worker_id: 'legacy-17', action: 'add_clock_in', reversal_id: 'r-legacy', reversal_reason: 'Entered twice' };
const otherCorrection = { id: 'c-other', worker_id: 'jd7worker', action: 'add_clock_out', reversal_id: null };

function post(body: object) {
  return new NextRequest('https://example.test/api/attendance-corrections', { method: 'POST', body: JSON.stringify(body) });
}
const listRequest = () => new NextRequest('https://example.test/api/attendance-corrections?date=2026-09-01&worker_id=legacy-17');

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.mocked(hasValidPortalSession).mockResolvedValue(true);
  // Stand-in for attendanceCorrectionIds.classify: only these fixtures are Convex IDs.
  storedReceipts = [];
  classify = async ({ workerId, originalAttendanceId, requestId, date }) => ({
    workerId: workerId === 'jd7worker',
    originalAttendanceId: originalAttendanceId === undefined || originalAttendanceId === 'jd7attendance',
    receiptExists: requestId !== undefined && storedReceipts.includes(requestId),
    storedForDate: date !== undefined && Array.isArray(dayRows) && dayRows.some((row: any) => row.worker_id === workerId),
  });
  listError = redacted();
  dayRows = [otherCorrection];
  dayError = null;
  vi.mocked(convex.query).mockImplementation(async (ref: any, args?: any) => {
    if (getFunctionName(ref) === 'attendanceCorrectionIds:classify') return classify(args);
    if (args?.workerId === undefined && !dayError) return dayRows;
    throw dayError ?? listError;
  });
});

it.each([
  ['production (redacted)', redacted()],
  ['development', development('workerId', 'malformed-legacy-id', 'workers')],
])('rejects a correction for a legacy worker ID as a definitive 400 (%s)', async (_label, error) => {
  vi.mocked(convex.mutation).mockRejectedValue(error);
  const response = await POST(post(legacyAdd));
  // The correction dialog only releases a request on 4xx; a 5xx freezes it.
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'Worker not found.' });
  expect(convex.query).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ workerId: 'malformed-legacy-id', requestId: 'legacy-add-1' }));
});

it('rejects a void of a legacy attendance ID as a definitive 400', async () => {
  vi.mocked(convex.mutation).mockRejectedValue(redacted());
  const response = await POST(post(legacyVoid));
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: 'Original attendance event not found.' });
});

it('returns no corrections for a legacy worker filter instead of failing the Activity Log', async () => {
  dayError = redacted();
  const response = await GET(listRequest());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ date: '2026-09-01', corrections: [] });
  // Nothing is stored under the key, so no day-wide read is needed.
  expect(convex.query).not.toHaveBeenCalledWith(expect.anything(), { date: '2026-09-01' });
});

it.each([
  ['add', legacyAdd],
  ['void', legacyVoid],
])('keeps a legacy-ID %s whose request already has a stored receipt as a generic 500', async (_label, body) => {
  // A correction saved before worker references were validated: the replay
  // is rejected by the validator, but the original request was saved.
  storedReceipts = [body.request_id];
  vi.mocked(convex.mutation).mockRejectedValue(redacted());
  const response = await POST(post(body));
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'Failed to create attendance correction' });
  expect(convex.query).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ requestId: body.request_id }));
});

it('keeps corrections stored under a legacy worker key, with their reversal history', async () => {
  dayRows = [legacyCorrection, otherCorrection];
  const response = await GET(listRequest());
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ date: '2026-09-01', corrections: [legacyCorrection] });
  expect(convex.query).toHaveBeenCalledWith(expect.anything(), { date: '2026-09-01' });
});

it.each([
  ['the day-wide read fails', () => { dayError = redacted(); }],
  ['the day-wide read returns an unexpected shape', () => {
    const rows = { corrections: [] };
    classify = async () => ({ workerId: false, originalAttendanceId: true, receiptExists: false, storedForDate: true });
    dayRows = rows;
  }],
])('keeps a generic 500 for a legacy worker filter with stored rows when %s', async (_label, arrange) => {
  dayRows = [legacyCorrection];
  arrange();
  const response = await GET(listRequest());
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'Failed to fetch attendance corrections' });
});

it('keeps an unexplained failure for valid IDs as a generic 500', async () => {
  vi.mocked(convex.mutation).mockRejectedValue(redacted());
  const response = await POST(post({ ...legacyVoid, original_attendance_id: 'jd7attendance' }));
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ error: 'Failed to create attendance correction' });
});

it.each([
  ['classification is unavailable', () => { classify = async () => { throw redacted(); }; }],
  ['classification returns an unexpected shape', () => { classify = async () => null; }],
  ['classification returns a partial answer', () => { classify = async () => ({ workerId: false, originalAttendanceId: true }); }],
])('keeps a generic 500 when %s', async (_label, arrange) => {
  arrange();
  vi.mocked(convex.mutation).mockRejectedValue(redacted());
  const created = await POST(post(legacyAdd));
  expect(created.status).toBe(500);
  expect(await created.json()).toEqual({ error: 'Failed to create attendance correction' });
  const listed = await GET(listRequest());
  expect(listed.status).toBe(500);
  expect(await listed.json()).toEqual({ error: 'Failed to fetch attendance corrections' });
});

it('does not reclassify a handler ConvexError or a list read without a worker filter', async () => {
  vi.mocked(convex.mutation).mockRejectedValue(new ConvexError('Unauthorized'));
  dayError = redacted();
  const created = await POST(post(legacyAdd));
  expect(created.status).toBe(500);
  const listed = await GET(new NextRequest('https://example.test/api/attendance-corrections?date=2026-09-01'));
  expect(listed.status).toBe(500);
  expect(vi.mocked(convex.query).mock.calls.filter(([ref]) => getFunctionName(ref as never) === 'attendanceCorrectionIds:classify')).toHaveLength(0);
});
