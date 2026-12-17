// Workers, enrollment templates and biometric purge (CONTRACT 5.4, R-BIO-*, R-ENROLL-*). Owner: builder A.
import { normalizeDepartment, type WorkerFields } from "../domain/workerFields";
import { v } from "convex/values";
import type { SaveTemplateResult, ShiftView, WorkerDetail, WorkerRow } from "../domain/api";
import { C } from "../domain/constants";
import { resolveSchedule } from "../domain/engine";
import { daySpan, factoryDateOf } from "../domain/time";
import type { ShiftInterval } from "../domain/types";
import { consistencyGate, meanTemplate } from "../face/web/math";
import type { Doc, Id } from "./_generated/dataModel";
import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { activeSchedules, recomputeWorker, startWorkerLater } from "./engine";
import { A, ALL, AS, audit, bumpRoster, fail, getSettings, memberActor, normalizeEmployeeId, requireDate, requireMember, requireText } from "./lib";

export function workerRow(w: Doc<"workers">): WorkerRow {
  return {
    workerId: w._id, name: w.name, employeeId: w.employeeId, department: w.department, active: w.active,
    enrolled: w.template !== null, needsReenroll: w.template !== null && w.template.modelVersion !== C.face.modelVersion,
    templateUpdatedAt: w.template?.updatedAt ?? null, biometricsPurgedAt: w.biometricsPurgedAt,
  };
}

export function shiftView(s: Doc<"shifts">): ShiftView {
  return {
    workerId: s.workerId, factoryDate: s.factoryDate, intervals: s.intervals as ShiftInterval[], openInAt: s.openInAt, hoursMs: s.hoursMs,
    withheld: s.withheld, overnightFrom: s.overnightFrom, arrival: s.arrival, minutesLate: s.minutesLate,
  };
}

async function getWorker(ctx: QueryCtx, id: Id<"workers">) {
  const w = await ctx.db.get(id);
  if (!w) fail("NOT_FOUND", "Worker not found.");
  return w;
}

export async function assertEmployeeIdFree(ctx: QueryCtx, employeeId: string | null, self?: Id<"workers">) {
  if (!employeeId) return;
  const other = await ctx.db.query("workers").withIndex("by_employee_id", (q) => q.eq("employeeId", employeeId)).first();
  if (other && other._id !== self) fail("EMPLOYEE_ID_TAKEN", "Another worker already has this employee ID.");
}

/** Worker department/active changes recompute today and later dates that already have rows. */
export async function recomputeWorkerForward(ctx: MutationCtx, workerId: Id<"workers">) {
  const now = Date.now();
  const today = factoryDateOf(now, (await getSettings(ctx)).timezone);
  const later = await ctx.db.query("shifts").withIndex("by_worker_date", (q) => q.eq("workerId", workerId).gt("factoryDate", today)).first();
  await recomputeWorker(ctx, workerId, [today], now);
  if (later) await startWorkerLater(ctx, workerId, today);
}

export async function insertWorker(ctx: MutationCtx, a: { name: string } & WorkerFields, joinedAt = Date.now()) {
  const employeeId = normalizeEmployeeId(a.employeeId);
  await assertEmployeeIdFree(ctx, employeeId);
  const workerId = await ctx.db.insert("workers", {
    name: requireText(a.name, "Name"), employeeId, department: normalizeDepartment(a.department), active: true, joinedAt, deactivatedAt: null,
    rosterSequence: await bumpRoster(ctx), template: null, biometricsPurgedAt: null, enrollRequestKey: null, legacyId: null,
  });
  // S4: store today's row now, so a closeout before the next cron tick sees the new worker.
  await recomputeWorkerForward(ctx, workerId);
  return workerId;
}

