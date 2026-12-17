# Gatekeeper local integration

This build combines the staged enrollment dashboard baseline, optional worker metadata, versioned bulk deactivation, the device-free ShiftBoard import, signed hours, kiosk recovery, and an offline V1 coexistence simulator. No connected simulator or data migration is enabled. The standalone feature packets describe their original bases. Their independent release and rollback steps cannot be applied wholesale to this combined build.

The [product build](PRODUCT.md) packages the regular dashboard, backend and
door client together. The [import workflow](SHIFTBOARD-IMPORT.md) requires
separately reviewed inputs. A kiosk must confirm the current roster revision
before Today or Kiosks reports it as working. A lost acknowledgment, conflict
or missing credential remains visible independently of the last heartbeat.

## Compatibility boundaries

- [People](BULK-DEACTIVATION.md) uses stable worker IDs. An omitted employee ID or department is allowed. List versions, edit versions, enrollment consent and approval versions must refer to the same worker revision. Stop on ambiguous identity or a changed selection. A batch has independent per-worker transactions. A lost reply is unresolved until reconciled with audit and roster state.
- [Initial import](SHIFTBOARD-IMPORT.md) uses the optional-field safety variant only. Preserve the exact source and decision bytes, target, factory date, timezone, reviewer and individually approved statuses. An empty directory alone cannot prove a clean target. Device registration, prior device evidence, existing attendance, pending work or drift may block initial load or retirement. Keep the gates disabled. Never remove evidence to satisfy a guard. No face, account or attendance transfer is included.
- [Kiosk enrollment](CUTOVER.md) and manual capture both require version-aware clients. A previous submission with a lost response must be recovered before another capture. The original supervisor verifies the returned reference. For a future migration protect legacy open requests before unpausing approvals. Preserve consent, cancellation evidence, expiry processing, local pending keys and the existing attendance outbox. Receipt completion requires the ordered final page. A conflict cannot be repaired by advancing the counter.
- Closeout accepts legacy evidence and new hours-aware version 3 evidence. A new completion requires the exact reviewed digest, current closeout revision and any applicable blocker acknowledgement. A changed preview requires another look. A legacy match cannot verify historical hours. Future recalculation chains block completion until they drain. Signed history stays append-only. Advisory display and pair lookup remain opt-in. They make no reconciliation or payroll decision.
- The [offline client](BENCH-CLIENT.md) and [backend](BENCH-BACKEND.md) use a dedicated synthetic fixture with a fixed roster, unrelated to either the cleanup selection or the import batch. Changing the fixture counts to match a live roster would invalidate the proof. V1 camera and detection generations help identify discontinuities. All collector inputs during local testing are invented. A passing simulation establishes neither live queue safety nor a physical clock-in.

## Before operational use

The owner must establish the authoritative attendance system and cutover window, approve the exact roster and status choices, and confirm schedule coverage, including workers without a department. Determine whether the target is actually eligible for initial import. A previously provisioned or active target requires separate reconciliation. Retain the original receipt and audit history through every correction.

Coordinate compatible schema, indexes, handlers, dashboard and kiosk versions together. Legacy clients cannot safely provide the new enrollment and completion evidence. Pause affected writes during transitions. Verify session expiry and role enforcement, incomplete receipts, delayed punch uploads, background work, lost replies and device compatibility on an authorized target before enabling operations. No target is approved here.

Stop new writes on uncertainty. Keep all committed bindings, signed history, version-aware readers, protected enrollment states, cancellation records, audit log, purge markers and device queues. Preserve the dual-version schema once version 3 evidence exists. Never reset a roster sequence, clear a job counter or drop a pending submission to resume work. Reconcile affected IDs and versions under explicit authority. Reverting the interface cannot undo data changes.
