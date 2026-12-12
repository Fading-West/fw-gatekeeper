/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { expect, it } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';

const modules = import.meta.glob('./**/*.ts');
const date = '2026-09-03';

async function setup(role: 'admin' | 'enrollment' | 'viewer', active = true) {
  const t = convexTest({ schema, modules, transactionLimits: true });
  const ids = await t.run(async ctx => {
    const userId = await ctx.db.insert('users', { email: `${role}@example.invalid` });
    await ctx.db.insert('portalMembers', { userId, role, active, createdAt: '2026-09-01' });
    const workerId = await ctx.db.insert('workers', { name: 'Worker', department: 'QA', active: true, enrolledAt: '2026-09-01' });
    const attendanceId = await ctx.db.insert('attendance', { workerId: 'malformed-legacy-id', eventType: 'clock_in', synced: true, timestamp: `${date}T06:00:00` });
    return { userId, workerId, attendanceId };
  });
  return { t, ...ids, actor: t.withIdentity({ subject: ids.userId }) };
}

it.each(['admin', 'enrollment', 'viewer'] as const)('tells %s which correction IDs cannot be Convex IDs', async role => {
  const { actor, workerId, attendanceId } = await setup(role);
  await expect(actor.query(api.attendanceCorrectionIds.classify, { workerId, originalAttendanceId: attendanceId }))
    .resolves.toEqual({ workerId: true, originalAttendanceId: true, receiptExists: false, storedForDate: false });
  await expect(actor.query(api.attendanceCorrectionIds.classify, { workerId: 'malformed-legacy-id' }))
    .resolves.toEqual({ workerId: false, originalAttendanceId: true, receiptExists: false, storedForDate: false });
  // An ID from another table is not a worker or attendance ID either.
  await expect(actor.query(api.attendanceCorrectionIds.classify, { workerId: attendanceId, originalAttendanceId: workerId }))
    .resolves.toMatchObject({ workerId: false, originalAttendanceId: false });
});

it('reports a stored receipt and stored history under a legacy worker key', async () => {
  const { t, actor, userId } = await setup('enrollment');
  // Saved before worker references were validated: keyed by a users ID.
  await t.run(ctx => ctx.db.insert('attendanceCorrections', {
    requestId: 'legacy-request', date, workerId: userId, action: 'add_clock_in', reason: 'Legacy',
    correctedTimestamp: `${date}T06:00:00`, createdAt: date, updatedAt: date,
  }));
  await expect(actor.query(api.attendanceCorrectionIds.classify, { workerId: userId, requestId: 'legacy-request', date }))
    .resolves.toEqual({ workerId: false, originalAttendanceId: true, receiptExists: true, storedForDate: true });
  await expect(actor.query(api.attendanceCorrectionIds.classify, { workerId: userId, requestId: 'new-request', date: '2026-09-04' }))
    .resolves.toEqual({ workerId: false, originalAttendanceId: true, receiptExists: false, storedForDate: false });
});

it('answers from the indexes on a correction-heavy date', async () => {
  const { t, actor, workerId } = await setup('enrollment');
  for (let batch = 0; batch < 1400; batch += 200) await t.run(async ctx => {
    for (let i = batch; i < batch + 200; i++) await ctx.db.insert('attendanceCorrections', {
      requestId: `busy-${i}`, date, workerId, action: 'add_clock_in', reason: 'Busy day',
      correctedTimestamp: `${date}T06:00:00`, createdAt: date, updatedAt: date,
    });
  });
  await expect(actor.query(api.attendanceCorrectionIds.classify, { workerId: 'legacy-17', requestId: 'busy-1399', date }))
    .resolves.toEqual({ workerId: false, originalAttendanceId: true, receiptExists: true, storedForDate: false });
}, 60_000);

it('keeps receipt lookups away from viewers', async () => {
  const viewer = await setup('viewer');
  await viewer.t.run(ctx => ctx.db.insert('attendanceCorrections', {
    requestId: 'saved-request', date, workerId: viewer.workerId, action: 'add_clock_in', reason: 'Saved',
    correctedTimestamp: `${date}T06:00:00`, createdAt: date, updatedAt: date,
  }));
  await expect(viewer.actor.query(api.attendanceCorrectionIds.classify, { workerId: 'legacy-17', requestId: 'saved-request' }))
    .rejects.toThrow('Insufficient permissions');
  // The worker-filter check used by the Activity Log stays available to viewers.
  await expect(viewer.actor.query(api.attendanceCorrectionIds.classify, { workerId: 'legacy-17', date }))
    .resolves.toEqual({ workerId: false, originalAttendanceId: true, receiptExists: false, storedForDate: false });
  for (const role of ['admin', 'enrollment'] as const) {
    const writer = await setup(role);
    await expect(writer.actor.query(api.attendanceCorrectionIds.classify, { workerId: 'legacy-17', requestId: 'unknown' }))
      .resolves.toMatchObject({ receiptExists: false });
  }
});

it('requires an active portal session', async () => {
  const { t, workerId } = await setup('viewer');
  await expect(t.query(api.attendanceCorrectionIds.classify, { workerId })).rejects.toThrow('Unauthorized');
  const disabled = await setup('admin', false);
  await expect(disabled.actor.query(api.attendanceCorrectionIds.classify, { workerId: disabled.workerId })).rejects.toThrow('Unauthorized');
});
