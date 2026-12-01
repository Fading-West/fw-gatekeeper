/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
const modules = import.meta.glob('./**/*.ts');
const date = '2026-09-03';
const nextDate = '2026-09-04';
afterEach(() => vi.useRealTimers());

async function setup(punches: [string, string][]) {
  vi.useFakeTimers({ toFake: ['Date'] });
  // Seed the roster before the shift starts, then evaluate during the shift.
  vi.setSystemTime(new Date('2026-09-02T12:00:00Z'));
  const t = convexTest(schema, modules);
  const ids = await t.run(async ctx => {
    const userId = await ctx.db.insert('users', { email: 'scan-sequence-review@example.test' });
    await ctx.db.insert('portalMembers', { userId, role: 'admin', active: true, createdAt: date });
    const workerId = await ctx.db.insert('workers', { name: 'Sequence worker', department: 'Assembly', active: true, enrolledAt: date });
    await ctx.db.insert('schedules', { name: 'Day', department: 'Assembly', days: '[0,1,2,3,4,5,6]', startTime: '07:00', endTime: '15:00', active: true, createdAt: date });
    const attendanceIds: string[] = [];
    for (const [eventType, time] of punches) {
      attendanceIds.push(await ctx.db.insert('attendance', { workerId, eventType, timestamp: `${date}T${time}:00`, synced: true }));
    }
    return { userId, workerId, attendanceIds };
  });
  vi.setSystemTime(new Date(`${date}T14:00:00Z`));
  const admin = t.withIdentity({ subject: ids.userId });
  const find = async (attendanceId: string) => (await admin.query(api.shiftExceptions.summary, { date }))
    .exceptions.find(row => row.key === `${date}:scan_sequence:${ids.workerId}:${attendanceId}`);
  const review = async (attendanceId: string, note: string) => {
    const source = (await find(attendanceId))!;
    await admin.mutation(api.shiftExceptions.review, {
      exceptionKey: source.key, date, type: 'scan_sequence', sourceFingerprint: source.source_fingerprint, status: 'reviewed', note,
    });
    expect(await find(attendanceId)).toMatchObject({ status: 'reviewed', review_note: note });
  };
  const punch = (eventType: string, timestamp: string) => t.run(ctx => ctx.db.insert('attendance', { workerId: ids.workerId, eventType, timestamp, synced: true }));
  return { t, admin, ids, find, review, punch };
}

it('keeps a reviewed stray clock-out reviewed through the rest of the shift and the next day', async () => {
  const { admin, ids, find, review, punch } = await setup([['clock_out', '06:30'], ['clock_in', '06:55']]);
  const strayOut = ids.attendanceIds[0];
  expect(await find(strayOut)).toMatchObject({ severity: 'critical', status: 'open' });
  await review(strayOut, 'Stray exit scan, verified');

  vi.setSystemTime(new Date(`${date}T21:00:00Z`));
  await punch('clock_out', `${date}T15:00:00`);
  expect(await find(strayOut)).toMatchObject({ status: 'reviewed', review_note: 'Stray exit scan, verified', severity: 'critical' });
  const closeout = await admin.query(api.shiftCloseouts.get, { date });
  expect(closeout.blockers.map((blocker: { id: string }) => blocker.id)).not.toContain('critical_exceptions');

  vi.setSystemTime(new Date(`${nextDate}T13:00:00Z`));
  await punch('clock_in', `${nextDate}T07:00:00`);
  expect(await find(strayOut)).toMatchObject({ status: 'reviewed', review_note: 'Stray exit scan, verified' });
});

it('reopens a reviewed scan-sequence exception when earlier evidence changes', async () => {
  const { find, ids, review, punch } = await setup([['clock_out', '06:30'], ['clock_in', '06:55']]);
  const strayOut = ids.attendanceIds[0];
  await review(strayOut, 'Stray exit scan, verified');
  // An earlier clock-out makes the 06:30 scan a repeated exit instead.
  await punch('clock_out', `${date}T06:00:00`);
  expect(await find(strayOut)).toMatchObject({ status: 'open', review_note: null, severity: 'warning' });
});

it('keeps a reviewed repeated clock-in reviewed after an unrelated next-day punch', async () => {
  const { find, ids, review, punch } = await setup([['clock_in', '07:00'], ['clock_in', '07:05'], ['clock_out', '15:00']]);
  const repeatedIn = ids.attendanceIds[1];
  expect(await find(repeatedIn)).toMatchObject({ severity: 'warning', status: 'open' });
  await review(repeatedIn, 'Double scan at the gate');

  vi.setSystemTime(new Date(`${nextDate}T13:00:00Z`));
  await punch('clock_in', `${nextDate}T07:00:00`);
  await punch('clock_out', `${nextDate}T15:00:00`);
  expect(await find(repeatedIn)).toMatchObject({ status: 'reviewed', review_note: 'Double scan at the gate' });
});

