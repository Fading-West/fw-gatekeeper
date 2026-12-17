# v1 → v2 cutover runbook

Go through the gates in order. Each gate ends with a check, and you do not start the next gate until
that check passes. v1 stays authoritative until gate 7. Run all commands from `v2/`.

On each deployment, the steps run in this order: deploy, create the first admin, set the time zone,
import, enroll.

**Deployments.** v2 uses two Convex cloud deployments, both created in gate 2:

- **staging**: dashboard checks (gate 2), the rehearsal import (gate 3), Pi validation (gate 4), and
  practice with v2 corrections.
- **production**: imported at the start of the parallel run, re-imported daily, then live.

v2 kiosks must never record into a deployment that also gets the daily v1 re-import: the same door
event would arrive twice, as a v2 punch and as an imported v1 punch.

**Tools used below.**
- `npm run import:v1`: import and re-import.
  - `--dry-run` runs every backend check and then rolls each batch back.
  - Each run writes a JSON report (`--report FILE`) and prints a summary.
- `npm run compare:hours`: v1 and v2 paired hours per worker-day.
- `members:createFirstAdmin`: creates the first account on a fresh deployment.

For a cloud target, export the deployment's deploy key as `CONVEX_DEPLOY_KEY` (never pass it on the
command line), then add `--url https://<name>.convex.cloud --confirm-target <name>.convex.cloud`. The
importer prints the target before it writes anything. Reports name real workers: keep them out of git
(they are gitignored in `v2/`) and delete them after retirement.

## 1. Decisions (owner)

These need no v2 deployment.

- [ ] **Model licence.** The InsightFace buffalo_s weights (SCRFD and MobileFaceNet,
  `CONTRACT.md` §7.1) are licensed for non-commercial use only. Before any dashboard build fetches them
  (gate 2), either get written commercial rights, or choose a commercially licensed replacement. With a
  replacement, update the pins, then re-run the parity tests (§7.9) and the accuracy check in gate 5.
- [ ] **Integration inventory.** v1 production Convex env is in the Convex dashboard under Settings →
  Environment Variables.
  - Is the Command Center activity feed in use? That is v1 `/api/activity`, with env
    `ACTIVITY_FW_GATEWAY_*`. v2 serves the same feed from Convex: see
    [`docs/activity-feed.md`](activity-feed.md). If it is in use, gate 2 checks that the consumer
    accepts v2's feed.
  - Which alert destinations are set: `ALERT_EMAIL_TO`, `ALERT_WEBHOOK_URL`, `PEOPLE_ALERT_EMAIL_TO`,
    `PEOPLE_ALERT_WEBHOOK_URL`? v2 sends kiosk alerts by email only (`ALERT_EMAIL_TO`). It has no
    webhook and no people alerts (§12, §13). Every webhook consumer needs another source or a sign-off.

Check: every box above has a written answer.

## 2. Hosting (staging, then production)

Do steps 1–6 for staging first, then for production.

1. **Convex.** Create a project with a **production** deployment and a **staging** deployment (a
   separate dev deployment or project). Deploy code to each:
   `CONVEX_DEPLOY_KEY=<that deployment's key> npx convex deploy`.
2. **Env vars on each deployment.** Set them with `npx convex env set NAME value`, with the same
   `CONVEX_DEPLOY_KEY` exported.
   - Auth signing keys: `JWT_PRIVATE_KEY` and `JWKS`. Generate a fresh pair per deployment with the
     `jose` snippet in `scripts/e2e.sh`, or with `npx @convex-dev/auth`.
   - `SITE_URL`: the dashboard URL for that deployment.
   - **PIN sealing key** `KIOSK_PIN_SEALING_KEY` (required for manual punches, R-PUNCH-04). Kiosks seal
     a supervisor's PIN to this key's public half for every manual punch, and the server opens it at
     upload to check the PIN. Generate a fresh key per deployment, from `v2/`, and never reuse the
     test key in `spec/fixtures/pin.json`:
     ```sh
     npx convex env set KIOSK_PIN_SEALING_KEY -- "$(npm run --silent pin-sealing-key)"
     npx convex env get KIOSK_PIN_SEALING_KEY | npm run --silent pin-sealing-key -- check   # prints the key id
     ```
     `check` verifies every private component and seals and opens a test PIN with the key; the server
     runs the same checks, so a damaged value shows as invalid instead of breaking manual punches.
     It is a private key (3072-bit RSA, JWK): keep it only in the Convex env (no copies in files,
     tickets or chat). Unset or invalid, manual punches fail closed: kiosks refuse new ones, the Kiosks
     page shows a red notice, and manual punches already queued wait on the kiosk (`PIN_CHECK_UNAVAILABLE`)
     and upload once the key is fixed. Rotating it invalidates manual punches still queued on offline kiosks
     (they are rejected `PIN_SEAL_INVALID`), so rotate only when every kiosk shows nothing waiting to upload.
   - Alerts: `RESEND_API_KEY`, `ALERT_EMAIL_FROM` (on a domain verified in Resend), and
     `ALERT_EMAIL_TO` (comma-separated). Unset means the alerts are logged only.
   - Activity feed, if it is in use (gate 1): `ACTIVITY_FEED_TOKEN` and `ACTIVITY_FEED_MEMBER_EMAIL`,
     as in [`docs/activity-feed.md`](activity-feed.md). The bound account is created in step 5.
   - Never set `FWG_DEV_TOOLS` on staging or production.
