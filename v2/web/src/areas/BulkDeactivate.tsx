import { useMutation, useQuery } from "convex/react";
import { useLayoutEffect, useRef, useState } from "react";
import type { WorkerRow } from "../../../domain";
import { departmentLabel } from "../../../domain/workerFields";
import { api } from "../convex";
import { apiError, errorText } from "../lib/errors";
import { Button, Dialog, Loading, Notice } from "../ui";
import { matchesWorker } from "./workerFilter";

type Candidate = WorkerRow & { rosterSequence: number };
type Options = { search: string; needsFace: boolean };
type Outcome = "deactivated" | "inactive" | "missing" | "changed" | "unknown" | "failed" | "unsent";
type Attempt = { outcome: Outcome; message?: string };
type History = Map<Candidate["workerId"], Attempt[]>;
const label: Record<Outcome, string> = {
  deactivated: "Deactivation committed",
  inactive: "Already inactive · skipped",
  missing: "Unavailable · skipped",
  changed: "Changed · select again",
  unknown: "Outcome unknown · check status",
  failed: "Failed",
  unsent: "Not sent",
};
const count = (n: number) => n === 1 ? "1 worker" : `${n} workers`;

function Identity({ worker: w, selected }: { worker: Candidate; selected: boolean }) {
  return (
    <span className="block min-w-0 text-sm wrap-anywhere">
      <span className="block font-semibold">{w.name}</span>
      <span className="block text-muted">{departmentLabel(w.department)} · {w.employeeId ? `Employee ID ${w.employeeId}` : "No employee ID"}</span>
      <span className="block">Internal worker ID <code className="select-all">{w.workerId}</code></span>
      <span className="block">{selected ? "Selected" : "Current"} roster version <code>{w.rosterSequence}</code></span>
    </span>
  );
}

export function BulkDeactivate(props: Options) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Deactivate workers</Button>
      {open && <Selection {...props} close={() => setOpen(false)} />}
    </>
  );
}

