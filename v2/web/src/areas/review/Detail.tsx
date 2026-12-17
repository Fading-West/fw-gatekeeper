// One exception: what happened (timeline D-1..D+1), why it's flagged, and the fix.
import { departmentLabel } from "../../../../domain/workerFields";
import { useMutation, useQuery } from "convex/react";
import { type FormEvent, useState } from "react";
import type { CorrectionAction, EvidencePunch, ExceptionDetail, ExceptionView, Id } from "../../../../domain";
import { api } from "../../convex";
import { exceptionHeadline, exceptionWhy, suggestionHelp, suggestionLabel, WITHHELD_TEXT } from "../../lib/labels";
import { Link } from "../../lib/router";
import { useSession } from "../../lib/session";
import { formatDate, formatDateTime, formatDuration, formatTime, formatWallTime, wallTimeOf, wallTimeToInstant } from "../../lib/time";
import { Button, cx, Loading, Notice, Pill, TextArea, TextInput, useRun } from "../../ui";
import { CorrectionList, NOTE_MAX, REASON_MAX, sourceText, STATUS_PILL } from "./shared";

export function ExceptionPanel({ exceptionId }: { exceptionId: Id<"exceptions"> }) {
  const detail = useQuery(api.exceptions.get, { exceptionId });
  if (detail === undefined) return <Loading rows={5} label="Loading item" />;
  return <Detail detail={detail} />;
}

const RELATED: Partial<Record<ExceptionView["type"], (ex: ExceptionView) => { href: string; text: string }>> = {
  ambiguous_schedule: () => ({ href: "/people?tab=schedules", text: "Open schedules" }),
  unsupported_schedule: () => ({ href: "/people?tab=schedules", text: "Open schedules" }),
  unassigned_schedule: () => ({ href: "/people?tab=schedules", text: "Open schedules" }),
  recognition_review: () => ({ href: "/kiosks", text: "Open recognition on Kiosks" }),
  clock_suspect: () => ({ href: "/kiosks", text: "Check the kiosk" }),
};

function Detail({ detail }: { detail: ExceptionDetail }) {
  const ex = detail.exception;
  const { tz } = useSession();
  const status = STATUS_PILL[ex.status];
  const related = RELATED[ex.type]?.(ex);
  return (
    <article aria-labelledby="ex-title" className="rounded-xl border border-line bg-surface">
      <header className="border-b border-line px-5 pt-4 pb-4">
        <div className="mb-1 flex flex-wrap items-center gap-2">
          <Pill tone={ex.severity === "critical" ? "crit" : "warn"}>{ex.severity === "critical" ? "Critical" : "Warning"}</Pill>
          {status && <Pill tone={status.tone}>{status.text}</Pill>}
          <span className="text-sm text-muted">{formatDate(ex.factoryDate)}</span>
        </div>
        <h2 id="ex-title" className="text-xl font-bold tracking-tight">
          {exceptionHeadline(ex)}
        </h2>
        <p className="text-[15px]">
          {ex.workerId ? (
            <Link href={`/people/${ex.workerId}`} className="font-semibold text-action hover:underline">
              {ex.workerName}
            </Link>
          ) : (
            <span className="font-semibold">{ex.kioskName ?? "Unknown kiosk"}</span>
          )}
          {ex.workerId && <span className="text-muted">, {departmentLabel(ex.department)} · Worker {ex.workerId}</span>}
        </p>
        <p className="mt-3 max-w-prose text-[15px] text-ink">{exceptionWhy(ex, tz)}</p>
        {related && (
          <Link href={related.href} className="mt-2 inline-block text-sm font-semibold text-action hover:underline">
            {related.text}
          </Link>
        )}
      </header>

      <div className="border-b border-line px-5 py-4">
        <Fix detail={detail} />
      </div>

      {(ex.workerId || detail.punches.length > 0) && (
        <section className="border-b border-line px-5 py-4" aria-labelledby="tl">
          <h3 id="tl" className="mb-2 font-semibold">
            Scans around this day
          </h3>
          <Timeline detail={detail} />
        </section>
      )}

      {ex.workerId && (
        <section className="px-5 py-4" aria-labelledby="cl">
          <h3 id="cl" className="mb-2 font-semibold">
            Corrections on {formatDate(ex.factoryDate)}
          </h3>
          <CorrectionList rows={detail.corrections} date={ex.factoryDate} />
        </section>
      )}
    </article>
  );
}

