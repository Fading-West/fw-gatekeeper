// /kiosks: status and warnings, credentials, recognition tuning, recognition stats.
import { useAction, useMutation, useQuery } from "convex/react";
import { type FormEvent, useState } from "react";
import { C, type AttemptDecision, type AttemptsView, type IssuedCredential, type KioskDirection, type KioskRow } from "../../../domain";
import { api } from "../convex";
import { DECISION_TEXT, DEGRADED_TEXT, DIRECTION_TEXT, KIOSK_WARNING_TEXT, rejectedText, rosterNotice } from "../lib/labels";
import { useNow, useSession, useToday } from "../lib/session";
import { formatAgo, formatDateTime, formatTime } from "../lib/time";
import { Boundary, Button, Checkbox, Confirm, CopyButton, cx, Dialog, Empty, Loading, Notice, PageHeader, Pill, Section, Select, TextInput, useRun } from "../ui";

const R = C.recognition;

export default function Kiosks() {
  const { isAdmin, canEdit } = useSession();
  const rows = useQuery(api.kiosks.list, {});
  const sealing = useQuery(api.pinSealing.status, {});
  const [adding, setAdding] = useState(false);
  const active = rows?.filter((k) => k.active) ?? [];
  const retired = rows?.filter((k) => !k.active) ?? [];
  return (
    <div>
      <PageHeader
        title="Kiosks"
        sub="The door scanners. Each one keeps working offline and uploads when it can."
        actions={
          isAdmin && (
            <Button variant="primary" onClick={() => setAdding(true)}>
              Add kiosk
            </Button>
          )
        }
      />
      {sealing && !sealing.configured && (
        <div className="mb-4">
          <Notice tone="crit">
            Manual punches are off at every kiosk: the server's PIN sealing key ({C.pin.sealing.envVar}){" "}
            {sealing.problem === "missing" ? "isn't set" : sealing.problem === "too_small" ? "is too short" : "isn't a valid key"}. Kiosks refuse
            manual punches and the server rejects them until an admin sets it (docs/CUTOVER.md).
          </Notice>
        </div>
      )}
      {rows === undefined ? (
        <Loading rows={3} label="Loading kiosks" />
      ) : active.length === 0 ? (
        <Empty title="No kiosks yet.">{isAdmin ? "Add a kiosk, then give it a credential so it can connect." : "An admin adds kiosks."}</Empty>
      ) : (
        <div className="flex flex-col gap-3">
          {active.map((k) => (
            <KioskCard key={k.kioskId} k={k} />
          ))}
        </div>
      )}
      {retired.length > 0 && (
        <details className="mt-4 text-sm">
          <summary className="cursor-pointer font-semibold text-muted">Retired kiosks ({retired.length})</summary>
          <ul className="mt-2 flex flex-col gap-1 pl-4 text-muted">
            {retired.map((k) => (
              <li key={k.kioskId}>
                {k.name}, {k.location}
              </li>
            ))}
          </ul>
        </details>
      )}
      {canEdit && rows && active.length > 0 && (
        <Boundary>
          <Recognition kiosks={active} />
        </Boundary>
      )}
      {adding && <KioskForm onClose={() => setAdding(false)} />}
    </div>
  );
}

// ---------------------------------------------------------------- one kiosk

