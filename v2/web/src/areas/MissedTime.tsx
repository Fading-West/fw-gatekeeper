// "Add a missed time" on a worker's page: a clock-in, a clock-out or both for any day. A day with no schedule and no
// scan has no Review item to fix it from, so this is the only way to record it. Shows what the day already has.
import { useMutation, useQuery } from "convex/react";
import { type FormEvent, useState } from "react";
import type { Id } from "../../../domain";
import { validateCorrection } from "../../../domain/corrections";
import { isFactoryDate } from "../../../domain/time";
import { api } from "../convex";
import { useSession, useToday } from "../lib/session";
import { formatDate, formatTime, wallTimeOf, wallTimeToInstant } from "../lib/time";
import { Button, Notice, TextArea, TextInput, useRun } from "../ui";
import { CorrectionList, REASON_MAX } from "./review/shared";

const KINDS = [
  { action: "add_in", type: "in", label: "Clock-in" },
  { action: "add_out", type: "out", label: "Clock-out" },
] as const;
const NO_TIMES = { add_in: "", add_out: "" };
/** The server's own rules, checked first so that a bad clock-out never leaves only the clock-in saved. */
const check = (c: Omit<Parameters<typeof validateCorrection>[0], "now">) => validateCorrection({ ...c, now: Date.now() });

export function MissedTime({ workerId, onClose }: { workerId: Id<"workers">; onClose: () => void }) {
  const today = useToday();
  const { tz } = useSession();
  const create = useMutation(api.corrections.create);
  const [date, setDate] = useState(today);
  const [times, setTimes] = useState(NO_TIMES);
  const [reason, setReason] = useState("The kiosk didn't record it.");
  const [added, setAdded] = useState<string | null>(null);
  const { run, busy, error, setError } = useRun();
  const day = isFactoryDate(date) ? date : null;
  const scans = useQuery(api.records.punches, day ? { date: day, workerId } : "skip");
  const corrections = useQuery(api.corrections.list, day ? { date: day, workerId } : "skip");
  const counted = scans?.filter((p) => !p.voided).sort((a, b) => a.occurredAt - b.occurredAt);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setAdded(null);
    if (!day) return setError("Pick a day.");
    const entries = KINDS.filter((k) => times[k.action]).map((k) => ({ ...k, at: wallTimeToInstant(day, times[k.action], tz) }));
    if (!entries.length) return setError("Enter a clock-in time, a clock-out time, or both.");
    if (entries.length === 2 && entries[1].at <= entries[0].at)
      return setError("The clock-out must be later than the clock-in. If they left after midnight, add the clock-out on the next day.");
    for (const { action, type, label, at } of entries) {
      const verdict = check({ action, workerId, date: day, reason, occurredAt: at, timezone: tz });
      if (!verdict.ok) return setError(verdict.message);
      if (counted?.some((p) => p.type === type && wallTimeOf(p.occurredAt, tz) === times[action]))
        return setError(`A ${label.toLowerCase()} at ${formatTime(at, tz)} is already recorded.`);
    }
    const saved: string[] = [];
    await run(async () => {
      for (const { action, label, at } of entries) {
        await create({ workerId, date: day, action, occurredAt: at, reason: reason.trim() });
        saved.push(`${label.toLowerCase()} at ${formatTime(at, tz)}`);
        setTimes((t) => ({ ...t, [action]: "" })); // if the next one fails, trying again must not add this one twice
      }
    });
    if (saved.length) setAdded(`Added ${saved.join(" and ")} on ${formatDate(day)}.`);
  };

  return (
    <form onSubmit={submit} aria-label="Add a missed time" className="mb-3 rounded-lg border border-line bg-surface px-4 py-4">
      <fieldset disabled={busy} className="flex flex-col gap-3">
        <h3 className="font-semibold">Add a missed time</h3>
        <TextInput label="Day" type="date" value={date} max={today} required autoFocus className="max-w-48"
          onChange={(e) => { setDate(e.target.value); setAdded(null); setError(null); }} />
        {day && (
          <p className="text-sm text-muted">
            {counted === undefined
              ? "Checking what's recorded…"
              : counted.length
                ? `Already recorded: ${counted.map((p) => `${p.type} ${formatTime(p.occurredAt, tz)}`).join(", ")}.`
                : `Nothing is recorded on ${formatDate(day)}.`}
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          {KINDS.map((k) => (
            <TextInput key={k.action} label={`${k.label} time`} type="time" value={times[k.action]} className="w-36"
              onChange={(e) => { setTimes({ ...times, [k.action]: e.target.value }); setAdded(null); }} />
          ))}
        </div>
        <p className="text-[13px] text-muted">Leave a time blank if it's already recorded or hasn't happened yet.</p>
        <TextArea label="Reason" value={reason} maxLength={REASON_MAX} onChange={(e) => setReason(e.target.value)} hint="Kept in the record with your name." />
        {added && <Notice tone="ok">{added}</Notice>}
        {error && <Notice tone="crit">{error}</Notice>}
        <div className="flex gap-2">
          <Button type="submit" variant="primary" busy={busy}>
            Save time
          </Button>
          <Button variant="quiet" onClick={onClose}>
            Close
          </Button>
        </div>
      </fieldset>
      {day && !!corrections?.length && (
        <div className="mt-4">
          <h3 className="mb-2 text-sm font-semibold">Corrections on {formatDate(day)}</h3>
          <CorrectionList rows={corrections} date={day} />
        </div>
      )}
    </form>
  );
}
