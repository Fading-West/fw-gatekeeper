# ShiftBoard initial import

Local backend candidate for the 84 owner-selected ShiftBoard workers. The existing V1 importer, dashboard worker APIs and [SQLite rehearsal](RESTARTABLE-IMPORT.md) remain separate. No deployment, operator UI, network runner or actual employee payload is included. The new write path defaults to disabled.

## Local verification

From `v2/` with project dependencies installed and Node 22.18–24, run

```bash
npm run typecheck
npm test -- convex/shiftBoardImport.test.ts convex/directoryImport.test.ts convex/importV1.test.ts scripts/import-directory.test.ts scripts/rehearse-import.test.ts web/src/areas/People.test.tsx web/src/areas/Worker.test.tsx
```

The backend tests invoke the registered functions against the project schema in `convex-test`. The 84 synthetic sources include two namesakes and 72 active and 12 inactive choices. Those counts say nothing about the real selection. Tests inject a failure after the last audit insert during both apply and retirement, discard a committed reply, and issue concurrent calls. The harness serializes top-level transactions. Hosted contention, actual network failure, deployed configuration and operational timing still need independent verification in an authorized environment using fictional data.

## Review and rollout prerequisites

1. Confirm the exact target deployment, a recovery snapshot and a quiet initial load window. Check the entire worker directory, including inactive rows. Both approval and first commit require zero workers, a zero roster counter, and no pending enrollment records, recognition attempts, punches, corrections, shifts, exceptions, closeouts or closeout history. Any such row blocks the batch, including unrelated evidence. Preserve it and reconcile separately. Never clear the target to bypass this check. Do not mix in the separate V1 roster.
2. Privately verify source freshness, site, exact 84 stable ShiftBoard keys, current names and any supplied departments, and every explicit owner decision against the export. Resolve discrepancies with the owner before approval. Keep the two original files and approval evidence outside version control. The server validates the date format and binds the date to the digest. A human must verify currency, authority, and agreement between the files and projection.
3. Prepare the exact ordered [ReviewedDirectory](../domain/shiftBoardImport.ts) projection. Include the lowercase SHA-256 hashes of the original export and review bytes as `inputHash` and `reviewHash`, `asOf` as YYYY-MM-DD, a reviewer reference, and 84 rows. Each row requires an exact, nonblank, case-sensitive `sourceId`, name and boolean `active`. Department and employee ID are optional. Omitted, null or blank fields become an empty department and a null employee ID on creation. Keep the original projection unchanged on retries, including the representation of missing fields. When the source supplies status, verify it and include `sourceActive` with the same boolean. Unknown, missing or conflicting decisions block review. The API rejects unexpected fields. Text fields are bounded to 200 characters. Optional employee IDs trim and uppercase, retain leading zeros and map blanks to null. Punctuation, accent and case variants that collide after normalization block the whole batch. Names never identify workers.
4. Independently compute and verify `directoryDigest(batch)` from the shared module. This hashes canonical JSON of the purpose and complete ordered projection, including both file hashes. Keep the approved digest and projection together. A changed field, ordering or status requires a new review. This digest is an integrity check. It cannot prove who signed the files.
5. Under separate release authorization, regenerate and verify Convex types, deploy the additive schema and functions together, and verify the intended target. Provide an authenticated admin caller for the four functions in [the contract](../CONTRACT.md#54-people). Only after owner sign-off should the deployment operator pin the exact reviewed digest in the non-secret deployment variable `FWG_SHIFTBOARD_APPROVED_SHA256`. Missing or different pins block approval and first commit. Keep other deployments disabled. The synthetic CLI has no production mode.

## Commit and verify

- A current, enabled admin who has cleared the password-change gate calls `approve` with the batch, digest and explicit `ownerApproved: true`. The server records the authenticated administrator and audit event. Save the returned approval ID privately with the target and digest. An identical retry by the same admin recovers the ID while enabled. A pending approval cannot be replaced silently.
- The same admin calls `apply` with that ID, digest and identical batch. One transaction inserts all 84 workers with reviewed statuses, increments the roster sequence per worker, stores the source ID, worker ID and original status for each row in the approval document, and writes the audit entry. Join time is commit time, also used for inactive workers' deactivation time. No V1 links, face templates, accounts, attendance calculations or historical records are created. The normal worker APIs and subsequent engine jobs still operate. Verify normal schedule processing before permitting closeout.
- On a lost reply, query `receipt` with the saved ID and digest. If still approved, retry the unchanged request. If applied, require `intact: true`, 84 unique bindings, the exact source set and original choices, expected active and inactive counts, and no unexpected side effects. Compare the private mapping against the admin worker list including inactive workers. Confirm the audit entries and roster counter. An intact replay returns zero creations. Missing receipts, mismatches, changed workers or unexpected lifecycle states require investigation. Never fall back to ordinary create or infer missing links from names.
- Remove the deployment pin after verification. Receipt inspection and safe retirement remain available. Protect the ledger and backup as personnel data. The ledger retains IDs and decisions. Audit entries contain the member, time, reason when applicable, and operation metadata. Use a non-sensitive reason. The database and audit log are not independently tamper-proof.

## Rollback boundaries

`retire` requires the approval ID, digest, a nonblank reason and expected state. Record the decision separately before running it.

- With `expectedState: "approved"`, cancellation writes no workers. A later attempt requires a fresh review hash and new approval. A stale cancellation fails if apply already committed.
- With `expectedState: "applied"`, retirement checks every binding, worker, sequence, approval metadata and the roster counter against the saved snapshot, and repeats the no-activity checks. Even a scheduled job producing an empty shift can close this window. An intact receipt confirms worker state only. It does not establish that retirement is safe.
- Retirement atomically deactivates only the originally active workers, bumps their roster sequences, retains all IDs and original decisions, and audits the reason. A repeat is a no-op. Retired batches cannot be reapplied. No deletion, restoration of the empty database, automatic reactivation or reversal of downstream effects is provided.
- Once blocked, preserve history and reconcile under separate authorization. Rolling back code alone leaves workers and receipts in place. Disable new imports and retain the additive table, indexes and a compatible read path in any rollback release.
