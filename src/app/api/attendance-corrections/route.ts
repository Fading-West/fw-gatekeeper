export const dynamic = 'force-dynamic';

import { ConvexError } from 'convex/values';
import { NextRequest, NextResponse } from 'next/server';
import convex from '@/lib/convex';
import { knownApiErrorResponse, logApiError } from '@/lib/api-errors';
import { unauthorizedApiResponse } from '@/lib/auth';
import { hasValidPortalSession } from '@/lib/portal-auth';
import { api } from '../../../../convex/_generated/api';
import { isValidLocalDateString, resolveRequestDate } from '@/lib/date';

const VALID_ACTIONS = new Set(['add_clock_in', 'add_clock_out', 'void_event']);

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function getDate(req: NextRequest) {
  const date = resolveRequestDate(req.nextUrl.searchParams);
  return isValidLocalDateString(date) ? date : null;
}

// Attendance stores workerId as a plain string, so legacy rows can carry IDs
// that are not Convex IDs. The corrections functions validate v.id(...)
// arguments; Convex rejects such a value before the handler runs, and
// production redacts that rejection to "Server Error". After an unclassified
// failure, ask Convex whether the IDs could be valid at all, whether this
// request already has a stored receipt (corrections saved before worker
// references were validated), and whether anything is stored under the exact
// worker key on the date. Any doubt keeps the original 500.
type CorrectionIdClassification = { workerId: boolean; originalAttendanceId: boolean; receiptExists: boolean; storedForDate: boolean };

async function classifyCorrectionIds(
  error: unknown,
  args: { workerId: string; originalAttendanceId?: string; requestId?: string; date?: string },
): Promise<CorrectionIdClassification | null> {
  if (error instanceof ConvexError) return null;
  try {
    const result = await convex.query((api as any).attendanceCorrectionIds.classify, args);
    const fields = ['workerId', 'originalAttendanceId', 'receiptExists', 'storedForDate'] as const;
    return fields.every(field => typeof result?.[field] === 'boolean') ? result : null;
  } catch {
    // Classification is best effort; the original failure is reported below.
    return null;
  }
}

function isMissingConvexFunction(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('FunctionPathNotFound') || message.includes('Could not find public function');
}

