# Bulk deactivation in People

The integrated candidate combines version-checked bulk deactivation, optional worker fields, the initial import ledger, signed hours and guarded kiosk enrollment. Earlier standalone dashboard checksums do not cover this build.

## Admin workflow

1. Open **People → Workers → Deactivate workers**. The picker starts with the current search and respects the **Needs a face** filter. It excludes inactive workers. Both lists search name, employee ID, worker reference and the displayed department, including **Unknown department**. The display fallback is never stored as a department. Select individually or use **Select shown**. New search results do not replace earlier selections. **Clear all** resets the selection.
2. Choose **Review selection**. Compare the count and every **Internal worker ID** and **Selected roster version** against the approved list, including selections outside the last search. These are the exact values sent on confirmation. Employee IDs are shown separately. The picker shows current versions. Review, retry and results retain the versions captured at selection. A later roster refresh can show a different current version alongside a selected one. For a preview, cancel without confirming. If anyone changed, remove the marked entries and select them again only after verifying the new details.
3. Confirm **Deactivate N workers** once. Stay on this page. A stop request or navigation cannot recall a request already in flight. Closing or reloading the page loses the local progress display. Check the roster and audit history before continuing after an interruption.
4. Read **Actions** and **Current roster** separately. The action counts reflect the latest result for each original ID. All earlier attempts remain listed, including failures and lost responses. A committed deactivation can be followed by a reactivation. A current inactive state does not prove which request changed it. The roster shows the latest subscription data, which can lag. For an unknown outcome or disagreement, check the worker's current status, version and audit trail before making any further change.
5. On an error, remaining requests are left unsent. **Review retry** freezes only unchanged, active workers with a failed, unknown or unsent last attempt. It never adds newly visible workers. Back or Escape returns to all results. If the subset changes while under review, return to results and review again. Closed, unmounted or reloaded dialogs cannot recover their in-memory history. Do not replay an entire selection.

## Guarantees and limits

Only admins get the control. The server checks an active admin session and password-change gate on every request. The full admin worker list supplies the version used at selection. The server rechecks it within the deactivation transaction, including after a later reactivation. An older backend without versions disables selection. There is no fallback to an unguarded write.

Requests execute serially, one worker per transaction. Every actual change bumps the roster counter and records the existing `workers.deactivate` audit event with the admin and stable worker ID. Skips write nothing. There is no persistent bulk receipt or background submission of additional deactivations. Templates and past attendance stay on file. Offline kiosks may retain earlier recognition state through their next successful roster sync.

### Future attendance

The shared worker helper recomputes today immediately (and, for a status change, yesterday where the engine cron covers it). If any later shift exists, the same transaction starts the existing `engine.recomputeWorkerLater` chain and records it as a `recomputeJobs` row. It revisits later dates in 25-row pages using the current worker state, including dates beyond the former 100-row limit. This also affects individual status changes, department changes, People > Import rows and active-worker purges. A successful action confirms the worker change. Future totals can still be updating.

Closeout completion waits while any chain's current step is pending or running. A chain whose step failed or was canceled keeps its row, stops blocking closeout and is shown to admins (a critical Today item and Settings) until an admin chooses **Recompute again**, which restarts it from its stopped step. Before relying on future totals or reverting backend code, verify no chain is running or stopped (`jobs.status`), check failed scheduled functions, and reconcile affected dates and exceptions. Investigate a stopped chain's cause and last completed date before restarting it. Do not delete job rows to clear the notice or repeat the worker action to repair totals.

### Initial import and retirement

Verify the [initial ShiftBoard import](SHIFTBOARD-IMPORT.md) and original private receipt before opening the roster for edits. If the import is still being reconciled or automatic retirement is being considered, **stop before confirming any status change**. The bulk screen warns about this dependency. It does not decide whether the owner has released the roster for operational changes.

The import snapshot covers worker fields, roster versions, source bindings and the global counter. A committed change deliberately invalidates the initial snapshot. Individual reactivation advances the version again. Neither changing the status back nor rolling back the UI can make that snapshot intact.

1. On a mismatch, keep the original approval, digest, receipt, source bindings and audit events. The importer must report `intact: false` and refuse automatic replay and retirement. Never rewrite the snapshot, reset the counter, delete receipts or create replacement workers.
2. Compare the reviewed source IDs to their exact internal worker IDs, then reconcile committed deactivations, activations, current versions, later edits and attendance. Investigate unknown replies and missing or conflicting bindings individually. Never match names or infer which people should be active.
3. Record owner decisions for the affected IDs and obtain separate authorization for any individual corrections. Preserve the original audit trail and verify resulting versions and statuses. Do not retry initial import or retirement to undo an operational change.

## Verification and recovery

Individual cleanup remains paused. The last owner-reported fictional cohort had 11 inactive and 41 remaining. These numbers are a cross-check only. Before any later authorized use, refresh the target and list, clear every filter and compare each selected worker ID and current version against the approved set. Stop if any ID, version, membership or status is ambiguous or changes, even when the count stays the same. Cancel a preview without confirming.

The integrated regression suites exercise sparse workers, expired admin sessions, namesakes, stale reviews, matching counts with different identities, interrupted retries, paged recomputation and post-import status changes. Only synthetic data belongs in those suites.

Stop submissions, allow outstanding requests to settle and reconcile the original IDs and audit entries. Preserve the version-aware APIs, signed-hours readers, protected enrollment states and import ledger even if the bulk UI is withdrawn. See the [integration notes](INTEGRATION.md) for compatibility limits. Code rollback cannot reverse a committed worker change. Restore only individually authorized workers after checking current status and later edits. Verify the resulting audit and roster propagation.
