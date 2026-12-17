// Tracked recompute chains (R-CLOSE-04, R-SYS-01): the forward recompute after a schedule edit and each worker's
// later-dates chain. Closeout completion waits while a chain's current step is pending or running; a chain whose step
// failed or was canceled no longer blocks it and is shown to admins, who can restart it. Owner: builder A.
import { v } from "convex/values";
import type { RecomputeStatusView } from "../domain/api";
import { C } from "../domain/constants";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { A, ALL, audit, memberActor, requireMember } from "./lib";

export type JobStep = Doc<"recomputeJobs">["step"];
export type JobState = "running" | "stopped";

async function scheduleStep(ctx: MutationCtx, jobId: Id<"recomputeJobs">, step: JobStep) {
  return step.kind === "batch"
    ? await ctx.scheduler.runAfter(0, internal.engine.recomputeBatch, { dates: step.dates, cursor: step.cursor, forward: step.forward, jobId })
    : await ctx.scheduler.runAfter(0, internal.engine.recomputeWorkerLater, { workerId: step.workerId, after: step.after, jobId });
}

/** Start a tracked chain in the caller's transaction (closeout waits for it from this commit on). */
export async function startJob(ctx: MutationCtx, step: JobStep): Promise<Id<"recomputeJobs">> {
  const now = Date.now();
  const jobId = await ctx.db.insert("recomputeJobs", { step, scheduledId: null, startedAt: now, updatedAt: now });
  await ctx.db.patch(jobId, { scheduledId: await scheduleStep(ctx, jobId, step) });
  return jobId;
}

/** Schedule a chain's next step. Without a job row (an untracked or legacy chain) the step still runs. */
export async function continueJob(ctx: MutationCtx, jobId: Id<"recomputeJobs"> | undefined, step: JobStep) {
  const job = jobId ? await ctx.db.get(jobId) : null;
  if (!job) {
    if (step.kind === "batch") await ctx.scheduler.runAfter(0, internal.engine.recomputeBatch, { dates: step.dates, cursor: step.cursor, forward: step.forward });
    else await ctx.scheduler.runAfter(0, internal.engine.recomputeWorkerLater, { workerId: step.workerId, after: step.after });
    return;
  }
  await ctx.db.patch(job._id, { step, scheduledId: await scheduleStep(ctx, job._id, step), updatedAt: Date.now() });
}

/** The chain's last step: nothing left to wait for. */
export async function finishJob(ctx: MutationCtx, jobId: Id<"recomputeJobs"> | undefined) {
  if (jobId && await ctx.db.get(jobId)) await ctx.db.delete(jobId);
}

/**
 * "running" while the current step is pending or in progress. Anything else with the row still there means the chain
 * stopped without finishing: the step failed, was canceled, or (success, or a step record the scheduler already
 * discarded) ended without continuing the chain.
 */
export async function jobState(ctx: QueryCtx, job: Doc<"recomputeJobs">): Promise<JobState> {
  if (job.scheduledId === null) return "running"; // only inside the inserting transaction
  const kind = (await ctx.db.system.get(job.scheduledId))?.state.kind;
  return kind === "pending" || kind === "inProgress" ? "running" : "stopped";
}

/** True while any tracked chain is still running (R-CLOSE-04). Stops at the first one. */
export async function recomputeRunning(ctx: QueryCtx): Promise<boolean> {
  for await (const job of ctx.db.query("recomputeJobs")) if (await jobState(ctx, job) === "running") return true;
  return false;
}

/** Running and stopped chains (R-SYS-01). The table only holds unfinished chains. */
export async function recomputeStatus(ctx: QueryCtx): Promise<RecomputeStatusView> {
  let running = 0;
  let stopped = 0;
  let stoppedSince: number | null = null;
  for await (const job of ctx.db.query("recomputeJobs")) {
    if (await jobState(ctx, job) === "running") running++;
    else {
      stopped++;
      stoppedSince = Math.min(stoppedSince ?? job.updatedAt, job.updatedAt);
    }
  }
  return { running, stopped, stoppedSince };
}

export const status = query({
  args: {},
  handler: async (ctx): Promise<RecomputeStatusView> => {
    await requireMember(ctx, ALL);
    return recomputeStatus(ctx);
  },
});

/** A Convex array argument holds at most 8192 values; chains beyond this stay stopped (and shown) for the next retry. */
const MAX_RETRY_IDS = 8000;

/**
 * Restart `jobs` (at most engine.retryBatchJobs; each row is replaced by a new chain at the same step) and hand `rest`
 * to `retryRest`: Convex caps how many functions one mutation schedules. Passing ids, not "whatever is stopped then",
 * restarts each chain once even if a restarted one fails again meanwhile.
 */
async function restartChunk(ctx: MutationCtx, jobs: Doc<"recomputeJobs">[], rest: Id<"recomputeJobs">[]) {
  for (const job of jobs) {
    await ctx.db.delete(job._id);
    await startJob(ctx, job.step);
  }
  if (rest.length) await ctx.scheduler.runAfter(0, internal.jobs.retryRest, { jobIds: rest });
}

/** Admin "Recompute again" (R-SYS-01): restart every stopped chain from the step that did not finish. */
export const retry = mutation({
  args: {},
  handler: async (ctx): Promise<{ restarted: number }> => {
    const actor = await requireMember(ctx, A);
    const stopped: Doc<"recomputeJobs">[] = [];
    for await (const job of ctx.db.query("recomputeJobs")) {
      if (await jobState(ctx, job) === "stopped") stopped.push(job);
      if (stopped.length === C.engine.retryBatchJobs + MAX_RETRY_IDS) break;
    }
    if (!stopped.length) return { restarted: 0 }; // nothing stopped: no restart, no audit row
    const first = stopped.slice(0, C.engine.retryBatchJobs);
    await restartChunk(ctx, first, stopped.slice(first.length).map((j) => j._id));
    await audit(ctx, {
      actor: memberActor(actor), action: "recompute.retry", targetTable: "recomputeJobs", targetId: "stopped",
      details: { restarted: stopped.length, steps: first.map((j) => j.step) },
    });
    return { restarted: stopped.length };
  },
});

/** The rest of a retry, engine.retryBatchJobs chains per transaction. A chain that is no longer stopped is skipped. */
export const retryRest = internalMutation({
  args: { jobIds: v.array(v.id("recomputeJobs")) },
  returns: v.null(),
  handler: async (ctx, { jobIds }) => {
    const jobs: Doc<"recomputeJobs">[] = [];
    for (const id of jobIds.slice(0, C.engine.retryBatchJobs)) {
      const job = await ctx.db.get(id);
      if (job && await jobState(ctx, job) === "stopped") jobs.push(job);
    }
    await restartChunk(ctx, jobs, jobIds.slice(C.engine.retryBatchJobs));
    return null;
  },
});
