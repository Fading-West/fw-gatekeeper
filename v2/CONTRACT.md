# FW Gatekeeper v2: build contract

Four builders work in parallel and never talk to each other. This file is the only agreement between
them. If something here is ambiguous, pick the reading that keeps code smallest and note it in your
handoff; do not invent cross-builder APIs.

Goals, in order: **keep v1's domain rules** (`spec/rules.md`), **less code**, **faster**, **better UI**.
v1 (repo root) is untouched and keeps running. Nothing in v2 touches a Convex cloud deployment.

Product guardrail: v1 `vision.md` still applies (the door is the source of truth; offline kiosks;
audited corrections; supervisors need actions, not noise).

---

## 1. Architecture

```
 ┌───────────────────────────── Kiosk (Pi, Python, one process) ─────────────────────────────┐
 │ camera source ─► fwg_face (SCRFD → align → MobileFaceNet) ─► matcher ─► state machine      │
 │ (v4l2 | file sim)                                                         │                 │
 │                     SQLite: roster · supervisors · punch/attempt outbox ◄─┘                 │
 │ 127.0.0.1:5555 full-screen page (HDMI)          sync thread ── HTTPS, Bearer gkd2_… ──┐    │
 └───────────────────────────────────────────────────────────────────────────────────────┼────┘
                                                                                         │
 ┌──────────────────────────── Convex (local backend in dev/test) ───────────────────────▼────┐
 │ http.ts  /kiosk/v1/*  (device credential → kiosk row)                                       │
 │ ingest mutations ─► punches / corrections (immutable evidence)                              │
 │                 └─► engine.recompute(worker, date±1) ─► shifts + exceptions (stored rows)   │
 │ crons: engine 5 min · kiosk status+alerts 15 min · session expiry 1 min · enroll expiry 1 h │
 │        attempt retention daily                                                              │
 │ public queries/mutations (role-checked) ◄──── WebSocket (useQuery / useMutation) ─────┐     │
 └───────────────────────────────────────────────────────────────────────────────────────┼─────┘
                                                                                         │
 ┌──────────────────── Dashboard: static SPA (Vite + React 19 + Tailwind 4) ─────────────┴─────┐
 │ Today · Review · People (+ browser enrollment via face/web + onnxruntime-web) · Kiosks ·    │
 │ Records · Settings                                                                          │
 └─────────────────────────────────────────────────────────────────────────────────────────────┘
```

No Next.js, no REST proxy, no polling, no face service, no photos stored anywhere.

## 2. Layout and ownership

`v2/` is one npm project (convex + domain + web + face/web) plus two uv projects (face/python, kiosk).

| Path | Owner | Notes |
|---|---|---|
| `CONTRACT.md`, `README.md` | architect | frozen |
| `spec/rules.md`, `spec/constants.json` | architect | frozen; B may fill `face.liveness` only |
| `spec/fixtures/engine/**`, `spec/fixtures/v1-export/**` | A | JSON fixtures citing rule ids |
| `spec/fixtures/face/**` | B | parity references, consistency cases |
| `spec/fixtures/pin.json` | C | PBKDF2 test vector A must also pass |
| `domain/types.ts`, `domain/api.ts`, `domain/constants.ts`, `domain/index.ts` | architect | frozen |
| `domain/**` (everything else: engine, time, csv, digests) | A | pure TS, no Convex imports |
| `convex/schema.ts` | A (written by architect) | shapes must stay as in §4 |
| `convex/**` | A | |
| `scripts/import-v1.ts`, `scripts/e2e.sh` | A | |
| `face/web/**` | B | `index.ts` signatures and `math.ts` frozen; bodies are B's |
| `face/python/**` | B | package `fwg_face` |
| `eval/**`, `scripts/fetch-models.mjs`, `scripts/fetch-samples.*` | B | |
| `kiosk/**` | C | package `fwg_kiosk`, deploy scripts in `kiosk/deploy/` |
| `web/**`, `vite.config.ts` | D | |
| `package.json`, `package-lock.json`, `tsconfig.json`, `vitest.config.ts`, `eslint.config.js`, `.gitignore`, `.npmrc` | architect | a builder may **add** a dependency or script; never remove or bump others; note it in the handoff |

Frozen means: do not edit. If you must, make the smallest change, explain it at the top of your
handoff, and keep every other builder compiling.

## 3. Conventions (all builders)

- **Time.** Instants are epoch ms (`number`). A factory date is `"YYYY-MM-DD"`; a wall time `"HH:MM"`.
  Factory dates are computed **once at ingest** (R-TIME-01). Display converts with `Intl.DateTimeFormat`
  and the `settings.timezone`. Never parse or store offset strings.
- **Constants.** Read `spec/constants.json` (TS: `import { C } from "domain/constants"`; Python:
  `fwg_face.constants.load()`). A literal that duplicates a constant is a bug.
- **Ids.** Convex ids are opaque strings. TS uses `Id<"table">` from `domain/types.ts`.
- **Queries never read `Date.now()`.** Anything time-dependent (kiosk status, "missing", "not yet due",
  presence) is materialized by mutations and the crons. The dashboard passes "today" explicitly,
  computed in the browser from `settings.timezone`.
- **Errors.** Public functions throw `new ConvexError<ApiError>({ code, message, details? })`
  (`domain/api.ts`). HTTP endpoints return `{"error": {"code", "message"}}` with the status in §6.
- **Audit.** Every privileged write (accounts, workers, faces, purges, kiosks, credentials, schedules,
  corrections, reversals, exception reviews, closeouts) inserts one `auditLog` row in the same mutation.
- **Plain language.** Every user-facing string (dashboard and kiosk screen) is short, concrete, and
  free of internal terms ("evidence key", "roster sequence", ids).

## 4. Data model (`convex/schema.ts`)