// ---------------------------------------------------------------- timeline

function Timeline({ detail }: { detail: ExceptionDetail }) {
  const { tz } = useSession();
  const ex = detail.exception;
  const flagged = new Set(ex.facts.punchRefs ?? []);
  const days = [...new Set([...detail.punches.map((p) => p.factoryDate), ex.factoryDate])].sort();
  const shift = detail.shift;
  return (
    <div className="flex flex-col gap-3">
      {days.map((d) => (
        <div key={d}>
          <p className={cx("mb-1 text-[13px] font-semibold", d === ex.factoryDate ? "text-ink" : "text-muted")}>
            {formatDate(d)}
            {d === ex.factoryDate && ex.facts.scheduledStart && ex.facts.scheduledEnd && (
              <span className="font-normal text-muted">
                , scheduled {formatWallTime(ex.facts.scheduledStart)}–{formatWallTime(ex.facts.scheduledEnd)}
              </span>
            )}
          </p>
          <ol className="flex flex-col border-l-2 border-line">
            {detail.punches
              .filter((p) => p.factoryDate === d)
              .map((p) => (
                <TimelineRow key={p.ref} p={p} flagged={flagged.has(p.ref)} tz={tz} />
              ))}
            {!detail.punches.some((p) => p.factoryDate === d) && <li className="py-1.5 pl-3 text-sm text-muted">No scans</li>}
          </ol>
        </div>
      ))}
      {shift && (
        <p className="text-sm text-muted">
          {shift.hoursMs != null
            ? `Hours on ${formatDate(shift.factoryDate)}: ${formatDuration(shift.hoursMs)}`
            : shift.withheld.length > 0
              ? `Hours on ${formatDate(shift.factoryDate)} are held back: ${shift.withheld.map((w) => WITHHELD_TEXT[w]).join(", ")}.`
              : null}
        </p>
      )}
    </div>
  );
}

function TimelineRow({ p, flagged, tz }: { p: EvidencePunch; flagged: boolean; tz: string }) {
  return (
    <li className={cx("relative -ml-[2px] flex items-baseline gap-3 border-l-2 py-1.5 pl-3", flagged ? "border-warn bg-warn-bg/60" : "border-transparent")}>
      <span className={cx("w-16 shrink-0 text-sm font-semibold", p.voided && "text-muted line-through")}>{formatTime(p.occurredAt, tz)}</span>
      <span className={cx("w-8 shrink-0 text-sm font-semibold", p.type === "in" ? "text-ok" : "text-action", p.voided && "text-muted")}>
        {p.type === "in" ? "In" : "Out"}
      </span>
      <span className="min-w-0 flex-1 text-[13px] text-muted">
        {sourceText(p)}
        {p.voided && <span className="font-semibold text-ink">, removed</span>}
        {p.clockSuspect && <span className="font-semibold text-warn">, kiosk clock in doubt</span>}
        {flagged && <span className="font-semibold text-warn">, this scan</span>}
      </span>
    </li>
  );
}

// ---------------------------------------------------------------- fix

// What the form was opened against: a suggested fix is only linked to the exception as it was then.
type FormMode = { action: CorrectionAction; fromSuggestion: boolean; exceptionId: Id<"exceptions">; evidenceKey: string; suggestion: string } | null;

const DEFAULT_REASON: Record<CorrectionAction, string> = {
  add_in: "Missed the scan coming in. Confirmed with the worker.",
  add_out: "Forgot to clock out. Confirmed end of shift.",
  void: "Extra scan by mistake.",
};