3. **First admin.** Anyone with the deploy key can run:
   ```sh
   npx convex run members:createFirstAdmin '{"email":"owner@factory.example","name":"Owner","temporaryPassword":"<one-off>"}'
   ```
   - This works only while the deployment has no accounts at all.
   - The importer's `--actor-email` must be an active admin.
4. **Dashboard.** The owner creates a new Render **static site** service. Do not edit the root
   `render.yaml`, which runs v1.
   - Root directory: `v2`.
   - After gate 1 approval, build with `npm ci --include=dev && FWG_ENABLE_FACE_MODELS=upstream npm run build && test ! -d dist/models`.
     The enrollment browser needs access to the pinned model source and its download CDN. Verify
     both downloads and the WASM runtime before camera access. No model files belong on the public site.
     Without the build flag the dashboard runs in manual mode.
   - Publish directory: `dist`.
   - Env: `VITE_CONVEX_URL=https://<deployment>.convex.cloud`.
   - Rewrite `/people/*` to `/index.html` for worker links. Serve the same HTML for `/login`, `/review`,
     `/people`, `/kiosks`, `/records` and `/settings`. Verify full reloads with HTTP 200 and leave
     missing static assets as HTTP 404.
   - Use one static site per deployment, or rebuild the site when you switch it between deployments.
5. **Sign in and set the time zone.** Sign in as the first admin and change the temporary password.
   - Set the factory time zone in Settings **before the first import**. It locks once any punch exists
     (R-TZ-02), and it decides how v1's offset-free times are read.
   - Add every other account from Settings → Accounts, including the activity feed account, if needed.
   - Every admin and supervisor sets a kiosk PIN in Settings → Your kiosk PIN. A PIN set before the
     lossy kiosk verifier existed (any v2 test deployment before December 2026) shows **"PIN must be
     set again"** in Settings → Accounts; kiosks ignore it until its owner sets it again (the same
     digits are fine).
6. **Staging only: dashboard checks.**
   - **Enrollment.** On the staging site, add a test worker without an employee ID, and enroll them
     from People → Enroll with a real webcam. The models load and the template saves. The test
     worker shows up later as a v2-only row in the staging import reports.
   - **Activity feed consumer**, if it is in use. Edit the test worker, then point a non-production
     Command Center (or a copy of its directory configuration) at staging's feed. Item `url`s are now
     absolute (`<SITE_URL>/people`) instead of v1's relative `/workers`. Confirm that the Command
     Center accepts the item and that its link opens the staging People page.

Check: you can sign in on both dashboards, a test email alert arrives, the staging enrollment works,
and (if the feed is in use) the Command Center accepts staging's feed.

## 3. Rehearsal import into staging, then hours reconciliation

1. Export v1 production: `npx convex export --path v1-export.zip` from the repo root, with v1's
   deploy key. Unzip it somewhere outside the repo, and treat it as sensitive.