| Table | One row per | Key invariants |
|---|---|---|
| `members` | portal account (+ `users`/auth tables from Convex Auth) | role ∈ admin/supervisor/viewer; ≥1 active admin always; `kioskPin` is a PBKDF2 hash, never plaintext, plus the kiosk `verifier` (§6.7; absent → "PIN must be set again"); `kioskPinPrevious` = the replaced PIN with `replacedAt` (cleared with the PIN); `kioskRightsSince` = when the member last became an active admin/supervisor (null while not one; absent = since creation), `kioskRightsEndedFrom`..`kioskRightsEndedAt` = their last period of rights that ended (deactivated or made a viewer; kept after reactivation) (§6.4) |
| `kioskPinFailures` | (kiosk, member) with server-checked wrong PINs | unique (`kioskId`, `memberId`); checks reserved before they run and given back when the PIN proves right; deleted by the right current PIN or a PIN change (R-PIN-02) |
| `settings` | singleton `key:"factory"` | timezone editable only while `punches` is empty (R-TZ-02); written only by `settings.update` (hot read: every kiosk upload); `scheduleRecompute`/`forwardJobs` are legacy, never read |
| `rosterCounter` | singleton `key:"roster"` | +1 in the same mutation as every worker write; `lastPurgeSequence` set on purge |
| `pendingEnrollments` | kiosk enrollment awaiting approval (R-PIN-04) | unique (`kioskId`, `requestKey`); `template` non-null for open `awaiting_review` or legacy `pending` rows; never read by the roster |
| `workers` | person | `employeeId` unique (uppercase, trimmed) when set; `rosterSequence` = counter value of its last write; `template` null after purge; `deactivatedAt` set iff inactive |
| `schedules` | shift template | `days` sorted unique 0..6; `supported=false` only for imported rule-breakers |
| `kiosks` | device | `credentialHash` = sha256 hex of full token, unique; `status`/`warnings` materialized; at most one `pendingReceipt` |
| `punches` | raw door event | **immutable**; unique (`kioskId`, `idempotencyKey`); `factoryDate` fixed at insert |
| `corrections` | overlay action | immutable except `reversal`, which is set at most once |
| `recognitionAttempts` | one door encounter | unique (`kioskId`, `idempotencyKey`); no images |
| `shifts` | worker × factoryDate with any punch, schedule, or exception | derived; upserted by the engine (stable `_id`); not rewritten when unchanged (`computedAt` = last write); index `by_date_punches` serves the hours export |
| `recomputeJobs` | unfinished tracked recompute chain (schedule-change batch or a worker's later dates) | `scheduledId` = the chain's current `_scheduled_functions` step; deleted by the last step; a row whose step failed/was canceled stays until `jobs.retry` (R-SYS-01) |
| `recomputeMarks` | factoryDate | `evaluatedAt` = start of the engine cron's last complete pass over that date (monotonic) |
| `exceptions` | problem with stable `key` | derived; never deleted; status per R-EXC-03..05 |
| `closeouts` / `closeoutHistory` | factoryDate / complete-or-reopen event | `revision` +1 per save |
| `alertEpisodes` | kiosk × condition episode | open while `resolvedAt` null |
| `alertEmails` | alert email (outbox) | `pending` → `delivered` \| `failed`; Resend `Idempotency-Key` = `fw-gatekeeper-v2-alert-<_id>`; finished rows deleted after 30 days (R-ALERT-03) |
| `auditLog` | privileged action | append-only; index `by_table_action` serves the activity feed (§6.8) |

**Effective punches** for (worker, date) = raw punches with that factoryDate, minus those with an
active `void` correction, plus active `add_in`/`add_out` corrections (ref `c:<correctionId>`).

**Recompute rule (A).** Any write that changes effective punches for (W, D) calls
`recomputeWorker(W, [D-1, D, D+1])` in the same mutation. Schedule edits and worker department/active
changes recompute today and later dates that already have rows; an active change also recomputes
yesterday where the cron covers it (`activeChangePastDates`: an active worker, or an inactive one's open
row), so a cron pass under way cannot mark a skipped row evaluated. Crons recompute today and yesterday
for every active worker in batches of **50**. A recompute writes a `shifts` or `exceptions` row only
when it changed. A row counts as evaluated at `max(computedAt, recomputeMarks.evaluatedAt)` for its
date (closeout freshness, R-CLOSE-04; `TodayView.computedAt`).

**Tracked chains (A).** `scheduleForwardRecompute` and `startWorkerLater` insert a `recomputeJobs` row
and schedule its first step in the caller's transaction; each step reschedules itself and records the
new step, and the last step deletes the row. `closeouts.save` (complete) refuses while any row's step
is `pending`/`inProgress` (`ctx.db.system.get`); any other state with the row still present is
"stopped": it does not block, Today shows a `system` attention item, and `jobs.retry` restarts it.

## 5. Convex public API (A ↔ D)

Every handler's return type is annotated with the `domain/api.ts` type shown. Roles: **A** admin,
**S** supervisor, **V** viewer. Every function except `members.me`/`members.changePassword` rejects a
member with `mustChangePassword` (`PASSWORD_CHANGE_REQUIRED`). Arg types are TS shorthand for Convex
validators; `?` = optional. Lists are bounded by the date argument; a per-day list of rows that grow
with traffic (scan log, recognition attempts, exceptions) returns at most `records.maxDayRows`
(**2000**): scans and attempts newest first; exceptions open ones first, then settled ones, each group
most severe first (R-EXC-05), so within a group the cap drops a warning before a critical. Per-day
exception counts read the same capped open rows. The hours export is paged (§5.5).

### 5.1 Auth, members, settings

Sign-in uses `useAuthActions()` from `@convex-dev/auth/react`:
`signIn("password", { email, password, flow: "signIn" })`, `signOut()`. Sign-up is refused.

| Function | Kind | Roles | Args | Returns |
|---|---|---|---|---|
| `members.me` | query | any signed-in | `{}` | `MeView \| null` |
| `members.list` | query | A | `{}` | `MemberRow[]` |
| `members.create` | action | A | `{ email, name, role, temporaryPassword }` | `{ memberId }` |
| `members.update` | mutation | A | `{ memberId, name?, role?, active? }` | `null` (`LAST_ADMIN`) |
| `members.resetPassword` | action | A | `{ memberId, temporaryPassword }` | `null` (sets mustChangePassword, ends sessions) |
| `members.changePassword` | action | self | `{ currentPassword, newPassword }` | `null` (`RATE_LIMITED`, `INVALID_ARGUMENT`) |
| `members.setKioskPin` | action | self, A/S | `{ pin }` (6-8 digits) | `null` |
| `members.clearKioskPin` | mutation | A, or self | `{ memberId }` | `null` |
| `settings.get` | query | A S V | `{}` | `FactorySettingsView` |
| `settings.update` | mutation | A | `{ factoryName?, timezone? }` | `null` (`TIMEZONE_LOCKED`) |
| `jobs.status` | query | A S V | `{}` | `RecomputeStatusView` (`running`, `stopped`, `stoppedSince`; R-SYS-01) |
| `jobs.retry` | mutation | A | `{}` | `{ restarted }` (restarts up to 1000 stopped chains at their stopped step, `engine.retryBatchJobs` per transaction; the rest wait on the scheduled `jobs.retryRest` (their `scheduledId`), so they count as running; audited `recompute.retry` unless nothing was stopped) |

Password rule: `accounts.minPasswordLength` + `accounts.passwordRule`; **10** failed current-password
checks per hour (R-AUTH-*). Disabling a member or changing/resetting a password sets
`sessionRevokedAt`; JWTs from sessions created before it are rejected (v1 `convex/access.ts:51-68`).

Member mutations check for a finite, unexpired session at execution, including ordinary and
bulk worker changes. The shared action authorization query also checks expiry. Session cleanup
still invalidates subscriptions. Expiration at the exact deadline denies access.

### 5.2 Today

| Function | Kind | Roles | Args | Returns |
|---|---|---|---|---|
| `today.get` | query | A S V | `{ date }` | `TodayView` |

`workers` contains every active worker with a `shifts` row for `date`, plus workers whose row for
`date − 1` has `presence: "in"` (night shift still in), sorted missing → late → in → not yet due → out. `attention` is at most 8 items, critical first, each with an
`href` into the dashboard; a stopped recompute chain adds a critical `system` item linking to Settings, ranked first (R-SYS-01).
Reads only `shifts`, `exceptions`, `kiosks`, `closeouts`, `recomputeJobs`, `recomputeMarks` (index reads).

### 5.3 Review (exceptions → correction → closeout)

| Function | Kind | Roles | Args | Returns |
|---|---|---|---|---|
| `exceptions.list` | query | A S V | `{ date, status?: "open" \| "all" }` | `ExceptionView[]` (R-EXC-05 order) |
| `exceptions.get` | query | A S V | `{ exceptionId }` | `ExceptionDetail` |
| `exceptions.counts` | query | A S V | `{ date }` | `ExceptionCounts` |
| `exceptions.setStatus` | mutation | A S | `{ exceptionId, evidenceKey, status: "open"\|"reviewed"\|"ignored", note? }` | `null` (`EXCEPTION_CHANGED`) |
| `corrections.list` | query | A S V | `{ date, workerId? }` | `CorrectionView[]` (newest first; `actorName` null for V) |
| `corrections.create` | mutation | A S | `{ workerId, date, action, occurredAt?, punchId?, reason, exceptionId?, exceptionEvidenceKey? }` | `{ correctionId }` |
| `corrections.reverse` | mutation | A S | `{ correctionId, reason }` | `null` (`CORRECTION_CONFLICT` if already reversed) |
| `closeouts.get` | query | A S V | `{ date }` | `CloseoutView` |
| `closeouts.list` | query | A S V | `{ from, to }` (≤62 days) | `CloseoutListRow[]` |
| `closeouts.save` | mutation | A S | `{ date, expectedRevision: number \| null, action: "save"\|"complete"\|"reopen", notes?, acknowledge?, blockerDigest?, expectedReviewDigest? }` | `{ revision, status }` |

`corrections.create` errors: `INVALID_ARGUMENT` (R-CORR-01..03 violations, with a plain message),
`EXCEPTION_CHANGED` (R-CORR-04), `CORRECTION_CONFLICT` (active void exists).
`closeouts.save` errors: `CLOSEOUT_REVISION_CONFLICT`, `CLOSEOUT_BLOCKERS_CHANGED` (digest differs),
`CLOSEOUT_ACK_REQUIRED` (blockers without acknowledge+notes), `INVALID_ARGUMENT` (reopen when not
completed, save while completed). `expectedRevision` is `null` when no closeout row exists.

`blockerDigest` = hex SHA-256 of canonical JSON
`{v:1,date,coverage:[[workerId,type,evidenceKey]…],notYetDue:[[workerId,start,end]…],exceptions:[[exceptionId,evidenceKey]…],kiosks:[[kioskId,warnings…]…]}`
with every array sorted by its first element. Idempotency: the Convex client already delivers each
mutation once; `expectedRevision` guards concurrent editors (no request-id receipts in v2).

For an editable day within the evidence limit, `closeouts.get` gives admins and supervisors a
`reviewDigest` over the date, current snapshot, blocker digest and v3 evidence digest. Pin that
value during review. Every new completion must send it as `expectedReviewDigest` alongside
`expectedRevision`. The mutation compares against the same state it signs before any write.
A missing or mismatched digest fails with `CLOSEOUT_REVIEW_CHANGED` after the existing checks.
Refresh and review changes explicitly. Never fetch a new digest just to retry a submission.
Saving notes, reopening and matching-revision retries of completed days need no digest.
This guard is independent of advisory flags. The review digest is never stored.

New completions use evidence version 3 (R-CLOSE-06). The schema accepts both versions for
closeouts and history. For a completed day, a matching version 2 digest yields
`{ status: "not_applicable", reason: "legacy" }`. Known differences still yield `changed`.
Do not backfill a historic signature from current data. After a version 3 completion, keep a
dual-version schema and reader even if the advisory UI and query are disabled.

### 5.4 People

The one-time [initial workbook import](docs/SHIFTBOARD-IMPORT.md) adds six administrator-only functions.
All check session expiry on execution. Packet v3 (`domain/shiftBoardImport.ts`) carries `version: 3`, the input and
review hashes, reviewer, `asOf`, workbook provenance `source: { workbookSha256, sheet, namedRoster? }`, the owner-authorized `count`
(1..250, a transaction bound, not a cohort choice) and exactly `count` rows. Each row has a `sourceRow` (original
1-based sheet row, strictly ascending) and a `sourceId` unique under the employee-ID alias fold: either opaque with no `!` or exactly
`<sheet>!<sourceRow>`. The digest is
`headerDigest(header, rowsDigest(rows), { deployment, timezone })`. The server never pads, truncates or splits.
Every row requires an explicit active decision and a source status (boolean or verified absence as null).

The owner-selected workbook uses `namedRoster: { roleOnlyRows, representedOnce }`. Four distinct role-only
rows are excluded. The 160-row selection requires `representedOnce: null`. The provisional 159-row
selection requires an explicit `{ retainedRow, additionalRow }` mapping. Only the retained row is selected.
All rows must be active with exact sheet locators and no employee numbers. The receipt returns the
sealed source for these packets. This records provenance without verifying identity.

A same-day approval pin and separate device-free attestation are required for initial writes. Approval requires
`expectedScheduleDigest` equal to the current active-schedule digest. It stores that digest and the reviewed
coverage `{ scheduled, unscheduled, inactive }`. Ambiguous or unsupported scheduling is refused. Zero scheduled
coverage is the owner's decision and is recorded, not blocked. First apply requires the same digest from the caller
and on the server, recomputes coverage to the same value, and materializes the scheduled shifts in the same
transaction. Approval, apply, readiness and retirement require a quiet target: no workers, untouched roster
counter, no schedule rebuild or forward jobs (any `recomputeJobs` row, including a failed or canceled one, or a
legacy `settings.scheduleRecompute`/`forwardJobs` value), and no device or attendance evidence. Evidence is any row in
`kiosks`, `benchGrants`, `alertEpisodes`, `alertEmails`, `pendingEnrollments`, `cancelledEnrollmentKeys`,
`recognitionAttempts`, `punches`, `corrections`, `shifts`, `exceptions`, `closeouts`, `closeoutHistory` or
`kioskPinFailures`, any audit row with kiosk actor kind, a kiosk actor ID or targeting those tables or `workers`, or a
member with legacy kiosk PIN failures. `recomputeMarks` are written by the engine cron on every site and are not evidence.
Evidence is never deleted to qualify a site.

`shiftBoardImports` stores approval metadata, lifecycle, `version`, `count`, `source`, `rowsHash`,
`scheduleDigest`, `coverage`, permanent source-to-worker bindings (with `sourceRow`) on commit, and a snapshot
digest of the record and roster. The snapshot verifies `count` rows for v3. Records without `version` are legacy
v2 receipts of exactly 84 rows, verified with the unchanged algorithm. A legacy approval can be cancelled but
never applied. Existing worker and V1 shapes stay unchanged.

`readiness` takes `{ header, rowsHash, checkId? }` before any row is sent. The server computes the digest for its own target
and returns `{ phase, reason, approvalId, digest, target, scheduleDigest, coverage, schedules? }`. `phase` is `ready`,
`approved`, `applied`, `blocked` or `reconcile`. `reason` is null or one of `invalid` (malformed header, digest
null), `not-enabled`, `device-free`, `date`, `consumed` (review already used by a cancelled record), `occupied`
(another record or approver holds the slot), `not-quiet`, `schedule-changed`, `receipt`, `retired` or `legacy`.
`scheduleDigest` is set only for `ready` and `approved`. `coverage` comes from the stored record for `approved`
and `applied`. Ready and approved previews include active schedule definitions when present. A fresh
`checkId` separates the click-time query from the preview subscription. `applied` is still reported after the pin is removed.

| Function | Kind | Roles | Args | Returns |
|---|---|---|---|---|
| `shiftBoardImport.readiness` | query | A | `{ header, rowsHash, checkId? }` | `{ phase, reason, approvalId, digest, target, scheduleDigest, coverage, schedules? }` |
| `shiftBoardImport.approve` | mutation | A | `{ batch, digest, ownerApproved: true, expectedScheduleDigest }` | approval ID |
| `shiftBoardImport.recover` | query | A (approver) | `{ digest }` | current approval ID |
| `shiftBoardImport.apply` | mutation | A (approver) | `{ approvalId, digest, batch, expectedScheduleDigest }` | `{ created, active, inactive }` |
| `shiftBoardImport.receipt` | query | A | `{ approvalId, digest }` | `{ state, bindings, intact, source? }` |
| `shiftBoardImport.retire` | mutation | A | `{ approvalId, digest, expectedState, reason }` | `{ deactivated }` |

| Function | Kind | Roles | Args | Returns |
|---|---|---|---|---|
| `workers.list` | query | A S V (`includeInactive`: A) | `{ includeInactive? }` | `WorkerRow[]` (by name) |
| `workers.get` | query | A S V | `{ workerId, date }` | `WorkerDetail` |
| `workers.shifts` | query | A S V | `{ workerId, from, to }` (≤31 days) | `ShiftView[]` |
| `workers.create` | mutation | A S | `{ name, employeeId?: string \| null, department?: string \| null }` | `{ workerId }` (`EMPLOYEE_ID_TAKEN`) |
| `workers.update` | mutation | A (S: unchanged values only, R-AUTH-01) | `{ workerId, expectedSequence, name?, employeeId?: string \| null, department?: string \| null }` | `null` (`FORBIDDEN`) |
| `workers.importRoster` | mutation | A S (changes to existing workers and reactivation: A) | `{ rows: RosterImportRow[] }` (1..`rosterImport.batchRows` = **25**) | `RosterImportResult[]` (`INVALID_ARGUMENT` for the batch size; everything else per row) |
| `workers.setActive` | mutation | A | `{ workerId, active }` | `null` |
| `workers.saveTemplate` | mutation | A S | `{ workerId, expectedSequence, modelVersion, embeddings: number[][], consentAgeMs }` | `SaveTemplateResult` |
| `workers.purgeBiometrics` | mutation | A | `{ workerId, reason }` | `{ purgedAt }` |
| `workers.deactivateReviewed` | mutation | A | `{ workerId, expectedRosterSequence }` | `deactivated`, `inactive`, `changed` or `missing` |
| `kioskEnrollments.list` | query | A S | `{}` | `PendingEnrollmentView[]` (pending only, oldest first) |
| `kioskEnrollments.approve` | mutation | A S, not the PIN's owner | `{ pendingId, identityVerified: true }` | `{ workerId }` (`FORBIDDEN`; `INVALID_ARGUMENT` when decided or expired) |
| `kioskEnrollments.reject` | mutation | A S | `{ pendingId }` | `null` (`INVALID_ARGUMENT` when decided) |
| `schedules.list` | query | A S V | `{}` | `ScheduleRow[]` |
| `schedules.create` | mutation | A | `{ name, days, start, end, department?: string \| null }` | `{ scheduleId }` |
| `schedules.update` | mutation | A | `{ scheduleId, name?, days?, start?, end?, department? }` | `null` |
| `schedules.remove` | mutation | A | `{ scheduleId }` | `null` (sets inactive) |

The admin `workers.list({ includeInactive: true })` response includes each worker's `rosterSequence`.
[Bulk deactivation](docs/BULK-DEACTIVATION.md) checks this reviewed version inside each transaction,
then follows the same deactivation, roster, recomputation and audit path as `workers.setActive`.
Other list responses are unchanged. Only `deactivated` writes anything.
The worker change and today's recompute commit together. Existing future shift dates trigger
the counted, paged worker recompute and closeout gate. A committed outcome is historical.
Display current roster state independently and keep the original selection and earlier attempts
throughout retries. A worker write invalidates any initial import snapshot even if later reversed.

A worker needs a name. Department and employee ID are optional in the dashboard and
kiosk enrollment. On creation, omission, null and whitespace store as `""` for department
and `null` for employee ID. On edit, omitted fields retain their values and an explicit
blank or null clears the field. The internal worker ID and active state are independent.
Roster updates include both canonical values. Older senders may omit either field and the
cache preserves it only for the same worker ID. Selectors show the stable worker ID
and suppress duplicate employee ID labels. Pass the `rosterSequence` from `workers.get`
as `expectedSequence`. A changed save requires the same worker revision. An unchanged
save writes nothing. A department change recomputes today immediately and later
stored shifts in pages. Past assignments keep their existing rules.

“Unknown department” is a display label only. A worker without a department is never
assigned a team schedule. Only a configured default can apply under R-SCHED-02/03.
No applicable schedule leaves the worker unscheduled. Multiple defaults stay ambiguous.
Hours CSV leaves unknown metadata cells empty. Both exports default to eight columns
ending in Note. Choose “Download with worker IDs” for a ninth `Worker ID` column.
The comparison command accepts `--with-worker-ids` to append `V1 Worker ID` and
`V2 Worker ID`. Import by header with IDs as text. Hold unresolved rows for review.

`saveTemplate`: `embeddings` are 2..5 L2-normalized 512-d vectors from `face/web`; the server re-runs
`consistencyGate` (`face/web/math.ts`) and stores `meanTemplate` (R-ENROLL-02/03). Errors:
`QUALITY_REJECTED` (`details: QualityRejection`), `MODEL_VERSION_MISMATCH` (≠ `C.face.modelVersion`),
`CONSENT_STALE` (`consentAgeMs` outside 0..**600000**). Server sets `consentAt = now - consentAgeMs`.
A purged worker can be re-enrolled only after `setActive(true)`.

`importRoster` (People > Import workers): the dashboard parses the sheet and previews it with
`domain/roster.ts` (`planImport`); the server trusts none of it. Per row it matches again with the same
`matchWorker` (only the employee ID identifies a worker, and an ID is not moved onto another worker's name; a name
is never treated as identity: a row with no ID match whose exact case-insensitive name belongs to an existing worker,
active or inactive, with or without an ID, is `skipped` with "Same name as an existing worker — check and add or edit
by hand." ("N workers are named …" when several share it) and nothing is written or audited for it, while the rest of
the batch applies), then runs exactly
`create`'s or `update`'s checks, writes, recompute and audit (`workers.create` / `workers.update`, details also carry
`via: "import"`), plus `setActive`'s check and audit for `reactivate: true` (admin only); a reactivation and its
field changes are one write with one roster bump and one recompute (on the new department). A supervisor's row whose
employee ID matches an inactive worker (their preview lists active workers only) is `skipped` with "Matches an inactive worker.
An admin must reactivate them…" and no `workerId`. A blank `employeeId`/`department` (null)
keeps a matched worker's value. Results: `created`, `updated` (`reactivated` when it was inactive), `unchanged` (already
as asked, whatever the preview said: a retried batch or a re-imported sheet changes nothing), `skipped` (the server's
match differs from `match`, an inactive match without `reactivate`, or a matching problem), `failed` (a check `create`/
`update`/`setActive` refuse, with its `code`). Every check runs before the row's first write, so a refused row leaves
nothing behind and the rest of the batch applies. Never deactivates anyone. Batch size: a changed row recomputes
today in the call and hands later dates that already have rows to counted, paged scheduled jobs (`startWorkerLater`,
as the v1 importer does), so its cost does not grow with future rows: 25 of the costliest rows (reactivation +
department change) stay inside half of Convex's 4,096 index ranges, and 25 workers with 60 future rows each pass at
the full limits (both tested).

