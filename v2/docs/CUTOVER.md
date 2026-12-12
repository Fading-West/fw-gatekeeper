# v1 → v2 cutover runbook

Go through the gates in order. Each gate ends with a check, and you do not start the next gate until
that check passes. v1 stays authoritative until gate 7. Run all commands from `v2/`.

**Deployments.** v2 uses two Convex cloud deployments:

- **staging**: the rehearsal import (gate 3) and Pi validation (gate 4).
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

- [ ] **Model licence.** The InsightFace buffalo_s weights (SCRFD and MobileFaceNet,
  `CONTRACT.md` §7.1) are licensed for non-commercial use only. Before production, either get written
  commercial rights, or choose a commercially licensed replacement. With a replacement, update the pins,
  then re-run the parity tests (§7.9) and the accuracy check in gate 5.
- [ ] **Integration inventory.** v1 production Convex env is in the Convex dashboard under Settings →
  Environment Variables.
  - Is the Command Center activity feed in use? That is v1 `/api/activity`, with env
    `ACTIVITY_FW_GATEWAY_*`. v2 drops it (§12), so confirm nobody depends on it.
  - Which alert destinations are set: `ALERT_EMAIL_TO`, `ALERT_WEBHOOK_URL`, `PEOPLE_ALERT_EMAIL_TO`,
    `PEOPLE_ALERT_WEBHOOK_URL`? v2 sends kiosk alerts by email only (`ALERT_EMAIL_TO`). It has no
    webhook and no people alerts (§12, §13). Every webhook consumer needs another source or a sign-off.
- [ ] **Schedule inventory.** Run the importer dry run against staging (gate 3, step 3) and read the
  report:
  - **Unsupported schedules.** Overnight and 24-hour schedules are imported but raise
    `unsupported_schedule` every day for each affected active worker. Decide, per schedule, whether to
    split it into same-day schedules in v1 now, or accept the exceptions.
  - **Punch pairs that cross midnight.** These are real night work. v2 pairs them (R-PAIR-*), but
    without a schedule. Make sure they are expected.
  - **Duplicate employee IDs.** Fix them in v1. The second worker is otherwise imported without an ID.
  - **Unknown kiosks and event types.** Rows that will import without a kiosk, or not at all.

Check: every box above has a written answer.

## 2. Hosting

1. **Convex.** Create a project with a **production** deployment and a **staging** deployment (a
   separate dev deployment or project). Deploy code to each:
   `CONVEX_DEPLOY_KEY=<that deployment's key> npx convex deploy`.
2. **Env vars on each deployment.** Set them with `npx convex env set NAME value`, with the same
   `CONVEX_DEPLOY_KEY` exported.
   - Auth signing keys: `JWT_PRIVATE_KEY` and `JWKS`. Generate a fresh pair per deployment with the
     `jose` snippet in `scripts/e2e.sh`, or with `npx @convex-dev/auth`.
   - `SITE_URL`: the dashboard URL for that deployment.
   - Alerts: `RESEND_API_KEY`, `ALERT_EMAIL_FROM` (on a domain verified in Resend), and
     `ALERT_EMAIL_TO` (comma-separated). Unset means the alerts are logged only.
   - Never set `FWG_DEV_TOOLS` on staging or production.
3. **Dashboard.** The owner creates a new Render **static site** service. Do not edit the root
   `render.yaml`, which runs v1.
   - Root directory: `v2`.
   - Build: `npm ci && npm run build`.
   - Publish directory: `dist`.
   - Env: `VITE_CONVEX_URL=https://<deployment>.convex.cloud`.
   - Add a rewrite from `/*` to `/index.html` (the router uses real paths).
   - Use one static site per deployment, or rebuild the site when you switch it between deployments.
4. **Factory time zone.** Sign in and set it in Settings **before the first import**. It locks once any
   punch exists (R-TZ-02), and it decides how v1's offset-free times are read.
5. **First admin, on each fresh deployment.** Anyone with the deploy key can run:
   ```sh
   npx convex run members:createFirstAdmin '{"email":"owner@factory.example","name":"Owner","temporaryPassword":"<one-off>"}'
   ```
   - This works only while the deployment has no accounts at all.
   - The admin must change the temporary password at first sign-in.
   - Add every other account from Settings → Accounts.
   - The importer's `--actor-email` must be an active admin.

Check: you can sign in on both dashboards, and a test email alert arrives.

## 3. Rehearsal import into staging, then hours reconciliation

1. Export v1 production: `npx convex export --path v1-export.zip` from the repo root, with v1's
   deploy key. Unzip it somewhere outside the repo, and treat it as sensitive.
2. On staging, confirm that the time zone is set and that the first admin exists.
3. Dry run:
   ```sh
   npm run import:v1 -- --export DIR --actor-email E --dry-run --url ... --confirm-target ...
   ```
   Resolve the gate 1 items it surfaces.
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

