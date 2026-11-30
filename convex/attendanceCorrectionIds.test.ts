/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { expect, it } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';

const modules = import.meta.glob('./**/*.ts');

async function setup(role: 'admin' | 'enrollment' | 'viewer', active = true) {
  const t = convexTest({ schema, modules });
  const ids = await t.run(async ctx => {
    const userId = await ctx.db.insert('users', { email: `${role}@example.invalid` });
    await ctx.db.insert('portalMembers', { userId, role, active, createdAt: '2026-09-01' });
    const workerId = await ctx.db.insert('workers', { name: 'Worker', department: 'QA', active: true, enrolledAt: '2026-09-01' });
    const attendanceId = await ctx.db.insert('attendance', { workerId: 'malformed-legacy-id', eventType: 'clock_in', synced: true, timestamp: '2026-09-03T06:00:00' });
    return { userId, workerId, attendanceId };
  });
  return { t, ...ids, actor: t.withIdentity({ subject: ids.userId }) };
}

it.each(['admin', 'enrollment', 'viewer'] as const)('tells %s which correction IDs cannot be Convex IDs', async role => {
  const { actor, workerId, attendanceId } = await setup(role);
  await expect(actor.query(api.attendanceCorrectionIds.classify, { workerId, originalAttendanceId: attendanceId }))
    .resolves.toEqual({ workerId: true, originalAttendanceId: true });
  await expect(actor.query(api.attendanceCorrectionIds.classify, { workerId: 'malformed-legacy-id' }))
    .resolves.toEqual({ workerId: false, originalAttendanceId: true });
  // An ID from another table is not a worker or attendance ID either.
  await expect(actor.query(api.attendanceCorrectionIds.classify, { workerId: attendanceId, originalAttendanceId: workerId }))
    .resolves.toEqual({ workerId: false, originalAttendanceId: false });
});

it('requires an active portal session', async () => {
  const { t, workerId } = await setup('viewer');
  await expect(t.query(api.attendanceCorrectionIds.classify, { workerId })).rejects.toThrow('Unauthorized');
  const disabled = await setup('admin', false);
  await expect(disabled.actor.query(api.attendanceCorrectionIds.classify, { workerId: disabled.workerId })).rejects.toThrow('Unauthorized');
});
