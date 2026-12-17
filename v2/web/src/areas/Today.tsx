// / Today: who's in, who's missing, what needs attention.
import { departmentLabel } from "../../../domain/workerFields";
import { useQuery } from "convex/react";
import { useState } from "react";
import type { AttentionItem, DepartmentCoverage, DepartmentRow, KioskSummary, TodayView } from "../../../domain";
import { api } from "../convex";
import { KIOSK_WARNING_TEXT, rejectedText, rosterNotice } from "../lib/labels";
import { Link, setQuery, useLocation } from "../lib/router";
import { useNow, useSession, useToday } from "../lib/session";
import { formatAgo, formatDate, formatTime, formatWallTime } from "../lib/time";
import { FILTERS, FILTER_TEXT, filterWorkers, matchesFilter, type WorkerFilter, workerStatus } from "../lib/today";
import { Boundary, cx, Empty, List, Loading, Pill, Section, type Tone } from "../ui";

export default function Today() {
  const today = useToday();
  const view = useQuery(api.today.get, { date: today });
  const { tz, settings } = useSession();
  const now = useNow();
  return (
    <div>
      <header className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4">
        <h1 className="text-2xl font-bold tracking-tight">
          {formatDate(today)} <span className="font-medium text-muted">{formatTime(now, tz)}</span>
        </h1>
        {/* computedAt 0: no snapshot computed yet */}
        {view?.computedAt ? <p className="text-xs text-muted">Updated {formatTime(view.computedAt, tz)} {settings.factoryName && `at ${settings.factoryName}`}</p> : null}
      </header>
      {view === undefined ? (
        <Loading rows={6} label="Loading today" />
      ) : (
        <TodayBody view={view} />
      )}
    </div>
  );
}

function TodayBody({ view }: { view: TodayView }) {
  return (
    <>
      <Board view={view} />
      <div className="mt-6 grid grid-cols-1 gap-x-8 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div className="min-w-0">
          <Boundary>
            <Attention items={view.attention.filter((item) => item.kind !== "enrollment" || import.meta.env.FWG_FACE_MODELS === "ready")} />
          </Boundary>
          <Workers view={view} />
        </div>
        <div className="min-w-0">
          <Departments rows={view.departments} />
          <Kiosks rows={view.kiosks} />
        </div>
      </div>
    </>
  );
}

// ---------------------------------------------------------------- headcount board

