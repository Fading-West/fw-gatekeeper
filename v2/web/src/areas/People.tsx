// /people (workers) and /people?tab=schedules.
import { departmentLabel } from "../../../domain/workerFields";
import { useMutation, useQuery } from "convex/react";
import { type ClipboardEvent, type FormEvent, useEffect, useRef, useState } from "react";
import type { PendingEnrollmentView, WorkerRow } from "../../../domain";
import { api } from "../convex";
import { isList, setImportDraft } from "../lib/importDraft";
import { Link, navigate, setQuery, useLocation } from "../lib/router";
import { useNow, useSession } from "../lib/session";
import { formatDateTime } from "../lib/time";
import { Boundary, Button, Confirm, cx, Dialog, Empty, List, Loading, Notice, PageHeader, Pill, Section, TextInput, type Tone, useRun } from "../ui";
import { BulkDeactivate } from "./BulkDeactivate";
import { InitialImport } from "./InitialImport";
import { Schedules } from "./Schedules";
import { matchesWorker } from "./workerFilter";

export function faceStatus(w: Pick<WorkerRow, "active" | "enrolled" | "needsReenroll" | "biometricsPurgedAt">): { text: string; tone: Tone } {
  if (!w.active) return { text: "Inactive", tone: "info" };
  if (import.meta.env.FWG_FACE_MODELS !== "ready" && !w.enrolled) return { text: "Manual punch", tone: "info" };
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
      {tab === "workers" && <InitialImport />}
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
  const { canEdit, isAdmin, me } = useSession();
  const { query } = useLocation();
  const enrollmentEnabled = import.meta.env.FWG_FACE_MODELS === "ready";
  const filter = query.get("show");
  const show: Show = filter === "inactive" || (enrollmentEnabled && filter === "needs_face") ? filter : "all";
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const rows = useQuery(api.workers.list, { includeInactive: isAdmin && show === "inactive" ? true : undefined });
  const visible = (rows ?? []).filter(w => matchesWorker(w, search, show));
  const needFace = (rows ?? []).filter((w) => w.active && (!w.enrolled || w.needsReenroll)).length;
  const chips: [Show, string][] = [["all", "Everyone"]];
  if (enrollmentEnabled) chips.push(["needs_face", `Needs a face (${rows ? needFace : "…"})`]);
  if (isAdmin) chips.push(["inactive", "Inactive"]);

  return (
    <>
      {canEdit && (
        <Boundary label="Kiosk enrollments waiting for approval didn't load.">
          <PendingEnrollments />
        </Boundary>
      )}
      <div className="mb-3 flex flex-col gap-2">
        <div role="group" aria-label="Show" className="flex flex-wrap gap-1.5">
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
        <div className="flex flex-wrap gap-2">
          <label className="min-w-40 basis-full sm:basis-auto sm:flex-1 sm:w-56">
            <span className="sr-only">Search workers</span>
            <input
              type="search"
              placeholder="Search name, ID, department"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="min-h-10 w-full rounded-md border border-line bg-surface px-3 text-sm"
            />
          </label>
          {isAdmin && show !== "inactive" && (
            <BulkDeactivate key={me?.memberId} search={search} needsFace={show === "needs_face"} />
          )}
          {canEdit && enrollmentEnabled && needFace > 0 && (
            <Button onClick={() => navigate("/people/enroll")} className="flex-1 sm:flex-none">
              Enroll faces
            </Button>
          )}
          {canEdit && (
            <>
              <Button onClick={() => navigate("/people/import")} aria-label="Import workers" className="flex-1 sm:flex-none">
                Import
              </Button>
              <Button variant="primary" onClick={() => setAdding(true)} className="flex-1 sm:flex-none">
                Add worker
              </Button>
            </>
          )}
        </div>
      </div>
      {rows === undefined ? (
        <Loading rows={6} label="Loading workers" />
      ) : rows.length === 0 && show === "all" ? (
        <Empty title="No workers yet.">
          {canEdit ? (
            <>
              Add the first worker, or{" "}
              <Link href="/people/import" className="font-semibold text-action underline">
                import a list from Excel
              </Link>
              .
            </>
          ) : (
            "An admin or supervisor can add workers."
          )}
        </Empty>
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
                    <p className="break-words text-[13px] text-muted">
                      {departmentLabel(w.department)}
                      {w.employeeId ? `, ID ${w.employeeId}` : `, worker ${w.workerId}`}
                    </p>
                  </div>
                  {f.tone !== "ok" && <Pill tone={f.tone}>{f.text}</Pill>}
                </Link>
              </li>
            );
          })}
        </List>
      )}
      {adding && <AddWorker onClose={() => setAdding(false)} departments={[...new Set((rows ?? []).map((w) => w.department))].sort()} />}
    </>
  );
}

/** Kiosk enrollments wait here until a member other than the PIN's owner approves them (R-PIN-04). Hidden when empty. */
function PendingEnrollments() {
  const rows = useQuery(api.kioskEnrollments.list, {});
  if (!rows?.length) return null;
  return (
    <Section title="Kiosk enrollments to approve" aside="Faces saved at a kiosk work only after approval.">
      <List>
        {rows.map((p) => (
          <PendingRow key={p.pendingId} p={p} />
        ))}
      </List>
    </Section>
  );
}

