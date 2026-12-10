// Every Convex function the dashboard calls (CONTRACT.md section 5), typed with domain/api.ts.
// Builder A writes the functions in parallel, so this file builds references by name instead of
// importing convex/_generated/api. At integration it can be swapped for the generated `api`
// (the object shape below mirrors it: api.<module>.<function>).
import { type DefaultFunctionArgs, makeFunctionReference } from "convex/server";
import type {
  AttemptsView,
  CloseoutListRow,
  CloseoutView,
  CorrectionAction,
  CorrectionView,
  EpochMs,
  ExceptionCounts,
  ExceptionDetail,
  ExceptionView,
  FactoryDate,
  FactorySettingsView,
  HoursRow,
  Id,
  IssuedCredential,
  KioskDirection,
  KioskRow,
  MemberRow,
  MeView,
  PunchRow,
  Role,
  SaveTemplateResult,
  ScheduleRow,
  ShiftView,
  TodayView,
  WallTime,
  WorkerDetail,
  WorkerRow,
} from "../../domain";

type NoArgs = Record<string, never>;
const query = <A extends DefaultFunctionArgs, R>(name: string) => makeFunctionReference<"query", A, R>(name);
const mutation = <A extends DefaultFunctionArgs, R>(name: string) => makeFunctionReference<"mutation", A, R>(name);
const action = <A extends DefaultFunctionArgs, R>(name: string) => makeFunctionReference<"action", A, R>(name);

type ExceptionStatusInput = "open" | "reviewed" | "ignored";

export const api = {
  members: {
    me: query<NoArgs, MeView | null>("members:me"),
    list: query<NoArgs, MemberRow[]>("members:list"),
    create: action<{ email: string; name: string; role: Role; temporaryPassword: string }, { memberId: Id<"members"> }>(
      "members:create",
    ),
    update: mutation<{ memberId: Id<"members">; name?: string; role?: Role; active?: boolean }, null>("members:update"),
    resetPassword: action<{ memberId: Id<"members">; temporaryPassword: string }, null>("members:resetPassword"),
    changePassword: action<{ currentPassword: string; newPassword: string }, null>("members:changePassword"),
    setKioskPin: action<{ pin: string }, null>("members:setKioskPin"),
    clearKioskPin: mutation<{ memberId: Id<"members"> }, null>("members:clearKioskPin"),
  },
  settings: {
    get: query<NoArgs, FactorySettingsView>("settings:get"),
    update: mutation<{ factoryName?: string; timezone?: string }, null>("settings:update"),
  },
  today: {
    get: query<{ date: FactoryDate }, TodayView>("today:get"),
  },
  exceptions: {
    list: query<{ date: FactoryDate; status?: "open" | "all" }, ExceptionView[]>("exceptions:list"),
    get: query<{ exceptionId: Id<"exceptions"> }, ExceptionDetail>("exceptions:get"),
    counts: query<{ date: FactoryDate }, ExceptionCounts>("exceptions:counts"),
    setStatus: mutation<
      { exceptionId: Id<"exceptions">; evidenceKey: string; status: ExceptionStatusInput; note?: string },
      null
    >("exceptions:setStatus"),
  },
  corrections: {
    list: query<{ date: FactoryDate; workerId?: Id<"workers"> }, CorrectionView[]>("corrections:list"),
    create: mutation<
      {
        workerId: Id<"workers">;
        date: FactoryDate;
        action: CorrectionAction;
        occurredAt?: EpochMs;
        punchId?: Id<"punches">;
        reason: string;
        exceptionId?: Id<"exceptions">;
        exceptionEvidenceKey?: string;
      },
      { correctionId: Id<"corrections"> }
    >("corrections:create"),
    reverse: mutation<{ correctionId: Id<"corrections">; reason: string }, null>("corrections:reverse"),
  },
  closeouts: {
    get: query<{ date: FactoryDate }, CloseoutView>("closeouts:get"),
    list: query<{ from: FactoryDate; to: FactoryDate }, CloseoutListRow[]>("closeouts:list"),
    save: mutation<
      {
        date: FactoryDate;
        expectedRevision: number | null;
        action: "save" | "complete" | "reopen";
        notes?: string;
        acknowledge?: boolean;
        blockerDigest?: string;
      },
      { revision: number; status: string }
    >("closeouts:save"),
  },
  workers: {
    list: query<{ includeInactive?: boolean }, WorkerRow[]>("workers:list"),
    get: query<{ workerId: Id<"workers">; date: FactoryDate }, WorkerDetail>("workers:get"),
    shifts: query<{ workerId: Id<"workers">; from: FactoryDate; to: FactoryDate }, ShiftView[]>("workers:shifts"),
    create: mutation<{ name: string; employeeId?: string; department: string }, { workerId: Id<"workers"> }>(
      "workers:create",
    ),
    update: mutation<
      { workerId: Id<"workers">; name?: string; employeeId?: string | null; department?: string },
      null
    >("workers:update"),
    setActive: mutation<{ workerId: Id<"workers">; active: boolean }, null>("workers:setActive"),
    saveTemplate: mutation<
      { workerId: Id<"workers">; modelVersion: string; embeddings: number[][]; consentAgeMs: number },
      SaveTemplateResult
    >("workers:saveTemplate"),
    purgeBiometrics: mutation<{ workerId: Id<"workers">; reason: string }, { purgedAt: EpochMs }>(
      "workers:purgeBiometrics",
    ),
  },
  schedules: {
    list: query<NoArgs, ScheduleRow[]>("schedules:list"),
    create: mutation<
      { name: string; days: number[]; start: WallTime; end: WallTime; department?: string | null },
      { scheduleId: Id<"schedules"> }
    >("schedules:create"),
    update: mutation<
      {
        scheduleId: Id<"schedules">;
        name?: string;
        days?: number[];
        start?: WallTime;
        end?: WallTime;
        department?: string | null;
      },
      null
    >("schedules:update"),
    remove: mutation<{ scheduleId: Id<"schedules"> }, null>("schedules:remove"),
  },
  kiosks: {
    list: query<NoArgs, KioskRow[]>("kiosks:list"),
    create: mutation<{ name: string; location: string; direction: KioskDirection }, { kioskId: Id<"kiosks"> }>(
      "kiosks:create",
    ),
    update: mutation<
      {
        kioskId: Id<"kiosks">;
        name?: string;
        location?: string;
        direction?: KioskDirection;
        livenessRequired?: boolean;
        matchThreshold?: number | null;
        minMargin?: number | null;
      },
      null
    >("kiosks:update"),
    issueCredential: action<{ kioskId: Id<"kiosks"> }, IssuedCredential>("kiosks:issueCredential"),
    revokeCredential: mutation<{ kioskId: Id<"kiosks"> }, null>("kiosks:revokeCredential"),
    retire: mutation<{ kioskId: Id<"kiosks"> }, null>("kiosks:retire"),
    attempts: query<{ date: FactoryDate; kioskId?: Id<"kiosks"> }, AttemptsView>("kiosks:attempts"),
  },
  records: {
    punches: query<{ date: FactoryDate; workerId?: Id<"workers"> }, PunchRow[]>("records:punches"),
    hours: query<{ from: FactoryDate; to: FactoryDate }, HoursRow[]>("records:hours"),
  },
};
