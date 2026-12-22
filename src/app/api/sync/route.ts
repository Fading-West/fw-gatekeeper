import { parseQueueCount } from '@/lib/attendance-queue';
export const dynamic = 'force-dynamic';
import { NextRequest, NextResponse } from 'next/server';
import { hasDeviceKeyFormat, unauthorizedApiResponse } from '@/lib/auth';
import { authenticateKiosk } from '@/lib/kiosk-device-auth';
import { fetchWorkersForSync, updateKioskLastSync, issueRosterReceipt, issueLegacyRosterCursor, type KioskHealthReport } from '@/lib/convex-ingest';

function parseKioskHealth(params: URLSearchParams): KioskHealthReport | undefined {
  const bool = (key: string) => {
    const value = params.get(key);
    if (value === '1' || value === 'true') return true;
    if (value === '0' || value === 'false') return false;
    return undefined;
  };
  const count = (key: string) => {
    const value = params.get(key);
    if (value === null) return undefined;
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 ? Math.floor(num) : undefined;
  };
  const text = (key: string) => params.get(key)?.trim() || undefined;

  const health: KioskHealthReport = {
    cameraOk: bool('camera_ok'),
    modelOk: bool('model_ok'),
    livenessAvailable: bool('liveness_available'),
    knownWorkers: count('known_workers'),
    // Queue counts accept canonical integers only: blank or malformed values
    // stay unknown rather than reporting an empty queue.
    queuedLogs: parseQueueCount(params.get('queued_logs')),
    queuedAttempts: parseQueueCount(params.get('queued_attempts')),
    rejectedAttempts: count('rejected_attempts'),
    degradedReason: text('degraded_reason'),
    lastScanAt: text('last_scan_at'),
  };
  return Object.values(health).some((value) => value !== undefined) ? health : undefined;
}

export async function GET(req: NextRequest) {
  // Preserve arrival order even when credential checks complete out of order.
  const lastSync = new Date().toISOString();
  const requestedId = req.nextUrl.searchParams.get('kiosk_id');
  // Portal sessions cannot authorize device heartbeats or biometric downloads.
  const identity = await authenticateKiosk(req, [requestedId]);
  if (!identity) return unauthorizedApiResponse();

  // The credential lookup already resolved the exact row. A configured alias
  // may collide with another legacy kiosk and must not be resolved again.
  const kioskId = identity.documentId;
  const receiptProtocol = hasDeviceKeyFormat(req) && req.nextUrl.searchParams.get('roster_receipt') === '1';

  try {
    const result = await updateKioskLastSync(kioskId, lastSync, parseKioskHealth(req.nextUrl.searchParams));
    if (!result.updated) {
      console.warn('next_secured_ingest_kiosk_sync_not_found', { kioskId });
    }
  } catch (error) {
    console.error('next_secured_ingest_kiosk_sync_failed', {
      kioskId,
      message: error instanceof Error ? error.message : 'Unknown error',
    });
  }

  if (receiptProtocol) {
    // Issue before reading the complete roster: the receipt's counter read
    // serializes with worker writes, so its ack cannot cover a later purge.
    try {
      const issued = await issueRosterReceipt(identity!.documentId);
      const forceFull = req.nextUrl.searchParams.get('full_roster') === '1';
      const { workers } = await fetchWorkersForSync(forceFull ? '' : issued.since ?? '', true);
      return NextResponse.json({ workers, synced_at: issued.issuedAt, roster_receipt: issued.receipt,
        full_roster: forceFull || !issued.since });
    } catch (error) {
      console.error('Roster receipt sync failed:', error);
      return NextResponse.json({ error: 'Roster sync unavailable' }, { status: 503 });
    }
  }
  if (identity) {
    try {
      const issued = await issueLegacyRosterCursor(identity.documentId,
        req.nextUrl.searchParams.get('since') || undefined);
      const { workers } = await fetchWorkersForSync(issued.since ?? '');
      return NextResponse.json({ workers, synced_at: issued.issuedAt });
    } catch (error) {
      console.error('Legacy roster sync failed:', error);
      return NextResponse.json({ error: 'Roster sync unavailable' }, { status: 503 });
    }
  }
  // Admin reads have no device delivery cursor.
  const { workers } = await fetchWorkersForSync('');
  return NextResponse.json({ workers, synced_at: lastSync });
}
