// One-off operator maintenance. Internal only: run with an admin deploy key via `npx convex run`, never from clients.
import { v } from "convex/values";
import { addDays } from "../domain/time";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";
import { recomputeWorker } from "./engine";
import { audit, fail, requireText } from "./lib";

export const REMOVE_PRELAUNCH_CONFIRM = "remove-prelaunch-test-records";
/** Hard caps so the one transaction stays bounded; a site past them is not a pre-launch test site. */
export const PRELAUNCH_MAX_PUNCHES = 500;
export const PRELAUNCH_MAX_ROWS = 2000;

const refuse = (message: string): never => fail("FORBIDDEN", `Pre-launch cleanup refused: ${message}`);

/** A person changed this exception (R-EXC-04): reviewed/ignored now, or before the engine cleared it, or a review note. */
const humanReviewed = (e: Doc<"exceptions">) =>
  e.status === "reviewed" || e.status === "ignored" || e.review !== null ||
  e.statusBeforeClear === "reviewed" || e.statusBeforeClear === "ignored";

/**
 * Remove every pre-launch test punch, recognition attempt and exception in one transaction, then let the engine
 * recompute each affected (worker, factory date) from the now-empty evidence, so R-TZ-02 allows a time zone change.
 * Keeps workers, members, kiosks, schedules, settings, enrollments, the audit log and everything else.
 * Refuses, changing nothing, once there is any correction, closeout, human exception review, or more punches than
 * the operator counted (`maxPunches`).
 */
export const removePrelaunchTestRecords = internalMutation({
  args: { confirm: v.string(), maxPunches: v.number(), reason: v.string() },
  handler: async (ctx, a) => {
    if (a.confirm !== REMOVE_PRELAUNCH_CONFIRM) fail("INVALID_ARGUMENT", `Pass confirm: "${REMOVE_PRELAUNCH_CONFIRM}".`);
    if (!Number.isInteger(a.maxPunches) || a.maxPunches < 0 || a.maxPunches > PRELAUNCH_MAX_PUNCHES) {
      fail("INVALID_ARGUMENT", `maxPunches must be a whole number from 0 to ${PRELAUNCH_MAX_PUNCHES}.`);
    }
    const reason = requireText(a.reason, "Reason", 500);

    // ---- refusals: any of these is real (or human-reviewed) evidence, not a pre-launch test.
    if (await ctx.db.query("corrections").first()) refuse("a correction exists.");
    if (await ctx.db.query("closeouts").first()) refuse("a closeout exists.");
    if (await ctx.db.query("closeoutHistory").first()) refuse("closeout history exists.");
    const punches = await ctx.db.query("punches").take(a.maxPunches + 1);
    if (punches.length > a.maxPunches) refuse(`more than ${a.maxPunches} punches exist.`);
    const attempts = await ctx.db.query("recognitionAttempts").take(PRELAUNCH_MAX_ROWS + 1);
    if (attempts.length > PRELAUNCH_MAX_ROWS) refuse(`more than ${PRELAUNCH_MAX_ROWS} recognition attempts exist.`);
    const exceptions = await ctx.db.query("exceptions").take(PRELAUNCH_MAX_ROWS + 1);
    if (exceptions.length > PRELAUNCH_MAX_ROWS) refuse(`more than ${PRELAUNCH_MAX_ROWS} exceptions exist.`);
    const reviewed = exceptions.find(humanReviewed);
    if (reviewed) refuse(`exception ${reviewed._id} was reviewed by a person.`);
    // pendingEnrollments carry no punch or attempt reference (schema), so no enrollment can depend on a removed row.
    // They are kept as they are.

    // ---- every (worker, date) whose engine result can change: a punch moves D-1..D+1 (CONTRACT 4), an exception its day.
    const affected = new Map<Id<"workers">, Set<string>>();
    const touch = (w: Id<"workers">, d: string) => (affected.get(w) ?? affected.set(w, new Set()).get(w)!).add(d);
    for (const p of punches) for (const d of [addDays(p.factoryDate, -1), p.factoryDate, addDays(p.factoryDate, 1)]) touch(p.workerId, d);
    for (const e of exceptions) if (e.workerId) touch(e.workerId, e.factoryDate);
    const pairs = [...affected].flatMap(([w, dates]) => [...dates].map((d) => ({ w, d })));
    const shiftAt = (w: Id<"workers">, d: string) =>
      ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", w).eq("factoryDate", d)).unique();
    let shiftsBefore = 0;
    for (const { w, d } of pairs) if (await shiftAt(w, d)) shiftsBefore++;

    // ---- delete, then recompute through the engine (never hand-written shift rows).
    for (const r of attempts) await ctx.db.delete(r._id);
    for (const r of punches) await ctx.db.delete(r._id);
    for (const r of exceptions) await ctx.db.delete(r._id);
    const now = Date.now();
    for (const [workerId, dates] of affected) await recomputeWorker(ctx, workerId, [...dates], now);

    let shiftsAfter = 0;
    for (const { w, d } of pairs) if (await shiftAt(w, d)) shiftsAfter++;
    // Exceptions the engine raises from the empty evidence (e.g. a scheduled worker's missing arrival); not evidence for R-TZ-02.
    const regenerated = (await ctx.db.query("exceptions").take(PRELAUNCH_MAX_ROWS)).length;
    const counts = {
      punches: punches.length, recognitionAttempts: attempts.length, exceptions: exceptions.length,
      recomputed: { workers: affected.size, workerDates: pairs.length }, shiftsBefore, shiftsAfter, exceptionsRegenerated: regenerated,
    };
    await audit(ctx, {
      actor: { kind: "system" }, action: "maintenance.removePrelaunchTestRecords", targetTable: "punches", targetId: "all",
      reason, details: { counts, reason },
    });
    return counts;
  },
});
