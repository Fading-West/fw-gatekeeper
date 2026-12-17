# Restartable ShiftBoard rehearsal

Use only synthetic fixtures. Two formats are accepted:

- The legacy [synthetic input](../spec/fixtures/restartable/input.json) and [mock owner review](../spec/fixtures/restartable/review.json) have no workbook provenance and exactly 84 sources (72 active, 12 inactive choices). This format is kept unchanged so historical 84-row stores and receipts remain verifiable. It is accepted only by this synthetic rehearsal, never by the packet compiler.
- The v3 [synthetic input](../spec/fixtures/shiftboard-v3/input.json) and [mock owner review](../spec/fixtures/shiftboard-v3/review.json) carry `source` (a hash of a [placeholder file](../spec/fixtures/shiftboard-v3/workbook.synthetic.txt), not a spreadsheet, and a sheet name), a `sourceRow` per row and the review's `count`. This fixture mirrors the same 84 invented rows. For v3 inputs the batch size comes only from the reviewed count; tests also rehearse 159- and 160-row cohorts.

These numbers do not describe any employee group. The local SQLite database represents both the target and the durable import ledger. There is no live transport, login or kiosk operation.

## Run locally

From `v2/` with the project dependencies installed and Node 22.18–24 (built-in experimental SQLite), run the following Bash commands. Keep the same directory for every retry. The digest below pins only the legacy mock review. For the v3 fixture use `fixture=spec/fixtures/shiftboard-v3` and `approval=2dfe4f5e36c8e2c492d10759c09ebd9dddeccce200ddb218ea2d7dfbb08f0f2d`; the commands and expected counts are the same.

```bash
fixture=spec/fixtures/restartable
approval=7fa64c47cb5b4f10ba8685e404affdee905d5717b8aa58e67dd80bfb818d7c03
args=(--input "$fixture/input.json" --review "$fixture/review.json" --as-of 2026-12-16)
npm run --silent import:rehearse -- "${args[@]}" --dry-run
```

The preview validates the entire batch. Without a state path it assumes an empty rehearsal store. It prints counts only. Initialize once in a private directory on durable local storage. Record the path privately before starting.

```bash
umask 077
work=$(mktemp -d "$HOME/gatekeeper-rehearsal.XXXXXXXX") || exit 1
state="$work/target.rehearsal.sqlite"
printf '%s\n' "$state"
npm run --silent import:rehearse -- "${args[@]}" --state "$state" --init-local "$approval"
```

Apply, check the saved state, and repeat the apply to confirm zero new workers.

```bash
npm run --silent import:rehearse -- "${args[@]}" --state "$state" --apply-local "$approval"
npm run --silent import:rehearse -- "${args[@]}" --state "$state" --dry-run
npm run --silent import:rehearse -- "${args[@]}" --state "$state" --apply-local "$approval"
```

Expect the reviewed count confirmed (84 for both fixtures), 72 active, zero remaining. The second apply reports zero created. The CLI exits nonzero on a conflict. Do not initialize another store to work around a missing receipt, blocked state, interrupted initialization or a different review. Preserve the store, adjacent SQLite journal and original files together. A crash can leave a hot journal requiring SQLite recovery on the next authorized writable open. A read-only preview may fail until then.

## Identity, status and restart rules

- Both files must declare synthetic scope and the exact effective date. The review requires explicit owner approval, reviewer reference, SHA-256 of the entire input and exactly one create decision with an active or inactive choice per source. The caller confirms the SHA-256 of the **review** on each write. The fixture simulates this evidence. A digest checks bytes and cannot authenticate a human.
- v3 files also state the same workbook SHA-256 and sheet in both input and review, and the review states the count, which must equal both the number of input rows and the number of decisions (1 to 250). Each decision names a (`sourceId`, `sourceRow`) pair, and the decisions must cover exactly the input's pairs. Input rows must already be in strictly ascending original row order; duplicates or any other order block the batch rather than being reordered. Source IDs that fold to the same alias key (case, width, accent, spacing or punctuation) block, and a source ID written as a sheet reference must be exactly `<sheet>!<sourceRow>`. Employee IDs stay optional. Nothing pads, truncates, splits or selects rows.
- The legacy wrapper permits only 84 distinct, immutable, case-sensitive `sim-` source identifiers; v3 synthetic fixtures also use `sim-` identifiers. It checks the name, optional department and employee ID, and any supplied source status. An unknown or conflicting status, repeated key, missing decision, extra field or employee ID collision blocks the batch before any new rows. No default activation. Inactive workers are created inactive. The [directory planner](DIRECTORY-IMPORT.md) handles normalization and collisions. A name never identifies a worker.
- Initial state must be empty. Only the exact previously committed portion of this reviewed batch can resume. Each source gets an internal UUID. Worker, source-to-worker receipt, status, timestamp and progress commit together in one immediate transaction with full SQLite synchronization. A second runner sees the committed state when it acquires the lock. Every transaction checks all existing rows against the reviewed batch. There are no updates to divergent identities.
- A crash before commit leaves that source pending. After commit, a lost reply is harmless because the target already has the receipt. Reapply the same approved files against the same state. A missing, changed or unrelated record blocks continuation. Do not guess by name or employee ID.
- The only application tables are `batch`, `workers` and `receipts`. The batch records the two hashes, review reference, dates, committed count and retirement time. Each receipt preserves the original status, source and worker IDs, ordinal, commit time and a digest covering the approved row and worker ID. The table layout and fingerprint format are unchanged from the 84-row rehearsal; a v3 row's fingerprint simply also covers its `sourceRow`, and the review hash already binds the workbook source and count. This is local audit evidence, not a tamper-proof external log. Restrict access to the database and keep a verified backup while the process is stopped.

## Rollback limits

Optional local retirement, only after verifying the target and receipts, uses the original approval digest.

```bash
npm run --silent import:rehearse -- "${args[@]}" --state "$state" --rollback-local "$approval"
```

This retires the entire batch, including any unfinished portion. It atomically deactivates only confirmed, previously active workers. Already inactive rows stay inactive. Worker IDs and receipts remain. Repeating retirement changes nothing. Reapplying a retired batch is blocked. A divergent store requires investigation before retirement.

## Verification and future requirements

Run `npm test -- scripts/rehearse-import.test.ts scripts/prepare-packet.test.ts scripts/import-directory.test.ts convex/directoryImport.test.ts`. The process-exit tests interrupt before a receipt, after commit and after the final commit.

The separate [ShiftBoard backend candidate](SHIFTBOARD-IMPORT.md) commits the entire reviewed batch and its bindings in a single Convex mutation. This SQLite rehearsal remains synthetic-only and has no live transport. Its review-file hash alone cannot enable the backend import. Live import remains on HOLD pending owner decisions and independent review. Never replay raw worker creation after a lost response.
