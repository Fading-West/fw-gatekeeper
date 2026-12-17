# Initial workbook import

This is a local candidate for one owner-reviewed directory extracted from a pinned workbook. The owner
review states the cohort size; nothing here pads, truncates, splits or chooses rows. Initial writes
default to disabled. Live import remains on HOLD pending the owner decisions below and an independent
review of the final build. The [SQLite rehearsal](RESTARTABLE-IMPORT.md) remains synthetic-only. The
admin control uses the signed-in dashboard session. No deployment, employee file, device inspection or
attendance cutover is included.

## Stop conditions

Use this path only on a verified new target before device provisioning. Preserve any evidence of prior
use. A zero queue report, recent heartbeat, or empty database cannot rule out offline work.

- Independently verify the site, deployment identity and history, timezone, current attendance source,
  backup and recovery plan. Freeze competing imports, schedule changes and device provisioning during
  verification. Reconcile cached rosters, outstanding acknowledgments, queued and quarantined events,
  disconnected devices and restored copies outside this path. If any history or uncertainty remains,
  leave both gates unset. Never clear records or reset device sequences to pass a guard.
- Approval and first commit require zero workers including inactive ones, zero roster counter, no purge
  marker, no prior committed batch or competing approval, no pending schedule rebuild or forward jobs
  (any `recomputeJobs` row, including a failed or canceled chain still awaiting "Recompute again", or a
  legacy schedule-rebuild or forward-job value left in settings), and no device or attendance evidence
  of any kind: kiosk rows (including retired devices), bench grants, alert episodes or emails, enrollment
  requests or cancelled enrollment keys, recognition attempts, punches, corrections, shifts, exceptions,
  closeouts or closeout history, per-kiosk PIN lockout rows (`kioskPinFailures`), kiosk-actor audit
  entries (including a surviving kiosk actor kind without its ID or an ID without the kind), audit entries
  targeting any of those, or legacy member kiosk PIN failures. The engine cron's per-date recompute marks
  are written on every site and are not evidence. A partial restore that removed
  the kiosk but kept any one of these still blocks the import. Never delete evidence to qualify a site.
  Existing admin accounts and schedules are compatible. The guards run again on every write.
- Have the owner confirm source freshness, authority, effective date, explicit decisions and schedule
  coverage. Confirm any unassigned workers and off days independently. The engine keeps unscheduled
  rows unscheduled. Ambiguous, unsupported or already-started applicable shifts block the batch, using
  the existing start-minute rule.
- Schedule binding. Readiness returns a canonical digest of the active schedule definitions. Approval
  and creation both require that digest, and the dashboard sends the one the admin confirmed. Any
  schedule add, removal, edit or re-creation after approval blocks creation (`schedule-changed`).
  Cancel the pending approval and obtain a new review; do not restore an old schedule to match.
  Earlier pending approvals without a schedule digest cannot create workers. Existing committed
  receipts remain readable. The digest does not decide whether coverage is acceptable. Whether zero
  or partial coverage is acceptable is the owner's decision; the dashboard only shows it.
  Do not backdate, change a schedule or infer eligibility to get an import through.

## Owner-selected workbook

The workbook is the sole source. Include every named person, including subcontractors, as active.
Exclude the four role-only placeholders. Omit employee numbers entirely from the extract and the
review. Use only the original sheet and row for each source ID. Gatekeeper generates the worker IDs.

For this cohort, require the same `source.namedRoster` in both the extract and the owner review.
The offline compiler, dashboard reader and server check it. The operator must verify this scope before
pinning a digest. Older general-purpose packets remain compatible and do not express this policy.
Removing or changing the scope invalidates the original digest.

- `roleOnlyRows` lists four distinct physical sheet row numbers. None can be selected.
- `representedOnce: null` requires 160 separate active rows.
- `representedOnce: { retainedRow, additionalRow }` requires 159 active rows. Both numbers must be
  distinct from the placeholders and each other. Only the retained row appears in the selection.
  The source in the receipt links the other row to that retained row's system-generated worker ID.
  Keep the original row numbers even across gaps. Never infer a relationship from equal names.
- The 159-person choice is provisional. Verify the pair with the owner before live attendance or
  biometric enrollment. The metadata records a selection, not proof of identity. Use a fresh review
  if the decision changes. No live import is authorized.