`kioskEnrollments.approve` applies what a kiosk enrollment held (§6.6): a new worker is inserted
(`joinedAt` = approval time; employee ID checked again), then the template is stored exactly as
`saveTemplate` does but with `via:"kiosk"`, `consentAt`/`consentBy` from the kiosk, and the kiosk id;
the roster counter moves. Approve, reject and the hourly expiry (`enrollment.kioskApprovalDays`)
each clear the pending row's `template` and audit (`kioskEnrollments.*`); `purgeBiometrics` sets the
worker's pending rows to `rejected` the same way (audit `kioskEnrollments.cancel`, R-BIO-04).

### 5.5 Kiosks and records

| Function | Kind | Roles | Args | Returns |
|---|---|---|---|---|
| `kiosks.list` | query | A S V | `{}` | `KioskRow[]` |
| `kiosks.create` | mutation | A | `{ name, location, direction }` | `{ kioskId }` |
| `kiosks.update` | mutation | A | `{ kioskId, name?, location?, direction?, livenessRequired?, matchThreshold?: number \| null, minMargin?: number \| null }` | `null` (bounds: `recognition.thresholdBounds` / `marginBounds`) |
| `kiosks.issueCredential` | action | A | `{ kioskId }` | `IssuedCredential` (replaces any previous token) |
| `kiosks.revokeCredential` | mutation | A | `{ kioskId }` | `null` |
| `kiosks.retire` | mutation | A | `{ kioskId }` | `null` (inactive + revoked) |
| `kiosks.attempts` | query | A S | `{ date, kioskId? }` | `AttemptsView` (newest ≤ `records.maxDayRows`; `truncated` when the day has more) |
| `pinSealing.status` | query | A S V | `{}` | `PinSealingStatus` (is `KIOSK_PIN_SEALING_KEY` usable; Kiosks page notice when not) |
| `records.punches` | query | A S V | `{ date, workerId? }` | `PunchRow[]` (newest first, includes voided; ≤ `records.maxDayRows` scans) |
| `records.hours` | query | A S V | `{ from, to, cursor? }` (≤31 days) | `HoursPage` (`rows` ≤ `records.hoursPageRows`; follow `cursor` until null) |
| `records.reviewWarnings` | query | A S | `{ date, offset? }` | Disabled, limit, or up to 20 pairs and a revision of the entire ordered result |