function Selection({ search, needsFace, close }: Options & { close: () => void }) {
  const rows = useQuery(api.workers.list, { includeInactive: true });
  const deactivate = useMutation(api.workers.deactivateReviewed);
  const [filter, setFilter] = useState(search);
  const [phase, setPhase] = useState<"pick" | "review" | "running" | "results">("pick");
  const [selected, setSelected] = useState<Candidate[]>([]);
  // After the first confirmation, never replace the original selection. Each
  // retry reviews a frozen subset, while results remain keyed to the original IDs.
  const [subset, setSubset] = useState<Candidate[] | null>(null);
  const [history, setHistory] = useState<History>(new Map());
  const [processed, setProcessed] = useState(0);
  const [error, setError] = useState("");
  const [stopping, setStopping] = useState(false);
  const running = useRef(false);
  const stop = useRef(false);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const current = new Map(rows?.map(w => [w.workerId, w]));
  const selectedIds = new Set(selected.map(w => w.workerId));
  const show = needsFace ? "needs_face" : "all";
  const active = (rows ?? []).filter(w => matchesWorker(w, "", show));
  const ready = active.every(w => Number.isSafeInteger(w.rosterSequence));
  const shown = active.filter((w): w is Candidate => w.rosterSequence !== undefined && matchesWorker(w, filter, show));
  const unselected = shown.filter(w => !selectedIds.has(w.workerId));
  const hidden = selected.length - (shown.length - unselected.length);
  function stale(w: Candidate) {
    const now = current.get(w.workerId);
    if (!now) return "Unavailable";
    if (!now.active) return "Already inactive";
    if (now.rosterSequence !== w.rosterSequence) return "Changed since selection";
    return null;
  }
  const targets = subset ?? selected;
  const unchanged = targets.filter(w => !stale(w));
  const blocked = targets.length - unchanged.length;
  const latest = (w: Candidate) => history.get(w.workerId)?.at(-1)?.outcome;
  const retry = selected.filter(w => {
    const last = latest(w);
    return (last === "unknown" || last === "failed" || last === "unsent") && !stale(w);
  });
  const busy = phase === "running";
  const done = phase === "results";
  const waiting = new Set(busy ? targets.slice(processed).map(w => w.workerId) : []);
  const committed = selected.filter(w => latest(w) === "deactivated").length;
  const skipped = selected.filter(w => latest(w) === "inactive").length;
  const activeNow = selected.filter(w => current.get(w.workerId)?.active).length;
  const inactiveNow = selected.filter(w => current.get(w.workerId)?.active === false).length;
  const unavailable = selected.length - activeNow - inactiveNow;
  const uncertain = selected.some(w => history.get(w.workerId)?.some(a => a.outcome === "unknown"));
  const changedAfter = selected.filter(w => {
    const last = latest(w);
    return (last === "deactivated" || last === "inactive") && current.get(w.workerId)?.active;
  });

  async function confirm() {
    if (phase !== "review" || running.current || !rows || blocked || !targets.length) return;
    running.current = true;
    stop.current = false;
    setStopping(false);
    setProcessed(0);
    setError("");
    setPhase("running");
    const next = new Map(history);
    function record(w: Candidate, attempt: Attempt) {
      next.set(w.workerId, [...(next.get(w.workerId) ?? []), attempt]);
    }
    let completed = 0;
    for (const w of targets) {
      if (!mounted.current) return;
      if (stop.current) break;
      try {
        const outcome = await deactivate({ workerId: w.workerId, expectedRosterSequence: w.rosterSequence });
        if (!mounted.current) return;
        record(w, { outcome });
      } catch (e) {
        if (!mounted.current) return;
        const message = errorText(e);
        record(w, { outcome: apiError(e) ? "failed" : "unknown", message });
        completed++;
        setError(message);
        break;
      }
      setHistory(new Map(next));
      setProcessed(++completed);
    }
    if (!mounted.current) return;
    for (const w of targets.slice(completed)) record(w, { outcome: "unsent" });
    setHistory(next);
    setSubset(null);
    setPhase("results");
    running.current = false;
  }

  const title = phase === "pick" ? "Select workers to deactivate" : done ? "Deactivation results"
    : busy ? "Deactivating workers" : `Review ${count(targets.length)}`;
  function back() {
    setPhase(subset ? "results" : "pick");
    setSubset(null);
  }
  function dismiss() {
    if (running.current) return;
    if (subset) back();
    else close();
  }
  return (
    <Dialog open busy={busy} title={title} onClose={dismiss}>
      <div className="flex flex-col gap-3">
        {phase === "pick" ? (
          <>
            <input type="search" aria-label="Filter active workers" placeholder="Search name, ID, department"
              className="min-h-10 w-full rounded-md border border-line px-3 text-sm"
              value={filter} onChange={e => setFilter(e.target.value)} />
            <p className="text-sm text-muted">
              {needsFace ? "Only active workers who need a face are shown." : "Only active workers are shown."}
              {" "}Selections stay checked across searches.
            </p>
            {!rows ? <Loading /> : !ready ? <Notice tone="crit">Worker versions are unavailable. Reload before trying again.</Notice> : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <Button disabled={!unselected.length} onClick={() => setSelected([...selected, ...unselected])}>
                    Select shown ({shown.length})
                  </Button>
                  <Button variant="quiet" disabled={!selected.length} onClick={() => setSelected([])}>Clear all</Button>
                </div>
                <ul className="max-h-[38dvh] divide-y divide-line overflow-y-auto rounded-lg border border-line">
                  {!shown.length && <li className="p-3 text-sm text-muted">No matching active workers.</li>}
                  {shown.map(w => (
                    <li key={w.workerId}>
                      <label className="flex cursor-pointer items-center gap-3 p-3 hover:bg-paper has-checked:bg-action/5">
                        <input type="checkbox" className="size-5 shrink-0 accent-action" checked={selectedIds.has(w.workerId)}
                          onChange={e => setSelected(e.target.checked ? [...selected, w] : selected.filter(s => s.workerId !== w.workerId))} />
                        <Identity worker={w} selected={false} />
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <p role="status" className="text-sm font-medium">{selected.length} selected{hidden > 0 && ` · ${hidden} outside this view`}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button onClick={close}>Cancel</Button>
              <Button variant="primary" disabled={!rows || !ready || !selected.length} onClick={() => setPhase("review")}>
                Review selection
              </Button>
            </div>
          </>
        ) : (
          <>
            {done ? (
              <>
                <p role="status" className="text-sm font-semibold">Original selection · {count(selected.length)}<br />
                  Actions · {committed} committed · {skipped} already inactive · {selected.length - committed - skipped} unresolved<br />
                  Current roster · {activeNow} active · {inactiveNow} inactive · {unavailable} unavailable</p>
                {!!changedAfter.length && <Notice tone="crit">{count(changedAfter.length)} shown as active after a deactivation or inactive response. Check the latest roster and audit before any new action.</Notice>}
                {uncertain && <p className="text-sm text-warn">A request went unconfirmed. Check the audit history, even if the worker now appears inactive.</p>}
                {error && <Notice tone="crit">{error} Processing stopped. Check each result before retrying.</Notice>}
                {!!retry.length && <p className="text-sm text-muted">Only unchanged, active workers with failed, unconfirmed or unsent requests can be retried.</p>}
              </>
            ) : busy ? (
              <p role="status" className="text-sm">{processed} of {targets.length} processed. Stay on this page until the results appear.</p>
            ) : (
              <>
                {subset && <p className="text-sm font-semibold">Retry only · {targets.length} of {selected.length} originally selected. Back returns to all results.</p>}
                <p className="text-sm font-medium">Compare each internal worker ID and selected roster version with the approved list before confirming.</p>
                <p className="text-sm">Kiosks stop recognizing these workers after their next update. History and face data stay on file. You can reactivate workers individually.</p>
                <p className="text-sm text-muted">Each worker is processed separately. If a request fails, earlier changes stay in place.</p>
                <p className="text-sm text-warn">If an initial import is under review, stop here. Changing a worker blocks automatic import rollback, even after reactivation.</p>
                {!!blocked && <Notice tone="crit">{subset ? "The retry selection changed. Return to results and review again." : `Remove ${count(blocked)} marked below before confirming. Select changed workers again to review their new details.`}</Notice>}
              </>
            )}
            <ul key={phase} className="max-h-[40dvh] divide-y divide-line overflow-y-auto rounded-lg border border-line">
              {(done || busy ? selected : targets).map(w => {
                const attempts = history.get(w.workerId) ?? [];
                const now = current.get(w.workerId);
                const changed = stale(w);
                const pending = waiting.has(w.workerId);
                return (
                  <li key={w.workerId} className="px-3 py-2">
                    <Identity worker={w} selected />
                    {(changed || done || busy) && (
                      <p className="text-sm text-muted">
                        Current roster version <code>{Number.isSafeInteger(now?.rosterSequence) ? now?.rosterSequence : "unavailable"}</code>
                      </p>
                    )}
                    {done || busy ? (
                      <>
                        {attempts.map(({ outcome, message }, index) => (
                          <p key={index} className={`mt-1 text-sm font-medium ${outcome === "deactivated" ? "text-ok" : "text-warn"}`}>
                            Attempt {index + 1} · {label[outcome]}{message && ` · ${message}`}
                          </p>
                        ))}
                        {pending && <p className="text-sm text-muted">Waiting for result</p>}
                        <p className="text-xs text-muted">Current roster · {!now ? "Unavailable" : !now.active ? "Inactive" :
                          now.rosterSequence !== w.rosterSequence ? "Active · version changed" : "Active"}</p>
                      </>
                    ) : changed && <p className="mt-1 text-sm font-medium text-warn">{changed}</p>}
                  </li>
                );
              })}
            </ul>
            <div className="flex flex-wrap justify-end gap-2">
              {done ? (
                <>
                  <Button onClick={close}>Done</Button>
                  {!!retry.length && <Button variant="primary" onClick={() => { setSubset(retry); setPhase("review"); }}>
                    Review retry ({retry.length})
                  </Button>}
                </>
              ) : busy ? (
                <Button disabled={stopping} onClick={() => { stop.current = true; setStopping(true); }}>
                  {stopping ? "Stopping…" : "Stop after this worker"}
                </Button>
              ) : (
                <>
                  <Button onClick={back}>Back</Button>
                  {!subset && <Button onClick={close}>Cancel</Button>}
                  {!!blocked && !subset && <Button onClick={() => { setSelected(unchanged); back(); }}>Remove marked ({blocked})</Button>}
                  {!blocked && <Button variant="danger" onClick={confirm}>Deactivate {count(targets.length)}</Button>}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