The workbook hash and physical rows bind the selection. The owner still needs to confirm the exact
revision, sheet, rows, identity decision, effective date and schedule coverage. Recovery authority,
payroll and cutover remain open. No automated rule determines whether zero coverage is acceptable.

## Independent review and release gates

1. Retain the original workbook, the extract, review bytes, signed approval and exact ordered
   [projection](../domain/shiftBoardImport.ts) privately. A v3 packet has `version: 3`, the two
   lowercase SHA-256 hashes (`inputHash`, `reviewHash`), `reviewer`, factory date `asOf` in YYYY-MM-DD
   form, `source` (`workbookSha256` of the raw workbook bytes and the exact `sheet` name), `count`
   (1 to 250, the owner-authorized cohort size) and exactly `count` rows. 250 is a single-transaction
   capacity bound, not a cohort choice. Each row carries `sourceRow`, its original 1-based row number
   in that sheet. Rows appear in strictly ascending `sourceRow` order with no repeats. `sourceId` is
   required and unique under the shared alias fold (case, width, accent, spacing and punctuation), so
   `Sheet 1!2`, `sheet 1!2` and `Sheet  1!2` are one source. Locator grammar, enforced by the compiler,
   the dashboard reader and the server: a `sourceId` is either an opaque ID with no `!`, or exactly
   `<sheet>!<sourceRow>` for its own row. Quoted, absolute, A1-style, padded, full-width or case-variant
   references such as `'Sheet 1'!$A$2`, `Sheet 1!A2` or `Sheet 1!02` are refused, not interpreted.
   Require name and boolean `active`. Department and employee ID are optional. Omitted, null or blank
   fields store as an empty department and null employee ID. Preserve the exact representation on retry.
   Verify default schedule coverage when department is absent. Require `sourceActive` on every row. Use
   the supplied source boolean or explicit null only for verified absence. Contradictions fail. Resolve
   any ambiguity with the owner. Names never identify workers. Text fields are bounded to 200 characters.
   Optional employee IDs trim and uppercase, blanks map to null and leading zeros remain. Normalized
   collisions block import.
2. Independently compute `directoryDigest(batch, { deployment, timezone })` with the shared module. The
   v3 purpose, target, header (hashes, reviewer, date, workbook source, count) and a digest of the exact
   ordered rows are bound together. Use the platform HTTPS deployment URL and exact factory timezone.
   The server reads `CONVEX_CLOUD_URL` and factory settings. Missing or unsupported deployment URLs fail
   closed. The supported form is a single lowercase deployment label under `convex.cloud`. Verify the
   effective timezone including any default. Any change requires a new review. Legacy unscoped
   receipts remain stored and require separate reconciliation. Historical 84-row v2 receipts remain
   verifiable with their original count; they are never re-read against a v3 size. Never copy an old
   pin, fabricate target fields or replay an old request.
