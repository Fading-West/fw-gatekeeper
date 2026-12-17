import { useConvex, useMutation, useQuery } from "convex/react";
import { ConvexError } from "convex/values";
import { useLayoutEffect, useRef, useState } from "react";
import { canonicalJson } from "../../../domain/digest";
import { resolveSchedule } from "../../../domain/engine";
import { directoryDigest, scheduleDigest } from "../../../domain/shiftBoardImport";
import { readPacket } from "../../../domain/reviewedPacket";
import { factoryDateOf } from "../../../domain/time";
import { api } from "../convex";
import { apiError } from "../lib/errors";
import { useSession } from "../lib/session";
import { Boundary, Button, Checkbox } from "../ui";

type Packet = ReturnType<typeof readPacket>;
type Phase = "ready" | "approved";

const REASONS: Record<string, string> = {
  invalid: "The server could not validate this packet. Check the canonical format and provenance.",
  "not-enabled": "Import is not enabled for this digest on this deployment. The operator approval control is unset or pins a different digest.",
  "device-free": "Device-free verification is missing or does not match this digest and factory date.",
  date: "The packet date is not the current factory date. A new owner review is required for today.",
  consumed: "This review was already used or cancelled. A new owner review is required.",
  occupied: "Another import, approval or existing workers already occupy this deployment.",
  "not-quiet": "The target is not quiet. Device, enrollment, attendance or pending schedule activity exists.",
  "schedule-changed": "Schedules changed since approval. Cancel this approval and obtain a new owner review.",
  receipt: "The import receipt no longer matches the approved roster. Reconcile before continuing.",
  retired: "This import was retired. Reconcile before continuing.",
  legacy: "This record uses an earlier packet format. It cannot create workers here. Reconcile it separately.",
};

export function InitialImport() {
  const { isAdmin, tz, me } = useSession();
  const deployment = import.meta.env.VITE_CONVEX_URL;
  if (!isAdmin || !/^https:\/\/[a-z0-9][a-z0-9-]*\.convex\.cloud$/.test(deployment) || deployment === "https://deafening-marlin-724.convex.cloud") return null;
  return <details className="mb-4 rounded-lg border border-line bg-surface p-3 text-sm">
    <summary className="cursor-pointer font-semibold text-action">Initial workbook import</summary>
    <FileReview key={JSON.stringify([deployment, tz, me.memberId])} deployment={deployment} timezone={tz} />
  </details>;
}

function FileReview({ deployment, timezone }: { deployment: string; timezone: string }) {
  const [packet, setPacket] = useState<Packet>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  async function load(file: File) {
    setError(false);
    setBusy(true);
    try {
      if (file.size > 512000) throw Error();
      const raw = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      setPacket(readPacket(raw, { deployment, timezone }));
    } catch { setError(true); } finally { setBusy(false); }
  }
  return <div className="mt-3 grid gap-3">
    <p>Use a reviewed packet for a new, device-free site. Verify the target and all decisions with the owner. This creates workers only.</p>
    <p className="break-all">{deployment} · {timezone}</p>
    {!packet && <input aria-label="Reviewed directory" type="file" accept=".json" disabled={busy} onChange={e => {
      const file = e.target.files?.[0];
      e.target.value = "";
      if (file) void load(file);
    }} />}
    {error && <p role="alert">Invalid packet. Check the canonical format, workbook provenance, count, source rows, statuses and employee IDs.</p>}
    {packet && <>
      <Boundary label="Cannot verify this import. Stop and check the target and receipt."><Decision pending={busy} setPending={setBusy} packet={packet} deployment={deployment} timezone={timezone} /></Boundary>
      <div><Button variant="quiet" disabled={busy} onClick={() => setPacket(undefined)}>Close preview</Button></div>
    </>}
  </div>;
}

// Missing optional text renders distinctly from any literal value, including "—".
// Show the value exactly as the server will store it (trimmed; employee IDs upper-cased), so the preview matches the roster.
function Optional({ value, upper }: { value: string | null | undefined; upper?: boolean }) {
  const stored = (value ?? "").trim();
  return stored ? <>{upper ? stored.toUpperCase() : stored}</> : <em className="text-muted">none</em>;
}

