# ShiftBoard initial import

This is a local candidate for one 84-row, owner-reviewed directory. Initial writes default to disabled.
The [SQLite rehearsal](RESTARTABLE-IMPORT.md) remains synthetic-only. The admin control uses the signed-in dashboard session. No deployment, employee file, device inspection or attendance cutover is included.

## Stop conditions

Use this path only on a verified new target before device provisioning. Preserve any evidence of prior
use. A zero queue report, recent heartbeat, or empty database cannot rule out offline work.

- Independently verify the site, deployment identity and history, timezone, current attendance source,
  backup and recovery plan. Freeze competing imports, schedule changes and device provisioning during
  verification. Reconcile cached rosters, outstanding acknowledgments, queued and quarantined events,
  disconnected devices and restored copies outside this path. If any history or uncertainty remains,
  leave both gates unset. Never clear records or reset device sequences to pass a guard.
- Approval and first commit require zero workers including inactive ones, zero roster counter, no purge
  marker, no prior committed batch or competing approval, no kiosk rows (including retired devices) or
  kiosk audit history, no pending schedule rebuild or forward jobs, and no enrollment requests,
  recognition attempts, punches, corrections, shifts, exceptions, closeouts or closeout history.
  Existing admin accounts and schedules are compatible. The guards run again on a pending approval retry.
- Have the owner confirm source freshness, authority, effective date, explicit decisions and schedule
  coverage. Confirm any unassigned workers and off days independently. The engine keeps unscheduled
  rows unscheduled. Ambiguous, unsupported or already-started applicable shifts block the batch, using
  the existing start-minute rule. Schedule definitions are read at commit, outside the approval digest.
  Do not backdate, change a schedule or infer eligibility to get an import through.

## Independent review and release gates

1. Retain the original export, review bytes, signed approval and exact ordered [projection](../domain/shiftBoardImport.ts)
   privately. Verify the two lowercase SHA-256 hashes (`inputHash`, `reviewHash`), `reviewer`, factory
   date `asOf` in YYYY-MM-DD form and all 84 rows. Require unique exact case-sensitive `sourceId`,
   name and boolean `active`. Department and employee ID are optional. Omitted, null or blank fields
   store as an empty department and null employee ID. Preserve the exact representation on retry.
   Verify default schedule coverage when department is absent. Require `sourceActive` on every row. Use the supplied source
   boolean or explicit null only for verified absence. Contradictions fail. Resolve any ambiguity with
   the owner. Names never identify workers. Text fields are bounded to 200 characters. Optional employee
   IDs trim and uppercase, blanks map to null and leading zeros remain. Normalized collisions block import.
2. Independently compute `directoryDigest(batch, { deployment, timezone })` with the shared module.
   The v2 purpose, target, file hashes and exact ordered projection are bound together. Use the platform
   HTTPS deployment URL and exact factory timezone. The server reads `CONVEX_CLOUD_URL` and factory
   settings. Missing or unsupported deployment URLs fail closed. The supported form is a single
   lowercase deployment label under `convex.cloud`. Verify the effective timezone including any default.
   Any change requires a new review. Legacy unscoped receipts remain stored and require separate
   reconciliation. Never copy an old pin, fabricate target fields or replay an old request.
