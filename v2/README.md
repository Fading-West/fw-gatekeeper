# FW Gatekeeper v2

A rewrite of FW Gatekeeper (v1 lives at the repo root and keeps running). Same job: kiosks at the
factory doors recognize workers and record clock-ins and clock-outs, even offline; supervisors see
who is in, fix problems with audited corrections, and sign off each day.

What changes: less code, faster, a clearer dashboard.

- **Dashboard**: static React app (Vite, React 19, Tailwind 4) that reads Convex live. No Next.js,
  no API routes, no polling. Six areas: Today, Review, People, Kiosks, Records, Settings.
- **Backend**: Convex + Convex Auth. Shifts and exceptions are stored rows, recomputed when evidence
  changes, so reviews stay attached and pages load instantly.
- **Kiosk**: one Python process with an explicit state machine, talking straight to Convex with a
  per-kiosk credential. Embeddings only; no photos anywhere.
- **Faces**: one pipeline (SCRFD detect, 5-point align, MobileFaceNet embed) used by the kiosk and
  by in-browser enrollment, with the same pinned models v1 uses. Everyone re-enrolls once.

Read next: [`CONTRACT.md`](CONTRACT.md) (how it is built), [`spec/rules.md`](spec/rules.md) (the
attendance rules, for owner approval), [`spec/constants.json`](spec/constants.json) (every number).
Moving production from v1: [`docs/CUTOVER.md`](docs/CUTOVER.md) (decisions, hosting, rehearsal import,
parallel run, cutover, rollback, retirement).

## Run locally

