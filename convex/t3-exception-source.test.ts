/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import type { FunctionReturnType } from 'convex/server';
import { describe, expect, it } from 'vitest';
import { api } from './_generated/api';
import schema from './schema';
const modules = import.meta.glob('./**/*.ts');
const date = '2026-09-03';
async function setup() {
  const t = convexTest(schema, modules);
  const ids = await t.run(async ctx => {
    const userId = await ctx.db.insert('users', { email: 'synthetic-operator@example.test' });
    await ctx.db.insert('portalMembers', { userId, role: 'enrollment', active: true, createdAt: date });
    const workerId = await ctx.db.insert('workers', { name: 'Synthetic worker', active: true, enrolledAt: date, department: 'Assembly' });
    const attendanceId = await ctx.db.insert('attendance', { workerId, eventType: 'clock_out', timestamp: `${date}T18:00:00`, synced: true });
    return { userId, workerId, attendanceId };
  });
  const actor = t.withIdentity({ subject: ids.userId });
  const input = { exceptionKey: `${date}:scan_sequence:${ids.workerId}:${ids.attendanceId}`, date, type: 'scan_sequence', status: 'reviewed' as const, note: 'Evidence reviewed' };
  const source = (await actor.query(api.shiftExceptions.summary, { date })).exceptions.find(row => row.key === input.exceptionKey)!;
  return { t, actor, input: { ...input, sourceFingerprint: source.source_fingerprint }, ...ids };
}
describe('reviews bind to current exception sources', () => {
  it('does not restore a stale review note when new evidence is reviewed without a note', async () => {
    const { t, actor, input, workerId } = await setup();
    await actor.mutation(api.shiftExceptions.review, input);
    // Earlier evidence: the reviewed 18:00 exit becomes a repeated clock-out.
    await t.run(ctx => ctx.db.insert('attendance', { workerId, eventType: 'clock_out', timestamp: `${date}T17:00:00`, synced: true }));
    const current = async () => (await actor.query(api.shiftExceptions.summary, { date })).exceptions.find(row => row.key === input.exceptionKey)!;
    const source = await current();
    expect(source).toMatchObject({ status: 'open', review_note: null });
    expect(source.source_fingerprint).not.toBe(input.sourceFingerprint);
    const { note: _oldNote, ...withoutNote } = input;
    await actor.mutation(api.shiftExceptions.review, { ...withoutNote, sourceFingerprint: source.source_fingerprint });
    expect(await current()).toMatchObject({ status: 'reviewed', review_note: null });
  });
  it('accepts repeated current-source dispositions and preserves every audit through reopen', async () => {
    const { t, actor, input, attendanceId, userId } = await setup();
    const statuses = ['reviewed', 'reviewed', 'ignored', 'resolved', 'open', 'reviewed'] as const;
    const results: FunctionReturnType<typeof api.shiftExceptions.review>[] = [];
    for (const status of statuses) results.push(await actor.mutation(api.shiftExceptions.review, { ...input, status }));
    expect(new Set(results.map(result => result.id)).size).toBe(1);
    const reviews = await t.run(ctx => ctx.db.query('exceptionReviews').collect());
    expect(reviews).toHaveLength(1);
    expect(reviews[0]).toMatchObject({ date, type: 'scan_sequence', status: 'reviewed', note: input.note });
    const audits = await t.run(ctx => ctx.db.query('auditLog').collect());
    expect(audits).toHaveLength(statuses.length);
    expect(audits.every(row => row.actorUserId === userId && row.targetId === results[0].id)).toBe(true);
    await t.run(ctx => ctx.db.delete(attendanceId));
    await expect(actor.mutation(api.shiftExceptions.review, input)).rejects.toThrow('no longer matches');
    expect(await t.run(ctx => ctx.db.query('exceptionReviews').collect())).toEqual(reviews);
    expect(await t.run(ctx => ctx.db.query('auditLog').collect())).toEqual(audits);
  });
  it.each(['unknown', 'date', 'type'] as const)('rejects %s attribution without storing a disposition or audit', async variant => {
    const { t, actor, input } = await setup();
    const invalid = variant === 'unknown' ? { ...input, exceptionKey: `${date}:scan_sequence:missing` }
      : variant === 'date' ? { ...input, date: '2026-09-04' } : { ...input, type: 'missing_arrival' };
    await expect(actor.mutation(api.shiftExceptions.review, invalid)).rejects.toThrow('no longer matches');
    expect(await t.run(ctx => ctx.db.query('exceptionReviews').collect())).toEqual([]);
    expect(await t.run(ctx => ctx.db.query('auditLog').collect())).toEqual([]);
  });
  it('rejects a draft disposition after the actual clock-in resolves its source', async () => {
    const { t, actor, input, workerId } = await setup();
    await t.run(ctx => ctx.db.insert('attendance', { workerId, eventType: 'clock_in', timestamp: `${date}T06:00:00`, synced: true }));
    await expect(actor.mutation(api.shiftExceptions.review, input)).rejects.toThrow('no longer matches');
    expect(await t.run(ctx => ctx.db.query('exceptionReviews').collect())).toEqual([]);
  });
  it('keeps a valid review and reopen audited, but refuses reopening vanished historical evidence', async () => {
    const { t, actor, input, attendanceId, userId } = await setup();
    const first = await actor.mutation(api.shiftExceptions.review, input);
    await actor.mutation(api.shiftExceptions.review, { ...input, status: 'open' });
    const audits = await t.run(ctx => ctx.db.query('auditLog').collect());
    expect(audits).toHaveLength(2);
    expect(audits.every(row => row.actorUserId === userId && row.targetId === first.id)).toBe(true);
    await t.run(ctx => ctx.db.delete(attendanceId));
    await expect(actor.mutation(api.shiftExceptions.review, { ...input, status: 'open' })).rejects.toThrow('no longer matches');
    expect(await t.run(ctx => ctx.db.query('auditLog').collect())).toEqual(audits);
    expect(await t.run(ctx => ctx.db.get(first.id))).toMatchObject({ status: 'open', note: input.note });
  });
  it('rejects impossible dates at the database boundary', async () => {
    const { actor, input } = await setup();
    await expect(actor.mutation(api.shiftExceptions.review, { ...input, date: '2026-02-30' })).rejects.toThrow('valid YYYY-MM-DD');
  });
  it('keeps a large repeated-scan queue and its stored review evidence bounded', async () => {
    const { t, actor, workerId } = await setup();
    await t.run(async ctx => {
      for (let index = 0; index < 500; index++) {
        await ctx.db.insert('attendance', { workerId, eventType: 'clock_out', timestamp: `${date}T18:00:00`, synced: true });
      }
    });
    const payload = await actor.query(api.shiftExceptions.summary, { date });
    const sequences = payload.exceptions.filter(row => row.type === 'scan_sequence');
    expect(sequences).toHaveLength(501);
    expect(JSON.stringify(payload).length).toBeLessThan(2_000_000);
    expect(new Set(sequences.map(row => row.source_fingerprint)).size).toBe(1);
    const source = sequences[0];
    const result = await actor.mutation(api.shiftExceptions.review, {
      exceptionKey: source.key, sourceFingerprint: source.source_fingerprint, date, type: source.type, status: 'reviewed',
    });
    // Stores the scan's bounded review fingerprint, not the queue's evidence.
    expect(await t.run(ctx => ctx.db.get(result.id))).toMatchObject({ sourceFingerprint: result.sourceFingerprint });
    expect(result.sourceFingerprint).toHaveLength(74);
    expect(source.source_fingerprint).toHaveLength(74);
  });
});