2. On staging, confirm that the time zone is set (gate 2, step 5).
3. Dry run:
   ```sh
   npm run import:v1 -- --export DIR --actor-email E --dry-run --url ... --confirm-target ...
   ```
   The owner reads the report and decides on each item:
   - **Unsupported schedules.** Overnight and 24-hour schedules are imported but raise
     `unsupported_schedule` every day for each affected active worker. Decide, per schedule, whether to
     split it into same-day schedules in v1 now, or accept the exceptions.
   - **Punch pairs that cross midnight.** These are real night work, paired exactly as the v2 engine
     pairs them (R-PAIR-*), but without a schedule. Make sure they are expected.
   - **Punches of one worker at the same time.** v2 may order them differently from v1, so their
     pairing is not certain, and an overnight pair that spans them is listed here, not above. Check
     each one by hand, and fix it in v1 if needed.
   - **Duplicate employee IDs.** Fix them in v1. Otherwise each worker claiming the same ID keeps the
     ID it already has in v2 (none on a first import), and the report lists them.
   - **Unknown kiosks and event types.** Rows that will import without a kiosk, or not at all.
4. Import: run the same command without `--dry-run`. Then run it again: the second run must report
   0 created and 0 updated.
5. Pick one past payroll period (at most 31 days per comparison run). For each day of that period,
   download v1's hours CSV from the v1 Log page ("Export hours CSV" → `gatekeeper-hours-<date>.csv`)
   into one folder. Then run:
   ```sh
   npm run compare:hours -- --v1 FOLDER --from <first day> --to <last day> --url ... --confirm-target ...
   ```
   It lists every worker-day that differs, plus days only in v1 or only in v2, and writes the full
   table to CSV. It exits 1 on any difference.
6. Explain every difference. Expected differences have a source you can point to:
   - A pairing or hours rule that changes v1 behaviour (rules.md §4–§5, the **CHANGED** notes).
   - A past day whose schedule changed in v1 after it was computed. v2 keeps the old schedule for past
     days (R-SCHED-04), and v1 recomputes them.
   - A row the importer skipped (see the report).

Check: every report item has a written decision, and there are zero unexplained differences, with the
explanations written down.

`compare:hours` uses v1's own hours export as the v1 side. It does not re-run v1's pairing code,
because that code depends on corrections applied in v1's API routes.

## 4. Pi validation checklist (one v2 kiosk against staging, test workers only)

Use test workers who are not in the payroll period reconciled in gate 3.

- [ ] On an isolated Pi, run `kiosk/deploy/install.sh ARCHIVE --prepare-only`. Provision the private
  pinned model files in the configured model directory and issue a fresh staging credential via
  Kiosks → Issue credential. Set `server_url` to staging's HTTPS `.convex.site` URL. After approval set
  `face_authorized = true`, run `kiosk/deploy/install.sh ARCHIVE`, and launch Chromium from the desktop
  session at `http://127.0.0.1:5555/`. From the source checkout, install `kiosk/deploy/launch-display.sh`
  as `/usr/local/bin/fwg-kiosk-display` and place `kiosk/deploy/fwg-kiosk.desktop` in the desktop user's
  `~/.config/autostart/` for startup at login. Confirm the device and roster in Kiosks separately from local health.
- [ ] Camera: the image is in focus at the door distance, and works in day and night lighting.
- [ ] Latency: from the face in view to the success screen; record the median and the worst of 20 scans.
- [ ] Offline queue: pull the network, punch 5 times, and restore it. All 5 arrive once, with their
  original times. Kiosks shows the queue draining.
- [ ] Restart: power-cycle mid-queue. Nothing is lost or duplicated, and the display comes back by itself.
- [ ] Update: run `sudo fwg-kiosk-update <release>.tar.gz` (built by `kiosk/deploy/build-release.sh`),
  and the new version appears in Kiosks.
- [ ] Rollback: install a release that fails `/healthz`. `update.sh` returns to the previous release.
- [ ] Clock: NTP is synced, and the Kiosks page shows no `clock_skew` warning.
- [ ] Manual punch: offline, enter a supervisor PIN, record a manual punch, and restore the network.
  It arrives once, naming that supervisor. A punch made with a PIN the server does not accept (set a
  new PIN in the dashboard while the kiosk is offline, then punch there with the old one) shows on the Kiosks
  page as "1 manual punch refused: wrong supervisor PIN".

Check: every box is ticked, with the numbers recorded.

## 5. Staff accuracy test

With written consent, collect a gallery and probes from volunteer staff at the real door camera.
Run `uv run python -m fwg_eval --gallery ... --probes ...` (see `eval/README.md`). Choose
`recognition.matchThreshold` and `minMargin` from the false-accept and false-reject results, and
record them. The gallery and probes stay on the evaluation machine and never enter git.