Requirements: Node 22.18+ (npm 10), [uv](https://docs.astral.sh/uv/), Python 3.11+. Nothing here uses a
Convex cloud deployment; the backend is the anonymous local one (state in `v2/.convex/`).

```sh
cd v2
npm ci
npm run models:fetch                                            # pinned face models -> web/public/models (SHA-256 checked)
uv run --project face/python python scripts/fetch-samples.py    # public-domain sample faces -> eval/samples (gitignored)

# One-time backend setup plus the full end-to-end check (CONTRACT 11): dev tools on, sign-in keys, the
# manual-punch PIN sealing key, admin@example.com / Change-me-1, then fwg-face enroll -> seed -> real
# kiosk -> Today shows the punch -> a manual punch whose sealed PIN the server checks.
# It stops everything it starts; the setup stays in the local backend.
S=$PWD/eval/samples
E2E_ENROLL_IMAGES="$S/gallery/harris/0.png $S/gallery/harris/1.png $S/gallery/harris/2.png" \
  E2E_PROBE_IMAGE=$S/probes/harris/3.png E2E_MODEL_DIR=$PWD/web/public/models npm run e2e
```

Then, each in its own terminal (all from `v2/`):

```sh
npm run convex:local    # backend on 127.0.0.1:3210 / 3211; pushes convex/ on change; writes .env.local
FWG_ENABLE_FACE_MODELS=1 npm run dev  # authorized local model cache only, dashboard at http://localhost:5173; sign in as admin@example.com / Change-me-1
```

Dashboard builds default to manual mode. Use `FWG_ENABLE_FACE_MODELS=upstream npm run build`
for an approved hosted deployment. The enrollment browser downloads the two pinned models directly
from their source and verifies SHA-256 before requesting camera access. It sends no frames or credentials
to the model host. The `1` setting includes local model files in the output and serves them to anyone
with access to that site. Use it only on a private machine with appropriate rights.

For a simulated kiosk, first set `face_authorized = true` in your local copy of `kiosk/dev-config.toml`
after confirming authorization. The camera uses a still photo for a worker enrolled from three other photos.

```sh
(cd face/python && uv run fwg-face enroll ../../eval/samples/gallery/pence/{0,1,2}.png --json) > /tmp/enroll.json
npx convex run devtools:seedE2E "{\"workerName\":\"Mike Pence\",\"embedding\":$(node -p 'JSON.stringify(require("/tmp/enroll.json").template)')}" > /tmp/seed.json
mkdir -p kiosk/data && node -p 'require("/tmp/seed.json").token' > kiosk/data/credential
(cd kiosk && uv run fwg-kiosk --config dev-config.toml)   # display at http://127.0.0.1:5555
```

Today shows the worker as in within a second or two, without a reload. For manual punches at that
kiosk, set your kiosk PIN in Settings; the kiosk seals it to the backend's `KIOSK_PIN_SEALING_KEY`
(the e2e run creates one; by hand: `npx convex env set KIOSK_PIN_SEALING_KEY -- "$(npm run --silent pin-sealing-key)"`).
Kiosks hold only a lossy PIN verifier, never the PIN or its hash (CONTRACT 6.7). `seedE2E` also creates the
kiosk and its credential (dashboard equivalent: Kiosks > Add kiosk > Issue credential). Enroll more
people from People > Add worker (the browser needs a camera; Chromium's
`--use-file-for-fake-video-capture=<file.y4m>` works for testing).

Checks:

```sh
npm run typecheck && npm run lint && npm test && npm run build   # TS: domain, convex (convex-test), web, face/web
(cd face/python && uv run pytest)                                # face pipeline
(cd kiosk && uv run pytest)                                      # kiosk
npm run e2e -- --backend-only                                    # no face/kiosk code: a curl "kiosk" posts the punch
```

`npm run e2e` starts its own backend on the same `.convex/` state, so stop `npm run convex:local` first.
`E2E_CLOUD_PORT`/`E2E_SITE_PORT` move it off 3210/3211 (`.env.local` then points there until the next
`npm run convex:local`).

For local, reviewed directory additions, see the [offline directory candidate](docs/DIRECTORY-IMPORT.md).
It runs separately from the V1 history import and has no hosted write path.
Use the [restartable rehearsal](docs/RESTARTABLE-IMPORT.md) to test interrupted imports against local synthetic data.
The [ShiftBoard backend candidate](docs/SHIFTBOARD-IMPORT.md) adds an atomic, admin-only initial import and recovery checks.
It applies only to a never-provisioned site; People > Import (below) is the path for a site that already has workers.

Loading the worker list from Excel: People > Import (admins and supervisors) takes an .xlsx, a .csv, or cells pasted
from Excel (a names-only list works too), finds the heading row, previews new / changed / unchanged rows and problems,
then imports in batches; re-importing the same sheet changes nothing. Its end-to-end check against a real local
backend and the real dashboard in headless Chromium (stop `npm run convex:local` first; it needs a fresh `.convex/`):
`PLAYWRIGHT_MODULE=<playwright>/index.mjs bash scripts/e2e-roster-import.sh` (ports via `E2E_CLOUD_PORT`,
`E2E_SITE_PORT`, `E2E_DASHBOARD_PORT`; screenshots in `E2E_SHOTS_DIR`).

Adding dashboard accounts: Settings > Add account (admins) asks for a name, an email and a role, and fills in a
temporary password; Create account shows a one-time sign-in card (link, email, password) with Copy. No email is sent.
They choose their own password at first sign-in. Manage > Reset password shows the same card. End to end, same
setup as the import check: `PLAYWRIGHT_MODULE=<playwright>/index.mjs bash scripts/e2e-dashboard.sh scripts/e2e-add-account.mjs`
(adds an admin, then signs in as them in a fresh browser with the copied details).

Importing v1 data (here: synthetic exports and the local backend):
`npm run import:v1 -- --export spec/fixtures/v1-export --actor-email admin@example.com [--dry-run]`.
It prints a summary and writes a JSON report (`--report FILE`). A rerun updates what changed in v1
and never deletes v2-only rows. `--dry-run` runs every backend check and then rolls each batch back.
`npm run compare:hours` compares v1 and v2 hours per worker-day. Cloud targets (`--url`, with the key
in `CONVEX_DEPLOY_KEY`) and the production first admin (`members:createFirstAdmin`) are covered in
[`docs/CUTOVER.md`](docs/CUTOVER.md).

## Layout

```
v2/
  CONTRACT.md  README.md
  spec/        rules.md, constants.json, fixtures/
  domain/      shared TS types and the pure shift engine
  convex/      schema, functions, kiosk HTTP API, crons
  web/         dashboard SPA
  face/        python/ (fwg_face package) and web/ (browser module)
  kiosk/       fwg_kiosk package and deploy/ scripts
  eval/        recognition accuracy harness
  scripts/     model fetch, v1 importer and hours comparison, e2e
  docs/        CUTOVER.md (v1 -> v2 runbook)
```
