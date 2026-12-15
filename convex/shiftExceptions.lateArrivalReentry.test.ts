/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { afterEach, expect, it, vi } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
import { buildExceptionSourceFingerprint } from './exceptionSourceFingerprint';
import { listEffectiveAttendanceByFactoryDates } from './attendance';
const modules = import.meta.glob('./**/*.ts');
const date = '2026-09-03';
afterEach(() => vi.useRealTimers());

async function setup() {
  vi.useFakeTimers({ toFake: ['Date'] });
  // Seed the roster before the shift starts, then evaluate at 10:00 factory time.
  vi.setSystemTime(new Date('2026-09-02T12:00:00Z'));
  const t = convexTest(schema, modules);
  const ids = await t.run(async ctx => {
    const userId = await ctx.db.insert('users', { email: 'late-reentry@example.test' });
    await ctx.db.insert('portalMembers', { userId, role: 'admin', active: true, createdAt: date });
    const workerId = await ctx.db.insert('workers', { name: 'Late worker', department: 'Assembly', active: true, enrolledAt: date });
    await ctx.db.insert('schedules', { name: 'Day', department: 'Assembly', days: '[0,1,2,3,4,5,6]', startTime: '07:00', endTime: '15:00', active: true, createdAt: date });
    const firstInId = await ctx.db.insert('attendance', { workerId, eventType: 'clock_in', timestamp: `${date}T07:45:00`, synced: true });
    return { userId, workerId, firstInId };
  });
  vi.setSystemTime(new Date(`${date}T15:00:00Z`));
  const admin = t.withIdentity({ subject: ids.userId });
  const late = async () => (await admin.query(api.shiftExceptions.summary, { date })).exceptions.find(row => row.type === 'late_arrival')!;
  const source = await late();
  expect(source).toMatchObject({ severity: 'critical', status: 'open', first_seen: `${date}T07:45:00` });
  await admin.mutation(api.shiftExceptions.review, {
    exceptionKey: source.key, date, type: 'late_arrival', sourceFingerprint: source.source_fingerprint,
    status: 'reviewed', note: 'Doctor appointment, approved',
  });
  const punch = (eventType: string, timestamp: string) => t.run(ctx => ctx.db.insert('attendance', { workerId: ids.workerId, eventType, timestamp, synced: true }));
  return { t, admin, ids, late, punch };
}

it('keeps a reviewed late arrival reviewed when the worker clocks back in after lunch', async () => {
  const { admin, late, punch } = await setup();
  vi.setSystemTime(new Date(`${date}T18:00:00Z`));
  await punch('clock_out', `${date}T12:00:00`);
  await punch('clock_in', `${date}T12:30:00`);

  // Lateness still comes from the unchanged 07:45 first clock-in.
  expect(await late()).toMatchObject({
    status: 'reviewed', review_note: 'Doctor appointment, approved', severity: 'critical', first_seen: `${date}T07:45:00`,
  });
  const closeout = await admin.query(api.shiftCloseouts.get, { date });
  expect(closeout.blockers.map((blocker: { id: string }) => blocker.id)).not.toContain('critical_exceptions');
});

it('reopens the reviewed late arrival when the first clock-in itself changes', async () => {
  const { t, late, ids, punch } = await setup();
  await punch('clock_in', `${date}T12:30:00`);
  expect(await late()).toMatchObject({ status: 'reviewed' });

  // Removing the first clock-in makes the 12:30 return the evidence of lateness.
  await t.run(ctx => ctx.db.delete(ids.firstInId));
  expect(await late()).toMatchObject({ status: 'open', review_note: null, first_seen: `${date}T12:30:00` });
});

it('still honors a late-arrival review saved before first-clock-in binding', async () => {
  const { t, admin, ids, late, punch } = await setup();
  await punch('clock_in', `${date}T12:30:00`);
  const source = await late();
  // Before this binding, the review fingerprint held every clock-in on the date.
  const legacyFingerprint = await t.run(async ctx => {
    const effective = (await listEffectiveAttendanceByFactoryDates(ctx, date, date)).get(date)!;
    const clockIns = effective.filter((row: { eventType: string }) => row.eventType === 'clock_in');
    const schedule = (await ctx.db.query('schedules').collect())[0];
    return buildExceptionSourceFingerprint({ date, type: 'late_arrival', workerId: String(ids.workerId), attendanceEvents: clockIns, schedule });
  });
  await t.run(async ctx => {
    const review = (await ctx.db.query('exceptionReviews').collect()).find(row => row.exceptionKey === source.key)!;
    await ctx.db.patch(review._id, { sourceFingerprint: legacyFingerprint, note: 'Saved before binding' });
  });
  expect(await late()).toMatchObject({ status: 'reviewed', review_note: 'Saved before binding' });

  // An omitted note keeps the legacy-bound note instead of clearing it.
  const current = await late();
  await admin.mutation(api.shiftExceptions.review, {
    exceptionKey: current.key, date, type: 'late_arrival', sourceFingerprint: current.source_fingerprint, status: 'reviewed',
  });
  expect(await late()).toMatchObject({ status: 'reviewed', review_note: 'Saved before binding' });
});

it('keeps a legacy late-arrival review reviewed when a further clock-in follows', async () => {
  const { t, admin, ids, late, punch } = await setup();
  await punch('clock_in', `${date}T11:30:00`);
  const source = await late();
  const legacyFingerprint = await t.run(async ctx => {
    const effective = (await listEffectiveAttendanceByFactoryDates(ctx, date, date)).get(date)!;
    const clockIns = effective.filter((row: { eventType: string }) => row.eventType === 'clock_in');
    const schedule = (await ctx.db.query('schedules').collect())[0];
    return buildExceptionSourceFingerprint({ date, type: 'late_arrival', workerId: String(ids.workerId), attendanceEvents: clockIns, schedule });
  });
  await t.run(async ctx => {
    const review = (await ctx.db.query('exceptionReviews').collect()).find(row => row.exceptionKey === source.key)!;
    await ctx.db.patch(review._id, { sourceFingerprint: legacyFingerprint, note: 'Saved before binding' });
  });

  // No re-review in between: a later clock-in only extends the legacy evidence.
  vi.setSystemTime(new Date(`${date}T19:00:00Z`));
  await punch('clock_in', `${date}T13:30:00`);
  expect(await late()).toMatchObject({ status: 'reviewed', review_note: 'Saved before binding' });
  const closeout = await admin.query(api.shiftCloseouts.get, { date });
  expect(closeout.blockers.map((blocker: { id: string }) => blocker.id)).not.toContain('critical_exceptions');

  // An earlier clock-in changes the first clock-in, so the legacy review no longer applies.
  await punch('clock_in', `${date}T07:30:00`);
  expect(await late()).toMatchObject({ status: 'open', review_note: null, first_seen: `${date}T07:30:00` });
});