/** R-ENROLL-02/03 + CONTRACT 5.4 checks; returns the mean template. Shared by the dashboard and kiosk enrollment. */
export function buildTemplate(a: { modelVersion: string; embeddings: number[][]; consentAgeMs: number }) {
  if (a.modelVersion !== C.face.modelVersion) fail("MODEL_VERSION_MISMATCH", "This face scan was made with a different model. Update the app and try again.");
  if (!(a.consentAgeMs >= 0 && a.consentAgeMs <= C.enrollment.consentMaxAgeMs)) fail("CONSENT_STALE", "Consent is older than 10 minutes. Ask again and retake the photos.");
  const n = a.embeddings.length;
  if (n < C.enrollment.minGoodFrames || n > C.enrollment.maxEmbeddings) fail("INVALID_ARGUMENT", "Send 2 to 5 face scans.");
  for (const e of a.embeddings) {
    if (e.length !== C.face.recognizer.embeddingDim || !e.every(Number.isFinite)) fail("INVALID_ARGUMENT", "A face scan is not valid.");
    const norm = Math.sqrt(e.reduce((s, x) => s + x * x, 0));
    if (Math.abs(norm - 1) > 1e-2) fail("INVALID_ARGUMENT", "A face scan is not valid.");
  }
  const gate = consistencyGate(a.embeddings);
  if (!gate.ok) fail("QUALITY_REJECTED", "The photos do not look like the same person. Retake them.", { keptIndexes: gate.kept, disagreeingPairs: gate.disagreeing });
  return { embedding: Array.from(meanTemplate(gate.kept.map((i) => a.embeddings[i]))), modelVersion: a.modelVersion, kept: gate.kept };
}

export const requireActiveForEnroll = (worker: Doc<"workers">) => {
  if (!worker.active) fail("INVALID_ARGUMENT", "Reactivate this worker before enrolling a face.");
};

/** Store a checked template on the worker (bumps the roster, audits). Dashboard saves and approved kiosk enrollments. */
export async function writeTemplate(ctx: MutationCtx, worker: Doc<"workers">, t: {
  embedding: number[]; modelVersion: string; kept: number[]; consentAt: number; via: "dashboard" | "kiosk";
  consentBy: Id<"members">; kioskId: Id<"kiosks"> | null; actor: Id<"members">;
}) {
  requireActiveForEnroll(worker);
  const now = Date.now();
  const rosterSequence = await bumpRoster(ctx);
  await ctx.db.patch(worker._id, {
    template: { embedding: t.embedding, modelVersion: t.modelVersion, updatedAt: now, via: t.via, consentAt: t.consentAt, consentBy: t.consentBy, kioskId: t.kioskId },
    rosterSequence,
  });
  await audit(ctx, {
    actor: { kind: "member", id: t.actor }, action: "workers.saveTemplate", targetTable: "workers", targetId: worker._id,
    details: { via: t.via, consentBy: t.consentBy, kioskId: t.kioskId, kept: t.kept, modelVersion: t.modelVersion },
  });
  return { workerId: worker._id, templateUpdatedAt: now, keptIndexes: t.kept, rosterSequence };
}

