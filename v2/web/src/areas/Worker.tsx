// /people/:id: one worker. Today's schedule, face enrollment, details, recent days, admin actions.
import { departmentLabel } from "../../../domain/workerFields";
import { useMutation, useQuery } from "convex/react";
import { type FormEvent, lazy, Suspense, useState } from "react";
import type { Id, ScheduleAssignmentKind, ShiftView, WorkerDetail } from "../../../domain";
import { api } from "../convex";
import { ARRIVAL_TEXT, WITHHELD_TEXT } from "../lib/labels";
import { Link, navigate, setQuery, useLocation, withQuery } from "../lib/router";
import { useSession, useToday } from "../lib/session";
import { addDays, formatDate, formatDateTime, formatDuration, formatTime, formatWallTime } from "../lib/time";
import { Boundary, Button, Confirm, Empty, Loading, Notice, Pill, Section, TextInput, useRun } from "../ui";
import { MissedTime } from "./MissedTime";
import { DepartmentInput, faceStatus } from "./People";

const Enroll = import.meta.env.FWG_FACE_MODELS === "ready" ? lazy(() => import("./Enroll")) : null;

const RECENT_DAYS = 14;

const ASSIGNMENT_TEXT: Record<ScheduleAssignmentKind, string> = {
  unique: "",
  none: "No schedule today, so they aren't marked late or missing.",
  ambiguous: "More than one schedule fits today. Fix the schedules so only one does.",
  unsupported: "Today's schedule runs past midnight and needs fixing.",
};

export default function Worker({ workerId }: { workerId: string }) {
  const today = useToday();
  const w = useQuery(api.workers.get, { workerId: workerId as Id<"workers">, date: today });
  if (w === undefined) return <Loading rows={6} label="Loading worker" />;
  return <WorkerPage w={w} />;
}

function WorkerPage({ w }: { w: WorkerDetail }) {
  const { canEdit, isAdmin } = useSession();
  const { query } = useLocation();
  const enrolling = Enroll && query.get("enroll") === "1" && canEdit && w.active;
  const f = faceStatus(w);
  // ?queue=1: opened from Enroll faces, so cancelling returns to that list instead of this worker.
  const queued = query.get("queue") === "1";
  const openQueue = () => navigate(withQuery("/people/enroll", { dept: query.get("dept") }));
  const closeEnroll = () => setQuery({ enroll: null });
  return (
    <div>
      <Link href="/people" className="mb-2 inline-flex min-h-8 items-center text-sm font-semibold text-action">
        ‹ People
      </Link>
      <header className="mb-5">
        <h1 className="text-2xl font-bold tracking-tight">{w.name}</h1>
        <p className="mt-0.5 flex flex-wrap items-center gap-2 text-sm text-muted">
          {departmentLabel(w.department)}
          <span>{w.employeeId ? `ID ${w.employeeId}` : `Worker ${w.workerId}`}</span>
          <Pill tone={f.tone}>{f.text}</Pill>
        </p>
      </header>

      {enrolling ? (
        <Suspense fallback={<Loading rows={4} label="Opening enrollment" />}>
          <Boundary label="Enrollment couldn't start.">
            <Enroll key={w.workerId} worker={w} onClose={queued ? openQueue : closeEnroll}
              onDone={queued ? () => navigate("/people") : closeEnroll} onNext={openQueue} />
          </Boundary>
        </Suspense>
      ) : (
        <div className="grid grid-cols-1 gap-x-8 lg:grid-cols-2">
          <div>
            <TodaySection w={w} />
            <FaceSection w={w} />
          </div>
          <div>
            <Boundary>
              <RecentDays key={w.workerId} workerId={w.workerId} />
            </Boundary>
            {isAdmin && <DetailsForm key={w.workerId} w={w} />}
            {isAdmin && <AdminSection w={w} />}
          </div>
        </div>
      )}
    </div>
  );
}

function TodaySection({ w }: { w: WorkerDetail }) {
  const s = w.scheduleToday;
  return (
    <Section title="Today">
      <div className="rounded-lg border border-line bg-surface px-4 py-3 text-[15px]">
        {s ? (
          <p>
            {s.name}, {formatWallTime(s.start)}–{formatWallTime(s.end)}
          </p>
        ) : (
          <p className="text-muted">{ASSIGNMENT_TEXT[w.assignmentToday] || "No schedule today."}</p>
        )}
        {w.assignmentToday !== "unique" && w.assignmentToday !== "none" && (
          <Link href="/people?tab=schedules" className="mt-1 inline-block text-sm font-semibold text-action hover:underline">
            Open schedules
          </Link>
        )}
      </div>
    </Section>
  );
}