export async function GET(req: NextRequest) {
  if (!(await hasValidPortalSession(req, ['admin', 'enrollment', 'viewer']))) {
    return unauthorizedApiResponse();
  }

  const date = getDate(req);
  if (!date) {
    return NextResponse.json({ error: 'date must use YYYY-MM-DD format' }, { status: 400 });
  }
  const workerId = req.nextUrl.searchParams.get('worker_id') || undefined;
  try {
    const corrections = await convex.query((api as any).attendanceCorrections.list, { date, workerId });
    return NextResponse.json({
      date,
      corrections,
    });
  } catch (error) {
    if (isMissingConvexFunction(error)) {
      return NextResponse.json({
        date,
        corrections: [],
        backend_unavailable: true,
        warning: 'Attendance correction storage is waiting for the Convex functions to deploy.',
      });
    }
    // list cannot filter by a worker ID that is not a Convex ID, but older
    // corrections may still be stored under that exact key. If any are, read
    // the date and keep that key's rows so their audit history (and
    // reversals) stays visible.
    const ids = workerId ? await classifyCorrectionIds(error, { workerId, date }) : null;
    if (ids && !ids.workerId && !ids.storedForDate) {
      return NextResponse.json({ date, corrections: [] });
    }
    if (ids && !ids.workerId) {
      try {
        const dayCorrections = await convex.query((api as any).attendanceCorrections.list, { date });
        if (Array.isArray(dayCorrections)) {
          return NextResponse.json({ date, corrections: dayCorrections.filter(row => row?.worker_id === workerId) });
        }
      } catch (dayError) {
        logApiError('Attendance corrections GET error:', dayError);
      }
    }
    logApiError('Attendance corrections GET error:', error);
    return NextResponse.json({ error: 'Failed to fetch attendance corrections' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  if (!(await hasValidPortalSession(req, ['admin', 'enrollment']))) {
    return unauthorizedApiResponse();
  }

  let ids: { workerId: string; originalAttendanceId?: string; requestId?: string } | null = null;
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return NextResponse.json({ error: 'A JSON object is required' }, { status: 400 });
    const requestId = body.request_id ?? body.requestId;
    if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 200)) {
      return NextResponse.json({ error: 'request_id must be a nonempty string of at most 200 characters' }, { status: 400 });
    }
    const date = optionalString(body.date);
    const workerId = optionalString(body.worker_id) || optionalString(body.workerId);
    const action = optionalString(body.action);
    const correctedTimestamp = optionalString(body.corrected_timestamp) || optionalString(body.correctedTimestamp);
    const originalAttendanceId = optionalString(body.original_attendance_id) || optionalString(body.originalAttendanceId);
    const relatedExceptionKey = optionalString(body.related_exception_key) || optionalString(body.relatedExceptionKey);
    const sourceFingerprint = optionalString(body.source_fingerprint) || optionalString(body.sourceFingerprint);
    const reason = optionalString(body.reason);
    const supervisorName = optionalString(body.supervisor_name) || optionalString(body.supervisorName);

    if (!date || !isValidLocalDateString(date)) {
      return NextResponse.json({ error: 'date must use YYYY-MM-DD format' }, { status: 400 });
    }
    if (!workerId || !action || !reason) {
      return NextResponse.json({ error: 'worker_id, action, and reason required' }, { status: 400 });
    }
    if (!VALID_ACTIONS.has(action)) {
      return NextResponse.json({ error: 'action must be add_clock_in, add_clock_out, or void_event' }, { status: 400 });
    }
    if (action === 'void_event' && !originalAttendanceId) {
      return NextResponse.json({ error: 'original_attendance_id required for void_event' }, { status: 400 });
    }
    if (action !== 'void_event' && !correctedTimestamp) {
      return NextResponse.json({ error: 'corrected_timestamp required for added events' }, { status: 400 });
    }

    ids = { workerId, originalAttendanceId, requestId };
    const result = await convex.mutation((api as any).attendanceCorrections.create, {
      requestId,
      date,
      workerId,
      action,
      correctedTimestamp,
      originalAttendanceId,
      relatedExceptionKey,
      sourceFingerprint,
      reason,
      supervisorName,
    });

    return NextResponse.json(result || { ok: true }, { status: 201 });
  } catch (error) {
    if (error instanceof ConvexError && error.data?.code === 'CORRECTION_SOURCE_CONFLICT') {
      return NextResponse.json({ error: error.data.message, code: error.data.code }, { status: 409 });
    }
    if (error instanceof ConvexError && error.data?.code === 'INVALID_CORRECTION_TIMESTAMP') {
      return NextResponse.json({ error: error.data.message }, { status: 400 });
    }
    const knownError = knownApiErrorResponse(error, {
      'Correction reason is required.': 400,
      'requestId must be a nonempty string of at most 200 characters.': 400,
      'Worker not found.': 400,
      'originalAttendanceId is required when voiding an event.': 400,
      'Original attendance event not found.': 400,
      'Original attendance event belongs to a different worker.': 400,
      'Original attendance event is not on the correction date.': 400,
      'correctedTimestamp is required when adding an event.': 400,
      'Correction requestId was already used with different details.': 409,
      'This attendance event already has an active void; reverse that correction before voiding it again': 409,
    });
    if (knownError) return knownError;
    // A stored receipt for this request means it may have been saved: keep 500.
    const classified = ids ? await classifyCorrectionIds(error, ids) : null;
    if (classified && !classified.receiptExists && !classified.workerId) {
      return NextResponse.json({ error: 'Worker not found.' }, { status: 400 });
    }
    if (classified && !classified.receiptExists && !classified.originalAttendanceId) {
      return NextResponse.json({ error: 'Original attendance event not found.' }, { status: 400 });
    }
    logApiError('Attendance corrections POST error:', error);
    return NextResponse.json(
      { error: 'Failed to create attendance correction' },
      { status: 500 },
    );
  }
}

export async function PATCH(req: NextRequest) {
  if (!(await hasValidPortalSession(req, ['admin', 'enrollment']))) {
    return unauthorizedApiResponse();
  }
  const parsed = await req.json().catch(() => ({}));
  const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  const correctionId = optionalString(body.correction_id) || optionalString(body.correctionId);
  const requestId = body.request_id ?? body.requestId;
  const reason = optionalString(body.reason);
  if (!correctionId || !reason || reason.length > 1000 || typeof requestId !== 'string' || !requestId.trim() || requestId.length > 200) {
    return NextResponse.json({ error: 'correction_id, reason (1–1,000 characters), and request_id are required' }, { status: 400 });
  }
  try {
    const result = await convex.mutation((api as any).attendanceCorrections.reverse, {
      correctionId, requestId, reason,
    });
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof ConvexError && error.data?.code === 'INVALID_CORRECTION_REVERSAL') {
      return NextResponse.json({ error: error.data.message }, { status: 400 });
    }
    if (error instanceof ConvexError && error.data?.code === 'CORRECTION_REVERSAL_CONFLICT') {
      return NextResponse.json({ error: error.data.message }, { status: 409 });
    }
    if (error instanceof Error && (error.message.includes('ArgumentValidationError') || error.message.includes('Expected ID for table "attendanceCorrections"'))) {
      return NextResponse.json({ error: 'Invalid correction ID.' }, { status: 400 });
    }
    logApiError('Attendance correction reversal failed:', error);
    return NextResponse.json({ error: 'Failed to reverse correction' }, { status: 500 });
  }
}