3. Only with separate release authorization, validate the schema, indexes, generated types and
   [admin functions](../CONTRACT.md#54-people) together on an isolated hosted target first. Confirm
   session expiry, subscription invalidation, contention and transaction limits on representative
   synthetic schedules. Confirm access control over the deployment configuration and audit trail.
4. After independent approval, the operator can set `FWG_SHIFTBOARD_APPROVED_SHA256` to that exact
   digest. Only after verifying the pre-provisioning state can the operator separately set
   `FWG_SHIFTBOARD_DEVICE_FREE_SHA256` to `deviceFreeDigest(digest, factoryDate)`. Both are non-secret
   deployment controls. Neither proves a signature, file authenticity or physical device state. The
   operator is trusted. Leave disabled if verification is unavailable. First approval and first apply
   require both controls and `asOf` equal to the current factory day. Unset both after verification,
   before enabling devices, on any uncertainty or when the window ends.

## Private packet and dashboard

The private source follows the shape of the fictional restartable fixture with
`synthetic: false`, the actual factory date and exactly 84 directory rows.
Each row has a stable source ID and name. Department, employee ID and supplied
source status are optional. The owner file also has `synthetic: false`, the
same date, `inputSha256` over the original bytes, a named `reviewedBy`,
`ownerApproved: true` and one explicit create decision with active or inactive
status per source ID. These are representations of a completed review.
Never change a fixture flag to turn a rehearsal into a real roster.
The packet compiler checks the format and exact hash. It cannot authenticate
the owner or verify employment, freshness, schedules or device state.

In a private location, the offline compiler can prepare the file after review.
It reads two UTF-8 JSON files, refuses duplicate fields, prints aggregates and
the target-bound digest, and creates a new private file without overwriting
anything. It never connects to the supplied URL. Keep all three files private.

```bash
npm run --silent import:packet -- --input "$SOURCE" --review "$DECISIONS" \
  --as-of "$FACTORY_DATE" --deployment "$CONVEX_CLOUD_URL" --timezone "$FACTORY_TIMEZONE" \
  --output "$PRIVATE_PACKET"
```

The designated fictional staging URL is excluded. The disconnected product
build also has no eligible backend. In a separately authorized build an admin
can open People → Initial ShiftBoard import. Opening the packet checks it
locally and requests readiness using only the digest and date. Confirm the
target, digest, counts and every row against the original approval. Only an
enabled and pinned target can offer approval. Record approval, then separately
confirm creation after checking schedule coverage. Each transaction validates
the scope and current authorization again. A readiness result cannot guarantee
the later transaction. Closing the preview cannot cancel a submitted request.

If interrupted, the same admin can reopen the identical packet. Verify the
receipt before doing anything else. A changed or retired initial snapshot
requires reconciliation. Cancellation and retirement remain separate admin
API operations. No dashboard button silently compensates for a changed row.

## Apply and verify

- All six functions require an enabled admin with a current, unrevoked, unexpired session and no
  outstanding password change. Session time is checked when the handler runs, before cron cleanup.
  The approving admin calls `approve` with the exact batch, digest and `ownerApproved: true`. Save the
  ID, target and digest privately. The flag records the caller's assertion. It cannot authenticate
  the owner. If the reply is lost, that same admin may use the read-only `recover({ digest })` for
  the current approval ID even after removing the pins. This does not authorize a write.
- The same admin calls `apply` with the approval ID, digest and identical batch. One transaction writes
  the reviewed workers, original status bindings, per-worker sequences, applicable current-day shifts,
  receipt and audit. Join time is commit time. Initially inactive workers have the same deactivation
  time. No punch, V1 link, account, face template or historical attendance is inferred. A competing
  sign-off that commits first blocks import. After import, closeout sees the applicable shifts immediately
  under existing acknowledgment rules. Check complete expected coverage before allowing sign-off.
- On a lost response, inspect `receipt({ approvalId, digest })`. If approved, retry only the exact
  request with all prerequisites still met. If applied, check `intact`, 84 distinct source and worker
  bindings, owner decisions, worker details including inactive rows, counter, audit and schedule results.
  An intact applied retry returns zero creations even after unpinning. A changed worker or ledger needs
  investigation. Do not call ordinary worker creation to fill gaps. Protect backups, receipts and
  audit logs as personnel information. Database hashes cannot detect coordinated privileged rewriting.

## Cancellation and recovery

- An eligible admin may call `retire` with the exact ID, digest, expected state and a non-sensitive
  reason under separate recovery authorization. The backend retains the existing first-call admin
  policy. Decide whether to require an independent second approval before release.
- With `expectedState: "approved"`, cancellation writes no workers and frees the slot for a fresh
  review hash. It cannot cancel a committed batch. With `expectedState: "applied"`, retirement
  requires the original roster and sealed lifecycle to be intact, current device-free verification
  and the same quiet target checks. A single derived shift already closes the retirement window.
  A valid receipt alone never establishes that retirement is safe.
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
npm test -- convex domain scripts/import-directory.test.ts scripts/rehearse-import.test.ts scripts/compare-hours.test.ts web/src/areas/People.test.tsx web/src/areas/Worker.test.tsx
```

The tests use synthetic identities, in-memory Convex handlers, simulated HTTP requests and local SQLite.
The harness serializes top-level transactions. Verify hosted races, real network loss, offline devices
and the operator controls independently before considering any live use.