function FaceSection({ w }: { w: WorkerDetail }) {
  const { tz, canEdit } = useSession();
  let text: string;
  if (w.needsReenroll) text = "Their face was saved with an older face model, so kiosks can't match it.";
  else if (w.enrolled && w.templateUpdatedAt != null)
    text = `Saved ${formatDateTime(w.templateUpdatedAt, tz)}${w.enrolledVia === "kiosk" ? " at a kiosk" : w.enrolledVia === "dashboard" ? " in the dashboard" : ""}.`;
  else if (w.biometricsPurgedAt != null) text = `Face data was deleted ${formatDateTime(w.biometricsPurgedAt, tz)}.`;
  else text = import.meta.env.FWG_FACE_MODELS === "ready" ? "Not enrolled. Kiosks can't recognize them until a face is saved." : "";
  return (
    <Section title="Face">
      <div className="rounded-lg border border-line bg-surface px-4 py-3">
        {text && <p className="text-[15px]">{text}</p>}
        {import.meta.env.FWG_FACE_MODELS !== "ready" ? (
          <p className="mt-1 text-sm">Face enrollment is unavailable on this dashboard. Use Supervisor mode at the kiosk for manual punches.</p>
        ) : (
          <>
            <p className="mt-1 text-[13px] text-muted">Only a face template is kept, never a photo.</p>
            {canEdit && w.active && (
              <Button variant={w.enrolled && !w.needsReenroll ? "secondary" : "primary"} className="mt-3" onClick={() => setQuery({ enroll: "1" }, { replace: false })}>
                {w.enrolled ? "Enroll again" : "Enroll face"}
              </Button>
            )}
            {canEdit && !w.active && <p className="mt-2 text-sm text-muted">Reactivate the worker before enrolling a face.</p>}
          </>
        )}
      </div>
    </Section>
  );
}

