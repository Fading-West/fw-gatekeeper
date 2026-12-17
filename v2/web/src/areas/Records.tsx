// /records: the day's scan log (incl. removed, manual, suspect) and the hours CSV export.
import { departmentLabel } from "../../../domain/workerFields";
import { useQuery } from "convex/react";
import { lazy, Suspense, useState } from "react";
import type { FactoryDate, HoursRow, Id, PunchRow } from "../../../domain";
import { api } from "../convex";
import { hoursCsv, hoursNote, needsReview } from "../../../domain/csv";
import { downloadCsv } from "../lib/csv";
import { useHoursRows } from "../lib/hours";
import { setQuery, useLocation } from "../lib/router";
import { useSession, useToday } from "../lib/session";
import { addDays, daysBetween, formatDate, formatDuration, formatTime } from "../lib/time";
import { rangeProblem } from "../lib/validate";
import { Boundary, Button, cx, Empty, Loading, Notice, PageHeader, Pill } from "../ui";
import { reviewEnabled, AdvisorySlot } from "./review/AdvisorySlot";
import { sourceText } from "./review/shared";

/** CONTRACT §5.5 / R-HOURS-04: records.hours accepts at most 31 days. */
const MAX_EXPORT_DAYS = 31;
const isDate = (s: string | null): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);