Check: the measured false-accept and false-reject rates are accepted by the owner.

### Version and export checks before parallel use

Pause imports, worker edits and enrollment during version changes. Require matched importer
and backend protocol `sparse-workers-v2`. A changed roster or interrupted run needs a fresh
dry run and review of earlier committed batches. Each connected ID transfer is atomic.
An oversized group stops planning. Reconcile it with the owner before retrying.

Use a dashboard that sends the worker revision and verifies the full kiosk reference.
Kiosks must support `/enroll/revision`. Keep both older enrollment routes blocked.
While enrollment and approvals are paused, run the internal `kioskEnrollments:protectPending`
mutation with empty arguments repeatedly until it returns `protected: 0`. Each transaction
moves at most 100 old open records to `awaiting_review` with an audit entry. It preserves
the original target, scans, consent witness and expiry. Missing or changed target revisions
still require rejection and recapture. Check outstanding kiosk references before switching.
A lost response requires “Check previous enrollment” on the original kiosk with the same
supervisor. Record the recovered reference before acknowledging it. If the original
supervisor is unavailable, hold enrollment there for authorized reconciliation. Check namesakes with the submitting supervisor. For existing
workers confirm the stable worker ID. Attendance uploads and roster sync keep their routes.

For a V2 software rollback keep the current enrollment and purge handlers, expiration cron,
revision checks, `awaiting_review` validator, cancellation table and index, SQLite metadata,
the optional `pendingEnrollments.targetSequence` validator,
the ShiftBoard ledger, indexes, audit and compatible receipt reader. Neither the worker
table nor kiosk SQLite needs a data rewrite. Preserve the exact approved projection,
including omitted versus null fields. An older writer can refuse sparse retries even if
it reads the receipt. Retirement preserves bindings and may be blocked by activity or drift.
Keep incompatible writers paused. Older handlers cannot approve protected rows, but can
create new unprotected requests or overwrite templates. Never restore those writers.
Reject stale roster receipts and investigate revision regressions before resuming sync.
Review ambiguous formula prefixes in V1 identifiers against the original export. An older dashboard can also require a department to save.

Both default exports keep their existing filenames and eight fields with Note last.
Use **Download with worker IDs** for the nine-column dashboard file
(`hours-with-worker-ids-…`) or `--with-worker-ids` for the ten-column comparison
(`hours-compare-with-worker-ids-…`). Keep any explicit `--out` separate from legacy feeds.
Test BOM-aware CSV parsing by header, quoted names, leading zeros and withheld hours with each
consumer before opting in. Read identifiers as text. Match by stable IDs only. The comparison
reads the V1 daily export and queries V2 directly. It preserves V1 employee IDs, even blanks,
and uses V2 labels only for V2-only rows. If the V1 column is present, a discrepancy appears
in Note and causes exit 1 even when hours match. A missing column leaves that check unavailable.

## 6. Parallel run: one full payroll period, v1 authoritative

1. **First production import**, before day one: dry run, then real import, then the rerun that reports
   0 created and 0 updated, as in gate 3. The time zone must already be set (gate 2, step 5).
2. **Re-enroll everyone in production**, from the production dashboard (People → Enroll), only after
   step 1. That way each template is attached to the imported worker, and later re-imports keep it.
   - Capture consent at each enrollment.
   - Anyone who declines, or does not enroll, uses the manual fallback: a supervisor PIN punch at the
     kiosk, or a dashboard correction.
3. Every day, take a fresh v1 export and re-import it into production with the same command. Each
   rerun does the following:
   - Updates changed worker names, supplied employee IDs and departments, explicit active flags and changed schedules. Omitted, null or blank worker metadata preserves the prior value for that legacy worker. Check `preflight.retainedMetadata` by legacy ID. Confirm intentional clears with the owner and make an explicit reviewed edit. Verify the effective schedule, including any default, once forward recomputation finishes.
   - Adds new punches and corrections, and applies v1 reversals.
   - Recomputes the affected days.
   - Lists every change, and lists v2-only rows separately; it never changes or deletes them.

   Edited v1 punches are reported, not applied, because v2 punches are immutable. Fix such a day with a
   v1 correction.
