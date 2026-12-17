// Sign off a day (R-CLOSE-*): blockers, acknowledgement + note, complete / reopen, changed since signing.
import { useMutation, useQuery } from "convex/react";
import { useState } from "react";
import type { CloseoutView, FactoryDate } from "../../../../domain";
import { api } from "../../convex";
import { BLOCKER_TEXT } from "../../lib/labels";
import { Link, useLocation, withQuery } from "../../lib/router";
import { useSession } from "../../lib/session";
import { formatDate, formatDateTime, plural } from "../../lib/time";
import { Button, Checkbox, Confirm, cx, List, Loading, Notice, TextArea, useRun } from "../../ui";
import { evidenceNotice } from "./evidence";
import { NOTE_MAX } from "./shared";

function statusLine(v: CloseoutView, tz: string): { text: string; tone: string } {
  if (v.status === "completed") {
    const who = v.completedByName ? ` by ${v.completedByName}` : "";
    const when = v.completedAt != null ? `, ${formatDateTime(v.completedAt, tz)}` : "";
    return { text: `Signed off${who}${when}`, tone: v.evidence.status === "changed" || evidenceNotice(v.evidence) ? "text-warn" : "text-ok" };
  }
  if (v.status === "reopened") return { text: "Reopened, not signed off", tone: "text-warn" };
  return { text: "Not signed off yet", tone: "text-muted" };
}

/** Compact bar above the queue. */
export function CloseoutSummary({ date, active }: { date: FactoryDate; active: boolean }) {
  const v = useQuery(api.closeouts.get, { date });
  const { tz, canEdit } = useSession();
  const { path, query } = useLocation();
  if (v === undefined) return <Loading rows={1} label="Loading sign-off" />;
  const s = statusLine(v, tz);
  const open = v.blockers.filter((b) => !b.acknowledged).reduce((n, b) => n + b.count, 0);
  return (
    <Link
      href={withQuery(`${path}?${query.toString()}`, { panel: "closeout", exception: null })}
      aria-current={active ? "true" : undefined}
      className={cx(
        "mb-4 flex items-center gap-3 rounded-lg border px-4 py-3 no-underline",
        active ? "border-action bg-action/8" : "border-line bg-surface hover:border-ink/40",
      )}
    >
      <div className="min-w-0 flex-1">
        <p className="font-semibold">Sign off {formatDate(date)}</p>
        <p className={cx("text-[13px]", s.tone)}>
          {s.text}
          {v.status !== "completed" && (open ? `. ${plural(open, "thing")} to check first.` : canEdit && !v.reviewDigest ? ". Verification unavailable." : ". Ready to sign off.")}
          {v.status === "completed" && v.evidence.status === "changed" && ". Records changed since."}
          {v.status === "completed" && evidenceNotice(v.evidence) && ". Hours verification unavailable."}
        </p>
      </div>
      <span aria-hidden className="text-muted">›</span>
    </Link>
  );
}

export function CloseoutPanel({ date }: { date: FactoryDate }) {
  const v = useQuery(api.closeouts.get, { date });
  if (v === undefined) return <Loading rows={4} label="Loading sign-off" />;
  return <Panel key={v.date + (v.status === "completed" ? ":signed" : ":edit")} v={v} />;
}