Check: zero unexplained differences, with the explanations written down.

`compare:hours` uses v1's own hours export as the v1 side. It does not re-run v1's pairing code,
because that code depends on corrections applied in v1's API routes.

## 4. Pi validation checklist (one v2 kiosk against staging, test workers only)

Use test workers who are not in the payroll period reconciled in gate 3.

- [ ] Install: `kiosk/deploy/install.sh`. The config `server_url` is staging's `.convex.site` URL, and
  the credential comes from Kiosks → Issue credential.
- [ ] Camera: the image is in focus at the door distance, and works in day and night lighting.
- [ ] Latency: from the face in view to the success screen; record the median and the worst of 20 scans.
- [ ] Offline queue: pull the network, punch 5 times, and restore it. All 5 arrive once, with their
  original times. Kiosks shows the queue draining.
- [ ] Restart: power-cycle mid-queue. Nothing is lost or duplicated, and the display comes back by itself.
- [ ] Update: run `sudo fwg-kiosk-update <release>.tar.gz` (built by `kiosk/deploy/build-release.sh`),
  and the new version appears in Kiosks.
- [ ] Rollback: install a release that fails `/healthz`. `update.sh` returns to the previous release.
- [ ] Clock: NTP is synced, and the Kiosks page shows no `clock_skew` warning.

Check: every box is ticked, with the numbers recorded.

## 5. Staff accuracy test, then re-enrollment

1. With written consent, collect a gallery and probes from volunteer staff at the real door camera.
   Run `uv run python -m fwg_eval --gallery ... --probes ...` (see `eval/README.md`). Choose
   `recognition.matchThreshold` and `minMargin` from the false-accept and false-reject results, and
   record them. The gallery and probes stay on the evaluation machine and never enter git.
2. Re-enroll everyone **in production**, after its first import (gate 6, step 1). That way each template
   is attached to the imported worker, and later re-imports keep it.
   - Capture consent at each enrollment.
   - Anyone who declines, or does not enroll, uses the manual fallback: a supervisor PIN punch at the
     kiosk, or a dashboard correction.

Check: the measured false-accept and false-reject rates are accepted by the owner, and every active
worker is either enrolled or on the manual fallback list.

## 6. Parallel run: one full payroll period, v1 authoritative

1. Before day one, import into production (dry run, then real import), as in gate 3.
2. Every day, take a fresh v1 export and re-import it into production with the same command. Each
   rerun does the following:
   - Updates changed worker names, employee IDs, departments and active flags, and changed schedules.
   - Adds new punches and corrections, and applies v1 reversals.
   - Recomputes the affected days.
   - Lists every change, and lists v2-only rows separately; it never changes or deletes them.

   Edited v1 punches are reported, not applied, because v2 punches are immutable. Fix such a day with a
   v1 correction.
3. Supervisors work in v2 every day (Today, Review, closeouts) alongside v1. Any v2 correction is a
   v2-only row and must also be made in v1, because v1 is authoritative.
4. Kiosks stay on v1, for the reason given at the top of this runbook.
5. At the end of the period, run `compare:hours` for the whole period against production.

Check: the same standard as gate 3 (zero unexplained differences), and payroll signs off.

## 7. Cutover

1. Pick a quiet time, outside every shift.
2. **Drain.** Every v1 kiosk shows an empty offline queue, and its last sync is after the drain started.
3. **Freeze.** Announce it. From now on, no corrections or worker edits in v1.
4. **Final export** of v1, then a final re-import into production: dry run, then real. Compare today
   and yesterday with `compare:hours`.
5. **Switch kiosks.** Turn v1 kiosks off, but do not wipe them. Install or point v2 kiosks at
   production with fresh credentials. Every kiosk shows online, and the roster is applied.
6. **Switch the dashboard.** Point users at the v2 URL. Make v1's dashboard read-only by removing
   non-admin accounts, or put up a notice.
7. **Verify live.** A test worker punches in and out at every door. Today shows each punch within
   seconds, the alert email works, and the first closeout completes.

Check: every door works, and today's attendance in v2 is complete.

## 8. Rollback (return to v1)

Use this only if v2 cannot run the factory. Decide within the first payroll period. Until gate 9, keep
v1 intact: its deployment, kiosks, env and accounts.

1. Turn the v2 kiosks off and the v1 kiosks back on. Point users back to the v1 dashboard.
2. Recover the punches recorded only in v2. Run the importer **dry run** against production with the
   last v1 export.
   - Its report's `v2Only.attendance` lists every v2 kiosk punch: worker, factory date, in or out,
     time, and source.
   - Its `v2Only.corrections` lists every v2 correction.

   Re-enter each one in v1 as an add clock-in or add clock-out correction. Use the reason
   `v2 rollback`, so they can be traced.
3. Run v1's hours CSV for the v2 period, and check it against v2 Records → hours CSV for the same
   dates.
4. Leave v2 production as it is, as a record of the attempt.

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
