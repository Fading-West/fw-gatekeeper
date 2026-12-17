# Bulk deactivation in People

Based on the locally recorded staging dashboard candidate `v2/enrollment-ui-dec17` at `59f64c8af487e2a506dab251837d1970d858ccd9`. The pre-review checksum packet for `dc02f8e` does not describe this revision. Regenerate both candidate manifests and verify the current dashboard and backend baselines separately before any rollout.

## Admin workflow

1. Open **People → Workers → Deactivate workers**. The picker starts with the current search and respects the **Needs a face** filter. It excludes inactive workers. Both lists search name, employee ID, worker reference and the displayed department, including **Unknown department**. The display fallback is never stored as a department. Select individually or use **Select shown**. New search results do not replace earlier selections. **Clear all** resets the selection.
2. Choose **Review selection**. Verify the count and every identity, including selections outside the last search. For a missing employee ID, use the stable worker reference to distinguish namesakes. Back or cancel without writing. If anyone changed, remove the marked entries and select them again only after verifying the new details.
3. Confirm **Deactivate N workers** once. Stay on this page. A stop request or navigation cannot recall a request already in flight. Closing or reloading the page loses the local progress display. Check the roster and audit history before continuing after an interruption.
4. Read **Actions** and **Current roster** separately. The action counts reflect the latest result for each original ID. All earlier attempts remain listed, including failures and lost responses. A committed deactivation can be followed by a reactivation. A current inactive state does not prove which request changed it. The roster shows the latest subscription data, which can lag. For an unknown outcome or disagreement, check the worker's current status, version and audit trail before making any further change.
5. On an error, remaining requests are left unsent. **Review retry** freezes only unchanged, active workers with a failed, unknown or unsent last attempt. It never adds newly visible workers. Back or Escape returns to all results. If the subset changes while under review, return to results and review again. Closed, unmounted or reloaded dialogs cannot recover their in-memory history. Do not replay an entire selection.

## Guarantees and limits

Only admins get the control. The server checks an active admin session and password-change gate on every request. The full admin worker list supplies the version used at selection. The server rechecks it within the deactivation transaction, including after a later reactivation. An older backend without versions disables selection. There is no fallback to an unguarded write.

Requests execute serially, one worker per transaction. Every actual change bumps the roster counter and records the existing `workers.deactivate` audit event with the admin and stable worker ID. Skips write nothing. There is no persistent bulk receipt or background submission of additional deactivations. Templates and past attendance stay on file. Offline kiosks may retain earlier recognition state through their next successful roster sync.

### Future attendance

The shared worker helper recomputes today immediately. If any later shift exists, the same transaction queues the existing `engine.recomputeWorkerLater` chain and increments `settings.forwardJobs`. It revisits later dates in 25-row pages using the current worker state, including dates beyond the former 100-row limit. This also affects individual status changes, department changes and active-worker purges. A successful action confirms the worker change. Future totals can still be updating.

Closeout completion waits until all counted chains finish. Before relying on future totals or reverting backend code, verify the job count returns to zero, check failed scheduled functions, and reconcile affected dates and exceptions. If a chain fails, retain the closeout block. Investigate its last completed date and coordinate an authorized recovery of the outstanding work. Do not clear the counter to force a closeout or repeat the worker action to repair totals.

### Initial import and retirement

The initial ShiftBoard importer is a separate candidate. When integrated, verify its original private receipt before opening the roster for edits. If the import is still being reconciled or automatic retirement is being considered, **stop before confirming any status change**. The bulk screen warns about this dependency. This branch has no import table and cannot independently determine the import phase.

The import snapshot covers worker fields, roster versions, source bindings and the global counter. A committed change deliberately invalidates the initial snapshot. Individual reactivation advances the version again. Neither changing the status back nor rolling back the UI can make that snapshot intact.

1. On a mismatch, keep the original approval, digest, receipt, source bindings and audit events. The importer must report `intact: false` and refuse automatic replay and retirement. Never rewrite the snapshot, reset the counter, delete receipts or create replacement workers.
2. Compare the reviewed source IDs to their exact internal worker IDs, then reconcile committed deactivations, activations, current versions, later edits and attendance. Investigate unknown replies and missing or conflicting bindings individually. Never match names or infer which people should be active.
3. Record owner decisions for the affected IDs and obtain separate authorization for any individual corrections. Preserve the original audit trail and verify resulting versions and statuses. Do not retry initial import or retirement to undo an operational change.

When combining the optional-fields branch, keep its version-checked edit arguments and use the same `matchesWorker` predicate in both views. Run the synthetic integration probe with an applied import, bulk deactivation and individual reactivation. Verify the original bindings survive, both automated operations reject, and rejected attempts write nothing.

## Verification and rollout

From `v2/` in a clean checkout with dependencies installed, use the following local checks.

```bash
npm run typecheck
npm run lint
npm test -- convex/deactivateReviewed.test.ts convex/access.test.ts convex/review.test.ts web/src/areas/People.test.tsx web/src/areas/BulkDeactivate.test.tsx web/src/areas/Enroll.test.tsx web/src/areas/Schedules.test.tsx
VITE_CONVEX_URL=https://synthetic.invalid FWG_ENABLE_FACE_MODELS=upstream npm run build
```

The last command tests compilation only. Discard its output. The synthetic tests use React's test renderer and the in-memory Convex harness.

1. With release authorization, record the current dashboard artifact, backend SHA and target for each environment. Compare this change against both release baselines. Integrate only the reviewed delta, preserving any independent People, import and enrollment changes. No schema migration, data operation or kiosk update is required.
2. Release the compatible backend **first**. Verify the ordinary list shape is unchanged and the admin full list includes worker versions. Check the admin-only mutation in a fictional test environment. Then build the dashboard with the existing target-specific hosted build script and release that exact revision to staging.
3. With separate test authorization, use disposable fictional workers. Leave the ten previously deactivated workers alone. Verify admin selection, keyboard cancellation, narrow-screen review, inactive exclusion, concurrent edits, partial progress, retry and audit counts. Check the single-worker controls and preserved history. Verify viewer and supervisor restrictions. Promote the same reviewed delta backend first and dashboard second only after acceptance. Do not perform a production bulk action as a smoke test.

## Rollback

Stop submissions, let in-flight requests settle and reconcile affected IDs against per-worker audit events. Restore the previously recorded dashboard artifact first. The additive backend can remain while old tabs refresh. If necessary, revert only the guarded mutation and admin list addition on the correct backend baseline. Recheck the previous single-worker access controls. No database restore is needed.

Code rollback does not reactivate workers. For a mistaken change, review the exact audited IDs, subsequent edits and current authorization first. Restore only approved workers individually through **People → Inactive → worker → Reactivate**. Verify the activation audit and roster propagation separately. Never reactivate the entire inactive list.