function Fix({ detail }: { detail: ExceptionDetail }) {
  const ex = detail.exception;
  const { tz, canEdit } = useSession();
  const [mode, setMode] = useState<FormMode>(null);
  const [changedFor, setChangedFor] = useState<string | null>(null);
  const open = (action: CorrectionAction, fromSuggestion: boolean) => {
    setChangedFor(null);
    setMode({ action, fromSuggestion, exceptionId: ex.exceptionId, evidenceKey: ex.evidenceKey, suggestion: JSON.stringify(ex.suggestion) });
  };
  if (mode && mode.exceptionId !== ex.exceptionId) setMode(null);
  else if (mode?.fromSuggestion && (mode.evidenceKey !== ex.evidenceKey || mode.suggestion !== JSON.stringify(ex.suggestion))) {
    setMode(null);
    setChangedFor(ex.exceptionId);
  }
  const setStatus = useMutation(api.exceptions.setStatus);
  const [note, setNote] = useState("");
  const [noteOpen, setNoteOpen] = useState<"reviewed" | "ignored" | null>(null);
  const { run, busy, error } = useRun();
  const label = suggestionLabel(ex, tz);

  if (ex.status === "cleared")
    return <p className="text-[15px] text-muted">This cleared by itself: the latest scans and corrections no longer show the problem.</p>;

  if (ex.status !== "open")
    return (
      <div className="flex flex-col gap-3">
        <p className="text-[15px]">
          Marked {ex.status}
          {ex.reviewedByName && ` by ${ex.reviewedByName}`}
          {ex.reviewedAt != null && `, ${formatDateTime(ex.reviewedAt, tz)}`}
          {ex.reviewNote && <span className="block text-muted">"{ex.reviewNote}"</span>}
        </p>
        {canEdit && (
          <div>
            <Button busy={busy} onClick={() => run(() => setStatus({ exceptionId: ex.exceptionId, evidenceKey: ex.evidenceKey, status: "open" }))}>
              Reopen
            </Button>
          </div>
        )}
        {error && <Notice tone="crit">{error}</Notice>}
      </div>
    );

  if (!canEdit)
    return (
      <div>
        <p className="font-semibold">{label ? `Suggested fix: ${label.toLowerCase()}` : "Needs a look"}</p>
        <p className="mt-1 text-[15px] text-muted">{suggestionHelp(ex)}</p>
        <p className="mt-2 text-sm text-muted">Your account is read only. Pass this to a supervisor.</p>
      </div>
    );

  const saveStatus = (status: "reviewed" | "ignored") =>
    run(async () => {
      await setStatus({ exceptionId: ex.exceptionId, evidenceKey: ex.evidenceKey, status, note: note.trim() ? note.trim().slice(0, NOTE_MAX) : undefined });
      setNote("");
      setNoteOpen(null);
    });

  if (mode) return <CorrectionForm detail={detail} mode={mode} onDone={() => setMode(null)} />;

  return (
    <div className="flex flex-col gap-3">
      {changedFor === ex.exceptionId && (
        <Notice tone="crit">This item changed while the fix was open, so it was closed. Open the fix again to see the latest.</Notice>
      )}
      <p className="max-w-prose text-[15px] text-muted">{suggestionHelp(ex)}</p>
      <div className="flex flex-wrap gap-2">
        {label && (
          <Button variant="primary" onClick={() => open(ex.suggestion.action as CorrectionAction, true)}>
            {label}
          </Button>
        )}
        <Button variant={label ? "secondary" : "primary"} onClick={() => setNoteOpen("reviewed")} aria-expanded={noteOpen === "reviewed"}>
          Mark reviewed
        </Button>
        <Button variant="quiet" onClick={() => setNoteOpen("ignored")} aria-expanded={noteOpen === "ignored"}>
          Ignore
        </Button>
        {ex.workerId && (
          <Button variant="quiet" onClick={() => open("add_in", false)}>
            Fix another way
          </Button>
        )}
      </div>
      {noteOpen && (
        <div className="flex flex-col gap-2 rounded-lg bg-paper p-3">
          <TextArea
            label={noteOpen === "reviewed" ? "Note (optional)" : "Why ignore it? (optional)"}
            value={note}
            maxLength={NOTE_MAX}
            onChange={(e) => setNote(e.target.value)}
            autoFocus
          />
          <div className="flex gap-2">
            <Button variant="primary" busy={busy} onClick={() => saveStatus(noteOpen)}>
              {noteOpen === "reviewed" ? "Mark reviewed" : "Ignore"}
            </Button>
            <Button variant="quiet" onClick={() => setNoteOpen(null)}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      {error && <Notice tone="crit">{error}</Notice>}
    </div>
  );
}

function CorrectionForm({ detail, mode, onDone }: { detail: ExceptionDetail; mode: NonNullable<FormMode>; onDone: () => void }) {
  const ex = detail.exception;
  const date = ex.factoryDate;
  const { tz } = useSession();
  const create = useMutation(api.corrections.create);
  const s = ex.suggestion;
  const [action, setAction] = useState<CorrectionAction>(mode.action);
  const voidable = detail.punches.filter((p) => p.punchId && !p.voided && p.factoryDate === date);
  const [punchId, setPunchId] = useState<string>(s.action === "void" && mode.fromSuggestion ? s.punchId : (voidable[0]?.punchId ?? ""));
  const suggestedAt = s.action === "add_in" || s.action === "add_out" ? s.at : null;
  const [time, setTime] = useState(suggestedAt != null ? wallTimeOf(suggestedAt, tz) : (ex.facts.scheduledStart ?? ""));
  const [reason, setReason] = useState(DEFAULT_REASON[mode.action]);
  const { run, busy, error, setError } = useRun();
  const linked = mode.fromSuggestion && action === s.action;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) return setError("Add a reason. It's kept with the correction.");
    if (action !== "void" && !/^\d{2}:\d{2}$/.test(time)) return setError("Enter a time.");
    if (action === "void" && !punchId) return setError("Pick the scan to remove.");
    const ok = await run(() =>
      create({
        workerId: ex.workerId!,
        date,
        action,
        occurredAt: action === "void" ? undefined : wallTimeToInstant(date, time, tz),
        punchId: action === "void" ? (punchId as Id<"punches">) : undefined,
        reason: reason.trim().slice(0, REASON_MAX),
        exceptionId: linked ? mode.exceptionId : undefined,
        exceptionEvidenceKey: linked ? mode.evidenceKey : undefined,
      }).then(() => true),
    );
    if (ok) onDone();
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-3" aria-label="Correction">
      {!mode.fromSuggestion && (
        <fieldset className="flex flex-wrap gap-2">
          <legend className="mb-1 text-sm font-medium">What do you want to do?</legend>
          {(["add_in", "add_out", "void"] as const).map((a) => (
            <label key={a} className={cx("flex min-h-10 cursor-pointer items-center gap-2 rounded-md border px-3 text-sm", action === a ? "border-action bg-action/8" : "border-line")}>
              <input
                type="radio"
                name="action"
                checked={action === a}
                onChange={() => {
                  setAction(a);
                  setReason(DEFAULT_REASON[a]);
                }}
                className="accent-action"
              />
              {a === "add_in" ? "Add a clock-in" : a === "add_out" ? "Add a clock-out" : "Remove a scan"}
            </label>
          ))}
        </fieldset>
      )}
      {action === "void" ? (
        voidable.length === 0 ? (
          <p className="text-sm text-muted">There are no kiosk scans on {formatDate(date)} that can be removed. Undo a correction instead.</p>
        ) : (
          <fieldset>
            <legend className="mb-1 text-sm font-medium">Scan to remove on {formatDate(date)}</legend>
            <div className="flex flex-col gap-1">
              {voidable.map((p) => (
                <label key={p.ref} className="flex min-h-10 items-center gap-2 text-[15px]">
                  <input type="radio" name="punch" checked={punchId === p.punchId} onChange={() => setPunchId(p.punchId!)} className="accent-action" />
                  {formatTime(p.occurredAt, tz)} {p.type === "in" ? "clock-in" : "clock-out"}
                  <span className="text-[13px] text-muted">{sourceText(p)}</span>
                </label>
              ))}
            </div>
          </fieldset>
        )
      ) : (
        <TextInput
          label={`${action === "add_in" ? "Clock-in" : "Clock-out"} time on ${formatDate(date)}`}
          type="time"
          value={time}
          onChange={(e) => setTime(e.target.value)}
          className="max-w-48"
          hint={suggestedAt != null && linked ? `Suggested from the schedule: ${formatTime(suggestedAt, tz)}` : undefined}
        />
      )}
      <TextArea label="Reason" value={reason} maxLength={REASON_MAX} onChange={(e) => setReason(e.target.value)} hint="Kept in the record with your name." />
      {error && <Notice tone="crit">{error}</Notice>}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" busy={busy}>
          Save correction
        </Button>
        <Button variant="quiet" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
