import { useQuery } from "convex/react";
import { useState, type ReactNode } from "react";
import { C, type CloseoutView, type FactoryDate, type PunchRow } from "../../../../domain";
import { sha256HexSync } from "../../../../domain/digest";
import type { WarningReason } from "../../../../domain/reviewWarnings";
import { api } from "../../convex";
import { Link, withQuery } from "../../lib/router";
import { useSession } from "../../lib/session";
import { addDays, formatDate, formatDateTime, plural } from "../../lib/time";
import { Boundary, Button } from "../../ui";
import { evidenceNotice } from "./evidence";

// Trust the signed digest comparison. Equal counts can hide different evidence.
export function EvidenceBanner({ day }: { day: Pick<CloseoutView, "date" | "status" | "evidence"> }) {
  const e = day.evidence;
  const notice = evidenceNotice(e);
  if (day.status !== "completed" || (e.status === "unchanged" && !notice)) return null;
  const missing = e.status === "not_applicable" && !e.reason;
  return (
    <aside role="status" className="mb-3 rounded-lg border border-crit/40 border-l-4 border-l-crit bg-crit-bg px-4 py-3 text-sm">
      <h2 className="font-bold text-crit">
        {e.status === "changed" ? "Attendance changed after sign-off" : missing ? "Signed evidence unavailable" : "Hours verification limited"} · {formatDate(day.date)}
      </h2>
      {notice && !missing && <p className="mt-1">{notice}</p>}
      {e.status === "changed" && (
        <p className="mt-1">Signed → current · Scans {e.signed.punches} → {e.current.punches} · Corrections {e.signed.corrections} → {e.current.corrections} · Overnight exits {e.signed.crossDay} → {e.current.crossDay}</p>
      )}
      {e.status === "changed" && e.signed.punches === e.current.punches && e.signed.corrections === e.current.corrections && e.signed.crossDay === e.current.crossDay && (
        <p>The counts match, but the underlying records changed. Check the hours and any overnight scans.</p>
      )}
      <p className="mt-1">The day remains signed. Check the evidence before using these hours.</p>
      <div className="mt-2 flex flex-wrap gap-x-5 gap-y-2 font-semibold">
        <Link href={withQuery("/review", { date: day.date, panel: "closeout" })}>Review sign-off</Link>
        <Link href={withQuery("/records", { date: day.date })}>Inspect scans</Link>
      </div>
    </aside>
  );
}

function CheckDay({ date }: { date: FactoryDate }) {
  const day = useQuery(api.closeouts.get, { date });
  return day ? <EvidenceBanner day={day} /> : <p role="status">Checking signed evidence for {formatDate(date)}…</p>;
}

export function SignedDays({ from, to, selected }: { from: string; to: string; selected?: string }) {
  // Fetch the full comparison only for signed days and the current selection.
  const days = useQuery(api.closeouts.list, { from, to });
  const dates = new Set(selected ? [selected] : []);
  for (const d of days ?? []) if (d.status === "completed") dates.add(d.date);
  return <>
    {!days && <p role="status">Checking signed days…</p>}
    {[...dates].map(date => (
      <Boundary key={date} label={`Could not verify sign-off for ${formatDate(date)}.`}>
        <CheckDay date={date} />
      </Boundary>
    ))}
  </>;
}

const labels: Record<WarningReason, string> = {
  clock: "Clock in doubt",
  tie: "Same timestamp",
  quickRepeat: `Same direction less than ${C.recognition.debounceMinutes} minutes apart`,
  repeat: "Same direction at different kiosks",
  short: "Short interval between opposite scans",
};

// A/B describe one ordered pair only. A link cannot supply a kiosk name or assign a label.
// Recheck the authorized page and both references in case uploads or edits changed adjacency.
function fingerprint(first: string, second: string, target?: string) {
  // Original links have no target. They can still identify the pair only.
  return sha256HexSync(JSON.stringify(target ? [first, second, target] : [first, second]));
}