4. **Corrections are entered only in v1**, and reach production v2 through the daily import.
   Supervisors use v2 every day (Today, Review, closeouts) alongside v1, but do not enter corrections in
   production v2: a correction entered in both systems is counted twice. To practise v2 corrections,
   use staging.
5. Kiosks stay on v1, for the reason given at the top of this runbook.
6. At the end of the period, run `compare:hours` for the whole period against production.

Check: the same standard as gate 3 (zero unexplained differences), payroll signs off, and every active
worker is either enrolled or on the manual fallback list.

## 7. Cutover

1. Pick a quiet time, outside every shift.
2. **Stop new v1 punch capture.** Put up a notice at every door, cover or disconnect each v1 kiosk's
   camera, and make no supervisor manual punches. Leave the kiosks powered and online: their sync keeps
   uploading the queue without the camera.
3. **Drain.** Every v1 kiosk shows an empty offline queue, and its last sync is after capture stopped.
4. **Confirm nothing more is arriving.** The v1 attendance count is unchanged over 10 minutes.
5. **Freeze.** Announce it. From now on, no corrections or worker edits in v1.
6. **Final export** of v1, then a final re-import into production: dry run, then real.
   - Reconcile counts: for each table, the report's `rows` equal created + updated + unchanged +
     skipped, and the attendance rows equal v1's attendance count. `skipped` counts only rows that were
     not imported. `warnings` (for example a worker imported without its employee ID) are rows already
     counted as created, updated or unchanged, so never add them again. For example, the synthetic
     export's 4 workers reconcile as 4 created + 0 skipped = 4 rows, with 2 employee ID warnings.
     Explain every skipped row and every warning.
   - Compare today and yesterday with `compare:hours`.
7. **Enable v2 capture**, only now. Turn v1 kiosks off, but do not wipe them. Install or point v2
   kiosks at production with fresh credentials. Every kiosk shows online, and the roster is applied.
8. **Switch the dashboard.** Point users at the v2 URL. Make v1's dashboard read-only by removing
   non-admin accounts, or put up a notice.
9. **Switch the activity feed**, if it is in use: point the Command Center at production v2, as in
   [`docs/activity-feed.md`](activity-feed.md).
10. **Verify live.** A test worker punches in and out at every door. Today shows each punch within
    seconds, the alert email works, and the first closeout completes.

Check: every door works, and today's attendance in v2 is complete.

## 8. Rollback (return to v1)

Use this only if v2 cannot run the factory. Decide within the first payroll period. Until gate 9, keep
v1 intact: its deployment, kiosks, env and accounts.

1. **Drain v2.** For each v2 kiosk, in this order:
   1. **Stop capture first.** Put up a notice, cover or disconnect the camera, and make no supervisor
      PIN punches. Note the time. Leave the kiosk powered and online.
   2. **Wait for a heartbeat after the stop** (an early signal only). In Kiosks, the kiosk's last
      contact should be newer than the stop time and show 0 scans waiting to upload. This is not
      enough on its own: a heartbeat can count the queue just before the last scan and arrive after
      the stop, so it can show 0 while a scan is still queued.
   3. **Check the kiosk's own queue**, on the kiosk itself, whatever Kiosks shows. The queue is the
      `outbox_punches` table in `kiosk.db` in the kiosk's `data_dir` (default `/var/lib/fwg-kiosk`; use
      `data_dir` from `/etc/fwg-kiosk/config.toml` if it is set there). Run as the service user, so no
      root-owned files are left next to the database:
      ```sh
      sudo -u fwg-kiosk python3 - /var/lib/fwg-kiosk/kiosk.db <<'EOF'
      import sqlite3, sys
      db = sqlite3.connect(sys.argv[1])
      print("pending:", db.execute("select count(*) from outbox_punches where status = 'pending'").fetchone()[0])
      for row in db.execute("select key, code from outbox_punches where status = 'pending' and code is not null"):
          print("waiting:", row)
      for row in db.execute("select key, code, occurred_at, payload from outbox_punches"
                            " where status = 'quarantined' order by occurred_at"):
          print("quarantined:", row)
      EOF
      ```
      `pending` must be 0. If it is not, the kiosk has scans it has not uploaded yet: leave it powered
      and online, wait a minute, and run the check again. A pending row with a `code` is a manual punch
      the server asked the kiosk to send again later (`PIN_LOCKED`: the supervisor is locked out at this
      kiosk, up to 24 h; `PIN_CHECK_UNAVAILABLE`: the sealing key is unset or invalid); it shows as
      "Waiting to upload" on the kiosk's admin screen. Fix the cause or treat it like a refused scan below.
   4. **Reconcile refused scans.** Each `quarantined` row is a scan the server rejected (`code` says
      why), so it is not in v2 and not in the importer report. Decide each one with the owner: replay
      a genuine punch in v1 as an add correction in step 3, or write down why it is dropped.
   5. Only then turn the kiosk off.