export const list = query({
  args: { includeInactive: v.optional(v.boolean()) },
  handler: async (ctx, { includeInactive }): Promise<WorkerRow[]> => {
    const m = await requireMember(ctx, includeInactive ? A : ALL, { checkExpiry: includeInactive });
    const rows = includeInactive && m.role === "admin"
      ? await ctx.db.query("workers").collect()
      : await ctx.db.query("workers").withIndex("by_active", (q) => q.eq("active", true)).collect();
    return rows.map(w => includeInactive ? { ...workerRow(w), rosterSequence: w.rosterSequence } : workerRow(w))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
});

export const get = query({
  args: { workerId: v.id("workers"), date: v.string() },
  handler: async (ctx, { workerId, date }): Promise<WorkerDetail> => {
    await requireMember(ctx, ALL);
    requireDate(date);
    const w = await getWorker(ctx, workerId);
    const a = resolveSchedule(w.department, await activeSchedules(ctx), date);
    return {
      ...workerRow(w), rosterSequence: w.rosterSequence, joinedAt: w.joinedAt, deactivatedAt: w.deactivatedAt, consentAt: w.template?.consentAt ?? null,
      enrolledVia: w.template?.via ?? null,
      scheduleToday: a.kind === "unique" && a.schedule ? { scheduleId: a.schedule._id, name: a.schedule.name, start: a.schedule.start, end: a.schedule.end } : null,
      assignmentToday: a.kind,
    };
  },
});

export const shifts = query({
  args: { workerId: v.id("workers"), from: v.string(), to: v.string() },
  handler: async (ctx, { workerId, from, to }): Promise<ShiftView[]> => {
    await requireMember(ctx, ALL);
    requireDate(from, "from");
    requireDate(to, "to");
    if (to < from || daySpan(from, to) > 31) fail("INVALID_ARGUMENT", "Choose a range of up to 31 days.");
    const rows = await ctx.db.query("shifts")
      .withIndex("by_worker_date", (q) => q.eq("workerId", workerId).gte("factoryDate", from).lte("factoryDate", to)).collect();
    return rows.map(shiftView);
  },
});

export const create = mutation({
  args: { name: v.string(), employeeId: v.optional(v.union(v.string(), v.null())), department: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, a): Promise<{ workerId: Id<"workers"> }> => {
    const actor = await requireMember(ctx, AS);
    const workerId = await insertWorker(ctx, a);
    await audit(ctx, { actor: memberActor(actor), action: "workers.create", targetTable: "workers", targetId: workerId, details: a });
    return { workerId };
  },
});

export const update = mutation({
  args: { workerId: v.id("workers"), expectedSequence: v.number(), name: v.optional(v.string()), employeeId: v.optional(v.union(v.string(), v.null())), department: v.optional(v.union(v.string(), v.null())) },
  handler: async (ctx, a): Promise<null> => {
    const actor = await requireMember(ctx, AS);
    const w = await getWorker(ctx, a.workerId);
    const employeeId = a.employeeId === undefined ? w.employeeId : normalizeEmployeeId(a.employeeId);
    const next = {
      name: a.name === undefined ? w.name : requireText(a.name, "Name"),
      employeeId, department: a.department === undefined ? w.department : normalizeDepartment(a.department),
    };
    // An unchanged save writes nothing: no roster bump, no audit, no feed item (v1 convex/workers.ts:397-403).
    if (next.name === w.name && next.employeeId === w.employeeId && next.department === w.department) return null;
    // R-AUTH-01 (v1 convex/workers.ts:336-342): only an admin changes identity or department; an unchanged value is fine.
    if (actor.role !== "admin" && (next.name !== w.name || next.employeeId !== w.employeeId || next.department !== w.department)) {
      fail("FORBIDDEN", "Only an admin can change a worker's name, employee ID or department.");
    }
    if (a.expectedSequence !== w.rosterSequence) {
      fail("INVALID_ARGUMENT", "This worker changed. Reload the current details and review your edits.");
    }
    if (employeeId !== w.employeeId) await assertEmployeeIdFree(ctx, employeeId, w._id);
    await ctx.db.patch(w._id, { ...next, rosterSequence: await bumpRoster(ctx) });
    if (next.department !== w.department) await recomputeWorkerForward(ctx, w._id);
    await audit(ctx, {
      actor: memberActor(actor), action: "workers.update", targetTable: "workers", targetId: w._id,
      details: { before: { name: w.name, employeeId: w.employeeId, department: w.department }, after: next },
    });
    return null;
  },
});

async function changeActive(ctx: MutationCtx, actor: Doc<"members">, w: Doc<"workers">, active: boolean) {
  if (w.active === active) return;
  await ctx.db.patch(w._id, { active, deactivatedAt: active ? null : Date.now(), rosterSequence: await bumpRoster(ctx) });
  await recomputeWorkerForward(ctx, w._id);
  await audit(ctx, { actor: memberActor(actor), action: active ? "workers.activate" : "workers.deactivate", targetTable: "workers", targetId: w._id });
}

export const setActive = mutation({
  args: { workerId: v.id("workers"), active: v.boolean() },
  handler: async (ctx, { workerId, active }): Promise<null> => {
    const actor = await requireMember(ctx, A);
    await changeActive(ctx, actor, await getWorker(ctx, workerId), active);
    return null;
  },
});

// One transaction per reviewed worker keeps forward recomputation bounded.
// A stale retry must never undo a later reactivation, even if the name is unchanged.
export const deactivateReviewed = mutation({
  args: { workerId: v.id("workers"), expectedRosterSequence: v.number() },
  returns: v.union(v.literal("deactivated"), v.literal("inactive"), v.literal("changed"), v.literal("missing")),
  handler: async (ctx, { workerId, expectedRosterSequence }) => {
    const actor = await requireMember(ctx, A);
    const w = await ctx.db.get(workerId);
    if (!w) return "missing" as const;
    if (!w.active) return "inactive" as const;
    if (w.rosterSequence !== expectedRosterSequence) return "changed" as const;
    await changeActive(ctx, actor, w, false);
    return "deactivated" as const;
  },
});

export const saveTemplate = mutation({
  args: { workerId: v.id("workers"), expectedSequence: v.number(), modelVersion: v.string(), embeddings: v.array(v.array(v.float64())), consentAgeMs: v.number() },
  handler: async (ctx, a): Promise<SaveTemplateResult> => {
    const actor = await requireMember(ctx, AS);
    const w = await getWorker(ctx, a.workerId);
    requireActiveForEnroll(w);
    if (!Number.isSafeInteger(a.expectedSequence) || w.rosterSequence !== a.expectedSequence) {
      fail("INVALID_ARGUMENT", "This worker changed. Review the current record and confirm consent again.");
    }
    const t = buildTemplate(a);
    const r = await writeTemplate(ctx, w, { ...t, consentAt: Date.now() - a.consentAgeMs, via: "dashboard", consentBy: actor._id, kioskId: null, actor: actor._id });
    return { workerId: r.workerId, templateUpdatedAt: r.templateUpdatedAt, keptIndexes: r.keptIndexes };
  },
});

export const purgeBiometrics = mutation({
  args: { workerId: v.id("workers"), reason: v.string() },
  handler: async (ctx, a): Promise<{ purgedAt: number }> => {
    const actor = await requireMember(ctx, A);
    const reason = requireText(a.reason, "Reason", C.corrections.reasonMaxLength);
    const w = await getWorker(ctx, a.workerId);
    const now = Date.now();
    await ctx.db.patch(w._id, {
      template: null, active: false, deactivatedAt: w.deactivatedAt ?? now, biometricsPurgedAt: now,
      rosterSequence: await bumpRoster(ctx, true),
    });
    if (w.active) await recomputeWorkerForward(ctx, w._id);
    await audit(ctx, { actor: memberActor(actor), action: "workers.purgeBiometrics", targetTable: "workers", targetId: w._id, reason });
    // R-BIO-04: kiosk re-enrollments waiting for approval hold face scans too; discard them so none can be approved later.
    const pending = (await Promise.all((["pending", "awaiting_review"] as const).map(status =>
      ctx.db.query("pendingEnrollments").withIndex("by_status_expires", q => q.eq("status", status)).collect()))).flat();
    for (const p of pending.filter((p) => p.workerId === w._id)) {
      await ctx.db.patch(p._id, { status: "rejected", template: null, decidedAt: now, decidedBy: actor._id });
      await audit(ctx, {
        actor: memberActor(actor), action: "kioskEnrollments.cancel", targetTable: "pendingEnrollments", targetId: p._id,
        details: { kioskId: p.kioskId, supervisorId: p.supervisorId, workerId: p.workerId, purge: true },
      });
    }
    return { purgedAt: now };
  },
});
