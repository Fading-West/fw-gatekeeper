// /people (workers) and /people?tab=schedules.
import { useMutation, useQuery } from "convex/react";
import { type FormEvent, useState } from "react";
import type { WorkerRow } from "../../../domain";
import { api } from "../convex";
import { Link, navigate, setQuery, useLocation } from "../lib/router";
import { useSession } from "../lib/session";
import { Boundary, Button, cx, Dialog, Empty, List, Loading, Notice, PageHeader, Pill, TextInput, type Tone, useRun } from "../ui";
import { Schedules } from "./Schedules";

export function faceStatus(w: Pick<WorkerRow, "active" | "enrolled" | "needsReenroll" | "biometricsPurgedAt">): { text: string; tone: Tone } {
  if (!w.active) return { text: "Inactive", tone: "info" };
  if (w.needsReenroll) return { text: "Re-enroll face", tone: "warn" };
  if (w.enrolled) return { text: "Face enrolled", tone: "ok" };
  return { text: w.biometricsPurgedAt ? "Face data deleted" : "No face yet", tone: "warn" };
}

export default function People() {
  const { query } = useLocation();
  const tab = query.get("tab") === "schedules" ? "schedules" : "workers";
  return (
    <div>
      <PageHeader title="People" />
      <div role="tablist" aria-label="People" className="mb-4 flex gap-1 border-b border-line">
        {(
          [
            ["workers", "Workers"],
            ["schedules", "Schedules"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            type="button"
            aria-selected={tab === id}
            onClick={() => setQuery({ tab: id === "workers" ? null : id, q: null, show: null })}
            className={cx("-mb-px border-b-2 px-3 py-2 text-[15px] font-semibold", tab === id ? "border-action text-action" : "border-transparent text-muted hover:text-ink")}
          >
            {label}
          </button>
        ))}
      </div>
      <Boundary>{tab === "workers" ? <Workers /> : <Schedules />}</Boundary>
    </div>
  );
}

type Show = "all" | "needs_face" | "inactive";

function Workers() {
  const { canEdit, isAdmin } = useSession();
  const { query } = useLocation();
  const show = (query.get("show") as Show) || "all";
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const rows = useQuery(api.workers.list, { includeInactive: isAdmin && show === "inactive" ? true : undefined });
  const q = search.trim().toLowerCase();
  const visible = (rows ?? []).filter((w) => {
    if (show === "needs_face" && !(w.active && (!w.enrolled || w.needsReenroll))) return false;
    if (show === "inactive" && w.active) return false;
    return !q || w.name.toLowerCase().includes(q) || w.department.toLowerCase().includes(q) || (w.employeeId ?? "").toLowerCase().includes(q);
  });
  const needFace = (rows ?? []).filter((w) => w.active && (!w.enrolled || w.needsReenroll)).length;
  const chips: [Show, string][] = [["all", "Everyone"], ["needs_face", `Needs a face (${rows ? needFace : "…"})`]];
  if (isAdmin) chips.push(["inactive", "Inactive"]);

  return (
    <>
      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center">
        <div role="group" aria-label="Show" className="flex gap-1.5">
          {chips.map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={show === id}
              onClick={() => setQuery({ show: id === "all" ? null : id })}
              className={cx("rounded-full border px-3 py-1 text-sm font-medium", show === id ? "border-action bg-action text-white" : "border-line bg-surface hover:border-ink/40")}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex gap-2 sm:ml-auto">
          <label className="flex-1 sm:w-56">
            <span className="sr-only">Search workers</span>
            <input
              type="search"
              placeholder="Search name, ID, department"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="min-h-10 w-full rounded-md border border-line bg-surface px-3 text-sm"
            />
          </label>
          {canEdit && (
            <Button variant="primary" onClick={() => setAdding(true)}>
              Add worker
            </Button>
          )}
        </div>
      </div>
      {rows === undefined ? (
        <Loading rows={6} label="Loading workers" />
      ) : rows.length === 0 && show === "all" ? (
        <Empty title="No workers yet.">{canEdit ? "Add the first worker, then enroll their face." : "An admin or supervisor can add workers."}</Empty>
      ) : visible.length === 0 ? (
        <Empty title="No workers match." />
      ) : (
        <List>
          {visible.map((w) => {
            const f = faceStatus(w);
            return (
              <li key={w.workerId}>
                <Link href={`/people/${w.workerId}`} className="flex items-center gap-3 px-4 py-2.5 no-underline hover:bg-paper">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[15px] font-medium">{w.name}</p>
                    <p className="truncate text-[13px] text-muted">
                      {w.department}
                      {w.employeeId && `, ID ${w.employeeId}`}
                    </p>
                  </div>
                  {f.tone !== "ok" && <Pill tone={f.tone}>{f.text}</Pill>}
                </Link>
              </li>
            );
          })}
        </List>
      )}
      <AddWorker open={adding} onClose={() => setAdding(false)} departments={[...new Set((rows ?? []).map((w) => w.department))].sort()} />
    </>
  );
}

export function DepartmentInput({ value, onChange, departments }: { value: string; onChange: (v: string) => void; departments: string[] }) {
  return (
    <>
      <TextInput label="Department" list="departments" value={value} onChange={(e) => onChange(e.target.value)} required hint="Schedules are matched by department." />
      <datalist id="departments">
        {departments.map((d) => (
          <option key={d} value={d} />
        ))}
      </datalist>
    </>
  );
}

function AddWorker({ open, onClose, departments }: { open: boolean; onClose: () => void; departments: string[] }) {
  const create = useMutation(api.workers.create);
  const [name, setName] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [department, setDepartment] = useState("");
  const { run, busy, error, setError } = useRun();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !department.trim()) return setError("Enter a name and a department.");
    const res = await run(() => create({ name: name.trim(), employeeId: employeeId.trim() || undefined, department: department.trim() }));
    if (res) {
      onClose();
      navigate(`/people/${res.workerId}?enroll=1`);
    }
  };
  return (
    <Dialog open={open} onClose={onClose} title="Add a worker">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <TextInput label="Full name" value={name} onChange={(e) => setName(e.target.value)} required autoFocus />
        <TextInput label="Employee ID (optional)" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} autoCapitalize="characters" />
        <DepartmentInput value={department} onChange={setDepartment} departments={departments} />
        {error && <Notice tone="crit">{error}</Notice>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy}>
            Add and enroll face
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