function KioskCard({ k }: { k: KioskRow }) {
  const { tz, isAdmin, settings } = useSession();
  const now = useNow();
  const notice = rosterNotice(k, now);
  const ok = k.warnings.length === 0 && !notice;
  const h = k.health;
  const [dialog, setDialog] = useState<"edit" | "issue" | "revoke" | "retire" | null>(null);
  const [issued, setIssued] = useState<IssuedCredential | null>(null);
  const issue = useAction(api.kiosks.issueCredential);
  const revoke = useMutation(api.kiosks.revokeCredential);
  const retire = useMutation(api.kiosks.retire);
  const { run, busy, error } = useRun();
  const issueNow = () =>
    run(async () => {
      setIssued(await issue({ kioskId: k.kioskId }));
    });

  return (
    <article className="rounded-xl border border-line bg-surface" aria-labelledby={`k-${k.kioskId}`}>
      <div className="flex flex-wrap items-start gap-3 px-4 py-3.5">
        <span aria-hidden className={cx("mt-1.5 size-3 shrink-0 rounded-full", ok ? "bg-ok" : k.status === "online" ? "bg-warn" : "bg-crit")} />
        <div className="min-w-0 flex-1">
          <h2 id={`k-${k.kioskId}`} className="text-[17px] font-semibold">
            {k.name} <span className="text-sm font-normal text-muted">{k.location}</span>
          </h2>
          <p className="text-[13px] text-muted">
            {DIRECTION_TEXT[k.direction]}, last contact {k.lastSeenAt ? formatAgo(k.lastSeenAt, now, tz) : "never"}
          </p>
          {ok ? (
            <p className="mt-1 text-sm font-medium text-ok">Roster acknowledged at last check</p>
          ) : (
            <ul className="mt-1 text-sm font-medium text-crit">
              {notice && <li>{notice}</li>}
              {k.warnings.map((w) => (
                <li key={w}>{w === "queued_punches" && h ? `${h.queuedPunches} scans waiting to upload` : KIOSK_WARNING_TEXT[w]}</li>
              ))}
            </ul>
          )}
          {h && h.degraded.length > 0 && <p className="text-[13px] text-crit">{h.degraded.map((d) => DEGRADED_TEXT[d]).join(". ")}.</p>}
          {(h?.rejectedPunches ?? []).map((g) => (
            <p key={`${g.code}:${g.source}`} className="text-[13px] text-crit">
              {rejectedText(g)}
              {g.lastAt !== null && `, latest ${formatAgo(g.lastAt, now, tz)}`}. Kept on the kiosk; add a correction if the punch was real.
            </p>
          ))}
          {k.purgePending && <p className="mt-1 text-[13px] text-warn">Face data removal is awaiting confirmation.</p>}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <Pill tone={k.credential === "active" ? "info" : "warn"}>{k.credential === "active" ? "Credential set" : k.credential === "revoked" ? "Credential revoked" : "No credential"}</Pill>
        </div>
      </div>

      <details className="border-t border-line">
        <summary className="cursor-pointer px-4 py-2.5 text-sm font-semibold text-action">Health and settings</summary>
        <div className="grid gap-4 px-4 pb-4 sm:grid-cols-2">
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            {h ? (
              <>
                <dt className="text-muted">Camera</dt>
                <dd>{h.cameraOk ? "OK" : "Not working"}</dd>
                <dt className="text-muted">Face model</dt>
                <dd>{!h.modelOk ? "Not working" : h.modelVersion !== settings.modelVersion ? "Doesn't match the server" : "OK"}</dd>
                <dt className="text-muted">Face templates loaded</dt>
                <dd>{h.rosterSize}</dd>
                <dt className="text-muted">Waiting to upload</dt>
                <dd>
                  {h.queuedPunches} scans, {h.queuedAttempts} match records
                </dd>
                {h.quarantinedPunches > 0 && (
                  <>
                    <dt className="text-muted">Refused scans</dt>
                    <dd className="text-crit">{h.quarantinedPunches} (kept on the kiosk)</dd>
                  </>
                )}
                <dt className="text-muted">Last face scan</dt>
                <dd>{h.lastScanAt ? formatDateTime(h.lastScanAt, tz) : "None yet"}</dd>
                <dt className="text-muted">Clock</dt>
                <dd>
                  {k.clock ? `${clockText(k.clock.offsetMs)}${k.clock.ntpSynced ? "" : ", not synchronized"}` : "Unknown"}
                </dd>
                <dt className="text-muted">Software</dt>
                <dd>{h.softwareVersion}</dd>
              </>
            ) : (
              <p className="col-span-2 text-muted">No health report yet. It appears after the kiosk first connects.</p>
            )}
          </dl>
          <dl className="grid grid-cols-[auto_1fr] content-start gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted">Roster revision</dt>
            <dd>{notice ? "Unconfirmed" : k.rosterAppliedSequence} / {k.rosterSequence ?? "unknown"}</dd>
            <dt className="text-muted">Match cutoff</dt>
            <dd>{(k.settings.matchThreshold ?? R.matchThreshold).toFixed(2)}{k.settings.matchThreshold == null && " (default)"}</dd>
            <dt className="text-muted">Required gap</dt>
            <dd>{(k.settings.minMargin ?? R.minMargin).toFixed(2)}{k.settings.minMargin == null && " (default)"}</dd>
            <dt className="text-muted">Photo check</dt>
            <dd>{k.settings.livenessRequired ? "Required" : "Off"}</dd>
            <dt className="text-muted">Credential</dt>
            <dd>{k.credentialIssuedAt ? `Issued ${formatDateTime(k.credentialIssuedAt, tz)}` : "Never issued"}</dd>
          </dl>
        </div>
        {isAdmin && (
          <div className="flex flex-wrap gap-2 border-t border-line px-4 py-3">
            <Button onClick={() => setDialog("edit")}>Edit settings</Button>
            <Button onClick={() => (k.credential === "active" ? setDialog("issue") : void issueNow())} busy={busy}>
              {k.credential === "active" ? "Replace credential" : "Issue credential"}
            </Button>
            {k.credential === "active" && (
              <Button variant="danger" onClick={() => setDialog("revoke")}>
                Revoke credential
              </Button>
            )}
            <Button variant="quiet" className="text-crit" onClick={() => setDialog("retire")}>
              Retire kiosk
            </Button>
          </div>
        )}
        {error && (
          <div className="px-4 pb-3">
            <Notice tone="crit">{error}</Notice>
          </div>
        )}
      </details>

      {dialog === "edit" && <KioskForm kiosk={k} onClose={() => setDialog(null)} />}
      <Confirm
        open={dialog === "issue"}
        onClose={() => setDialog(null)}
        title={`Replace ${k.name}'s credential?`}
        body="The current credential stops working right away. The kiosk keeps scanning offline but can't upload until you install the new one."
        confirmLabel="Replace credential"
        onConfirm={async () => setIssued(await issue({ kioskId: k.kioskId }))}
      />
      <Confirm
        open={dialog === "revoke"}
        onClose={() => setDialog(null)}
        title={`Revoke ${k.name}'s credential?`}
        body="The kiosk can no longer upload scans or get roster updates. It keeps scans locally until a new credential is installed."
        confirmLabel="Revoke"
        danger
        onConfirm={() => revoke({ kioskId: k.kioskId })}
      />
      <Confirm
        open={dialog === "retire"}
        onClose={() => setDialog(null)}
        title={`Retire ${k.name}?`}
        body="Its credential is revoked and it leaves this list. Its past scans stay in the records."
        confirmLabel="Retire kiosk"
        danger
        onConfirm={() => retire({ kioskId: k.kioskId })}
      />
      <Dialog open={!!issued} onClose={() => setIssued(null)} title={`New credential for ${k.name}`}>
        {issued && (
          <div className="flex flex-col gap-3">
            <p className="text-[15px]">Copy it now. It's shown only once. Put it in the kiosk's credential file, then restart the kiosk.</p>
            <code className="block rounded-md border border-line bg-paper px-3 py-2 text-sm break-all select-all">{issued.token}</code>
            <div className="flex justify-end gap-2">
              <CopyButton text={issued.token} label="Copy credential" />
              <Button variant="primary" onClick={() => setIssued(null)}>
                Done
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </article>
  );
}

function clockText(offsetMs: number): string {
  const s = Math.round(Math.abs(offsetMs) / 1000);
  return s === 0 ? "Correct" : `${s} s ${offsetMs > 0 ? "ahead" : "behind"}`;
}

// ---------------------------------------------------------------- add / edit

function KioskForm({ kiosk, onClose }: { kiosk?: KioskRow; onClose: () => void }) {
  const create = useMutation(api.kiosks.create);
  const update = useMutation(api.kiosks.update);
  const [name, setName] = useState(kiosk?.name ?? "");
  const [location, setLocation] = useState(kiosk?.location ?? "");
  const [direction, setDirection] = useState<KioskDirection>(kiosk?.direction ?? "auto");
  const [threshold, setThreshold] = useState<number | null>(kiosk?.settings.matchThreshold ?? null);
  const [margin, setMargin] = useState<number | null>(kiosk?.settings.minMargin ?? null);
  const [liveness, setLiveness] = useState(kiosk?.settings.livenessRequired ?? false);
  const { run, busy, error, setError } = useRun();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !location.trim()) return setError("Enter a name and a location.");
    const ok = await run(() =>
      (kiosk
        ? update({ kioskId: kiosk.kioskId, name: name.trim(), location: location.trim(), direction, livenessRequired: liveness, matchThreshold: threshold, minMargin: margin })
        : create({ name: name.trim(), location: location.trim(), direction })
      ).then(() => true),
    );
    if (ok) onClose();
  };
  return (
    <Dialog open onClose={onClose} title={kiosk ? `Edit ${kiosk.name}` : "Add a kiosk"}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <TextInput label="Name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Main entry" required />
        <TextInput label="Location" value={location} onChange={(e) => setLocation(e.target.value)} placeholder="North door" required />
        <Select label="What it records" value={direction} onChange={(e) => setDirection(e.target.value as KioskDirection)} hint="Clock-in and out: a scan is a clock-out when the worker's last scan here was a clock-in.">
          {(Object.keys(DIRECTION_TEXT) as KioskDirection[]).map((d) => (
            <option key={d} value={d}>
              {DIRECTION_TEXT[d]}
            </option>
          ))}
        </Select>
        {kiosk && (
          <fieldset className="flex flex-col gap-4 rounded-lg bg-paper p-3">
            <legend className="sr-only">Recognition</legend>
            <Tuning
              label="Match cutoff"
              help="Higher means fewer wrong matches but more 'not recognized'."
              value={threshold}
              onChange={setThreshold}
              fallback={R.matchThreshold}
              bounds={R.thresholdBounds as [number, number]}
            />
            <Tuning
              label="Required gap to the next closest worker"
              help="Higher means look-alikes are rejected more often."
              value={margin}
              onChange={setMargin}
              fallback={R.minMargin}
              bounds={R.marginBounds as [number, number]}
            />
            <Checkbox
              checked={liveness}
              onChange={setLiveness}
              label="Require the photo check"
              hint="Blocks printed photos. If the kiosk can't run the check, it stops face scans and allows supervisor entry only."
            />
          </fieldset>
        )}
        {error && <Notice tone="crit">{error}</Notice>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" busy={busy}>
            {kiosk ? "Save settings" : "Add kiosk"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function Tuning({
  label,
  help,
  value,
  onChange,
  fallback,
  bounds,
}: {
  label: string;
  help: string;
  value: number | null;
  onChange: (v: number | null) => void;
  fallback: number;
  bounds: [number, number];
}) {
  const v = value ?? fallback;
  return (
    <div>
      <label className="flex items-baseline justify-between text-sm font-medium">
        {label}
        <span className="font-bold">
          {v.toFixed(2)}
          {value == null && <span className="font-normal text-muted"> default</span>}
        </span>
      </label>
      <input
        type="range"
        aria-label={label}
        min={bounds[0]}
        max={bounds[1]}
        step={0.01}
        value={v}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-action"
      />
      <div className="flex justify-between text-[13px] text-muted">
        <span>{help}</span>
        {value != null && (
          <button type="button" className="shrink-0 font-semibold text-action" onClick={() => onChange(null)}>
            Use default
          </button>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- recognition stats

const DECISIONS: AttemptDecision[] = ["accepted", "near_miss", "rejected_unknown", "rejected_ambiguous", "rejected_liveness", "rejected_quality"];

function Recognition({ kiosks }: { kiosks: KioskRow[] }) {
  const today = useToday();
  const [kioskId, setKioskId] = useState<string>("");
  const view = useQuery(api.kiosks.attempts, { date: today, kioskId: (kioskId || undefined) as KioskRow["kioskId"] | undefined });
  return (
    <Section
      title="Recognition today"
      className="mt-8"
      aside={
        <label className="flex items-center gap-2">
          <span className="sr-only">Kiosk</span>
          <select value={kioskId} onChange={(e) => setKioskId(e.target.value)} className="min-h-9 rounded-md border border-line bg-surface px-2 text-ink">
            <option value="">All kiosks</option>
            {kiosks.map((k) => (
              <option key={k.kioskId} value={k.kioskId}>
                {k.name}
              </option>
            ))}
          </select>
        </label>
      }
    >
      {view === undefined ? <Loading rows={3} /> : <RecognitionBody view={view} />}
    </Section>
  );
}

function RecognitionBody({ view }: { view: AttemptsView }) {
  const { tz } = useSession();
  const s = view.stats;
  if (s.total === 0) return <Empty title="No one has been scanned today." />;
  const misses = view.attempts.filter((a) => a.decision !== "accepted").slice(0, 12);
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="rounded-lg border border-line bg-surface p-4">
        <dl className="grid grid-cols-3 gap-x-4 gap-y-3">
          {DECISIONS.map((d) => (
            <div key={d}>
              <dt className="text-xs text-muted">{DECISION_TEXT[d]}</dt>
              <dd className="text-xl font-bold">{s.byDecision[d] ?? 0}</dd>
            </div>
          ))}
        </dl>
        {s.lowMarginAccepted > 0 && (
          <p className="mt-3 text-sm text-warn">
            {s.lowMarginAccepted} match{s.lowMarginAccepted === 1 ? " was" : "es were"} accepted with another worker close behind. They're in Review.
          </p>
        )}
        <ScoreHistogram buckets={s.scoreBuckets} threshold={view.attempts[0]?.threshold ?? R.matchThreshold} />
        {view.truncated && <p className="mt-3 text-[13px] text-muted">Busy day: these counts cover the latest {s.total} scans only.</p>}
      </div>
      <div>
        <h3 className="mb-2 text-sm font-semibold">Not matched, latest first</h3>
        {misses.length === 0 ? (
          <p className="text-sm text-muted">Every scan today was matched.</p>
        ) : (
          <ul className="divide-y divide-line rounded-lg border border-line bg-surface text-sm">
            {misses.map((a) => (
              <li key={a.attemptId} className="flex items-baseline gap-3 px-3 py-2">
                <span className="w-16 shrink-0 font-semibold">{formatTime(a.occurredAt, tz)}</span>
                <span className="min-w-0 flex-1">
                  {DECISION_TEXT[a.decision]}
                  {a.candidateName && <span className="text-muted">, closest: {a.candidateName}</span>}
                </span>
                <span className="shrink-0 text-muted">{a.bestScore != null ? a.bestScore.toFixed(2) : ""}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** Match scores of accepted + near-miss scans, 20 buckets over 0..1, with the cutoff marked. */
function ScoreHistogram({ buckets, threshold }: { buckets: number[]; threshold: number }) {
  const max = Math.max(1, ...buckets);
  const n = buckets.length || 1;
  return (
    <figure className="mt-4">
      <figcaption className="mb-2 text-sm font-semibold">Match scores today</figcaption>
      <div className="relative flex h-24 items-end gap-0.5 border-b border-line" role="img" aria-label={`Score histogram. Cutoff ${threshold.toFixed(2)}.`}>
        {buckets.map((c, i) => (
          <div
            key={i}
            title={`${(i / n).toFixed(2)}–${((i + 1) / n).toFixed(2)}: ${c} scans`}
            className={cx("flex-1 rounded-t-[4px]", i / n >= threshold ? "bg-action" : "bg-action/35")}
            style={{ height: `${(c / max) * 100}%`, minHeight: c ? 2 : 0 }}
          />
        ))}
        <div aria-hidden className="absolute inset-y-0 border-l-2 border-dashed border-ink/60" style={{ left: `${threshold * 100}%` }}>
          <span className="absolute -top-0.5 left-1 text-[11px] whitespace-nowrap text-muted">cutoff {threshold.toFixed(2)}</span>
        </div>
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-muted">
        <span>0</span>
        <span>0.5</span>
        <span>1</span>
      </div>
    </figure>
  );
}
