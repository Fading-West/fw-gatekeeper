# Offline directory import candidate

Run from `v2/` with the project's Node version and installed dependencies. This tool reads local JSON and writes only an optional local batch of additions. It has no target URL, backend client, authentication or deployment step. The separate V1 importer handles legacy identities, punches, schedules and corrections. Never pass this batch to `import:v1`. Keep the shared staging environment fictional-only.

For durable local receipts, explicit status choices and recovery tests, see the [restartable synthetic rehearsal](RESTARTABLE-IMPORT.md).

## Rehearse with synthetic inputs

```bash
fixture=spec/fixtures/directory
npm run --silent import:directory -- --input "$fixture/input.json" \
  --as-of 2026-12-15 --review "$fixture/review.json" --dry-run
```

Expect four directory entries, two proposed additions, one verified existing worker, one exclusion and no conflicts. Omit `--review` for an initial inventory. It will report four unreviewed entries and block all additions. The CLI prints aggregate counts. Exit 0 means success, 1 means review or identity conflicts, and 2 means a flag, schema, file or output problem.

To exercise the local write and repeat it, use a fresh private scratch directory outside the repository.

```bash
umask 077
scratch=$(mktemp -d) || exit 1
for attempt in 1 2; do
  npm run --silent import:directory -- --input "$fixture/input.json" \
    --as-of 2026-12-15 --review "$fixture/review.json" \
    --apply-local --output "$scratch/additions.json" || break
done
```

Expect `created`, then `unchanged`. The file contains version, date, input and review digests, and only the approved additions with their optional identity fields, names and departments. The count called `create` is the batch size, even on replay. An existing different, truncated, symlinked or group/world-accessible output is refused. Without `--apply-local` no output file is created.

## Review the selected ShiftBoard roster

For this migration, use only the 84 selected ShiftBoard records and the current V2 worker baseline. Keep the separate V1 roster out of this batch. Check the export date, site, exact set and count against the owner's selection, including any changes since export. Hold discrepancies for the owner. Creating a worker makes them active. The candidate cannot infer eligibility, reactivate workers or set inactive status.

1. Prepare a private UTF-8 snapshot outside the repo. Use the [fixture](../spec/fixtures/directory/input.json) envelope with `asOf`, `directory` and `workers`. Require a name. An omitted, blank or null department becomes an empty string on creation. Review `directoryWithoutDepartment` before any team-specific handoff. Keep any employee ID as text. Omitted, null and whitespace-only IDs map to null. Supplied IDs are trimmed and uppercased, retaining punctuation and leading zeros. No faces, credentials, attendance or unrelated fields.
2. Use the immutable ShiftBoard record identifier as `sourceId` on every ShiftBoard entry and review decision, including records with employee IDs. It is a trimmed, case-sensitive string. Never derive it from a name, row number or department. The original format without `sourceId` still requires a nonblank employee ID as its review key and produces a version 1 file.
3. Include all V2 workers, including inactive records. Each baseline entry has `workerId`, nullable `legacyId`, `name`, boolean `active` and optional `employeeId` and `department`. Supply `sourceId` on an existing worker only from a verified import receipt linking that source to the actual V2 worker ID. A V1 legacy link and a ShiftBoard reference cannot be combined.
4. Use the [review format](../spec/fixtures/directory/review.json) with a reviewer reference, the verified date, the lowercase SHA-256 of the exact input file and one decision per source. Recheck the target and obtain fresh review after changes. The digest cannot authenticate a reviewer or establish roster currency.

Synthetic ShiftBoard directory entry and corresponding decision, shown separately below.

```json
{ "sourceId": "sb-test-01", "name": "Test Person", "department": "Demo" }
```

```json
{ "sourceId": "sb-test-01", "action": "create" }
```

## Decisions and conflicts

- `create` proposes a new worker only if there is no conflicting identity. A supplied employee ID is checked against active and inactive workers.
- `keep` requires an explicit `workerId`, an active target with the exact binding, and a matching name. Supplied nonblank department and employee ID must match. Missing, null or blank source metadata preserves existing values. Edits are separate operations. In an admin edit omission preserves either field and an explicit blank or null clears it.
- `exclude` makes no change. Review every exclusion and reconcile the exact selected population before proceeding.

Duplicate source keys, supplied employee IDs, worker IDs, non-null legacy IDs, repeated targets, or missing or conflicting decisions block the whole batch. A conservative check ignores case, accents, spacing and punctuation for name and employee-ID collisions. Names never establish a link. Namesakes require distinct source IDs and individually reviewed decisions. An existing namesake with no verified receipt, or without a reviewed keep, blocks a new creation.

## Version 2 batches

The version 2 additions carry `sourceId` as private receipt metadata. A future writer must send only `name` and optional `department` and `employeeId` to `workers.create`. For older deployments send an empty department string when unknown and omit a null ID. Never put a source key into the employee ID or legacy ID field. Persist each source-to-worker binding privately for retries. If an attempted write has no confirmed receipt, stop and reconcile it before retrying. Direct creation is not idempotent without that mapping. There is no source-ID column or new index on the server.

## Verification and rollback

- Reconcile the reviewed directory total to additions + kept + excluded. Review every exclusion. Confirm that the same inputs produce the same batch without rewriting it. After additions appear in a new baseline, old approvals must fail. A new review with explicit keeps should propose zero additions.
- Run `npm test -- scripts/import-directory.test.ts convex/directoryImport.test.ts`. The latter uses the in-memory V2 worker helper on synthetic additions. It exercises active creation, empty templates and duplicate-ID rejection without a server.
- Local rollback means discarding only the newly generated batch after matching its path and digests. Keep the original sources unchanged. Quarantine an incomplete or conflicting output and use a fresh path after review. There is no database rollback for this CLI.
- No live writer is included. A future authorized writer should verify the actual target and reviewed digests, recheck conflicts and permissions transactionally, and record each created target ID and its batch in an audit trail. On a partial failure, stop and reconcile recorded IDs before retrying. Keep V1 authoritative. Reverse only confirmed batch additions through reviewed deactivation, preserving records with history. Never delete existing workers, overwrite V1 links or wipe queues. If capture has switched, follow [cutover rollback](CUTOVER.md#8-rollback-return-to-v1) to drain and reconcile punches first.