function Board({ view }: { view: TodayView }) {
  const c = view.counts;
  const { query } = useLocation();
  const active = (query.get("show") ?? "all") as WorkerFilter;
  const cells: { filter: WorkerFilter; n: number; label: string; tone: string }[] = [
    { filter: "in", n: c.present, label: "in now", tone: "text-ink" },
    { filter: "missing", n: c.missing, label: "missing", tone: c.missing ? "text-crit" : "text-ink/35" },
    { filter: "late", n: c.late, label: "late", tone: c.late ? "text-warn" : "text-ink/35" },
    { filter: "not_yet_due", n: c.notYetDue, label: "not due yet", tone: c.notYetDue ? "text-ink" : "text-ink/35" },
  ];
  return (
    <div className="rounded-xl border border-line bg-surface">
      <div className="grid grid-cols-4 divide-x divide-line">
        {cells.map((cell) => (
          <button
            key={cell.filter}
            type="button"
            aria-pressed={active === cell.filter}
            onClick={() => setQuery({ show: active === cell.filter ? null : cell.filter })}
            className={cx(
              "px-2 py-3 text-left first:rounded-l-xl last:rounded-r-xl sm:px-5 sm:py-4",
              active === cell.filter ? "bg-action/8" : "hover:bg-paper",
            )}
          >
            <span className={cx("block text-[34px] leading-none font-black tracking-tight sm:text-5xl", cell.tone)}>{cell.n}</span>
            <span className="mt-1 block text-xs font-medium text-muted sm:text-sm">{cell.label}</span>
          </button>
        ))}
      </div>
      <p className="border-t border-line px-3 py-2 text-[13px] text-muted sm:px-5">
        {c.expected} expected today, {c.attended} came in, {c.clockedOut} clocked out
        {c.unscheduledIn > 0 && `, ${c.unscheduledIn} in without a schedule`}.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- attention

const SEV_STRIPE: Record<string, string> = { critical: "bg-crit", warning: "bg-warn", info: "bg-line" };

function Attention({ items }: { items: AttentionItem[] }) {
  return (
    <Section title="Needs attention">
      {items.length === 0 ? (
        <Empty title="Nothing needs you right now.">New problems show up here as soon as they happen.</Empty>
      ) : (
        <List>
          {items.map((a) => (
            <li key={a.href + a.label}>
              <Link href={a.href} className="flex items-center gap-3 py-3 pr-4 no-underline hover:bg-paper">
                <span aria-hidden className={cx("ml-0 h-8 w-1 shrink-0 rounded-r", SEV_STRIPE[a.severity])} />
                <span className="sr-only">{a.severity === "critical" ? "Critical:" : a.severity === "warning" ? "Warning:" : ""}</span>
                <span className="min-w-0 flex-1 text-[15px] font-medium">{a.label}</span>
                {a.count > 1 && <span className="text-sm font-semibold text-muted">{a.count}</span>}
                <span aria-hidden className="text-muted">›</span>
              </Link>
            </li>
          ))}
        </List>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- workers

function Workers({ view }: { view: TodayView }) {
  const { tz } = useSession();
  const { query } = useLocation();
  const filter = (FILTERS as readonly string[]).includes(query.get("show") ?? "") ? (query.get("show") as WorkerFilter) : "all";
  const [search, setSearch] = useState("");
  const rows = filterWorkers(view.workers, filter, search);
  return (
    <Section
      title={`Workers on today (${view.workers.length})`}
      aside={
        <label className="block w-40 sm:w-56">
          <span className="sr-only">Search workers</span>
          <input
            type="search"
            placeholder="Search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="min-h-9 w-full rounded-md border border-line bg-surface px-3 text-sm text-ink"
          />
        </label>
      }
    >
      <div className="mb-2">
        <div role="group" aria-label="Show" className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-1 sm:mx-0 sm:flex-wrap sm:px-0">
          {FILTERS.map((f) => {
            const n = view.workers.filter((w) => matchesFilter(w, f)).length;
            return (
              <button
                key={f}
                type="button"
                aria-pressed={filter === f}
                onClick={() => setQuery({ show: f === "all" ? null : f })}
                className={cx(
                  "shrink-0 rounded-full border px-3 py-1 text-sm font-medium",
                  filter === f ? "border-action bg-action text-white" : "border-line bg-surface text-ink hover:border-ink/40",
                )}
              >
                {FILTER_TEXT[f]} <span className={filter === f ? "text-white/80" : "text-muted"}>{n}</span>
              </button>
            );
          })}
        </div>
      </div>
      {view.workers.length === 0 ? (
        <Empty title="No one is scheduled or clocked in today.">Workers appear once they have a schedule or scan in.</Empty>
      ) : rows.length === 0 ? (
        <Empty title={`No workers match "${FILTER_TEXT[filter]}"${search ? ` and "${search}"` : ""}.`} />
      ) : (
        <List>
          {rows.map((w) => {
            const s = workerStatus(w, tz);
            return (
              <li key={w.workerId}>
                <Link href={`/people/${w.workerId}`} className="flex items-center gap-3 px-4 py-2.5 no-underline hover:bg-paper">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[15px] font-medium">{w.name}</p>
                    <p className="break-words text-[13px] text-muted">
                      {departmentLabel(w.department)} · Worker {w.workerId}
                      {w.scheduledStart && w.scheduledEnd && `, ${formatWallTime(w.scheduledStart)}–${formatWallTime(w.scheduledEnd)}`}
                      {import.meta.env.FWG_FACE_MODELS === "ready" && !w.enrolled && ", face not enrolled"}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <Pill tone={s.tone}>{s.label}</Pill>
                    {s.detail && <p className="mt-0.5 text-xs text-muted">{s.detail}</p>}
                  </div>
                  {w.openExceptions > 0 && (
                    <span className="grid size-6 shrink-0 place-items-center rounded-full bg-warn-bg text-xs font-bold text-warn" title="Open items to review">
                      {w.openExceptions}
                      <span className="sr-only"> open items</span>
                    </span>
                  )}
                </Link>
              </li>
            );
          })}
        </List>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- departments

const COVERAGE: Record<DepartmentCoverage, { text: string; tone: Tone }> = {
  covered: { text: "Covered", tone: "ok" },
  short: { text: "Short", tone: "warn" },
  critical: { text: "No one in", tone: "crit" },
  not_yet_due: { text: "Not started", tone: "info" },
};

function Departments({ rows }: { rows: DepartmentRow[] }) {
  return (
    <Section title="Departments">
      {rows.length === 0 ? (
        <Empty title="No scheduled departments today." />
      ) : (
        <List>
          {rows.map((d) => {
            const seg = (n: number) => `${(n / Math.max(d.expected, 1)) * 100}%`;
            const onTime = Math.max(d.present - d.late, 0);
            return (
              <li key={d.department + d.scheduleName} className="px-4 py-3">
                <div className="flex items-baseline justify-between gap-2">
                  <p className="min-w-0 truncate font-medium">{departmentLabel(d.department)}</p>
                  <Pill tone={COVERAGE[d.status].tone}>{COVERAGE[d.status].text}</Pill>
                </div>
                <p className="text-[13px] text-muted">
                  {d.scheduleName}, {formatWallTime(d.scheduledStart)}–{formatWallTime(d.scheduledEnd)}
                </p>
                <div aria-hidden className="mt-2 flex h-1.5 overflow-hidden rounded-full bg-info-bg">
                  <span className="bg-ok" style={{ width: seg(onTime) }} />
                  <span className="bg-warn" style={{ width: seg(Math.min(d.late, d.present)) }} />
                  <span className="bg-crit" style={{ width: seg(d.missing) }} />
                </div>
                <p className="mt-1 text-[13px]">
                  <strong>{d.present}</strong> of {d.expected} in
                  {d.late > 0 && <span className="text-warn">, {d.late} late</span>}
                  {d.missing > 0 && <span className="text-crit">, {d.missing} missing</span>}
                  {d.notYetDue > 0 && <span className="text-muted">, {d.notYetDue} not due</span>}
                </p>
              </li>
            );
          })}
        </List>
      )}
    </Section>
  );
}

// ---------------------------------------------------------------- kiosks

/** Refused punches from the last week (they stay on the Kiosks page for as long as the kiosk keeps them). */
const recentRejections = (k: KioskSummary, now: number) =>
  k.rejectedPunches.filter((g) => g.lastAt === null || now - g.lastAt <= 7 * 86_400_000);

function Kiosks({ rows }: { rows: KioskSummary[] }) {
  const { tz } = useSession();
  const now = useNow();
  return (
    <Section title="Kiosks" aside={<Link href="/kiosks" className="font-semibold text-action hover:underline">Details</Link>}>
      {rows.length === 0 ? (
        <Empty title="No kiosks yet.">An admin can add one on the Kiosks page.</Empty>
      ) : (
        <List>
          {rows.map((k) => {
            const notice = rosterNotice(k, now);
            const rejected = recentRejections(k, now);
            const problems = [notice, ...k.warnings.map((w) => KIOSK_WARNING_TEXT[w])].filter(Boolean);
            const ok = problems.length === 0 && rejected.length === 0;
            return (
              <li key={k.kioskId} className="flex items-start gap-3 px-4 py-2.5">
                <span aria-hidden className={cx("mt-1.5 size-2.5 shrink-0 rounded-full", ok ? "bg-ok" : k.status === "online" ? "bg-warn" : "bg-crit")} />
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{k.name}</p>
                  {(ok || problems.length > 0) && (
                    <p className={cx("text-[13px]", ok ? "text-muted" : "text-crit")}>
                      {ok ? "Roster acknowledged at last check" : problems.join(". ")}
                    </p>
                  )}
                  {rejected.map((g) => (
                    <p key={`${g.code}:${g.source}`} className="text-[13px] text-crit">
                      {rejectedText(g)}
                    </p>
                  ))}
                </div>
                <p className="shrink-0 text-xs text-muted">{k.lastSeenAt ? formatAgo(k.lastSeenAt, now, tz) : "Never"}</p>
              </li>
            );
          })}
        </List>
      )}
    </Section>
  );
}