2. **Verify identities before switching back or replaying evidence.** Freeze edits and use the
   final complete v1 export from gate 7 with the importer’s `--check-rollback` flag. This forces
   a dry run. Review the full report, including warnings, skips, `rollbackBlockers` and quarantined
   evidence. Every unbound worker, absent binding or active-status conflict requires review.
   A clean report alone cannot certify a safe fallback.

   Record a private, owner-verified one-to-one map from v2 worker ID to v1 worker ID.
   Verify `workerLegacyId` on evidence, active status on both sides and each intended target.
   Never infer a binding from a name, department or employee ID. V1 can reject active namesakes
   or reactivate an inactive employee ID holder. Ordinary creation requires consent and face data.
   Never invent a record, merge namesakes or reactivate a worker to force a replay.

   Hold affected evidence and use an owner-approved manual attendance process until the owner
   resolves each exception and verifies the mapping and status. Preserve all original evidence.
   Only then resume v1 capture and direct users back to v1.
3. **Recover what v2 recorded.** Use the verified ID map for every replay.

   Replay in v1 only the changes that are effective since cutover, each with the reason `v2 rollback`
   so they can be traced. Order matters: first reverse in v1 the imported corrections that v2 reversed
   (the last item below), because v1 refuses a new void of a punch while an earlier void of it is
   still active. Then replay the voids, added punches and add corrections in time order, oldest first
   (`occurredAt` for punches, `createdAt` for corrections).
   - **Added punches.** Each `v2Only.attendance` punch becomes an add clock-in or add clock-out
     correction at its `occurredAt`, unless an unreversed v2 void targets it (then skip it).
   - **Add corrections.** Each unreversed `add_in` or `add_out` in `v2Only.corrections` becomes the
     same v1 correction at its `occurredAt`.
   - **Voids.** Each unreversed `void` becomes a v1 void of `targetPunch.legacyId` (the v1 attendance
     id). A void whose target has no `legacyId` targets a v2-only punch, which you are not replaying.
   - **Reversed corrections** (`reversed: true`) are skipped.
   - **Imported corrections reversed in v2** appear in the report's warnings ("reversed in v2 but not
     in v1"). Reverse them in v1, before everything else above.
4. Compare v1 hours for the v2 period against Records → Download with worker IDs for the same
   dates using the verified map. Reconcile withheld hours and status differences before sign-off.
5. Leave v2 production as it is, as a record of the attempt.

## 9. Retirement (after one clean payroll period on v2)

1. **Archive what v2 does not import:**
   - exception reviews
   - closeouts
   - recognition attempts
   - the audit log
   - corrections history with original v1 actors (v2 keeps only an `[v1 actor <id>]` suffix)

   To do this, keep the final v1 `npx convex export` zip in access-controlled storage, for as long as
   payroll records must be retained. Delete the enrollment photos and templates from it first (next
   item), or store it encrypted with them.
2. **v1 biometric data.** Follow `RETENTION.md`:
   - Purge the templates and enrollment photos of every worker in v1 (Purge face data). Confirm
     that the v1 file storage is empty.
   - Wipe the v1 kiosks' local SQLite caches and disks before you reuse or dispose of them.
   - Record the date of each step.
3. **Shut down v1 services.**
   - Delete the Render `fw-face-service` and `fw-gatekeeper` services.
   - Revoke the v1 secrets: `FACE_SERVICE_KEY`, `KIOSK_API_KEY`, `CONVEX_INGEST_KEY`, the v1 deploy
     keys and Resend keys, and the activity gateway token.
   - Pause, then delete, the v1 Convex deployment, after the export in step 1 is verified.
4. **Move v2 to the repo root.**
   - In one PR, delete v1 and move `v2/*` up a level.
   - Update the paths in README, CI and the Render static site's root directory.
   - Remove the v1 entries from `render.yaml`.
