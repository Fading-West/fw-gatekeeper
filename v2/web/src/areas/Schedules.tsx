// Schedules (R-SCHED-*): same-day shifts, by department or default. Admins edit; others read.
import { useMutation, useQuery } from "convex/react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import type { ScheduleRow } from "../../../domain";
import { api } from "../convex";
import { useSession } from "../lib/session";
import { formatDays, formatWallTime, WEEKDAYS } from "../lib/time";
import { scheduleProblem } from "../lib/validate";
import { Button, Confirm, cx, Dialog, Empty, List, Loading, Notice, Pill, TextInput, useRun } from "../ui";

export function Schedules() {
  const { isAdmin } = useSession();
  const rows = useQuery(api.schedules.list, {});
  const [editing, setEditing] = useState<ScheduleRow | "new" | null>(null);
  const [removing, setRemoving] = useState<ScheduleRow | null>(null);
  const remove = useMutation(api.schedules.remove);
  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="max-w-prose text-sm text-muted">
          A worker follows the schedule for their department on that weekday. Departments without one use the default schedules. Changes apply from today on.
        </p>
        {isAdmin && (
          <Button variant="primary" onClick={() => setEditing("new")}>
            Add schedule
          </Button>
        )}
      </div>
      {rows === undefined ? (
        <Loading rows={3} label="Loading schedules" />
      ) : rows.length === 0 ? (
        <Empty title="No schedules yet.">Without a schedule, no one is marked late or missing.</Empty>
      ) : (
        <List>
          {rows.map((s) => (
            <li key={s.scheduleId} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="font-medium">
                  {s.name} {!s.supported && <Pill tone="crit">Runs past midnight</Pill>}
                </p>
                <p className="text-[13px] text-muted">
                  {formatDays(s.days)}, {formatWallTime(s.start)}–{formatWallTime(s.end)}, {s.department ?? "Default"}, {s.assignedWorkers}{" "}
                  {s.assignedWorkers === 1 ? "worker" : "workers"}
                </p>
                {!s.supported && <p className="text-[13px] text-crit">Brought over from the old system. Edit it to end the same day, or remove it.</p>}
              </div>
              {isAdmin && (
                <div className="flex gap-1">
                  <Button variant="quiet" onClick={() => setEditing(s)}>
                    Edit
                  </Button>
                  <Button variant="quiet" className="text-crit" onClick={() => setRemoving(s)}>
                    Remove
                  </Button>
                </div>
              )}
            </li>
          ))}
        </List>
      )}
      {editing && <ScheduleForm initial={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}
      <Confirm
        open={!!removing}
        onClose={() => setRemoving(null)}
        title={`Remove "${removing?.name}"?`}
        body={`From today on, ${removing?.assignedWorkers ?? 0} workers lose this schedule and won't be marked late or missing by it. Past days keep their results.`}
        confirmLabel="Remove schedule"
        danger
        onConfirm={() => remove({ scheduleId: removing!.scheduleId })}
      />
    </>
  );
}

function ScheduleForm({ initial, onClose }: { initial: ScheduleRow | null; onClose: () => void }) {
  const create = useMutation(api.schedules.create);
  const update = useMutation(api.schedules.update);
  const [name, setName] = useState(initial?.name ?? "");
  const [department, setDepartment] = useState(initial?.department ?? "");
  const [days, setDays] = useState<number[]>(initial?.days ?? [1, 2, 3, 4, 5]);
  const [start, setStart] = useState(initial?.start ?? "07:00");
  const [end, setEnd] = useState(initial?.end ?? "15:30");
  const { run, busy, error, setError } = useRun();
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => { closed.current = true; };
  }, []);
  const close = () => {
    closed.current = true;
    onClose();
  };
  const toggle = (d: number) => setDays((cur) => (cur.includes(d) ? cur.filter((x) => x !== d) : [...cur, d].sort((a, b) => a - b)));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const problem = scheduleProblem({ name, days, start, end });
    if (problem) return setError(problem);
    const fields = { name: name.trim(), days, start, end, department: department.trim() || null };
    const ok = await run(() => (initial ? update({ scheduleId: initial.scheduleId, ...fields }) : create(fields)).then(() => true));
    if (ok && !closed.current) close();
  };

  return (
    <Dialog open onClose={close} title={initial ? "Edit schedule" : "Add a schedule"}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <TextInput label="Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Day shift" required />
        <TextInput
          label="Department"
          value={department}
          onChange={(e) => setDepartment(e.target.value)}
          hint="Leave empty for the default schedule, used by departments that have none."
        />
        <fieldset>
          <legend className="mb-1 text-sm font-medium">Days</legend>
          <div className="flex flex-wrap gap-1.5">
            {WEEKDAYS.map((d, i) => (
              <button
                key={d}
                type="button"
                aria-pressed={days.includes(i)}
                onClick={() => toggle(i)}
                className={cx("min-h-10 min-w-11 rounded-md border text-sm font-semibold", days.includes(i) ? "border-action bg-action text-white" : "border-line bg-surface")}
              >
                {d}
              </button>
            ))}
          </div>
        </fieldset>
        <div className="grid grid-cols-2 gap-3">
          <TextInput label="Starts" type="time" value={start} onChange={(e) => setStart(e.target.value)} required />
          <TextInput label="Ends" type="time" value={end} onChange={(e) => setEnd(e.target.value)} required />
        </div>
        <p className="text-[13px] text-muted">Shifts must start and end on the same day.</p>
        {error && <Notice tone="crit">{error}</Notice>}
        <div className="flex justify-end gap-2">
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy}>
            {initial ? "Save schedule" : "Add schedule"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
