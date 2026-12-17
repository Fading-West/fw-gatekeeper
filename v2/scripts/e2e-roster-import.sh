#!/usr/bin/env bash
# People > Import workers end to end against a real local Convex backend and the real dashboard (not the harness).
#
#   PLAYWRIGHT_MODULE=<path to playwright(-core)/index.mjs> bash scripts/e2e-roster-import.sh
#
# scripts/e2e-dashboard.sh starts the backend (E2E_CLOUD_PORT/E2E_SITE_PORT, default 3297/3298), the dev admin and
# Vite (E2E_DASHBOARD_PORT, default 5297), then scripts/e2e-roster-import.mjs runs in headless Chromium: messy .xlsx
# import, names-only paste (step count), re-import of the same file, each checked against the backend's workers table.
# Screenshots go to E2E_SHOTS_DIR (default $TMPDIR/fwg-roster-import-e2e). Stops everything it starts.
# Uses the backend's existing data: run it on a fresh v2/.convex/ (or one only these scripts have used).
set -euo pipefail
cd "$(dirname "$0")/.."
export E2E_SHOTS_DIR="${E2E_SHOTS_DIR:-${TMPDIR:-/tmp}/fwg-roster-import-e2e}"
exec bash scripts/e2e-dashboard.sh scripts/e2e-roster-import.mjs