export function PairContext({ token, date, workerId, rows, children }: {
  token: string; date: FactoryDate; workerId: string; rows: PunchRow[];
  children: (labels: ReadonlyMap<string, string>, selected?: string) => ReactNode;
}) {
  const key = /^([01])\.(\d{1,4})\.([a-f0-9]{64})$/.exec(token);
  const page = useQuery(api.records.reviewWarnings, key ? {
    date: key[1] === "1" ? addDays(date, 1) : date, offset: Number(key[2]),
  } : "skip");
  const match = key && page?.status === "ready" ? page.rows
    .filter(row => row.workerId === workerId && row.first.ref && row.second.ref)
    .flatMap(row => [row.first, row.second, undefined].map(selected => ({ row, selected })))
    .find(({ row, selected }) => fingerprint(row.first.ref, row.second.ref, selected?.ref) === key[3])
    : undefined;
  const labels = new Map<string, string>();
  const selected = match?.selected;
  if (match && (!selected || selected.date === date)) {
    const pair = match.row;
    for (const [i, event] of [pair.first, pair.second].entries()) {
      if (event.date !== date) continue;
      const scan = rows.find(p => p.ref === event.ref);
      if (!scan || scan.voided || scan.workerId !== workerId || scan.factoryDate !== date ||
          scan.occurredAt !== event.at || scan.type !== event.type || scan.kioskName !== event.name) {
        labels.clear();
        break;
      }
      labels.set(event.ref, i ? "B" : "A");
    }
  }
  return <>
    <p className="mb-2 text-sm text-muted" role="status">
      {labels.size ? "A and B identify kiosks only within this linked pair."
        : key && !page ? "Checking the linked pair…" : "Could not verify this pair. Check Review again."}
    </p>
    {children(labels, labels.size ? selected?.ref : undefined)}
  </>;
}

function Pairs({ date }: { date: string }) {
  const { tz } = useSession();
  const [page, setPage] = useState<{ offset: number; revision?: string; invalid?: boolean }>({ offset: 0 });
  const data = useQuery(api.records.reviewWarnings, { date, offset: page.offset });
  if (!data) return <p role="status">Checking scans across kiosks…</p>;
  if (data.status !== "ready") return <p className="mb-3 text-warn" role="status">
    {data.status === "limit" ? "Too many records for the prototype. Check the scan log manually." : "Cross-kiosk checks are disabled on this backend."}
  </p>;
  // Pin multi-page results, including live updates while still on page one.
  if (!data.revision) return <p role="status">Could not verify the warning list. Check the scan log manually.</p>;
  if (!page.revision && data.total > data.size) setPage({ offset: 0, revision: data.revision });
  // A void followed by a reversal can restore the original hash. Once a mismatch
  // has been observed, only a restart or a different date may discard it.
  const mismatch = page.revision && page.revision !== data.revision;
  if (mismatch && !page.invalid) setPage({ ...page, invalid: true });
  if (page.invalid || mismatch) return (
    <div className="mb-4 text-warn" role="status">
      <p>Scans changed during review. Start again to check every pair.</p>
      <Button onClick={() => setPage({ offset: 0 })}>Restart review</Button>
    </div>
  );
  if (!data.total) return null;
  return (
    <section className="mb-4 rounded-lg border border-warn/40 bg-warn-bg px-4 py-3 text-sm" aria-label="Cross-kiosk warnings">
      <h2 className="font-bold text-warn">Check scans across kiosks · {formatDate(date)} · {plural(data.total, "pair")}</h2>
      <p className="mt-1">Advisory only. Confirm what happened before correcting a scan. Short trips can be valid.</p>
      <ul className="mt-2 max-h-80 divide-y divide-warn/20 overflow-y-auto">
        {data.rows.map((row, index) => (
          <li className="py-2" key={row.ref}>
            <p className="font-semibold">Pair {data.offset + index + 1} · {row.workerName} · {labels[row.reason]} · {(row.second.at - row.first.at) / 1000} s apart</p>
            {[row.first, row.second].map((p, i) => (
              <div key={i} className="mt-1 flex flex-wrap items-baseline gap-x-3">
                <Link href={withQuery("/records", {
                  date: p.date, worker: row.workerId,
                  pair: row.first.ref && row.second.ref
                    ? `${p.date === date ? 0 : 1}.${data.offset}.${fingerprint(row.first.ref, row.second.ref, p.ref)}` : null,
                })}>
                  {formatDateTime(p.at, tz)} · {p.type === "in" ? "In" : "Out"} · {p.name}
                  {i ? " (B)" : " (A)"}
                </Link>
                <span className="text-xs text-muted">Received {formatDateTime(p.received, tz)}</span>
              </div>
            ))}
          </li>
        ))}
      </ul>
      {data.total > data.size && (
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <Button disabled={!data.offset} onClick={() => setPage({ ...page, offset: data.offset - data.size })}>Previous</Button>
          <span>{data.offset + 1}–{data.offset + data.rows.length} of {data.total}</span>
          <Button disabled={data.offset + data.size >= data.total} onClick={() => setPage({ ...page, offset: data.offset + data.size })}>Next</Button>
        </div>
      )}
    </section>
  );
}

export function ReviewAdvisories({ date, from, to }: { date?: string; from: string; to: string }) {
  const { canEdit } = useSession();
  return <>
    <Boundary label="Could not verify signed days."><SignedDays from={from} to={to} selected={date} /></Boundary>
    {date && canEdit && <Boundary key={date} label="Cross-kiosk check unavailable."><Pairs date={date} /></Boundary>}
  </>;
}
