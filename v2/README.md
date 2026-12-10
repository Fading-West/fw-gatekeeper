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

## Run locally

Requirements: Node 22.18+ (npm 10), [uv](https://docs.astral.sh/uv/), Python 3.11+. Nothing here uses a
Convex cloud deployment.

```sh
cd v2
npm install
npm run convex:local          # terminal 1: local Convex backend (anonymous, ports 3210/3211), watches convex/
npm run models:fetch          # once: pinned face models into web/public/models (SHA-256 checked)
npm run dev                   # terminal 2: dashboard at http://localhost:5173
```

`convex:local` writes `.env.local` (`VITE_CONVEX_URL`, `VITE_CONVEX_SITE_URL`) which the dashboard reads.
First admin (once the backend functions exist):

```sh
npx convex env set FWG_DEV_TOOLS 1
npx convex run devtools:bootstrapAdmin '{"email":"admin@example.com","password":"Change-me-1","name":"Admin"}'
```

Kiosk on a laptop (simulated camera):

```sh
cd kiosk && uv sync
uv run fwg-kiosk --config dev-config.toml   # camera = "file:clip.mp4" or "image:face.png"
```

Checks:

```sh
npm run typecheck && npm run lint && npm test          # TS: domain, convex (convex-test), web, face/web
(cd face/python && uv run pytest)                       # face pipeline
(cd kiosk && uv run pytest)                             # kiosk
npm run e2e                                             # kiosk simulator -> local Convex -> Today shows the punch
```

Importing v1 data (synthetic exports only, local backend only):
`npm run import:v1 -- --export <unzipped convex export dir> --actor-email admin@example.com`.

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
  scripts/     model fetch, v1 importer, e2e
```