`records.hours` reads only rows with a punch (`shifts.by_date_punches`); the cursor is opaque and only
valid for the same `from`/`to` (`INVALID_ARGUMENT` otherwise). The dashboard subscribes to every page
and joins them sorted by date, then name, then worker ID, only while the chain is unbroken (each page's `cursor` is the
next page's request; a live page whose cursor moved is re-followed first). `HoursRow.inProgress` marks a shift still in progress
(R-HOURS-05); the CSV note then reads "still clocked in; hours not final". Both CSV formats (8 columns, or 9 with
`Worker ID`) are built from the joined pages.

The advisory build requires `VITE_REVIEW_WARNINGS=1`. Pair reads also require
`FWG_REVIEW_WARNINGS=1`. Both default off. The two-day window allows up to 2,000 raw
punches and corrections combined. Discard a multi-page review on a revision mismatch and
restart at zero, even if a later update restores the original revision. Pair links carry a digest of the two ordered references and the selected
reference. Recheck the authorized page and visible scans before assigning labels. Older pair
digests can identify the pair only. Neither warnings nor verification status gate downloads.

Token = `C.kioskProtocol.credentialPrefix` + base64url(32 random bytes) (43 chars), generated in the
action with `crypto.getRandomValues`; only `sha256(token)` hex is stored.

The Today kiosk summaries and kiosk list expose `rosterStatus`. A trusted
acknowledgment at the current sequence is `current`. A missing or older
acknowledgment is `pending`. A disputed sequence is `conflict`, and an
uncredentialed device without a conflict is `unauthorized`. Both views return the head as
`rosterSequence` and the trusted `rosterAppliedSequence`. An outstanding receipt
keeps even a same-revision refresh pending through issuance of the last page.
The dashboard shows acknowledgment at the last check only with matching revisions,
current status and recent online contact. Missing fields or stale contact cannot
establish current delivery. Acknowledgment alone cannot prove local deletion.

## 6. Kiosk HTTP API (A ↔ C)

Base: `<CONVEX_SITE_URL>/kiosk/v1` (local: `http://127.0.0.1:3211/kiosk/v1`). All requests are
`POST`, `Content-Type: application/json`, and carry:

```
Authorization: Bearer gkd2_3q2+…(43 base64url chars)
X-Kiosk-Clock-Ms: 1765390000123        # kiosk wall clock at send time
```

Auth: server hashes the token (SHA-256 hex) and looks up `kiosks.by_credential_hash`; the kiosk must
be active with a non-revoked credential. Failure → **401** `UNAUTHORIZED` (kiosk stops all uploads
for that cycle, shows "Kiosk not authorized" on its local admin page, tries again next cycle).

Status codes: 200 ok · 400 `INVALID_REQUEST` (envelope/schema) · 401 `UNAUTHORIZED` · 403
`PIN_INVALID` (enroll) · 409 `RECEIPT_UNKNOWN` / `MODEL_VERSION_MISMATCH` / `EMPLOYEE_ID_TAKEN` · 413
`TOO_LARGE` (>100 rows or >1 MB) · 422 `QUALITY_REJECTED` / `CONSENT_STALE` · 429 `PIN_LOCKED` (enroll) · 5xx
retry with backoff 5 s → 5 min (×2, jitter ±20%).

**Clock (every request).** `offsetMs = X-Kiosk-Clock-Ms − serverNow`. Stored on the kiosk
(`clock.offsetMs`, `observedAt`). `|offsetMs| > C.clock.maxSkewMs` → `clock_skew` warning (R-CLOCK-01).
The kiosk row is written only when status/warnings, `ntpSynced`, a health field other than
`reportedAt`/`lastScanAt`/`queuedAttempts` change, or `offsetMs` moves by ≥ `kioskHealth.clockWriteDeltaMs`;
otherwise `lastSeenAt`/`observedAt`/those health fields refresh at most every `kioskHealth.contactWriteMs`
(R-KIOSK-04, `domain/kiosk.ts contactNeedsWrite`).
Missing/invalid header → 400.

### 6.1 `POST /heartbeat` (every 30 s)

```json
{ "ntpSynced": true,
  "health": { "cameraOk": true, "modelOk": true, "livenessAvailable": false, "rosterSize": 118,
              "queuedPunches": 0, "queuedAttempts": 3, "quarantinedPunches": 0,
              "rejectedPunches": [ { "code": "PIN_INVALID", "source": "manual", "count": 3, "lastAt": 1765389000000 } ],
              "lastScanAt": 1765389990000, "degraded": [],
              "softwareVersion": "2.0.0", "modelVersion": "fwg2-buffalo_s@0ff17518-scrfd640-arcface112-mbf512" } }
```
→ 200
```json
{ "serverTimeMs": 1765390000400, "clockOffsetMs": -277, "clockStatus": "ok",
  "kiosk": { "id": "k57…", "name": "Main Entry", "direction": "in", "livenessRequired": false,
             "matchThreshold": 0.45, "minMargin": 0.08 },
  "factory": { "timezone": "America/Chicago" },
  "modelVersion": "fwg2-buffalo_s@0ff17518-scrfd640-arcface112-mbf512",
  "rosterSequence": 4530, "rosterAppliedSequence": 4521, "supervisorsDigest": "9f2c…" }
```
`rejectedPunches` (optional; older kiosks omit it): the quarantined punches the kiosk still keeps, grouped
by (`code`, `source`), newest `lastAt` first, at most `kioskProtocol.healthRejectedGroups` (**8**); a
malformed list fails the heartbeat (400). Shown on Kiosks and Today (R-KIOSK-05), never a warning.
Server sets `lastSeenAt`, `health`, `clock`, recomputes `status`/`warnings` (written per R-KIOSK-04). `matchThreshold`/`minMargin`
are the kiosk override or the constant default. `clockStatus`: `"ok"` or `"skewed"`. Heartbeat is the
only write that refreshes `lastSeenAt` (health checks must be read-only elsewhere, vision.md #6).

### 6.2 Roster: `POST /roster`, `POST /roster/ack`

Kiosk calls `/roster` when `rosterSequence > rosterAppliedSequence`, when it has never applied one, or
after a 409. First page: `{ "cursor": null }`, plus `"full": true` when the kiosk holds no roster
(new or wiped data dir). The server **issues a new receipt** (replacing any
pending one) with `sequence` = counter value read **before** the roster read and
`sinceSequence` = the trusted applied revision, or null when `full` (null → full roster).
A pending full transfer, a pending refresh at the applied head or credential replacement
masks the previous acknowledgment on heartbeat and both dashboard views. Restarting in
these states requires a full transfer. On credential replacement, `rosterRestartRequired`
blocks old continuations and acknowledgments until a fresh first page replaces the receipt.
Conflict evidence survives rotation and retirement. The server owns the cursor and the
client never sends a sequence.

```json
{ "receipt": { "id": "r_8f1d…", "sequence": 4530 }, "mode": "delta",
  "workers": [
    { "id": "j97…", "name": "Ana Ruiz", "employeeId": "E1042", "department": "Framing",
      "active": true, "sequence": 4523,
      "template": { "modelVersion": "fwg2-buffalo_s@0ff17518-scrfd640-arcface112-mbf512",
                    "embedding": "<base64 of 512 little-endian float32 = 2048 bytes>" } },
    { "id": "j3k…", "name": "Former Worker", "employeeId": null, "department": "Paint",
      "active": false, "sequence": 4529, "template": null } ],
  "cursor": "c_…", "done": false }
```
Next pages: `{ "cursor": "c_…", "receiptId": "r_8f1d…" }` until `"done": true`. Pages hold ≤200
workers. A pending receipt stores an optional `continuation` with the exact next opaque cursor
and its server-owned position. The server rotates the cursor on each page and sets the field
to null only when it returns the final page. Missing (legacy) state cannot authorize an ack.
Skipped, repeated or replaced cursors and premature acks return 409. Restart with a null cursor.
A final page proves issuance only. The kiosk remains responsible for applying the roster.
Rows are ordered by `rosterSequence` (index `by_roster_sequence`, `> sinceSequence`). Inactive or purged
workers always have `template: null`. Templates whose `modelVersion` ≠ current are sent as `null`.

Kiosk apply (one SQLite transaction): upsert every row; `mode:"full"` also deletes local workers not
in the set; delete templates of inactive rows; then reload the matcher; only then
`POST /roster/ack { "receiptId": "r_8f1d…" }` → `{ "appliedSequence": 4530 }`. Server: receipt must be
the kiosk's pending one. Paging and acknowledgment require the receipt sequence to equal the current
roster counter. Stored acknowledgment and counter must be safe nonnegative integers with the acknowledgment
at or below the counter, or the acknowledgment may be null. Violations return **409** `RECEIPT_UNKNOWN`.
Restart paging after ordinary roster changes. If a stored sequence is ahead of the target, even a full
request fails. Preserve local and server evidence and reconcile the target before resuming.
Success sets `rosterAppliedSequence = receipt.sequence` and clears `pendingReceipt`. Invalid acknowledgments
appear as null on heartbeat and the kiosk list. Only valid acknowledgments at or above a valid
`rosterCounter.lastPurgeSequence` confirm a purge (R-BIO-04).

A device with an invalid applied sequence or future pending receipt retains its evidence and
gets a persistent `rosterConflict` marker (counter at detection and time). Heartbeat and roster
routes record conflicts. Each increment also checks the applied and pending sequence indexes
at the new value before advancing, including for disconnected devices. Conflict returns null
for the displayed applied sequence, keeps active purge warnings pending and blocks roster
transfer and acknowledgment with 409. Other uploads remain available. Neither counter growth
nor a full request resolves the marker. Reconciliation requires separate authorization.

### 6.3 `POST /supervisors`

`{}` → `{ "digest": "9f2c…", "sealingKey": { "alg": "RSA-OAEP-256", "keyId": "<sha256 hex>", "n": "<b64url>", "e": "AQAB" } | null,
"supervisors": [ { "memberId": "m12…", "name": "Dana Lee", "role": "supervisor",
"pin": { "algorithm": "pbkdf2-sha256-trunc", "iterations": 60000, "salt": "<b64 16B>", "bits": 12, "verifier": 905 } } ] }`.
Active members with role admin/supervisor and a PIN that has a verifier (§6.7); **never the hash**. A
PIN set before verifiers existed is left out until it is set again. `sealingKey` is the public half of
`KIOSK_PIN_SEALING_KEY` (null when unset or invalid: the kiosk then refuses manual punches); `keyId` =
SHA-256 hex of the RFC 7638 thumbprint input `{"e","kty":"RSA","n"}`, which the kiosk re-checks. Kiosk
fetches when `supervisorsDigest` changes and replaces its table atomically. `digest` = SHA-256 hex of the
canonical JSON of `{ sealingKey, supervisors }` (supervisors sorted by memberId).

### 6.4 `POST /punches`

```json
{ "punches": [
  { "key": "0f8c2b6e-0b7a-4c1e-9d36-5a0c1f2e7b11", "workerId": "j97…", "type": "in",
    "occurredAt": 1765389990000, "source": "face", "score": 0.71, "margin": 0.22,
    "liveness": "not_checked", "clockSynced": true,
    "modelVersion": "fwg2-buffalo_s@0ff17518-scrfd640-arcface112-mbf512", "supervisorId": null },
  { "key": "5b1e…", "workerId": "j3k…", "type": "out", "occurredAt": 1765389995000,
    "source": "manual", "score": null, "margin": null, "liveness": "not_checked",
    "clockSynced": true, "modelVersion": null, "supervisorId": "m12…",
    "pinSeal": { "keyId": "<sealingKey.keyId>", "ciphertext": "<b64 RSA-OAEP-256 of {bind, pin}>" } } ] }
```
→ 200, one result per input row, same order:
```json
{ "results": [
  { "key": "0f8c…", "status": "created", "punchId": "p44…", "clockTrust": "ok" },
  { "key": "5b1e…", "status": "rejected", "code": "UNKNOWN_SUPERVISOR", "message": "Supervisor is not known." } ] }
```
`status`: `created` | `duplicate` (same key, identical worker/type/occurredAt/source → returns existing
`punchId`) | `rejected` (permanent) | `retry` (transient: send the row again later; optional
`retryAfterMs`, never sooner). Rejection codes: `UNKNOWN_WORKER`, `UNKNOWN_SUPERVISOR`, `KEY_CONFLICT`
(same key, different content), `IMPLAUSIBLE_TIME` (R-CLOCK-03), `INVALID_ROW`, and for manual rows
`SUPERVISOR_NOT_ALLOWED`, `PIN_REQUIRED` (no `pinSeal`), `PIN_SEAL_INVALID` (unknown key, does not open,
or bound to another row/kiosk), `PIN_INVALID`. Retry codes (manual rows only): `PIN_LOCKED` (with
`retryAfterMs` = the rest of the lockout), `PIN_CHECK_UNAVAILABLE` (server key unset or invalid),
`PIN_CHECK_DEFERRED` (more sealed PINs in the request than the server opens at once).
`source` ∈ face/manual (import is server-only); face requires `score` and `supervisorId: null`; manual
requires `supervisorId` and `pinSeal` (R-PUNCH-04), and is stored with `score`/`margin`/`modelVersion`
null and `liveness: "not_checked"` whatever the row says:
- the member must have been an admin/supervisor at `occurredAt`: an active one since their rights last
  began (`kioskRightsSince`; absent = since the account was created), or within their last period of
  rights (`kioskRightsEndedFrom` ≤ `occurredAt` < `kioskRightsEndedAt`) for `pin.previousPinGraceDays`
  (**30**) after it ended (deactivated or made a viewer after an offline punch: kept). Older periods are
  not kept and fail closed;
- `pinSeal` = RSA-OAEP-256 (SHA-256, MGF1-SHA-256, no label) under `sealingKey` of the canonical JSON
  `{"bind": <hex>, "pin": "<digits>"}`, where `bind` = SHA-256 hex of the canonical JSON of
  `{ kioskId, key, workerId, type, occurredAt, supervisorId, clockSynced }` (kioskId from the heartbeat),
  so a seal copied from an outbox vouches for no other row and no other kiosk, and `clockSynced` cannot
  be flipped to hide a `suspect` clock;
- the server (http action: `kioskApi.punchPinCandidates` authenticates the kiosk and lists the sealed
  rows the PIN decides, so no seal is opened for an invalid credential or for a row refused anyway (bad
  shape, duplicate, unknown worker, supervisor without a PIN or not allowed then) → open at most
  `pin.sealing.maxOpensPerRequest` (**25**) seals with the key imported once, the rest `PIN_CHECK_DEFERRED`
  → `kioskApi.punchPinBegin` reserves checks → PBKDF2 → the writing mutation decides each row and settles
  the checks) accepts the current PIN, or the replaced one (`kioskPinPrevious`) for
  `occurredAt < replacedAt` within `pin.previousPinGraceDays` (**30**) of the change;
- checks count per (kiosk, supervisor) (R-PIN-02, `kioskPinFailures`): each distinct (supervisor, PIN)
  guess in a request reserves one check before PBKDF2 runs, at most `maxFailedAttempts` (**5**) before
  a lockout of `lockoutSeconds` × 2^(lockouts in a row), capped at `maxLockoutSeconds` (**86400**);
  rows past the limit, or for a supervisor already locked at this kiosk, are `PIN_LOCKED` unchecked.
  Every reserved check whose PIN proves right is settled whatever happens to its rows: the *current*
  PIN clears the row; the replaced PIN gives back its own check (and undoes a lockout that check
  started) but never ends an earlier lockout. A backlog of offline punches with one PIN costs one check.

Duplicates are answered before any PIN work. Server sets `receivedAt`,
`factoryDate`, `clockTrust` (R-CLOCK-02), opens R-EXC-INACTIVE/R-EXC-CLOCK, and recomputes.
Kiosk: created/duplicate → synced; rejected → quarantined with code (kept **90** days, counted in
health, never retried automatically); retry → stays queued with its code and is not sent again before
`retry_at` = now + max(`retryAfterMs`, `kioskProtocol.retryBaseSeconds` (**60**) × 2^(retries so far),
capped at `retryMaxSeconds` (**3600**), +0-20% jitter); it counts in `queuedPunches`, never in
`quarantinedPunches`/`rejectedPunches`, and holds back no attempts. Missing result or non-200 → retry the
whole batch later. One bad row never blocks the queue (this replaces v1's bisection, `pi-kiosk/sync.py:160-204`).

### 6.5 `POST /attempts`

`{ "attempts": [ { "key", "occurredAt", "decision", "candidateWorkerId": null | id, "bestScore",
"secondScore", "margin", "threshold", "minMargin", "modelVersion", "liveness": "passed"|"failed"|"not_checked",
"punchKey": null | "<punch key>" } ] }` → same `results` shape (`punchId` omitted). One attempt per
**encounter** (a face tracked until Recorded/Rejected/lost), not per frame. Server resolves
`punchKey` → `punchId` when that punch exists and opens R-EXC-RECOG.

### 6.6 `POST /enroll/revision` (kiosk supervisor mode)

Both `/enroll` and `/enroll/verified` return 409 without writing. Never fall back.
Dashboard captures send the worker revision observed at consent as `expectedSequence`.
Any change of worker or revision requires new consent. Kiosk target edits clear consent.
Supply exactly one worker target. Retries must retain the supervisor and target.
The kiosk displays the full pending ID. Before confirming, another authorized member
must verify that reference and the person with the submitting supervisor, check the
roster for namesakes and check the stable worker ID for re-enrollment.
`pendingEnrollments.targetSequence` holds the selected revision checked at submission or null
for creation. A missing field, conflicting target, changed revision or inactive
worker requires rejection and recapture. Approval checks this again in the mutation.

```json
{ "kioskId": "k1…", "requestKey": "c6a1…uuid", "supervisorId": "m12…", "supervisorPin": "482913",
  "worker": { "id": "j97…", "sequence": 42 },                       // or { "new": { "name": "Sample Worker" } }
  "embeddings": ["<b64 2048B>", "<b64>", "<b64>"],
  "modelVersion": "fwg2-buffalo_s@0ff17518-scrfd640-arcface112-mbf512", "consentAgeMs": 41000 }
```
→ 200 `{ "status": "pending", "pendingId": "pe3…", "workerId": "j97…" | null, "expiresAt": 1765994800400,
"message": "Saved. It waits for approval in the dashboard by another supervisor or an admin (within 7 days)." }`.
Server verifies the PIN (PBKDF2 via `crypto.subtle` in the http action; R-PIN-04; the same per-(kiosk,
supervisor) reservation and lockout as §6.4, so 5 failures → 429 `PIN_LOCKED` for 300 s, doubling), checks the
worker (known and active) or the new worker (employee ID free), consent and model version, runs
`consistencyGate`, and stores `meanTemplate` in `pendingEnrollments` with `consentBy: supervisorId`.
Nothing on the worker or the roster changes until `kioskEnrollments.approve` (§5.4); `workerId` is
null for a new worker. Only a pending response with a reference confirms submission.
On uncertain delivery use “Check previous enrollment”. The kiosk durably records only
the request key, kiosk and supervisor IDs, and the returned reference until acknowledged.
Recovery uses the same route, PIN and identifiers with `recover: true` and no target or scans.
It returns the committed reference or atomically cancels the key in `cancelledEnrollmentKeys`
so delayed submissions cannot commit. Never retry a new capture to determine delivery.
An open request is stored as `awaiting_review` and reported as `pending` on the wire.
Run the protection step in CUTOVER before switching writers.
Same `requestKey` from the same kiosk, supervisor and target with a correct PIN → the same enrollment's current body (status
may by then be `approved`, `rejected` or `expired`). Errors: 403 `PIN_INVALID`,
409 `MODEL_VERSION_MISMATCH` / `EMPLOYEE_ID_TAKEN`, 422 `QUALITY_REJECTED` (`details` as
`QualityRejection`) / `CONSENT_STALE`. Kiosk enrollment requires the network (no offline enroll).

### 6.7 PIN hashing, kiosk verifier and sealing (C and A must match)

Server only: `hash = PBKDF2-HMAC-SHA256(password = pin as UTF-8, salt = 16 random bytes, iterations = 60000, dkLen = 32)`;
salt and hash stored base64 (standard, padded). Never sent to a kiosk.

Kiosk verifier (`pin.verifierAlgorithm` `pbkdf2-sha256-trunc`, R-PIN-01): `verifier` = the top
`pin.verifierBits` (**12**) bits, big-endian, of `PBKDF2-HMAC-SHA256(pin, its own 16-byte salt, 60000, dkLen = 4)`.
It turns away ~4095/4096 typos offline; an offline search of a stolen kiosk ends with ~10^6/4096 ≈ 244
(6-digit) to ~27 000 (6-8 digits) candidates, which only the throttled server checks (§6.4) can tell
apart. Several supervisors may fit one PIN: the kiosk asks who it is. Its page gets the names and a
one-use `choice` token (`POST /pin` `{ choice, memberId }`), never the PIN, which the kiosk holds in
memory for at most 30 s.
Kiosk: `hashlib.pbkdf2_hmac`; pad lockout **5** failures → **300 s** per kiosk (R-PIN-02).

Sealing: `KIOSK_PIN_SEALING_KEY` (Convex env, a private RSA JWK of ≥ `pin.sealing.minModulusBits`
**3072** bits; `npm run pin-sealing-key`, docs/CUTOVER.md). Kiosk: Python `cryptography` (pinned);
server: WebCrypto `RSA-OAEP`/`SHA-256` with the JWK. The server checks the whole private key before
using it (n = p·q, e·d ≡ 1 mod p−1 and q−1, and the CRT values), and the http action and
`pin-sealing-key check` also seal and open a test PIN with it; a key that fails is "invalid" (no
`sealingKey` for kiosks, `PIN_CHECK_UNAVAILABLE`). `spec/fixtures/pin.json` holds the shared vectors:
hash, verifier, key id, `bind`, plaintext, and a ciphertext both sides must open (a public TEST key).

### 6.8 Activity feed for Command Center (not a kiosk route)

`GET <CONVEX_SITE_URL>/activity/v1` with `Authorization: Bearer <token>` is v1's `GET /api/activity`
contract (v1 `docs/activity-feed.md`), served straight from Convex. The directory changes only its
base URL and path. Consumer setup: `docs/activity-feed.md`.

- **Config** (deployment env, re-read on every request): `ACTIVITY_FEED_TOKEN` (≥32 chars),
  `ACTIVITY_FEED_MEMBER_EMAIL` (an existing member), `SITE_URL`. Any missing → **503**
  `NOT_CONFIGURED`. Any other token (missing, wrong, rotated away) → **401** `UNAUTHORIZED`. The bound
  member must exist (else 503), be an active admin (else **403** `FORBIDDEN`) and not need a password
  change (else 403 `PASSWORD_CHANGE_REQUIRED`). Errors use the §3 shape. Every response is
  `Cache-Control: no-store`.
- **200**: `{ "version": 1, "asOf": ISO, "hasMore": bool, "items": [ { "id": auditLog _id,
  "occurredAt": ISO of auditLog.at, "actor": member name (else email, else "Actor not recorded"),
  "action", "subject": worker name (else "Worker record"), "outcome": "succeeded",
  "url": "<SITE_URL>/people" } ] }`, newest first.
- **Allowlist** (`targetTable: "workers"` only): `workers.update` → "updated worker record",
  `workers.deactivate` → "deactivated worker". Everything else is excluded, including
  `workers.saveTemplate`, `workers.purgeBiometrics`, `workers.create`, `workers.activate`.
- **Limits**: last 30 days (`at` ≤ now), ≤100 items, ≤256,000 bytes of JSON; `hasMore` when either
  cuts the list. `actor`/`action` ≤160 and `subject` ≤240 UTF-16 code units, never splitting a
  surrogate pair. One index scan of ≤101 rows per allowlisted action.
- **Never** included: templates, consent, attendance, punches, credentials, employee IDs,
  departments, audit `reason`/`details`.

### 6.9 Private bench (offline only)

The isolated negative-fixture protocol uses seven exact POST routes under
`/kiosk/v1/bench/`. Its [wire contract, gates and reconciliation rules](docs/BENCH-BACKEND.md)
are separate from §§6.1–6.8. Bench signatures cannot authenticate ordinary requests.
Ordinary kiosk routes refuse requests carrying any reserved bench header before
authentication effects. Existing bearer-only clients keep their wire format. Kiosks may
have an internal `registrationRevision` counter, absent on older rows. Member audit rows are indexed
by target table in creation order. Neither change adds fields to ordinary responses.

The new `benchGrants` table has one permanent slot indexed by `by_slot`. It holds
a pinned authority, a one-time reservation, up to five ordered private steps and an
optional first terminal stop. Each effect pairs server `commits` with
`signedCommits`. Event age is at most 5,000 ms on each clock. Signed status
seals unfinished grants. Privileged `bench.reconcile` reads persisted evidence
without a clock. Both return the signed history. This revision accepts only
the synthetic Vitest origin and protocol `fwg-bench-v2`. Earlier private
grants lack required evidence and cannot be reused. In the simulator an
authenticated current request at a disabled switch, site or staging origin
can only seal the grant and receives 404. Verify the stop before restoration.
Only internal authorization can create the row. No ordinary kiosk, health, receipt, purge, attendance, supervisor,
alert or audit write is allowed through these handlers. No public grant management,
reset or legacy fallback exists. The [synthetic monitor profile](docs/BENCH-CLIENT.md)
requires a separate P-256 signature in `X-Bench-Monitor` at reservation and
all five steps. Terminal evidence includes the monitor fingerprint, six or
fewer ordered observations and an absolute lease cutoff. An offline-only
expiry job can stop abandoned grants. It cannot advance or clear them.

## 7. Face pipeline (B ↔ C ↔ D)

One pipeline, two implementations (Python `fwg_face`, TS `face/web`) that must agree (§7.9).
Everything numeric below is in `constants.face`.

### 7.1 Models (buffalo_s, v1 pins from `face-service/model_pinning.py:32-37`)

| Role | File | URL | SHA-256 | Input | Output |
|---|---|---|---|---|---|
| detector (SCRFD-500M) | `detection.onnx` | `face.detector.url` | `5e4447f5…b4ea3a` | `input.1` [1,3,640,640] | 9 tensors (§7.3) |
| recognizer (MobileFaceNet w600k) | `recognition.onnx` | `face.recognizer.url` | `9cc6e4a7…319eb4f` | `input.1` [N,3,112,112] | [N,512] |

Verified by the architect on 2026-12-10: both files download from the pinned commit and match the
digests; I/O shapes are as listed. Loaders verify SHA-256 before creating a session and delete a
mismatching file (`MODEL_DIGEST_MISMATCH`). Python downloads to its model dir if missing; the browser
loads from `/models/` (filled by `npm run models:fetch`, which verifies digests).
**modelVersion** = `face.modelVersion`; every template, punch, and attempt carries it.

### 7.2 Detector preprocessing

Input image `H×W` (Python: BGR uint8 from OpenCV; TS: `RgbImage` RGB uint8).
1. If `H/W > 1`: `new_h = 640`, `new_w = int(640 / (H/W))`; else `new_w = 640`, `new_h = int(640 * H/W)`
   (`int` truncates). `det_scale = new_h / H`.
2. Resize to `new_w×new_h` with bilinear interpolation using half-pixel centers
   (`src = (dst + 0.5) * (in/out) − 0.5`, clamped to the edge), i.e. `cv2.INTER_LINEAR`.
   Python uses `cv2.resize(..., interpolation=cv2.INTER_LINEAR)`; TS implements the same formula.
3. Paste at top-left of a 640×640 zero image.
4. Blob: channel order **RGB**, value `(p − 127.5) / 128.0`, float32 NCHW.

### 7.3 Detector decoding

Outputs by graph index: 0-2 scores (stride 8,16,32; shapes [12800,1],[3200,1],[800,1]), 3-5 bbox
distances ([·,4]), 6-8 landmark offsets ([·,10]). Python: `session.run(None, …)` list order. **TS: read
`results[session.outputNames[i]]`, never `Object.values(results)`**: the output names ("443", "468", …)
are integer-like keys, so JS object order is numeric, not graph order (verified with onnxruntime-web 1.31.1). For stride `s`: grid `640/s × 640/s`, anchor centers row-major
(y outer, x inner) at `(x·s, y·s)`, each repeated **2** times. Keep `score ≥ 0.5`.
`box = [cx − d0·s, cy − d1·s, cx + d2·s, cy + d3·s]`; `landmark k = (cx + p[2k]·s, cy + p[2k+1]·s)`.
Divide boxes and landmarks by `det_scale`. NMS (insightface): sort by score desc; area =
`(x2−x1+1)(y2−y1+1)`; overlap w/h = `max(0, min − max + 1)`; suppress IoU > **0.4**. Return sorted by score.

### 7.4 Primary face and quality gate (R-ENROLL-01)

Area = `(x2−x1)·(y2−y1)`. Primary = largest area. Issues, in order: `no_face` (none);
`multiple_faces` (second largest ≥ **0.4** × largest); `face_too_small` (`min(w, h)` of primary <
**80** px). The kiosk uses the same gate per frame (a too-small face shows "Step closer"; multiple
faces shows "One person at a time").

### 7.5 Alignment

Estimate a 2-D similarity transform (rotation + uniform scale + translation, no reflection) from the
5 primary landmarks to `face.alignment.template` by least squares (Umeyama 1991, as
`skimage.transform.SimilarityTransform.estimate`). Warp to 112×112: Python
`cv2.warpAffine(img, M, (112,112), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT, borderValue=0)`;
TS: for each output pixel `(u, v)` (integer coords) sample source `M⁻¹·[u, v, 1]` bilinearly, with
out-of-image neighbours contributing 0.

### 7.6 Embedding and matching

Aligned crop → **RGB**, `(p − 127.5) / 127.5`, float32 NCHW → recognizer → 512 floats → L2-normalize.
Cosine = dot product of normalized vectors.

Matcher (port of v1 `pi-kiosk/matching.py`, R-MATCH-01..05), per frame against templates with the
current modelVersion: rank all; `ambiguous` if ≥2 candidates and `best − second ≤ minMargin`;
frame passes if `best ≥ threshold` and not ambiguous; a failing frame clears history; history also
clears on identity change, template change, frame timestamp not increasing, or gap > **2 s**;
approved when the mean of the last **3** passing embeddings still ranks the same worker first,
≥ threshold, with margin. Decision labels: `accepted`; `near_miss` (not accepted, not ambiguous,
best ≥ threshold − **0.08**); `rejected_ambiguous`; `rejected_unknown`. `threshold`/`minMargin`
come from the heartbeat (per-kiosk override).

Liveness (R-MATCH-06): interface only in this milestone.
`check(frame, detection) -> LivenessResult(live: bool, score: float)`; `NullLiveness.available = False`.
B may pin a passive anti-spoof ONNX (e.g. MiniFASNet) under `constants.face.liveness`
(`{file,url,sha256,inputSize,threshold}`) only after an eval run shows it does not reject real
workers at the door; until then a kiosk with `livenessRequired` reports `liveness_required_unavailable`.

### 7.7 Python API (`fwg_face`, B)

```python
from fwg_face import (FacePipeline, Detection, FrameAnalysis, QualityIssue, FreshFaceMatcher,
                      MatchResult, consistency_gate, mean_template, cosine, load_constants,
                      LivenessChecker, NullLiveness, LivenessResult, ModelDigestMismatch)

C = load_constants(path: str | None = None)  # FWG_CONSTANTS env, else <repo>/v2/spec/constants.json
pipe = FacePipeline(model_dir: Path, *, download: bool = True, providers=("CPUExecutionProvider",))
pipe.model_version: str
pipe.detect(frame_bgr: np.ndarray) -> list[Detection]          # Detection(box: tuple[4 floats], score, landmarks: np.ndarray[5,2])
pipe.align(frame_bgr, det) -> np.ndarray                         # (112,112,3) uint8 BGR
pipe.embed_aligned(face_bgr_112) -> np.ndarray                   # (512,) float32, L2-normalized
pipe.analyze(frame_bgr) -> FrameAnalysis                         # .issue: QualityIssue|None, .detection, .embedding
consistency_gate(embs: list[np.ndarray]) -> tuple[bool, list[int], list[tuple[int, int, float]]]
mean_template(embs) -> np.ndarray
m = FreshFaceMatcher(threshold: float, min_margin: float)        # window/gap from constants
m.set_roster(templates: dict[str, np.ndarray])                   # worker_id -> template; clears history
m.match(embedding, frame_ts: float) -> MatchResult               # .worker_id|None .best .second .margin .decision .approved
```
CLI: `fwg-face embed IMAGE --json` → `{"modelVersion","issue","box","landmarks","embedding":[512]}`;
`fwg-face enroll IMG1 IMG2 IMG3 --json` → `{"ok","kept","disagreeing","template":[512]}`;
`fwg-face parity --out spec/fixtures/face/parity.json IMAGES…` writes §7.9 references.

ONNX Runtime's official Linux builds report usage to Microsoft by default, starting when the library loads. `fwg_face`
sets `ORT_DISABLE_TELEMETRY=1` before it imports `onnxruntime`, so import `onnxruntime` only through `fwg_face`. The
WebAssembly build the browser uses (§7.8) has no telemetry.

### 7.8 TS API (`face/web/index.ts`, B; consumer D)

Frozen signatures already in the file: `loadFaceEngine(opts) → FaceEngine` with `detect`, `align`,
`embedAligned`, `analyze`, `dispose`, `modelVersion`; `imageDataToRgb`; re-exports of `math.ts`
(`consistencyGate`, `meanTemplate`, `cosine`, `l2normalize`, `embeddingTo/FromBase64`).
`onnxruntime-web` with the `wasm` execution provider, single-threaded by default (no COOP/COEP needed).
Models load lazily when the Enroll screen opens. `analyze` on a 640×480 frame should take < 400 ms on
a 2020-era laptop.

### 7.9 Parity requirement

For every image in the parity set: same primary detection; each landmark within **1.5 px**;
`cosine(python_embedding, ts_embedding) ≥ 0.99`. Fixtures: PNG images converted by Python to raw
RGB8 (`<name>.rgb` + `<name>.json` with width/height) so neither side needs an image decoder.
`spec/fixtures/face/parity.json` holds Python's reference landmarks and embeddings; a vitest test in
`face/web/parity.test.ts` runs the TS pipeline in Node (onnxruntime-web wasm) and compares. Images:
only public-domain or CC0 faces (e.g. US federal official portraits), listed with URL + SHA-256 +
license in `eval/samples.json`, downloaded by `scripts/fetch-samples` into gitignored
`eval/samples/`. No worker faces in git, ever.

## 8. Kiosk app (C)

**Runtime.** Python ≥3.11, `uv sync --frozen`, one process. Config `/etc/fwg-kiosk/config.toml`
(read with `tomllib`):
```toml
server_url = "http://127.0.0.1:3211"           # CONVEX_SITE_URL
credential_file = "/etc/fwg-kiosk/credential"  # 0600, token only
data_dir = "/var/lib/fwg-kiosk"
model_dir = "/var/lib/fwg-kiosk/models"
camera = "v4l2:0"                              # or "file:/path/clip.mp4" | "image:/path/face.png"
camera_size = [640, 480]
ui_port = 5555
```
Direction, threshold, margin, liveness and timezone come from the heartbeat (cached in SQLite).

**Modules** (suggested): `camera.py` (Camera protocol `read() -> Frame(bgr, ts_mono, wall_ms,
generation) | None`; `OpenCVCamera` with reconnect backoff that bumps `generation`; `FileCamera`
looping a video or still at its fps), `state.py` (pure state machine), `store.py` (SQLite WAL),
`sync.py` (thread), `api.py` (stdlib `urllib`), `pins.py`, `ui.py` (stdlib `http.server`), `main.py`.
No Flask, no requests, no dlib, no photos on disk.

**State machine** (pure function `step(state, event) -> (state, effects)`; fully unit-tested):

| State | Event | Next / effect |
|---|---|---|
| Idle | face analysed, no issue | Tracking (matcher.match) |
| Idle/Tracking | issue `face_too_small`/`multiple_faces` | Idle, show hint |
| Tracking | match approved, liveness off or passed | Recorded: write punch (+attempt), show "Welcome, Ana — clocked in 7:02" (or "Goodbye, Ana — clocked out 4:01") for 2 s |
| Tracking | approved but same worker punched here < 5 min ago | Recorded (no write), "Already recorded at 6:59" |
| Tracking | 3 consecutive rejected frames | Rejected: write attempt, "Not recognized — see a supervisor" for 5 s |
| Tracking | approved, liveness required and failed | Rejected (`rejected_liveness`), no punch |
| any | result older than 5 s, or camera generation changed | drop result, Idle |
| any | camera/model failure (a picture with no detail for 60 s, as with a covered lens, counts as a camera failure), or no roster, or model mismatch | Degraded: "Scanner unavailable — see a supervisor" (manual punch still works) |
| Idle/Degraded | PIN pad: valid supervisor PIN | Supervisor: manual punch / enroll / local admin (auto-exit 60 s idle) |

**Idle scanning.** With nobody in front of the camera the kiosk analyses one frame every **0.5** s instead of
every frame (`IDLE_SCAN_S`). Any detected face, including a too-small one or one of several, brings back every-frame
analysis until no face has been seen for **3** s (`IDLE_AFTER_S`). A scan starts at most about 0.5 s later if the first
look finds the face, and about 0.5 s later again for each look that misses it before that (each wait can run over by
one camera frame); from the first look that finds it, the scan runs as before. Someone who only glances at the camera
can be gone before the third look, so they are missed more often than with every-frame analysis. Every frame is still
read, for the preview, the covered-camera check and freshness. ONNX Runtime's worker threads sleep between runs
(`session.intra_op.allow_spinning = 0`); spinning, its default, keeps every core busy.

Write-time re-check (v1 `pi-kiosk/database.py:1366`): inside the SQLite `BEGIN IMMEDIATE` that inserts
a face punch, confirm the worker is still active with the same template bytes; otherwise discard.
Direction for `auto` kiosks is decided in that same transaction (R-PUNCH-05).

**SQLite (WAL)**: `roster(worker_id PK, name, employee_id, department, active, sequence, model_version,
embedding BLOB)`, `supervisors(member_id PK, name, role, salt, iterations, bits, verifier)`,
`outbox_punches(key PK, payload JSON, status pending|synced|quarantined, code, created_at, synced_at,
retries, retry_at)` (`retry_at`: a §6.4 `retry` row waits until then; added to older databases at start),
`outbox_attempts(key PK, payload JSON, status, code, created_at, synced_at)`, `meta(key PK, value)`. Synced rows deleted after **30** days, quarantined
after **90**. A punch row is written before the success screen is shown. `supervisors` holds verifiers
only; an older table with a `hash` column is dropped at start, followed by one `VACUUM` so free pages
written before `secure_delete` (old hashes, old templates) are scrubbed. No PIN is ever written: a manual punch row carries only its `pinSeal`; the PIN is
kept in memory for the supervisor session. `PRAGMA secure_delete=ON`, and every roster or supervisor
apply ends with `wal_checkpoint(TRUNCATE)`, so a purged template is overwritten on disk (R-BIO-04).

**Sync thread** every 30 s: heartbeat → supervisors (if digest changed) → roster (if needed) →
punches (batches of 100, oldest first) → attempts. 401 halts uploads until the next cycle.

**Display** (`ui.py`, bound to 127.0.0.1 only): `GET /` (single HTML page, inline CSS/JS, v1's camera view:
large mirrored preview with the face box, result card, clock in the factory time zone, status line, recent 6 punches,
no pointer), `GET /events` (SSE of display state, with `face` box fractions and `timezone`),
`GET /frame.jpg` (latest preview JPEG; the page polls it), `GET /stream.mjpg` (MJPEG preview for diagnostics), `POST /pin` (`{pin, memberId?}`; `choose` when the PIN fits
several supervisors), `POST /manual` (refused with a notice while there is no usable `sealingKey`), `POST /enroll/*`,
`GET /healthz` → `{"ok": true, "version": "2.0.0", "state": "Idle"}` (ok=false while Degraded for
>60 s at start-up). Firefox or Chromium in kiosk mode shows `http://127.0.0.1:5555/`.

**Releases** (`kiosk/deploy/`): `build-release.sh VERSION` → `fwg-kiosk-VERSION.tar.gz` (kiosk/,
face/python/, spec/constants.json, uv.lock) + `.sha256`. On the Pi: `/opt/fwg-kiosk/releases/<v>/`,
symlink `/opt/fwg-kiosk/current`, data `/var/lib/fwg-kiosk`, config `/etc/fwg-kiosk`.
`update.sh TARBALL` verifies sha256, unpacks, `uv sync --frozen` in the release dir, swaps the symlink
atomically (`ln -sfn` + `mv -T`), `systemctl restart fwg-kiosk`, polls `/healthz` for 90 s, and on
failure swaps back and restarts. `install.sh` creates user, dirs, systemd units (`fwg-kiosk.service`,
`fwg-kiosk-display.service`). No git on the device.

## 9. Dashboard (D)

Static SPA in `web/`; Convex only through `useQuery`/`useMutation`/`useAction` and
`@convex-dev/auth/react`. No other runtime dependencies (no router or UI kit: write a ~50-line
`history`-based router; Tailwind for styling). Must work on a phone (supervisors walk the floor) and
a desktop. Times shown in factory time, e.g. "7:02 AM", dates "Tue Dec 9".

| Route | Area | Uses | Must show |
|---|---|---|---|
| `/login` | Sign-in, forced password change | `signIn`, `members.me`, `members.changePassword` | plain errors |
| `/` (Today) | who's in / missing / needs attention | `today.get`, `exceptions.counts` | counts, attention list (each item links to its fix), department coverage, worker list with filters, kiosk strip |
| `/review?date=` | exceptions → correction → closeout | `exceptions.*`, `corrections.*`, `closeouts.*` | one queue; selecting an item shows evidence timeline (D-1..D+1), the suggested fix as one button (pre-filled), review/ignore with note, corrections with reverse; closeout panel with blockers, acknowledge + note, complete/reopen, "changed since signing" |
| `/people`, `/people/:id` | workers, enrollment, schedules | `workers.*`, `schedules.*`, `kioskEnrollments.*`, `face/web` | kiosk enrollments to approve (A/S, hidden when none), add/edit worker (or several in a row), import workers from .xlsx/.csv/pasted cells (A/S, `/people/import`: preview, then batches), Enroll (consent checkbox → webcam → 3 good frames with live quality hints → save), re-enroll badge, "Add a missed time" for any day (A/S, `corrections.create` without an exception; undo there too), deactivate/purge (admin, reason), schedules editor (same-day only) |
| `/kiosks` | status, credentials, recognition tuning | `kiosks.*` | status + warnings + purge confirmation, issue credential (token shown once, copy button), revoke, settings (threshold/margin/liveness), attempts stats |
| `/records` | punch log + CSV | `records.*` | day log incl. voided/manual/suspect markers; hours CSV for a range (withheld rows say why) |
| `/settings` | accounts, password, help | `members.*`, `settings.*` | accounts (admin), own password and kiosk PIN, short help text per area |

Every list has loading, empty, and error states. Every destructive action confirms in plain words.
Role-gated controls are hidden (not just disabled) for roles that cannot use them.

## 10. Backend internals (A)

`domain/` (pure TS, unit-tested against `spec/fixtures/engine`):
```ts
factoryDateOf(ms: EpochMs, tz: string): FactoryDate
wallTimeToInstant(date: FactoryDate, time: WallTime, tz: string): EpochMs       // R-TIME-03
addDays(date: FactoryDate, n: number): FactoryDate
weekday(date: FactoryDate): number                                               // 0=Sun, via Date.UTC
effectivePunches(raw: Punch[], corrections: Correction[]): EffectivePunch[]
resolveSchedule(department: string | null | undefined, schedules: ScheduleDef[], date: FactoryDate):
  { kind: ScheduleAssignmentKind; tier: "department" | "default" | null; schedule: ScheduleDef | null; candidates: ScheduleDef[] }
computeWorkerDay(input: {
  worker: { id: Id<"workers">; department: string; active: boolean; joinedAt: EpochMs; deactivatedAt: EpochMs | null };
  date: FactoryDate; timezone: string; now: EpochMs;
  punches: EffectivePunch[];            // this worker, factoryDate in [date-1, date+1]
  schedules: ScheduleDef[];             // all active
  frozenCandidates?: ScheduleDef[];     // R-SCHED-04: a past date's stored shifts.scheduleCandidates
}): { shift: Omit<Shift, "_id" | "workerId" | "factoryDate" | "computedAt">; scheduleCandidates: ScheduleDef[];
      exceptions: Array<Pick<ExceptionRow, "key" | "type" | "severity" | "evidenceKey" | "facts" | "suggestion" | "firstSeenAt" | "lastSeenAt" | "kioskId">> }
attemptException(attempt): same exception shape | null                          // R-EXC-RECOG
canonicalJson(value): string; sha256Hex(text): Promise<string>                   // crypto.subtle
hoursCsv(rows: HoursRow[], tz: string, format?: "legacy" | "with-worker-ids"): string                                   // formula-injection safe
```
`convex/`: `http.ts` (kiosk routes), `engine.ts` (recompute + upsert exceptions per R-EXC-03/04),
crons (`engine` 5 min, `kiosks.refreshStatus` 5 min, `alerts.check` 15 min, `access.expireSessions`
1 min, `kioskEnrollments.expire` 1 h, `retention.pruneAttempts` daily at `retention.pruneHourUtc` UTC:
recognition attempts older than `retention.recognitionAttemptDays`, `retention.pruneBatch` per
transaction, R-RETAIN-01), `jobs.ts` (tracked recompute chains, R-SYS-01), `alerts.ts` (Resend email through the `alertEmails` outbox with
retries, R-ALERT-03; env `RESEND_API_KEY`, `ALERT_EMAIL_FROM`, `ALERT_EMAIL_TO`, `SITE_URL`; unset →
log only, no rows; the alerts cron also reschedules lost deliveries and deletes old rows),
`activity.ts` (§6.8), `importV1.ts`, `devtools.ts`.

**v1 importer** (`npm run import:v1 -- --export DIR --actor-email E [--dry-run] [--check-rollback] [--report FILE]
[--url URL --confirm-target HOST]`): reads an unzipped `npx convex export` (`<table>/documents.jsonl`)
and calls internal mutations in batches of ≤25 rows.
- **Compatibility and concurrency.** `status` advertises `sparse-workers-v2`. The importer requires
  this protocol for the roster snapshot, every batch and every report page. Each batch checks the
  planned roster sequence in its transaction and returns the next sequence. Stop on drift or
  interruption and rerun preflight. Earlier committed batches remain in place.
- **Rollback check.** `--check-rollback` implies a dry run and exits nonzero for `rollbackBlockers`.
  See CUTOVER gate 8 for additional manual checks.
- **Target.** The default is the local backend via `npx convex run`; this is refused unless
  `CONVEX_DEPLOYMENT` starts with `anonymous:` or `local:` and no cloud key is set. `--url` targets a
  deployment through the admin HTTP API. The key comes from env `CONVEX_DEPLOY_KEY` only. A host other
  than localhost also needs https, `--confirm-target <host>`, and a key that names that host.
- **`--dry-run`.** Runs the same mutations, which throw at the end to roll back (`importV1:dryRun`).
  The rows a batch depends on are sent as `context`.
- **Rerun.** v1 is authoritative. Changed worker fields (name, employee ID, department, active) and
  schedule fields are updated, and new punches and corrections are added. A v1 reversal of an imported
  correction is applied. A sparse worker row (omitted, blank or null department or employee ID)
  retains each missing value on the same legacy ID. A boolean active status is required.
  Preflight uses retained departments for affected workers and lists retained fields by legacy ID.
  Employee IDs are planned across the whole export. A connected set of transfers must fit one
  transaction (≤25 workers and ≤90,000 bytes of rows and releases) or planning stops before writes.
  An ID held outside the export or claimed by two v1 workers is a collision,
  so the worker keeps its current ID and is reported. Edited v1 punches are reported, not applied.
  Kiosks are created once. Rows without a `legacyId` are listed, never changed. An identical rerun
  changes nothing.

Imports `workers` (no templates; `joinedAt = _creationTime`;
inactive → `deactivatedAt = updatedAt`), `schedules` (`days` JSON-parsed; `supported` per R-SCHED-01),
`kiosks` (type entry/exit/auto → in/out/auto; no credentials), `attendance` → `punches`
(`source:"import"`, key `v1:<_id>`, `receivedAt = _creationTime`, `score = confidence` except
`note == "manual_clock"` → null; offset-free timestamps are factory-local with first-occurrence for
repeated hours; gap times are skipped and reported), `attendanceCorrections` (+ reversals inline;
actor = the `--actor-email` member; original actor kept in `reason` suffix `[v1 actor <id>]`).
Not imported: photos, templates, exception reviews, closeouts, recognition attempts, audit log
(v1 stays as a read-only archive). Matched via `legacyId`. Each batch recomputes D-1..D+1 of every
(worker, D) whose punches or corrections it changed, in the same transaction. Ends with a JSON report:
counts, every change, skipped rows (not imported) and warnings (imported or kept) with reasons,
v2-only rows, and an export preflight. The preflight covers unsupported schedules with affected active
workers, punch pairs that cross midnight (paired by the engine's `pairPunches`), punches of one worker
at the same instant (ambiguous order; no overnight pair is reported across them), duplicate employee
IDs, unknown kiosks and event types, and the time zone. Tested only on `spec/fixtures/v1-export/` (synthetic names; never real data).

**First admin in production** (`members:createFirstAdmin {email, name, temporaryPassword}`):
an internal action, refused once any member exists. The admin must change the password at first sign-in.

**devtools** (internal functions, refuse unless deployment env `FWG_DEV_TOOLS=1`):
`devtools:bootstrapAdmin {email,password,name}`, `devtools:seedE2E {workerName, embedding}` →
`{workerId, kioskId, token}`, `devtools:todaySnapshot {date}` → `TodayView` (for
`npx convex run --watch`).

## 11. Testing contract

Each builder proves its part in isolation, then the E2E proves the seams. "Prove" means an automated
test in the repo that fails if the rule is broken.

**A (backend).** `npm test` (vitest, project `convex` with `convex-test`, project `unit` for domain).
- Engine fixtures: ≥1 fixture per rule id in rules.md §4-§10 (R-PAIR-*, R-HOURS-*, R-SCHED-*,
  R-ROSTER-01, R-ATT-*, R-EXC-*, R-CORR-*, R-CLOSE-*), including DST spring/fall night shifts,
  29 vs 30 min late, overnight pairing, overlong, repeated ins across midnight, competing exit,
  may-be-in-progress, unassigned only with punches. Port scenarios from v1 `convex/attendanceShifts.test.ts`,
  `convex/shiftExceptions*.test.ts`, `convex/shiftBriefing*.test.ts`, `convex/shiftCloseouts*.test.ts`,
  `convex/attendanceCorrections*.test.ts`, `convex/rosterMembership.test.ts`,
  `convex/scheduleAssignment.test.ts`, `src/lib/attendance-hours*.test.ts`.
  Fixture format: `{ "rules": ["R-PAIR-04"], "timezone", "now": ISO-with-offset, "date",
  "worker": {...}, "schedules": [...], "punches": [{ "ref":"p:1","type":"in","at":ISO,"source":"face" }],
  "corrections": [...], "expect": { "shift": {partial}, "exceptions": [{ "key", "type", "severity",
  "suggestion"? }] } }` — `exceptions` is the exact set (by key).
- Stable ids: a review survives an unrelated later punch; reopens on a relevant one (R-EXC-04).
- Every public function: role matrix (allowed roles pass, others get `FORBIDDEN`), `mustChangePassword` gate.
- Kiosk HTTP via `t.fetch`: auth (missing/revoked/unknown token), every row code, duplicate vs
  `KEY_CONFLICT`, clock rules R-CLOCK-01..03, roster full/delta/pagination/ack/409, purge confirmation
  with a purge racing a receipt, enroll PIN lockout, idempotent `requestKey`. Manual punches
  (`kioskPins.test.ts`): viewer, deactivated before/after the punch, wrong/right PIN, PIN changed
  between punch and upload, moved or foreign seals, no sealing key, per-(kiosk, supervisor) lockout
  that doubles and caps one request at 5 checks, refused-punch health.
- Closeout: blockers, stale acknowledgement, revision conflict, evidence changed by an overnight
  next-day clock-out correction (R-CLOSE-06).
- Importer on the synthetic export: counts, idempotent re-run, DST-gap row reported.
- Alert outbox (R-ALERT-03): delivered on 2xx; 5xx/429/network retried with one idempotency key;
  other 4xx permanent; bounded attempts; not configured → log only; cleanup.
- Activity feed (§6.8) via `t.fetch`: missing/wrong/rotated token, unset config, non-admin or
  revoked binding, allowlist and exclusions, limits and truncation, `hasMore`, `no-store`.

**B (face).** `uv run pytest` in `face/python`; `npm test` for `face/web`.
- Model pin verification and corrupt-file deletion; preprocessing math (letterbox sizes, anchor
  generation count = 16800); NMS; alignment maps template landmarks to themselves (identity) and a
  synthetic rotated/scaled face back to the template within 0.5 px.
- Quality gate and consistency gate cases (port `face-service/test_encode_quality.py`,
  `test_quality_boundaries.py`); the same cases as JSON in `spec/fixtures/face/consistency.json`
  pass in both languages.
- Matcher: port all of `pi-kiosk/test_matching.py` and `test_recognition_margin_flow.py`.
- Parity (§7.9) passes on ≥5 images. The parity test skips with a clear message when models or
  samples are absent (`npm run models:fetch` and `scripts/fetch-samples` provide them).
- `eval/`: `uv run python -m fwg_eval --gallery DIR --probes DIR` prints FAR/FRR at thresholds
  0.30..0.70 (step 0.05) and margin stats; README explains how the owner builds a consenting-staff set.

**C (kiosk).** `uv run pytest` in `kiosk/`.
- State machine table above, row by row (pure).
- Outbox: punch persisted before success screen; per-row results (created/duplicate/rejected/retry) update
  status; retry waits for `retry_at` with backoff and is never quarantined; missing result keeps row pending;
  quarantine retention.
- Roster apply: delta, full (deletes absent), inactive drops template, ack only after reload, 409 restart.
- PIN vectors shared with A (`spec/fixtures/pin.json`: hash, verifier, sealing key id / bind /
  plaintext / ciphertext), lockout timing, a PIN fitting two supervisors, manual punch carries
  supervisorId, source manual and a `pinSeal`; the db and WAL never contain the PIN or a hash; a purged
  template's bytes are gone from the db and WAL; refused punches reach the heartbeat by reason.
- Auto direction (R-PUNCH-05) and debounce (R-PUNCH-06) inside the write transaction.
- `FileCamera` + a fake HTTP server: an image of an enrolled face produces exactly one punch upload.
- `deploy/update.sh` tested in a temp dir with a fake `systemctl` and `/healthz`: success and rollback.

**D (web).** `npm test` (project `unit`): pure helpers (formatting in factory time, CSV download
wrapper, router). `npm run build` succeeds. Manual check list in the handoff with screenshots of each
area at phone and desktop width against a local backend seeded by `devtools`.

**E2E (A owns `scripts/e2e.sh`; everyone keeps it green).**
1. `npm run convex:local` (background), `npx convex env set FWG_DEV_TOOLS 1`.
2. `fwg-face enroll` three sample images of one public-domain face → template.
3. `npx convex run devtools:seedE2E` with that template → worker, kiosk, token.
4. Start `fwg-kiosk` with `camera = "image:<another image of the same face>"`, server = local site URL.
5. Within 30 s: `npx convex run devtools:todaySnapshot` shows that worker `presence: "in"` and
   `records.punches` has one `source:"face"` punch; `npx convex run --watch devtools:todaySnapshot`
   started before step 4 prints the update without re-running (live subscription).
6. Manual: `npm run dev`, sign in as the bootstrap admin, Today shows the worker as in, live.

## 12. Non-goals

Door locks or access control hardware; multi-site or multiple time zones; overnight schedules;
payroll integration or HR features; people-alert integrations (v1 `peopleAlerts`); storing or displaying face photos; face service; Next.js;
REST API for the dashboard; polling; Docker or OS-image updates for kiosks; blink liveness;
recognition-attempt review labels (Recognition Lab review workflow); offline kiosk enrollment;
automatic biometric expiry; i18n; dark-mode theming beyond Tailwind defaults; v1 data
compatibility at runtime (one-time import only).

## 13. Dropped from v1 (accidental complexity)

| v1 thing | Why it is gone |
|---|---|
| Mixed-format timestamp strings, ±1-day conservative scans, DST sort keys (`recognitionTimestamp.ts`, `localDate.ts` ranges) | epoch ms + factoryDate at ingest |
| Two pairing engines (`src/lib/attendance-hours.ts`) | one engine, stored results |
| Exceptions/briefing/closeout recomputed on every read; `WeakMap` shared reads; source fingerprints | stored rows with stable ids |
| Next.js API routes, `ConvexHttpClient` proxy, `proxy.ts` role table, 10 s polling | direct `useQuery` |
| Shared `KIOSK_API_KEY`, `legacyDisabledAt`, `CONVEX_INGEST_KEY` hop | per-device token straight to Convex |
| `legacyRosterCursors`, timestamp roster cursors, `backfillRosterSequences` | sequence receipts only, from day one |
| Worker photos, `pendingEnrollmentPhotos`, photo journaling on kiosks, 1,000-worker photo scan | no photos stored |
| Face service (Haar), dlib HOG, `face_recognition`, 128-d tolerance | one ONNX pipeline |
| `attendanceIngestReceipts`, batch bisection, legacy `synced` ack count | per-row results |
| Idempotency key from worker+second+action | random per-punch key |
| `attendanceCorrectionReversals` table, request-id receipt tables | reversal inline on the correction; Convex client exactly-once + revisions |
| Exception `unassigned_schedule` on every day off; `info` exceptions for unknown faces | noise, see rules CHANGED |
| Alert webhook | no cited consumer |
| `.git`-hosted kiosk updater, `kiosk-launch.py` | release dirs + symlink + systemd |
| Regex-on-source contract scripts (`scripts/test-*.mjs`), `docs/reviews/**` | behavioural tests only |
| Hardcoded employee directory (`src/lib/employee-directory.ts`) | workers table / import |
| Dual-clock consent age (`biometric-consent.ts` monotonic vs wall) | browser reports `performance.now()` age; server bounds 0..10 min |

## 14. Handoff checklist (every builder)

1. `npm run typecheck`, `npm run lint`, `npm test` pass (and `uv run pytest` for B/C).
2. No file outside your ownership changed, or each change is listed with its reason.
3. No new literal duplicates a constant; no `Date.now()` in a Convex query.
4. Handoff note: what is done, what is verified (and how), what is not, and any contract ambiguity
   you resolved.