function Decision({ packet, deployment, timezone, pending, setPending }: {
  packet: Packet; deployment: string; timezone: string; pending: boolean; setPending: (value: boolean) => void;
}) {
  const client = useConvex();
  const { batch, digest, header, rowsHash, active } = packet;
  // Readiness receives only the header and a rows digest. Rows are never sent before every check below passes.
  const state = useQuery(api.shiftBoardImport.readiness, { header, rowsHash });
  const approve = useMutation(api.shiftBoardImport.approve);
  const apply = useMutation(api.shiftBoardImport.apply);
  const targetMatches = !!state && state.target.deployment === deployment && state.target.timezone === timezone;
  const digestMatches = targetMatches && state.digest === digest;
  const step = state && canonicalJson(state);
  // Do not send the rows if the preview changed or the admin left during the fresh check.
  const generation = useRef(0);
  useLayoutEffect(() => () => { generation.current++; }, [step]);
  const [checked, setChecked] = useState<string>();
  if (checked && checked !== step) setChecked(undefined);
  const confirmed = !!step && checked === step;
  const [sent, setSent] = useState<Phase>();
  const [uncertain, setUncertain] = useState<Phase>();
  const [refused, setRefused] = useState<{ step: string; message: string }>();
  const refusal = refused && refused.step === step ? refused.message : undefined;
  const [dateChanged, setDateChanged] = useState(false);
  const sending = useRef(false);
  // A lost response is resolved only when readiness shows the step it would have produced.
  const resolved = uncertain && digestMatches && (uncertain === "ready"
    ? (state.phase === "approved" && !!state.approvalId) || state.phase === "applied"
    : state.phase === "applied");
  if (resolved) setUncertain(undefined);
  const named = batch.source.namedRoster;
  const previewMatches = !named || (state && scheduleDigest(state.schedules ?? []) === state.scheduleDigest
    && (state.phase !== "approved" || (state.coverage?.inactive === 0
      && state.coverage.scheduled + state.coverage.unscheduled === batch.count)));
  const open = !!state && digestMatches && previewMatches && !!state.scheduleDigest
    && (state.phase === "ready" || (state.phase === "approved" && !!state.approvalId));

  async function submit() {
    if (sending.current || pending || refusal || !state || !open || !confirmed || uncertain || dateChanged || sent === state.phase) return;
    const phase = state.phase as Phase;
    const expectedScheduleDigest = state.scheduleDigest!;
    // Retained readiness must not dispatch rows across factory midnight.
    if (factoryDateOf(Date.now(), timezone) !== batch.asOf) {
      setChecked(undefined);
      setDateChanged(true);
      return;
    }
    sending.current = true;
    setChecked(undefined);
    setRefused(undefined);
    setPending(true);
    const current = generation.current;
    let dispatched = false;
    try {
      const fresh = await client.query(api.shiftBoardImport.readiness, { header, rowsHash, checkId: crypto.randomUUID() });
      if (generation.current !== current) return;
      if (!fresh || canonicalJson(fresh) !== step || directoryDigest(batch, { deployment, timezone }) !== digest) {
        setRefused({ step, message: "The review changed. Verify the target and roster" });
        return;
      }
      if (factoryDateOf(Date.now(), timezone) !== batch.asOf) {
        setDateChanged(true);
        return;
      }
      setSent(phase);
      dispatched = true;
      if (phase === "ready") await approve({ batch, digest, ownerApproved: true, expectedScheduleDigest });
      else if (state.approvalId) await apply({ batch, digest, approvalId: state.approvalId, expectedScheduleDigest });
    } catch (e) {
      if (!dispatched) {
        setRefused({ step, message: "Could not recheck the target" });
      } else if (e instanceof ConvexError) {
        // Deterministic refusal. Mutations are atomic, so nothing was written. Readiness drives the next step.
        setRefused({ step, message: (apiError(e)?.message ?? "the server refused the request").replace(/\.$/, "") });
        setSent(undefined);
      } else setUncertain(phase);
    } finally {
      sending.current = false;
      setPending(false);
    }
  }

  const schedules = digestMatches && state.schedules;
  function shift(row: Packet["batch"]["rows"][number]) {
    if (!row.active) return "Inactive";
    const assignment = resolveSchedule(row.department?.trim(), schedules || [], batch.asOf);
    const s = assignment.schedule;
    return assignment.kind === "unique" && s ? `${s.start}–${s.end} (${assignment.tier})`
      : assignment.kind === "none" ? "Unscheduled" : "Review required";
  }
  const total = batch.count;
  const pair = named?.representedOnce;
  const reason = state?.reason ? REASONS[state.reason] : undefined;
  const coverage = state?.coverage && <p>
    On {batch.asOf}: {state.coverage.scheduled} of {active} active workers have a scheduled shift; {state.coverage.unscheduled} have
    no matching schedule; {state.coverage.inactive} inactive.
  </p>;
  return <>
    <p>{total} workers · {active} active · {total - active} inactive · {batch.asOf} · Reviewed by {batch.reviewer}</p>
    <p className="break-all">Sheet {batch.source.sheet} · {batch.count} rows · Workbook SHA-256 <span className="font-mono text-xs">{batch.source.workbookSha256}</span></p>
    {named && <div className="grid gap-1">
      <p>160 named rows, including subcontractors. All selected workers active. System-generated IDs only.</p>
      <p>Excluded role-only rows: {named.roleOnlyRows.join(", ")}.</p>
      <p>{pair ? `Provisional selection. Row ${pair.additionalRow} is represented by row ${pair.retainedRow}.`
        : "All named rows are represented separately."} Verify the same-name pair before live attendance or biometric enrollment.</p>
    </div>}
    <p className="break-all font-mono text-xs">Review digest {digest}</p>
    <div className="max-h-64 overflow-auto rounded border border-line">
      <table className="w-full text-left"><thead className="sticky top-0 bg-surface"><tr>
        {["Source row", "Source ID", "Name", "Employee ID", "Department", "Source status", "Approved status", ...(schedules ? ["Shift on " + batch.asOf] : [])].map(h => <th className="p-2" key={h}>{h}</th>)}
      </tr></thead><tbody>{batch.rows.map(r => <tr key={r.sourceRow} className="border-t border-line">
        {[r.sourceRow, r.sourceId, r.name.trim(), <Optional value={r.employeeId} upper />, <Optional value={r.department} />,
          r.sourceActive === null ? "Unavailable" : r.sourceActive ? "Active" : "Inactive", r.active ? "Active" : "Inactive", ...(schedules ? [shift(r)] : [])]
          .map((field, i) => <td className="p-2" key={i}>{field}</td>)}
      </tr>)}</tbody></table>
    </div>
    <p role="status">{!state ? "Checking the target…" :
      !targetMatches ? `Target mismatch. The server reports ${state.target.deployment} · ${state.target.timezone}. Nothing will be sent.` :
      // A packet the server cannot validate has no server digest. Show its reason instead.
      !digestMatches && (state.digest !== null || state.phase !== "blocked")
        ? "Digest mismatch. The server computed a different digest for this packet. Nothing will be sent." :
      uncertain ? "Waiting for the receipt to confirm the last request." :
      state.phase === "applied" ? "Import committed. The initial roster receipt matches." :
      state.phase === "reconcile" ? `Reconcile before continuing. ${reason ?? "Schedule or roster evidence changed, or the import was retired."}` :
      state.phase === "blocked" ? `Import unavailable. ${reason ?? "Verify the target, approval and device-free checks."}` :
      !open ? "Cannot verify the preview. Reopen the reviewed packet." :
      state.phase === "approved" ? "Approval recorded. No workers created yet." : "Ready for approval."}</p>
    {digestMatches && (state.phase === "approved" || state.phase === "applied") && coverage}
    {digestMatches && state.approvalId && <p className="break-all">Approval reference {state.approvalId}</p>}
    {dateChanged && <p role="alert">Date changed — reload the packet. Nothing was sent.</p>}
    {refusal && !uncertain && <p role="alert">Refused: {refusal}. Nothing was written. Reopen this packet to recheck.</p>}
    {uncertain ? <p role="alert">Response uncertain. Close and reopen this exact packet to check its receipt before continuing.</p> :
      open && !pending && !refusal && !dateChanged && sent !== state.phase &&
      <div key={state.phase} className="grid justify-items-start gap-2">
        <Checkbox checked={confirmed} onChange={v => setChecked(v ? step : undefined)} label={state.phase === "ready"
          ? "I verified the owner’s approval of this digest, every status and the target." : "I verified schedule coverage and the approved worker list. Create these workers now."} />
        <Button disabled={!confirmed} onClick={() => void submit()}>{state.phase === "ready" ? "Record approval" : `Create ${total} workers`}</Button>
      </div>}
  </>;
}