it('reopens a reviewed repeated clock-in when its first later clock-out changes', async () => {
  const { find, ids, review, punch } = await setup([['clock_in', '07:00'], ['clock_in', '07:05']]);
  const repeatedIn = ids.attendanceIds[1];
  await review(repeatedIn, 'Double scan at the gate');
  // A plausible clock-out changes how the repeated entry may be corrected.
  await punch('clock_out', `${date}T15:00:00`);
  expect(await find(repeatedIn)).toMatchObject({ status: 'open', review_note: null });
});

it('keeps a reviewed repeated clock-in reviewed when its next clock-out is too late to pair', async () => {
  const { find, ids, review, punch } = await setup([['clock_in', '07:00'], ['clock_in', '07:05']]);
  const repeatedIn = ids.attendanceIds[1];
  await review(repeatedIn, 'Double scan at the gate');
  // About 32 hours later: beyond the 16-hour shift limit, so it cannot pair.
  vi.setSystemTime(new Date(`${nextDate}T21:00:00Z`));
  await punch('clock_out', `${nextDate}T15:00:00`);
  expect(await find(repeatedIn)).toMatchObject({ status: 'reviewed', review_note: 'Double scan at the gate' });
});

it('reopens a reviewed stray clock-out when a clock-in lands in the same millisecond', async () => {
  const { find, ids, review, punch } = await setup([['clock_out', '06:30'], ['clock_in', '06:55']]);
  const strayOut = ids.attendanceIds[0];
  await review(strayOut, 'Stray exit scan, verified');
  expect(await find(strayOut)).toMatchObject({ suggested_resolution: { action: 'void_event' } });
  // Sorted after the exit, but pairing treats the same millisecond as simultaneous.
  await punch('clock_in', `${date}T06:30:00.000200`);
  const current = await find(strayOut);
  expect(current).toMatchObject({ status: 'open', review_note: null, suggested_resolution: { action: 'review_only' } });
});

it('keeps a review saved under the full pairing window through a later exit', async () => {
  const { t, admin, ids, find, punch } = await setup([['clock_out', '06:30'], ['clock_in', '06:55']]);
  const strayOut = ids.attendanceIds[0];
  const source = (await find(strayOut))!;
  // Before this binding, a scan-sequence review stored the full-window source fingerprint.
  await t.run(ctx => ctx.db.insert('exceptionReviews', {
    exceptionKey: source.key, sourceFingerprint: source.source_fingerprint, date, type: 'scan_sequence',
    status: 'reviewed', note: 'Saved before binding', reviewedAt: `${date}T14:00:00.000Z`, updatedAt: `${date}T14:00:00.000Z`,
  }));
  expect(await find(strayOut)).toMatchObject({ status: 'reviewed', review_note: 'Saved before binding' });

  vi.setSystemTime(new Date(`${date}T21:00:00Z`));
  await punch('clock_out', `${date}T15:00:00`);
  expect(await find(strayOut)).toMatchObject({ status: 'reviewed', review_note: 'Saved before binding' });
  const closeout = await admin.query(api.shiftCloseouts.get, { date });
  expect(closeout.blockers.map((blocker: { id: string }) => blocker.id)).not.toContain('critical_exceptions');

  // An omitted note keeps the legacy-bound note.
  const current = (await find(strayOut))!;
  await admin.mutation(api.shiftExceptions.review, {
    exceptionKey: current.key, date, type: 'scan_sequence', sourceFingerprint: current.source_fingerprint, status: 'reviewed',
  });
  expect(await find(strayOut)).toMatchObject({ status: 'reviewed', review_note: 'Saved before binding' });
});

it('reopens a full-window legacy review when earlier evidence changes', async () => {
  const { t, find, ids, punch } = await setup([['clock_out', '06:30'], ['clock_in', '06:55']]);
  const strayOut = ids.attendanceIds[0];
  const source = (await find(strayOut))!;
  await t.run(ctx => ctx.db.insert('exceptionReviews', {
    exceptionKey: source.key, sourceFingerprint: source.source_fingerprint, date, type: 'scan_sequence',
    status: 'reviewed', note: 'Saved before binding', reviewedAt: `${date}T14:00:00.000Z`, updatedAt: `${date}T14:00:00.000Z`,
  }));
  await punch('clock_out', `${date}T06:00:00`);
  expect(await find(strayOut)).toMatchObject({ status: 'open', review_note: null });
});

it('keeps a repeated clock-in review whose same-millisecond exit already decides pairing', async () => {
  const { find, ids, review, punch } = await setup([['clock_in', '07:00'], ['clock_in', '07:05']]);
  await punch('clock_out', `${date}T07:05:00.000200`);
  const repeatedIn = ids.attendanceIds[1];
  expect(await find(repeatedIn)).toMatchObject({ suggested_resolution: { action: 'review_only' } });
  await review(repeatedIn, 'Double scan at the gate');
  await punch('clock_out', `${date}T15:00:00`);
  expect(await find(repeatedIn)).toMatchObject({ status: 'reviewed', review_note: 'Double scan at the gate' });
});
