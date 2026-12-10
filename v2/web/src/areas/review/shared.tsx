// Pieces shared by the exception detail and the closeout panel.
import { useMutation } from "convex/react";
import { useState } from "react";
import { C, type CorrectionView, type EvidencePunch, type ExceptionStatus, type FactoryDate } from "../../../../domain";
import { api } from "../../convex";
import { useSession } from "../../lib/session";
import { formatDateTime, formatTime, formatTimeOn } from "../../lib/time";
import { Button, Confirm, List, Pill, type Tone } from "../../ui";

export const STATUS_PILL: Record<ExceptionStatus, { text: string; tone: Tone } | null> = {
  open: null,
  reviewed: { text: "Reviewed", tone: "ok" },
  ignored: { text: "Ignored", tone: "info" },
  cleared: { text: "Cleared", tone: "info" },
};

export function sourceText(p: Pick<EvidencePunch, "source" | "kioskName" | "score">): string {
  switch (p.source) {
    case "face":
      return `Face${p.kioskName ? ` at ${p.kioskName}` : ""}${p.score != null ? `, match ${p.score.toFixed(2)}` : ""}`;
    case "manual":
      return `Entered by a supervisor${p.kioskName ? ` at ${p.kioskName}` : ""}`;
    case "import":
      return "From the old system";
    case "correction":
      return "Added by a correction";
  }
}

export function correctionText(c: CorrectionView, tz: string, date: FactoryDate): string {
  if (c.action === "void") return `Removed the scan at ${c.punchOccurredAt != null ? formatTimeOn(c.punchOccurredAt, tz, date) : "an unknown time"}`;
  const t = c.occurredAt != null ? formatTimeOn(c.occurredAt, tz, date) : "";
  return c.action === "add_in" ? `Added clock-in at ${t}` : `Added clock-out at ${t}`;
}

export const REASON_MAX = C.corrections.reasonMaxLength;
export const NOTE_MAX = C.corrections.noteMaxLength;

/** Corrections for a worker-day, newest first, each reversible once. */
export function CorrectionList({ rows, date }: { rows: CorrectionView[]; date: FactoryDate }) {
  const { tz, canEdit } = useSession();
  const reverse = useMutation(api.corrections.reverse);
  const [target, setTarget] = useState<CorrectionView | null>(null);
  if (rows.length === 0) return <p className="text-sm text-muted">No corrections yet.</p>;
  return (
    <>
      <List>
        {rows.map((c) => (
          <li key={c.correctionId} className="flex flex-wrap items-start gap-x-3 gap-y-1 px-4 py-3">
            <div className="min-w-0 flex-1">
              <p className={c.reversed ? "font-medium text-muted line-through" : "font-medium"}>{correctionText(c, tz, date)}</p>
              <p className="text-[13px] text-muted">
                "{c.reason}"{c.actorName && `, ${c.actorName}`}, {formatDateTime(c.createdAt, tz)}
              </p>
              {c.reversed && (
                <p className="text-[13px] text-muted">
                  Undone{c.reversedByName && ` by ${c.reversedByName}`}
                  {c.reversedAt != null && ` at ${formatTime(c.reversedAt, tz)}`}: "{c.reversalReason}"
                </p>
              )}
            </div>
            {c.reversed ? (
              <Pill>Undone</Pill>
            ) : (
              canEdit && (
                <Button variant="quiet" className="min-h-8 px-2" onClick={() => setTarget(c)}>
                  Undo
                </Button>
              )
            )}
          </li>
        ))}
      </List>
      <Confirm
        open={!!target}
        onClose={() => setTarget(null)}
        title="Undo this correction?"
        body={
          target && (
            <p>
              "{correctionText(target, tz, date)}" will stop counting. It stays in the history with your reason.
            </p>
          )
        }
        confirmLabel="Undo correction"
        danger
        reasonLabel="Why are you undoing it?"
        onConfirm={(reason) => reverse({ correctionId: target!.correctionId, reason: reason.slice(0, REASON_MAX) })}
      />
    </>
  );
}
