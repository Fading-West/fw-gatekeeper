import { useMutation, useQuery } from "convex/react";
import { useRef, useState } from "react";
import { readPacket } from "../../../domain/reviewedPacket";
import { api } from "../convex";
import { useSession } from "../lib/session";
import { Boundary, Button, Checkbox } from "../ui";

type Packet = ReturnType<typeof readPacket>;

export function InitialImport() {
  const { isAdmin, tz, me } = useSession();
  const deployment = import.meta.env.VITE_CONVEX_URL;
  if (!isAdmin || !/^https:\/\/[a-z0-9][a-z0-9-]*\.convex\.cloud$/.test(deployment) || deployment === "https://deafening-marlin-724.convex.cloud") return null;
  return <details className="mb-4 rounded-lg border border-line bg-surface p-3 text-sm">
    <summary className="cursor-pointer font-semibold text-action">Initial ShiftBoard import</summary>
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
    {error && <p role="alert">Invalid packet. Check the canonical format, source IDs, statuses and employee IDs.</p>}
    {packet && <>
      <Boundary label="Cannot verify this import. Stop and check the target and receipt."><Decision packet={packet} /></Boundary>
      <div><Button variant="quiet" onClick={() => setPacket(undefined)}>Close preview</Button></div>
    </>}
  </div>;
}

function Decision({ packet }: { packet: Packet }) {
  const { batch, digest, active } = packet;
  const state = useQuery(api.shiftBoardImport.readiness, { digest, asOf: batch.asOf });
  const approve = useMutation(api.shiftBoardImport.approve);
  const apply = useMutation(api.shiftBoardImport.apply);
  const step = state && JSON.stringify([state.phase, state.approvalId]);
  const [checked, setChecked] = useState<string>();
  if (checked && checked !== step) setChecked(undefined);
  const confirmed = !!step && checked === step;
  const [sent, setSent] = useState<"ready" | "approved">();
  const [uncertain, setUncertain] = useState(false);
  const sending = useRef(false);
  async function submit() {
    if (sending.current || !state || !confirmed || uncertain || sent === state.phase ||
        (state.phase !== "ready" && state.phase !== "approved")) return;
    sending.current = true;
    setChecked(undefined);
    setSent(state.phase);
    try {
      if (state.phase === "ready") await approve({ batch, digest, ownerApproved: true });
      else if (state.approvalId) await apply({ batch, digest, approvalId: state.approvalId });
    } catch { setUncertain(true); } finally { sending.current = false; }
  }
  const total = batch.rows.length;
  return <>
    <p>{total} workers · {active} active · {total - active} inactive · {batch.asOf} · Reviewed by {batch.reviewer}</p>
    <p className="break-all font-mono text-xs">Review digest {digest}</p>
    <div className="max-h-64 overflow-auto rounded border border-line">
      <table className="w-full text-left"><thead className="sticky top-0 bg-surface"><tr>
        {["Source ID", "Name", "Employee ID", "Department", "Source status", "Approved status"].map(h => <th className="p-2" key={h}>{h}</th>)}
      </tr></thead><tbody>{batch.rows.map(r => <tr key={r.sourceId} className="border-t border-line">
        {[r.sourceId, r.name, r.employeeId?.trim() || "—", r.department?.trim() || "—",
          r.sourceActive === null ? "Unavailable" : r.sourceActive ? "Active" : "Inactive", r.active ? "Active" : "Inactive"]
          .map((field, i) => <td className="p-2" key={i}>{field}</td>)}
      </tr>)}</tbody></table>
    </div>
    <p role="status">{!state ? "Checking the target…" :
      state.phase === "applied" ? "Import committed. The initial roster receipt matches." :
      state.phase === "reconcile" ? "The original receipt no longer matches an unchanged import. Reconcile before further action." :
      state.phase === "blocked" ? "Import unavailable. Verify the target, approval and device-free checks." :
      state.phase === "approved" ? "Approval recorded. No workers created yet." : "Ready for approval."}</p>
    {state?.approvalId && <p className="break-all">Approval reference {state.approvalId}</p>}
    {uncertain ? <p role="alert">Response uncertain. Close and reopen this exact packet to check its receipt before continuing.</p> :
      state && (state.phase === "ready" || state.phase === "approved") && sent !== state.phase &&
      <div key={state.phase} className="grid justify-items-start gap-2">
        <Checkbox checked={confirmed} onChange={v => setChecked(v ? step : undefined)} label={state.phase === "ready"
          ? "I verified the owner’s approval of this digest, every status and the target." : "I verified schedule coverage and the approved worker list. Create these workers now."} />
        <Button disabled={!confirmed} onClick={() => void submit()}>{state.phase === "ready" ? "Record approval" : `Create ${total} workers`}</Button>
      </div>}
  </>;
}