function Panel({ v }: { v: CloseoutView }) {
  const { tz, canEdit } = useSession();
  const save = useMutation(api.closeouts.save);
  // A live query update must not silently replace the evidence the signer reviewed.
  const [reviewed, setReviewed] = useState(v.reviewDigest);
  if (reviewed && reviewed !== v.reviewDigest) setReviewed(undefined);
  const changed = reviewed !== v.reviewDigest;
  const [notes, setNotes] = useState(v.notes ?? "");
  // A new revision (saved here or elsewhere) or another day starts from the server's note, not a stale draft.
  const [noteFor, setNoteFor] = useState(`${v.date}:${v.revision}`);
  if (noteFor !== `${v.date}:${v.revision}`) {
    setNoteFor(`${v.date}:${v.revision}`);
    setNotes(v.notes ?? "");
  }
  // The digest of the blockers the user saw when ticking; a different live digest clears the tick.
  const [ackDigest, setAckDigest] = useState<string | null>(null);
  if (ackDigest !== null && (changed || ackDigest !== v.blockerDigest)) setAckDigest(null);
  const ack = ackDigest !== null;
  const [reopen, setReopen] = useState(false);
  const { run, busy, error } = useRun();
  const [saved, setSaved] = useState<string | null>(null);
  const completed = v.status === "completed";
  const notice = evidenceNotice(v.evidence);
  const pending = v.blockers.filter((b) => !b.acknowledged);
  const needsAck = pending.length > 0;
  const s = statusLine(v, tz);
  const c = v.current;

  const submit = (action: "save" | "complete") =>
    run(async () => {
      await save({
        date: v.date,
        expectedRevision: v.revision,
        ...(action === "complete" && { expectedReviewDigest: reviewed }),
        action,
        notes: notes.trim().slice(0, NOTE_MAX), // "" clears the note
        acknowledge: action === "complete" && needsAck ? ack : undefined,
        blockerDigest: ackDigest ?? v.blockerDigest,
      });
      setSaved(action === "complete" ? "Day signed off." : "Note saved.");
      setAckDigest(null);
    });

  return (
    <article aria-labelledby="co-title" className="rounded-xl border border-line bg-surface">
      <header className="border-b border-line px-5 py-4">
        <h2 id="co-title" className="text-xl font-bold tracking-tight">
          Sign off {formatDate(v.date)}
        </h2>
        <p className={cx("text-[15px] font-medium", s.tone)}>{s.text}</p>
        <dl className="mt-3 grid grid-cols-3 gap-x-4 gap-y-2 text-sm sm:grid-cols-6">
          {(
            [
              ["Expected", c.expected],
              ["Came in", c.attended],
              ["Late", c.late],
              ["Missing", c.missing],
              ["Open items", c.openExceptions],
              ["Corrections", c.corrections],
            ] as const
          ).map(([k, n]) => (
            <div key={k}>
              <dt className="text-xs text-muted">{k}</dt>
              <dd className="text-lg font-bold">{n}</dd>
            </div>
          ))}
        </dl>
      </header>

      {completed && (
        <div className="border-b border-line px-5 py-3">
          {v.evidence.status === "changed" ? (
            <Notice tone="crit">
              Records changed since this day was signed off ({plural(v.evidence.signed.punches, "scan")} and {plural(v.evidence.signed.corrections, "correction")}{" "}
              then, {plural(v.evidence.current.punches, "scan")} and {plural(v.evidence.current.corrections, "correction")} now).
              Check the hours and any overnight scans.
            </Notice>
          ) : !notice && (
            <Notice tone="ok">Signed attendance and hours match this day’s records.</Notice>
          )}
          {notice && <p role="status" className="font-semibold text-warn">{notice}</p>}
        </div>
      )}

      <section className="border-b border-line px-5 py-4" aria-labelledby="bl">
        <h3 id="bl" className="mb-2 font-semibold">
          {v.blockers.length ? "Check before signing off" : "Nothing blocks sign-off"}
        </h3>
        {v.blockers.length === 0 ? (
          <p className="text-sm text-muted">Every scheduled worker is accounted for and no open item needs action.</p>
        ) : (
          <List>
            {v.blockers.map((b) => (
              <li key={b.id}>
                <Link href={b.href} className="flex items-center gap-3 px-4 py-2.5 no-underline hover:bg-paper">
                  <span className={cx("grid size-6 shrink-0 place-items-center rounded-full text-xs font-bold", b.acknowledged ? "bg-ok-bg text-ok" : "bg-warn-bg text-warn")}>
                    {b.count}
                  </span>
                  <span className="min-w-0 flex-1 text-[15px]">{BLOCKER_TEXT[b.id]}</span>
                  {b.acknowledged && <span className="text-xs font-semibold text-ok">Acknowledged</span>}
                  <span aria-hidden className="text-muted">›</span>
                </Link>
              </li>
            ))}
          </List>
        )}
        {v.acknowledgementStale && (
          <p className="mt-2 text-sm text-warn">These changed after the last acknowledgement, so it no longer counts.</p>
        )}
      </section>

      {canEdit && (
        <section className="flex flex-col gap-3 border-b border-line px-5 py-4" aria-label="Sign off">
          <TextArea
            label={needsAck && !completed ? "Note (required to sign off with open items)" : "Note"}
            value={notes}
            maxLength={NOTE_MAX}
            disabled={completed}
            hint={completed ? "Reopen the day to change the note." : "Handoff details for the next shift or payroll."}
            onChange={(e) => setNotes(e.target.value)}
          />
          {!completed && !v.reviewDigest && (
            <Notice tone="crit">Sign-off verification is unavailable. Reload the dashboard or check the day's scan limit.</Notice>
          )}
          {!completed && v.reviewDigest && changed && (
            <Notice tone="crit">
              Attendance or open items changed. Review the updated day and hours before signing.
              <Button variant="quiet" disabled={busy} onClick={() => setReviewed(v.reviewDigest)}>I've reviewed the changes</Button>
            </Notice>
          )}
          {!completed && needsAck && !changed && (
            <Checkbox
              checked={ack}
              onChange={(c) => setAckDigest(c ? v.blockerDigest : null)}
              label="I've checked the items above and want to sign off anyway."
              hint="If they change before you sign off, you'll be asked again."
            />
          )}
          {error && <Notice tone="crit">{error}</Notice>}
          {saved && !error && <Notice tone="ok">{saved}</Notice>}
          <div className="flex flex-wrap gap-2">
            {completed ? (
              <Button onClick={() => setReopen(true)}>Reopen day</Button>
            ) : (
              <>
                <Button variant="primary" busy={busy} disabled={!reviewed || changed || (needsAck && (!ack || !notes.trim()))} onClick={() => submit("complete")}>
                  Sign off day
                </Button>
                <Button variant="quiet" busy={busy} onClick={() => submit("save")}>
                  Save note
                </Button>
              </>
            )}
          </div>
        </section>
      )}

      {v.history.length > 0 && (
        <section className="px-5 py-4" aria-labelledby="hi">
          <h3 id="hi" className="mb-2 font-semibold">
            History
          </h3>
          <ol className="flex flex-col gap-1.5 text-sm">
            {v.history.map((h, i) => (
              <li key={i}>
                <span className="font-medium">{h.action === "complete" ? "Signed off" : "Reopened"}</span> by {h.actorName},{" "}
                {formatDateTime(h.at, tz)}
                {h.notes && <span className="block text-muted">"{h.notes}"</span>}
              </li>
            ))}
          </ol>
        </section>
      )}

      <Confirm
        open={reopen}
        onClose={() => setReopen(false)}
        title={`Reopen ${formatDate(v.date)}?`}
        body="The sign-off is removed and the day needs to be signed off again. The history keeps who signed it before."
        confirmLabel="Reopen day"
        onConfirm={() => save({ date: v.date, expectedRevision: v.revision, action: "reopen" })}
      />
    </article>
  );
}
