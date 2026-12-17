// /review?date=&exception=&panel=closeout&show=all&type=
// One flow: pick a day, work the queue (each item: what happened, why, the fix), then sign the day off.
import { departmentLabel } from "../../../domain/workerFields";
import { useQuery } from "convex/react";
import type { CloseoutListRow, ExceptionType, ExceptionView, FactoryDate, Id } from "../../../domain";
import { api } from "../convex";
import { EXCEPTION_TITLE, exceptionHeadline } from "../lib/labels";
import { Link, setQuery, useLocation, withQuery } from "../lib/router";
import { useSession, useToday } from "../lib/session";
import { addDays, formatDate, formatTime } from "../lib/time";
import { Boundary, cx, Empty, List, Loading, Pill } from "../ui";
import { reviewEnabled, AdvisorySlot } from "./review/AdvisorySlot";
import { CloseoutPanel, CloseoutSummary } from "./review/Closeout";
import { ExceptionPanel } from "./review/Detail";
import { STATUS_PILL } from "./review/shared";

const isDate = (s: string | null): s is string => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);

export default function Review() {
  const today = useToday();
  const { query, path } = useLocation();
  const date = isDate(query.get("date")) ? query.get("date")! : today;
  const selected = query.get("exception") as Id<"exceptions"> | null;
  const panel = query.get("panel");
  const showAll = query.get("show") === "all";
  const type = query.get("type") as ExceptionType | null; // from Today's attention links
  const focused = !!selected || panel === "closeout";
  const backHref = withQuery(path + "?" + query.toString(), { exception: null, panel: null });

  return (
    <div>
      <div className={cx(focused && "hidden lg:block")}>
        <header className="mb-3 flex flex-wrap items-end justify-between gap-3">
          <h1 className="text-2xl font-bold tracking-tight">Review</h1>
          <label className="flex items-center gap-2 text-sm text-muted">
            Day
            <input
              type="date"
              value={date}
              max={today}
              onChange={(e) => isDate(e.target.value) && setQuery({ date: e.target.value === today ? null : e.target.value, exception: null }, { replace: false })}
              className="min-h-9 rounded-md border border-line bg-surface px-2 text-ink"
            />
          </label>
        </header>
        <Boundary>
          <DayStrip date={date} today={today} />
        </Boundary>
      </div>

      {reviewEnabled && <AdvisorySlot date={date} from={addDays(today, -6)} to={today} />}
      <div className={cx("grid grid-cols-1 gap-6 lg:mt-4 lg:grid-cols-[minmax(0,24rem)_minmax(0,1fr)]", !focused && "mt-4")}>
        <div className={cx("min-w-0", focused && "hidden lg:block")}>
          <Boundary>
            <CloseoutSummary date={date} active={panel === "closeout" && !selected} />
          </Boundary>
          <Boundary>
            <Queue date={date} selected={selected} showAll={showAll} type={type} />
          </Boundary>
        </div>
        <div className={cx("min-w-0", !focused && "hidden lg:block")}>
          {focused && (
            <Link href={backHref} className="mb-3 inline-flex min-h-10 items-center text-sm font-semibold text-action lg:hidden">
              ‹ Back to the list
            </Link>
          )}
          <Boundary key={selected ?? panel ?? date}>
            {selected ? <ExceptionPanel exceptionId={selected} /> : <CloseoutPanel date={date} />}
          </Boundary>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- last 7 days

function DayStrip({ date, today }: { date: FactoryDate; today: FactoryDate }) {
  const rows = useQuery(api.closeouts.list, { from: addDays(today, -6), to: today });
  const byDate = new Map<string, CloseoutListRow>((rows ?? []).map((r) => [r.date, r]));
  const days = Array.from({ length: 7 }, (_, i) => addDays(today, i - 6));
  return (
    <nav aria-label="Recent days" className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-1 md:mx-0 md:px-0">
      {days.map((d) => {
        const r = byDate.get(d);
        const done = r?.status === "completed";
        const label = d === today ? "Today" : formatDate(d).slice(0, 3) + " " + Number(d.slice(8));
        return (
          <Link
            key={d}
            href={withQuery("/review", { date: d === today ? null : d })}
            aria-current={d === date ? "date" : undefined}
            className={cx(
              "flex min-w-[4.5rem] shrink-0 flex-col rounded-lg border px-2.5 py-1.5 no-underline",
              d === date ? "border-action bg-action text-white" : "border-line bg-surface hover:border-ink/40",
            )}
          >
            <span className="text-sm font-semibold">{label}</span>
            <span className={cx("text-xs", d === date ? "text-white/85" : r?.criticalExceptions ? "text-crit" : "text-muted")}>
              {rows === undefined ? "…" : done ? "Signed off" : r?.openExceptions ? `${r.openExceptions} open` : "Clear"}
            </span>
          </Link>
        );
      })}
    </nav>
  );
}

// ---------------------------------------------------------------- queue

const STRIPE: Record<string, string> = { critical: "bg-crit", warning: "bg-warn", info: "bg-line" };

function Queue({ date, selected, showAll, type }: { date: FactoryDate; selected: string | null; showAll: boolean; type: ExceptionType | null }) {
  const all = useQuery(api.exceptions.list, { date, status: showAll ? "all" : "open" });
  const list = type ? all?.filter((ex) => ex.type === type) : all;
  const { tz } = useSession();
  return (
    <section aria-label="Items to review">
      <div className="mb-2 flex items-baseline justify-between">
        <h2 className="text-base font-semibold">{showAll ? "All items" : "Open items"}{list ? ` (${list.length})` : ""}</h2>
        <button type="button" className="text-sm font-semibold text-action hover:underline" onClick={() => setQuery({ show: showAll ? null : "all" })}>
          {showAll ? "Show open only" : "Show reviewed too"}
        </button>
      </div>
      {type && (
        <p className="mb-2 flex items-center justify-between gap-2 rounded-md bg-paper px-3 py-2 text-sm">
          <span>
            Only: <span className="font-semibold">{EXCEPTION_TITLE[type] ?? type}</span>
          </span>
          <button type="button" className="font-semibold text-action hover:underline" onClick={() => setQuery({ type: null })}>
            Show every kind
          </button>
        </p>
      )}
      {list === undefined ? (
        <Loading rows={4} label="Loading items" />
      ) : list.length === 0 && type ? (
        <Empty title="None of this kind left.">Show every kind to see the rest of the day.</Empty>
      ) : list.length === 0 ? (
        <Empty title={reviewEnabled ? "No exceptions in this list." : showAll ? `Nothing was flagged on ${formatDate(date)}.` : "All clear."}>
          {reviewEnabled ? "Check sign-off and any advisories separately." : showAll ? "No problems were found for this day." : "Nothing left to review for this day. Sign it off when the shift is over."}
        </Empty>
      ) : (
        <List>
          {list.map((ex) => (
            <QueueRow key={ex.exceptionId} ex={ex} tz={tz} active={ex.exceptionId === selected} />
          ))}
        </List>
      )}
    </section>
  );
}

function QueueRow({ ex, tz, active }: { ex: ExceptionView; tz: string; active: boolean }) {
  const { path, query } = useLocation();
  const href = withQuery(`${path}?${query.toString()}`, { exception: ex.exceptionId, panel: null });
  const who = ex.workerName ?? ex.kioskName ?? "Kiosk";
  const status = STATUS_PILL[ex.status];
  return (
    <li>
      <Link
        href={href}
        aria-current={active ? "true" : undefined}
        className={cx("flex items-stretch gap-3 py-2.5 pr-3 no-underline", active ? "bg-action/8" : "hover:bg-paper", ex.status !== "open" && "opacity-75")}
      >
        <span aria-hidden className={cx("w-1 shrink-0 rounded-r", STRIPE[ex.severity])} />
        <span className="sr-only">{ex.severity === "critical" ? "Critical." : "Warning."}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[15px] font-semibold">{exceptionHeadline(ex)}</span>
          <span className="block break-words text-[13px] text-muted">
            {who}
            {ex.workerId && `, ${departmentLabel(ex.department)} · Worker ${ex.workerId}`}
          </span>
        </span>
        <span className="flex shrink-0 flex-col items-end justify-center gap-0.5">
          {ex.firstSeenAt != null && <span className="text-xs text-muted">{formatTime(ex.firstSeenAt, tz)}</span>}
          {status && <Pill tone={status.tone}>{status.text}</Pill>}
        </span>
      </Link>
    </li>
  );
}