3. Only with separate release authorization, validate the schema, indexes, generated types and
   [admin functions](../CONTRACT.md#54-people) together on an isolated hosted target first. Confirm
   session expiry, subscription invalidation, contention and transaction limits on representative
   synthetic schedules at the reviewed count. Confirm access control over the deployment configuration
   and audit trail.
4. After independent approval, the operator can set `FWG_SHIFTBOARD_APPROVED_SHA256` to that exact
   digest. Only after verifying the pre-provisioning state can the operator separately set
   `FWG_SHIFTBOARD_DEVICE_FREE_SHA256` to `deviceFreeDigest(digest, factoryDate)`. Both are non-secret
   deployment controls. Neither proves a signature, file authenticity or physical device state. The
   operator is trusted. Leave disabled if verification is unavailable. First approval and first apply
   require both controls and `asOf` equal to the current factory day. Unset both after verification,
   before enabling devices, on any uncertainty or when the window ends.

## Private packet and dashboard

The private extract has `synthetic: false`, the actual factory date, `source` with the workbook SHA-256
and sheet, and one `directory` row per selected workbook row with `sourceId`, `sourceRow` and name.
Department, employee ID and supplied source status are optional. Rows must already be in ascending
original row order; the compiler never reorders them. The owner review has `synthetic: false`, the same
date, `inputSha256` over the extract's exact bytes, a named `reviewedBy`, `ownerApproved: true`, the
same `source`, the `count` it authorizes and one explicit create decision per (`sourceId`, `sourceRow`)
pair with an active or inactive status. The count must equal both the number of extract rows and the
number of decisions, and the decisions must cover exactly the extract's rows. These are representations
of a completed review. Never change a fixture flag to turn a rehearsal into a real roster. The legacy
84-row format without `source` is refused here; it exists only for the synthetic rehearsal.

The compiler hashes the workbook file you pass and requires it to match the `workbookSha256` in both
files. There is no spreadsheet parser in this repository. The extract's row contents are therefore
attested by the owner review against that pinned workbook hash, sheet and row numbers; they are not
machine-parsed from the workbook. Verify the extract against the workbook independently. The compiler
checks the format and exact hashes. It cannot authenticate the owner or verify employment, freshness,
schedules or device state.

In a private location, the offline compiler can prepare the file after review. It reads two UTF-8 JSON
files and the workbook bytes, refuses duplicate fields, prints aggregates (digest, count, active,
inactive, date, sheet and workbook hash) and creates a new private file without overwriting anything.
It never connects to the supplied URL. Keep all four files private.

```bash
npm run --silent import:packet -- --input "$SOURCE" --review "$DECISIONS" --workbook "$WORKBOOK" \
  --as-of "$FACTORY_DATE" --deployment "$CONVEX_CLOUD_URL" --timezone "$FACTORY_TIMEZONE" \
  --output "$PRIVATE_PACKET"
```

The designated fictional staging URL is excluded. The disconnected product build also has no eligible
backend. In a separately authorized build an admin can open People → Initial workbook import. Opening
the packet checks it locally and requests readiness using only the packet header and a digest of the
rows. The server returns its own deployment, timezone and digest. The dashboard sends nothing further
unless all three equal the local values; otherwise it shows a target or digest mismatch. Confirm the
target, workbook hash, sheet, count, digest and every row (with its source row) against the original
approval. A missing department or employee ID shows as an italic *none*, distinct from any literal text.

Only an enabled and pinned target can offer approval. Record approval, then separately confirm creation
after reading the coverage line: "On <date>: S of A active workers have a scheduled shift; U have no
matching schedule; I inactive." When active schedules exist, the preview also shows the applicable shift
and whether it comes from the department or default schedule. The confirmation clears whenever the
target, digest, phase, approval ID, schedule definitions or coverage changes. No confirmation or button is shown while a request is in flight. Immediately before
each send the dashboard uses a unique check ID to query readiness separately from the subscription.
It verifies the target, digest, approval and schedule state again, recomputes the local packet digest
and checks the factory date before and after the query. A mismatch withholds the rows. The close
button stays disabled until the request settles. Each transaction validates the scope and current
authorization again. A readiness result cannot guarantee the later transaction. Closing the preview
cannot cancel a submitted request.

A server refusal is deterministic: the dashboard shows "Refused: … Nothing was written." and waits for
a changed readiness result or reopening the packet and a fresh confirmation. Any other failure shows "Response uncertain". That clears only when
readiness shows the step the request would have produced (an approval ID after approval, the committed
receipt after creation), and then only the resulting state is shown.

Readiness reasons:

| Reason | Meaning |
| --- | --- |
| `invalid` | The server could not validate the header or rows digest. |
| `not-enabled` | The approval control is unset or pins a different digest. |
| `device-free` | Device-free verification is missing or not for this digest and factory date. |
| `date` | The packet date is not the current factory date. A new review is required. |
| `consumed` | This review was already used or cancelled. A new owner review is required. |
| `occupied` | Another approval, import or existing workers occupy the target. |
| `not-quiet` | Device, attendance, enrollment or pending schedule activity exists. |
| `schedule-changed` | Schedules changed since approval. Cancel and obtain a new review. |
| `receipt` | The committed receipt or target no longer matches. Reconcile. |
| `retired` | The import was retired. Reconcile. |
| `legacy` | An earlier packet format. It cannot create workers here. Reconcile separately. |

If interrupted, the same admin can reopen the identical packet. Verify the receipt before doing anything
else. A changed or retired initial snapshot requires reconciliation. Cancellation and retirement remain
separate admin API operations. No dashboard button silently compensates for a changed row.

## Apply and verify

- All six functions require an enabled admin with a current, unrevoked, unexpired session and no
  outstanding password change. Session time is checked when the handler runs, before cron cleanup.
  The approving admin calls `approve` with the exact batch, digest, `ownerApproved: true` and the
  confirmed `expectedScheduleDigest`. Save the ID, target and digest privately. The flag records the
  caller's assertion. It cannot authenticate the owner. If the reply is lost, that same admin may use
  the read-only `recover({ digest })` for the current approval ID even after removing the pins. This
  does not authorize a write.
- The same admin calls `apply` with the approval ID, digest, identical batch and the confirmed
  `expectedScheduleDigest`. One transaction writes the reviewed workers, original status bindings,
  per-worker sequences, applicable current-day shifts, receipt and audit. Join time is commit time.
  Initially inactive workers have the same deactivation time. No punch, V1 link, account, face template
  or historical attendance is inferred. A competing sign-off that commits first blocks import. After
  import, closeout sees the applicable shifts immediately under existing acknowledgment rules. Check
  complete expected coverage before allowing sign-off.
- On a lost response, inspect `receipt({ approvalId, digest })`. If approved, retry only the exact
  request with all prerequisites still met. If applied, check `intact`, `count` distinct source and
  worker bindings with their source rows, owner decisions, worker details including inactive rows,
  counter, audit and schedule results. An intact applied retry returns zero creations even after
  unpinning. A changed worker or ledger needs investigation. Do not call ordinary worker creation to
  fill gaps. Protect backups, receipts and audit logs as personnel information. Database hashes cannot
  detect coordinated privileged rewriting.

## Cancellation and recovery

- An eligible admin may call `retire` with the exact ID, digest, expected state and a non-sensitive
  reason under separate recovery authorization. The backend retains the existing first-call admin
  policy. Decide whether to require an independent second approval before release.
- With `expectedState: "approved"`, cancellation writes no workers. The cancelled review hash is
  consumed; a fresh owner review is required. It cannot cancel a committed batch. With
  `expectedState: "applied"`, retirement requires the original roster and sealed lifecycle to be
  intact, current device-free verification and the same quiet target checks. A single derived shift
  already closes the retirement window. A valid receipt alone never establishes that retirement is safe.
- Retirement deactivates only originally active rows, advances the sequence and retains all worker IDs,
  original decisions and audit evidence. Repeating either operation requires the same closing admin,
  trimmed reason and intact state. Retirement retries also recheck device verification and evidence.
  A safe retry returns zero. Retired batches cannot be reapplied. Keep late uploads and reconcile them.
- On failure, preserve evidence, disable new imports and reconcile privately under separate authority.
  Rolling back code does not undo writes. Retain the additive table, indexes and compatible read path.
  Never delete, automatically reactivate, overwrite attendance or replay a batch against a restored site.

## Local verification

Run with existing project dependencies from the V2 directory.

```bash
npm run typecheck
npm test -- convex domain scripts/import-directory.test.ts scripts/rehearse-import.test.ts scripts/prepare-packet.test.ts scripts/compare-hours.test.ts web/src/areas/InitialImport.test.tsx web/src/areas/People.test.tsx web/src/areas/Worker.test.tsx
```

The tests use synthetic identities, invented workbook bytes, in-memory Convex handlers, simulated HTTP
requests and local SQLite. They exercise 159- and 160-row cohorts without employee IDs. The harness
serializes top-level transactions. Verify hosted races, real network loss, offline devices and the
operator controls independently before considering any live use.


## Hosted checks still required

The local capacity tests exercise 159 and 160 active workers with 200 active schedules. Verify the
hosted transaction budgets for index ranges, documents and bytes read and written, execution time,
argument and response size, stored receipt size and concurrent retries. Include the schedule payload
and both roster conflict indexes. Confirm the audit index `by_actor_kind` is ready before use.
An emulator result cannot establish hosted headroom. A capacity failure must abort the entire operation.
Do not split the approved cohort or bypass a guard. Test genuine browser subscription delays, changing
sessions, stale responses and loss of connectivity before release.
