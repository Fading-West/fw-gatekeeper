/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
const modules = import.meta.glob('./**/*.ts');
const date = '2026-09-03'; // Thursday
const nextDate = '2026-09-04';
afterEach(() => vi.useRealTimers());

const kinds = {
  ambiguous: 'ambiguous_schedule',
  unassigned: 'unassigned_schedule',
  unsupported: 'unsupported_schedule',
} as const;
type Kind = keyof typeof kinds;

async function setup(kind: Kind) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-02T12:00:00Z')); // The worker joins before the evaluated shift (docs/roster-membership.md).
  const t = convexTest(schema, modules);
  const ids = await t.run(async ctx => {
    const userId = await ctx.db.insert('users', { email: 'schedule-review@example.test' });
    await ctx.db.insert('portalMembers', { userId, role: 'admin', active: true, createdAt: date });
    const workerId = await ctx.db.insert('workers', { name: 'Coverage worker', department: 'Assembly', active: true, enrolledAt: date });
    const insert = (name: string, department: string, startTime: string, endTime: string) =>
      ctx.db.insert('schedules', { name, department, days: '[4]', startTime, endTime, active: true, createdAt: date });
    let scheduleId;
    if (kind === 'ambiguous') {
      scheduleId = await insert('Assembly early', 'Assembly', '07:00', '15:00');
      await insert('Assembly late', 'Assembly', '08:00', '16:00');
    } else if (kind === 'unsupported') {
      scheduleId = await insert('Assembly overnight', 'Assembly', '22:00', '06:00');
    } else {
      scheduleId = await insert('Packing day', 'Packing', '07:00', '15:00');
    }
    await ctx.db.insert('attendance', { workerId, eventType: 'clock_in', timestamp: `${date}T07:00:00`, synced: true });
    return { userId, workerId, scheduleId };
  });
  vi.setSystemTime(new Date(`${date}T15:00:00Z`)); // 10:00 factory time
  const admin = t.withIdentity({ subject: ids.userId });
  const type = kinds[kind];
  const find = async () => (await admin.query(api.shiftExceptions.summary, { date })).exceptions.find(row => row.type === type)!;
  const review = async (note: string) => {
    const source = await find();
    await admin.mutation(api.shiftExceptions.review, { exceptionKey: source.key, date, type, sourceFingerprint: source.source_fingerprint, status: 'reviewed', note });
    expect(await find()).toMatchObject({ status: 'reviewed', review_note: note });
    return source;
  };
  const punch = (eventType: string, timestamp: string) => t.run(ctx => ctx.db.insert('attendance', { workerId: ids.workerId, eventType, timestamp, synced: true }));
  return { t, admin, find, review, punch, ...ids };
}

it.each(Object.keys(kinds) as Kind[])('keeps a reviewed %s schedule exception through the clock-out and next-day clock-in', async kind => {
  const { admin, find, review, punch } = await setup(kind);
  const note = 'Lead confirmed coverage for this shift';
  const source = await review(note);

  vi.setSystemTime(new Date(`${date}T20:05:00Z`));
  await punch('clock_out', `${date}T15:00:00`);
  const afterClockOut = await find();
  expect(afterClockOut).toMatchObject({ status: 'reviewed', review_note: note });
  // Correction drafts still bind to the complete pairing window.
  expect(afterClockOut.source_fingerprint).not.toBe(source.source_fingerprint);

  vi.setSystemTime(new Date(`${nextDate}T12:05:00Z`));
  await punch('clock_in', `${nextDate}T07:00:00`);
  expect(await find()).toMatchObject({ status: 'reviewed', review_note: note });
  const closeout = await admin.query(api.shiftCloseouts.get, { date });
  expect(closeout.blockers.map((blocker: { id: string }) => blocker.id)).not.toContain('critical_exceptions');
});

it.each(Object.keys(kinds) as Kind[])('still reopens a reviewed %s schedule exception when its schedule coverage changes', async kind => {
  const { t, find, review, workerId, scheduleId } = await setup(kind);
  await review('Reviewed current coverage');
  await t.run(async ctx => {
    if (kind === 'unassigned') await ctx.db.patch(workerId, { department: 'Welding' });
    else await ctx.db.patch(scheduleId!, { endTime: kind === 'unsupported' ? '05:00' : '15:30' });
  });
  expect(await find()).toMatchObject({ status: 'open', review_note: null, reviewed_at: null });
});

it('keeps a schedule review stored under the full pairing-window fingerprint', async () => {
  const { t, find } = await setup('ambiguous');
  const source = await find();
  await t.run(ctx => ctx.db.insert('exceptionReviews', {
    exceptionKey: source.key, date, type: source.type, sourceFingerprint: source.source_fingerprint,
    status: 'reviewed', note: 'Reviewed before schedule binding', reviewedAt: `${date}T15:00:00.000Z`, updatedAt: `${date}T15:00:00.000Z`,
  }));
  expect(await find()).toMatchObject({ status: 'reviewed', review_note: 'Reviewed before schedule binding' });
});