export default function Records() {
  const { query } = useLocation();
  const tab = query.get("tab") === "hours" ? "hours" : "scans";
  return (
    <div>
      <PageHeader title="Records" sub="Every scan exactly as the kiosks recorded it, plus corrections. Nothing is ever deleted." />
      <div role="tablist" aria-label="Records" className="mb-4 flex gap-1 border-b border-line">
        {(
          [
            ["scans", "Scans by day"],
            ["hours", "Hours export"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            role="tab"
            type="button"
            aria-selected={tab === id}
            onClick={() => setQuery({ tab: id === "scans" ? null : id })}
            className={cx("-mb-px border-b-2 px-3 py-2 text-[15px] font-semibold", tab === id ? "border-action text-action" : "border-transparent text-muted hover:text-ink")}
          >
            {label}
          </button>
        ))}
      </div>
      <Boundary>{tab === "scans" ? <Scans /> : <Hours />}</Boundary>
    </div>
  );
}

// ---------------------------------------------------------------- scans

const PairContext = import.meta.env.VITE_REVIEW_WARNINGS === "1"
  ? lazy(() => import("./review/Advisories").then(m => ({ default: m.PairContext })))
  : null;

function Scans() {
  const { canEdit } = useSession();
  const today = useToday();
  const { query } = useLocation();
  const date = isDate(query.get("date")) ? query.get("date")! : today;
  const workerId = (query.get("worker") || undefined) as Id<"workers"> | undefined;
  const pair = query.get("pair");
  const rows = useQuery(api.records.punches, { date, workerId });
  const workers = useQuery(api.workers.list, {});
  return (
    <>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm font-medium">
          Day
          <input
            type="date"
            value={date}
            max={today}
            onChange={(e) => isDate(e.target.value) && setQuery({ pair: null, date: e.target.value === today ? null : e.target.value })}
            className="min-h-10 rounded-md border border-line bg-surface px-2"
          />
        </label>
        <label className="flex w-full flex-col gap-1 text-sm font-medium sm:w-64">
          Worker
          <select value={workerId ?? ""} onChange={(e) => setQuery({ pair: null, worker: e.target.value || null })} className="min-h-10 rounded-md border border-line bg-surface px-2">
            <option value="">Everyone</option>
            {workers?.map((w) => (
              <option key={w.workerId} value={w.workerId}>
                {w.name} · {w.employeeId || w.workerId}
              </option>
            ))}
          </select>
        </label>
        {rows && <p className="pb-2 text-sm text-muted">{rows.length} scans and corrections</p>}
      </div>
      {rows === undefined ? (
        <Loading rows={6} label="Loading scans" />
      ) : rows.length === 0 ? (
        <Empty title={`No scans on ${formatDate(date)}${workerId ? " for this worker" : ""}.`} />
      ) : PairContext && canEdit && workerId && pair ? (
        <Boundary key={pair} label="Could not check the linked kiosks." fallback={<ScanTable rows={rows} />}>
          <Suspense fallback={<ScanTable rows={rows} />}>
            <PairContext token={pair} date={date} workerId={workerId} rows={rows}>
              {(labels, selected) => <ScanTable rows={rows} labels={labels} selected={selected} />}
            </PairContext>
          </Suspense>
        </Boundary>
      ) : (
        <ScanTable rows={rows} />
      )}
    </>
  );
}

function markers(p: PunchRow): { text: string; tone: "crit" | "warn" | "info" | "action" }[] {
  const out: { text: string; tone: "crit" | "warn" | "info" | "action" }[] = [];
  if (p.voided) out.push({ text: "Removed", tone: "crit" });
  if (p.source === "correction") out.push({ text: "Correction", tone: "action" });
  if (p.source === "manual") out.push({ text: "Manual", tone: "info" });
  if (p.clockSuspect) out.push({ text: "Clock in doubt", tone: "warn" });
  return out;
}

function Markers({ p, className }: { p: PunchRow; className?: string }) {
  const m = markers(p);
  if (!m.length) return null;
  return (
    <span className={cx("flex flex-wrap gap-1", className)}>
      {m.map((x) => (
        <Pill key={x.text} tone={x.tone}>
          {x.text}
        </Pill>
      ))}
    </span>
  );
}

function ScanTable({ rows, labels, selected }: { rows: PunchRow[]; labels?: ReadonlyMap<string, string>; selected?: string }) {
  const { tz } = useSession();
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface">
      <table className="w-full text-sm">
        <thead className="bg-paper text-left text-xs text-muted max-sm:sr-only">
          <tr>
            <th className="px-3 py-2 font-medium">Time</th>
            <th className="px-3 py-2 font-medium">Worker</th>
            <th className="px-3 py-2 font-medium">Scan</th>
            <th className="px-3 py-2 font-medium max-md:hidden">How</th>
            <th className="px-3 py-2 font-medium max-sm:hidden">Notes</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((p) => (
            <tr key={p.ref} className={cx(p.voided && "text-muted", selected === p.ref && "bg-action/10")}>
              <td className={cx("px-3 py-2 align-top font-semibold whitespace-nowrap", p.voided && "line-through")}>{formatTime(p.occurredAt, tz)}</td>
              <td className="px-3 py-2 align-top">
                <span className="font-medium">{p.workerName}</span>
                <span className="block text-xs text-muted">{departmentLabel(p.department)} · {p.employeeId || p.workerId}</span>
                {selected === p.ref && <span className="block font-bold text-action">Linked scan</span>}
                {labels?.has(p.ref) && <span className="block font-semibold text-action">Kiosk ({labels.get(p.ref)})</span>}
                <span className="block text-xs text-muted md:hidden">{howText(p)}</span>
                <Markers p={p} className="mt-1 sm:hidden" />
              </td>
              <td className={cx("px-3 py-2 align-top font-semibold", p.type === "in" ? "text-ok" : "text-action", p.voided && "text-muted line-through")}>
                {p.type === "in" ? "In" : "Out"}
              </td>
              <td className="px-3 py-2 align-top text-muted max-md:hidden">{howText(p)}</td>
              <td className="px-3 py-2 align-top max-sm:hidden">
                <Markers p={p} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function howText(p: PunchRow): string {
  if (p.source === "manual") return `Entered by ${p.supervisorName ?? "a supervisor"}${p.kioskName ? ` at ${p.kioskName}` : ""}`;
  return sourceText(p);
}

// ---------------------------------------------------------------- hours

function Hours() {
  const today = useToday();
  const { tz } = useSession();
  const [from, setFrom] = useState(addDays(today, -6));
  const [to, setTo] = useState(today);
  const [shown, setShown] = useState<{ from: FactoryDate; to: FactoryDate } | null>(null);
  const problem = rangeProblem(from, to, MAX_EXPORT_DAYS, daysBetween);
  const rows = useHoursRows(shown);
  const withheld = rows?.filter(needsReview) ?? [];
  const running = rows?.filter((r) => r.inProgress) ?? [];
  return (
    <>
      <p className="mb-3 max-w-prose text-sm text-muted">
        One row per worker per day with a scan, up to {MAX_EXPORT_DAYS} days. Days with a missing or doubled scan are left blank and marked "Needs review"
        rather than guessed. A shift still in progress says "still clocked in" and needs no review unless it runs past its scheduled end. For namesakes
        or missing employee IDs, use the 9-column file and match by Worker ID.
      </p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm font-medium">
          From
          <input type="date" value={from} max={today} onChange={(e) => { setShown(null); setFrom(e.target.value); }} className="min-h-10 rounded-md border border-line bg-surface px-2" />
        </label>
        <label className="flex flex-col gap-1 text-sm font-medium">
          To
          <input type="date" value={to} max={today} onChange={(e) => { setShown(null); setTo(e.target.value); }} className="min-h-10 rounded-md border border-line bg-surface px-2" />
        </label>
        <Button variant="primary" disabled={!!problem} onClick={() => setShown({ from, to })}>
          Show hours
        </Button>
        {rows && rows.length > 0 && shown && (
          <>
            <Button onClick={() => downloadCsv(`hours-${shown.from}-to-${shown.to}`, hoursCsv(rows, tz))}>Download CSV (8 columns)</Button>
            <Button onClick={() => downloadCsv(`hours-with-worker-ids-${shown.from}-to-${shown.to}`, hoursCsv(rows, tz, "with-worker-ids"))}>
              Download with worker IDs (9 columns)
            </Button>
          </>
        )}
      </div>
      {reviewEnabled && shown && <AdvisorySlot {...shown} />}
      {problem && <Notice tone="crit">{problem}</Notice>}
      {shown &&
        (rows === undefined ? (
          <Loading rows={5} label="Loading hours" />
        ) : rows.length === 0 ? (
          <Empty title="No scans in this range." />
        ) : (
          <>
            <p className="mb-2 text-sm">
              {rows.length} worker-days from {formatDate(shown.from)} to {formatDate(shown.to)}
              {withheld.length > 0 && <span className="text-warn">, {withheld.length} need review before payroll</span>}
              {running.length > 0 && <span className="text-muted">, {running.length} still clocked in</span>}.
            </p>
            <HoursTable rows={rows} />
          </>
        ))}
    </>
  );
}

function HoursTable({ rows }: { rows: HoursRow[] }) {
  const { tz } = useSession();
  return (
    <div className="overflow-x-auto rounded-lg border border-line bg-surface">
      <table className="w-full text-sm">
        <thead className="bg-paper text-left text-xs text-muted">
          <tr>
            <th className="px-3 py-2 font-medium">Day</th>
            <th className="px-3 py-2 font-medium">Worker</th>
            <th className="px-3 py-2 font-medium max-sm:hidden">In</th>
            <th className="px-3 py-2 font-medium max-sm:hidden">Out</th>
            <th className="px-3 py-2 text-right font-medium">Hours</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.map((r) => (
            <tr key={r.factoryDate + r.workerId}>
              <td className="px-3 py-2 whitespace-nowrap">{formatDate(r.factoryDate)}</td>
              <td className="px-3 py-2">
                {r.name}
                <span className="block text-xs text-muted">{departmentLabel(r.department)} · {r.employeeId || r.workerId}</span>
              </td>
              <td className="px-3 py-2 max-sm:hidden">{r.firstInAt != null ? formatTime(r.firstInAt, tz) : "–"}</td>
              <td className="px-3 py-2 max-sm:hidden">{r.lastOutAt != null ? formatTime(r.lastOutAt, tz) : "–"}</td>
              <td className="px-3 py-2 text-right">
                {r.hoursMs != null ? <span className="font-semibold">{formatDuration(r.hoursMs)}</span> : null}
                {hoursNote(r) && <span className={cx("block text-xs", needsReview(r) ? "text-warn" : "text-muted")}>{hoursNote(r)}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