function RecentDays({ workerId }: { workerId: Id<"workers"> }) {
  const today = useToday();
  const { tz, canEdit } = useSession();
  const [adding, setAdding] = useState(false);
  const rows = useQuery(api.workers.shifts, { workerId, from: addDays(today, -(RECENT_DAYS - 1)), to: today });
  const sorted = rows ? [...rows].sort((a, b) => b.factoryDate.localeCompare(a.factoryDate)) : undefined;
  return (
    <Section title={`Last ${RECENT_DAYS} days`} aside={canEdit && !adding && <Button onClick={() => setAdding(true)}>Add a missed time</Button>}>
      {adding && <MissedTime workerId={workerId} onClose={() => setAdding(false)} />}
      {sorted === undefined ? (
        <Loading rows={4} />
      ) : sorted.length === 0 ? (
        <Empty title="No scans in the last two weeks." />
      ) : (
        <div className="overflow-hidden rounded-lg border border-line bg-surface">
          <table className="w-full text-sm">
            <thead className="bg-paper text-left text-xs text-muted">
              <tr>
                <th className="px-3 py-2 font-medium">Day</th>
                <th className="px-3 py-2 font-medium">In</th>
                <th className="px-3 py-2 font-medium">Out</th>
                <th className="px-3 py-2 text-right font-medium">Hours</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {sorted.map((s) => (
                <ShiftRow key={s.factoryDate} s={s} tz={tz} />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

function ShiftRow({ s, tz }: { s: ShiftView; tz: string }) {
  const first = s.intervals[0]?.inAt ?? s.openInAt;
  const last = s.intervals.at(-1)?.outAt ?? null;
  return (
    <tr>
      <td className="px-3 py-2">
        <Link href={`/records?date=${s.factoryDate}&worker=${s.workerId}`} className="font-medium text-action hover:underline">
          {formatDate(s.factoryDate)}
        </Link>
        {(s.arrival === "late" || s.arrival === "missing") && (
          <span className={s.arrival === "late" ? "ml-1 text-xs text-warn" : "ml-1 text-xs text-crit"}>
            {s.arrival === "late" ? `${s.minutesLate} min late` : ARRIVAL_TEXT.missing}
          </span>
        )}
      </td>
      <td className="px-3 py-2">{first != null ? formatTime(first, tz) : "–"}</td>
      <td className="px-3 py-2">{last != null ? formatTime(last, tz) : "–"}</td>
      <td className="px-3 py-2 text-right">
        {s.hoursMs != null ? (
          formatDuration(s.hoursMs)
        ) : s.withheld.length ? (
          <span className="text-warn" title={s.withheld.map((x) => WITHHELD_TEXT[x]).join(", ")}>
            Needs review
          </span>
        ) : s.overnightFrom ? (
          <span className="text-muted">Counted {formatDate(s.overnightFrom)}</span>
        ) : (
          "–"
        )}
      </td>
    </tr>
  );
}

function DetailsForm({ w }: { w: WorkerDetail }) {
  const update = useMutation(api.workers.update);
  const departments = useQuery(api.workers.list, {});
  // A draft belongs to the revision on which editing started. Reverting the
  // last change releases that revision so future server updates stay live.
  type Fields = { name: string; employeeId: string; department: string };
  const [draft, setDraft] = useState<{ base: WorkerDetail; fields: Partial<Fields> } | null>(null);
  const base = draft?.base ?? w;
  const name = draft?.fields.name ?? base.name;
  const employeeId = draft?.fields.employeeId ?? base.employeeId ?? "";
  const department = draft?.fields.department ?? base.department;
  const edit = (key: keyof Fields, value: string) => {
    setSaved(false);
    setDraft(current => {
      const original = current?.base ?? w;
      const fields = { ...current?.fields, [key]: value };
      if (value === (original[key] ?? "")) delete fields[key];
      return Object.keys(fields).length ? { base: original, fields } : null;
    });
  };
  const [saved, setSaved] = useState(false);
  const { run, busy, error, setError } = useRun();
  // Compare as the server stores them (trimmed; employee ID uppercased), or a saved form never looks clean.
  const changes = {
    ...(name.trim() !== base.name && { name: name.trim() }),
    ...(employeeId.trim().toUpperCase() !== (base.employeeId ?? "") && { employeeId: employeeId.trim() || null }),
    ...(department.trim() !== (base.department ?? "") && { department: department.trim() }),
  };
  const dirty = Object.keys(changes).length > 0;
  const incompatible = !Number.isSafeInteger(w.rosterSequence);
  const stale = base.rosterSequence !== w.rosterSequence;
  if (stale && !dirty) setDraft(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || incompatible || stale || busy) return;
    if (!name.trim()) return setError("Enter a name.");
    setSaved(false);
    const ok = await run(() =>
      update({ workerId: w.workerId, expectedSequence: base.rosterSequence, ...changes }).then(() => true),
    );
    if (ok) { setDraft(current => current === draft ? null : current); setSaved(true); }
  };
  return (
    <Section title="Details">
      <form onSubmit={submit} className="flex flex-col gap-3 rounded-lg border border-line bg-surface px-4 py-4">
        <TextInput label="Full name" value={name} onChange={(e) => edit("name", e.target.value)} />
        <TextInput label="Employee ID (optional)" value={employeeId} onChange={(e) => edit("employeeId", e.target.value)} autoCapitalize="characters" />
        <DepartmentInput value={department} onChange={value => edit("department", value)} departments={[...new Set((departments ?? []).map((d) => d.department))].sort()} />
        {error && <Notice tone="crit">{error}</Notice>}
        {incompatible && <Notice tone="crit">This server cannot verify edits. Saving is disabled.</Notice>}
        {stale && <Notice tone="crit">
          This worker changed while you were editing. Review the latest details before trying again.
          <Button type="button" onClick={() => { setDraft(null); setError(null); }}>Discard draft and reload</Button>
        </Notice>}
        {saved && !dirty && <Notice tone="ok">Saved. Kiosks pick up the change within a minute.</Notice>}
        <div>
          <Button type="submit" variant="primary" busy={busy} disabled={!dirty || incompatible || stale}>
            Save details
          </Button>
        </div>
      </form>
    </Section>
  );
}

function AdminSection({ w }: { w: WorkerDetail }) {
  const { tz } = useSession();
  const setActive = useMutation(api.workers.setActive);
  const purge = useMutation(api.workers.purgeBiometrics);
  const [confirm, setConfirm] = useState<"deactivate" | "purge" | null>(null);
  const { run, busy, error } = useRun();
  return (
    <Section title="Access">
      <div className="flex flex-col gap-3 rounded-lg border border-line bg-surface px-4 py-4">
        {w.active ? (
          <p className="text-sm text-muted">Deactivated workers can't be recognized. Their past records stay.</p>
        ) : (
          <p className="text-sm text-muted">Inactive since {w.deactivatedAt != null ? formatDateTime(w.deactivatedAt, tz) : "an unknown date"}.</p>
        )}
        <div className="flex flex-wrap gap-2">
          {w.active ? (
            <Button variant="danger" onClick={() => setConfirm("deactivate")}>
              Deactivate
            </Button>
          ) : (
            <Button busy={busy} onClick={() => run(() => setActive({ workerId: w.workerId, active: true }))}>
              Reactivate
            </Button>
          )}
          {(w.enrolled || w.needsReenroll) && (
            <Button variant="danger" onClick={() => setConfirm("purge")}>
              Delete face data
            </Button>
          )}
        </div>
        {error && <Notice tone="crit">{error}</Notice>}
      </div>
      <Confirm
        open={confirm === "deactivate"}
        onClose={() => setConfirm(null)}
        title={`Deactivate ${w.name}?`}
        body="Kiosks stop recognizing them after their next update. If they scan anyway, it's flagged for review. You can reactivate them later."
        confirmLabel="Deactivate"
        danger
        onConfirm={() => setActive({ workerId: w.workerId, active: false })}
      />
      <Confirm
        open={confirm === "purge"}
        onClose={() => setConfirm(null)}
        title={`Delete ${w.name}'s face data?`}
        body="The face template is deleted and the worker is deactivated. The Kiosks page shows when every kiosk has removed it. This can't be undone; they would need to enroll again."
        confirmLabel="Delete face data"
        danger
        reasonLabel="Reason (kept in the audit log)"
        onConfirm={(reason) => purge({ workerId: w.workerId, reason })}
      />
    </Section>
  );
}