function PendingRow({ p }: { p: PendingEnrollmentView }) {
  const { tz } = useSession();
  const now = useNow();
  const approve = useMutation(api.kioskEnrollments.approve);
  const reject = useMutation(api.kioskEnrollments.reject);
  const [decision, setDecision] = useState<"approve" | "reject" | null>(null);
  const expired = p.expiresAt <= now;
  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2 text-[15px] font-medium">
          {p.workerId && !p.isNew ? (
            <Link href={`/people/${p.workerId}`} className="text-action hover:underline">
              {p.name}
            </Link>
          ) : (
            p.name
          )}
          <Pill tone={p.isNew ? "action" : "info"}>{p.isNew ? "New worker" : "New face"}</Pill>
          {expired && <Pill tone="warn">Expired</Pill>}
        </p>
        <p className="text-[13px] text-muted">
          {departmentLabel(p.department)}
          {p.employeeId && `, ID ${p.employeeId}`}. Saved at {p.kioskName} by {p.supervisorName}, {formatDateTime(p.submittedAt, tz)}.
          {!p.canApprove && !expired && (p.needsRecapture
            ? " The original target cannot be verified. Reject and capture again."
            : " Someone else must approve it, because your PIN was used.")}
        </p>
        <p className="break-all text-sm">
          {p.workerId && <>Worker {p.workerId} · </>}Reference {p.pendingId}
        </p>
      </div>
      <div className="flex gap-2">
        {p.canApprove && !expired && (
          <Button variant="primary" onClick={() => setDecision("approve")}>Approve</Button>
        )}
        <Button onClick={() => setDecision("reject")}>{expired ? "Remove" : "Reject"}</Button>
      </div>
      <Confirm
        open={decision === "approve" && p.canApprove && !expired}
        onClose={() => setDecision(null)}
        title={p.isNew ? `Create a new worker for ${p.name}?` : `Replace the face for ${p.name}?`}
        body={<span className="break-words">
          Verify the person with the submitting supervisor and match kiosk reference {p.pendingId}.
          {p.workerId ? ` Confirm worker ${p.workerId}.` : " Check the existing roster for namesakes before creating another record."}
          {" "}If you cannot verify both, cancel.
        </span>}
        confirmLabel="Identity and reference verified"
        onConfirm={() => approve({ pendingId: p.pendingId, identityVerified: true })}
      />
      <Confirm
        open={decision === "reject"}
        onClose={() => setDecision(null)}
        title={`Reject ${p.name}'s face (reference ${p.pendingId})?`}
        body={p.isNew ? "The face scans are deleted and the worker is not added." : "The face scans are deleted. Nothing about the worker changes."}
        confirmLabel="Reject"
        danger
        onConfirm={() => reject({ pendingId: p.pendingId })}
      />
    </li>
  );
}

export function DepartmentInput({ value, onChange, departments }: { value: string; onChange: (v: string) => void; departments: string[] }) {
  return (
    <>
      <TextInput label="Department (optional)" list="departments" value={value} onChange={(e) => onChange(e.target.value)} hint="If blank, only a default schedule can apply." />
      <datalist id="departments">
        {departments.filter(d => d?.trim()).map((d) => (
          <option key={d} value={d} />
        ))}
      </datalist>
    </>
  );
}

function AddWorker({ onClose, departments }: { onClose: () => void; departments: string[] }) {
  const create = useMutation(api.workers.create);
  const enroll = import.meta.env.FWG_FACE_MODELS === "ready";
  const [name, setName] = useState("");
  const [employeeId, setEmployeeId] = useState("");
  const [department, setDepartment] = useState("");
  const [added, setAdded] = useState<string[]>([]);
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
  /** "open": add, then open the worker (face scan first when enrollment is available). "another": add and stay, keeping the department for the next person. */
  const save = async (then: "open" | "another") => {
    if (!name.trim()) return setError("Enter a name.");
    const res = await run(() => create({ name: name.trim(), employeeId: employeeId.trim() || undefined, department: department.trim() }));
    if (!res || closed.current) return;
    if (then === "open") {
      close();
      navigate(`/people/${res.workerId}${enroll ? "?enroll=1" : ""}`);
    } else {
      setAdded((a) => [...a, name.trim()]);
      setName("");
      setEmployeeId("");
    }
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    return save("open");
  };
  // Several names pasted at once: hand them to the import preview instead of squeezing them into one name.
  const pasteList = (e: ClipboardEvent<HTMLInputElement>) => {
    const text = e.clipboardData.getData("text");
    if (!isList(text)) return;
    e.preventDefault();
    setImportDraft({ text, department: department.trim() });
    close();
    navigate("/people/import");
  };
  return (
    <Dialog open onClose={close} title="Add a worker">
      <form onSubmit={submit} className="flex flex-col gap-4">
        {added.length > 0 && (
          <Notice tone="ok">
            {`Added ${added.length === 1 ? added[0] : `${added.length} workers (last: ${added[added.length - 1]})`}.${enroll ? " Enroll faces from People when ready." : ""}`}
          </Notice>
        )}
        <TextInput
          key={added.length}
          label="Full name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onPaste={pasteList}
          required
          autoFocus
          hint={
            <>
              Adding many people?{" "}
              <Link href="/people/import" onClick={close} className="font-semibold text-action underline">
                Paste a list or import a spreadsheet
              </Link>
              .
            </>
          }
        />
        <TextInput label="Employee ID (optional)" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} autoCapitalize="characters" />
        <DepartmentInput value={department} onChange={setDepartment} departments={departments} />
        {error && <Notice tone="crit">{error}</Notice>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button onClick={close}>{added.length ? "Done" : "Cancel"}</Button>
          <Button busy={busy} onClick={() => save("another")}>
            Save and add another
          </Button>
          <Button type="submit" variant="primary" busy={busy}>
            {enroll ? "Add and enroll face" : "Add worker"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
