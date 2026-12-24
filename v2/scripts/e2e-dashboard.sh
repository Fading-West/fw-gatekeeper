#!/usr/bin/env bash
# Runs one browser script against a real local Convex backend and the real dashboard (not the harness).
#
#   PLAYWRIGHT_MODULE=<path to playwright(-core)/index.mjs> bash scripts/e2e-dashboard.sh scripts/<browser script>.mjs
#
# Starts the local anonymous backend (state in v2/.convex/, like `npm run e2e`) on E2E_CLOUD_PORT/E2E_SITE_PORT
# (default 3297/3298) and Vite on E2E_DASHBOARD_PORT (default 5297), sets up sign-in keys and the dev admin
# (admin@example.com / Change-me-1) when missing, then runs the script with DASHBOARD_URL set. Stops everything it
# starts. Uses the backend's existing data: run it on a fresh v2/.convex/ (or one only these scripts have used).
# Browser scripts: scripts/e2e-roster-import.mjs (via scripts/e2e-roster-import.sh), scripts/e2e-add-account.mjs,
# scripts/e2e-missed-time.mjs.
set -euo pipefail
cd "$(dirname "$0")/.."
SCRIPT="${1:?usage: e2e-dashboard.sh scripts/<browser script>.mjs}"
[[ -f "$SCRIPT" ]] || { echo "e2e-dashboard: no such script: $SCRIPT" >&2; exit 2; }

CLOUD_PORT="${E2E_CLOUD_PORT:-3297}"
SITE_PORT="${E2E_SITE_PORT:-3298}"
WEB_PORT="${E2E_DASHBOARD_PORT:-5297}"
NAME="$(basename "$SCRIPT" .mjs)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/fwg-${NAME}.XXXXXX")"
export E2E_SHOTS_DIR="${E2E_SHOTS_DIR:-${TMPDIR:-/tmp}/fwg-${NAME}}"
export CONVEX_AGENT_MODE=anonymous
PIDS=()

kill_tree() { local p; for p in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$p"; done; kill "$1" 2>/dev/null || true; }
cleanup() {
  local status=$?
  for p in "${PIDS[@]}"; do kill_tree "$p"; done
  wait 2>/dev/null || true
  [[ $status == 0 ]] && rm -rf "$WORK" || echo "${NAME}: logs kept in $WORK"
}
trap cleanup EXIT
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const v=JSON.parse(s);console.log(($1)(v))})"; }

echo "== local Convex backend on ${CLOUD_PORT}/${SITE_PORT}"
npm run --silent convex:local -- --local-cloud-port "$CLOUD_PORT" --local-site-port "$SITE_PORT" --tail-logs disable --typecheck disable \
  >"$WORK/convex.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 120); do
  grep -q "Convex functions ready" "$WORK/convex.log" && break
  kill -0 "${PIDS[0]}" 2>/dev/null || { cat "$WORK/convex.log"; echo "backend exited" >&2; exit 1; }
  sleep 1
done
grep -q "Convex functions ready" "$WORK/convex.log" || { cat "$WORK/convex.log"; echo "backend not ready" >&2; exit 1; }
npx convex env set FWG_DEV_TOOLS 1 >/dev/null
if [[ -z "$(npx convex env get JWKS 2>/dev/null)" ]]; then
  KEYS="$(node --input-type=module -e '
    const { generateKeyPair, exportPKCS8, exportJWK } = await import("jose");
    const k = await generateKeyPair("RS256", { extractable: true });
    const jwk = await exportJWK(k.publicKey);
    console.log(JSON.stringify({ priv: (await exportPKCS8(k.privateKey)).trimEnd().replace(/\n/g, " "), jwks: JSON.stringify({ keys: [{ use: "sig", ...jwk }] }) }));')"
  npx convex env set JWT_PRIVATE_KEY -- "$(json 'r=>r.priv' <<<"$KEYS")" >/dev/null
  npx convex env set JWKS -- "$(json 'r=>r.jwks' <<<"$KEYS")" >/dev/null
fi
npx convex env set SITE_URL "http://localhost:${WEB_PORT}" >/dev/null
npx convex run devtools:bootstrapAdmin '{"email":"admin@example.com","password":"Change-me-1","name":"Admin"}' >/dev/null 2>&1 || true

echo "== dashboard on ${WEB_PORT}"
npx vite --port "$WEB_PORT" --strictPort --host 127.0.0.1 >"$WORK/vite.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:${WEB_PORT}/" >/dev/null && break; sleep 1; done
curl -sf "http://127.0.0.1:${WEB_PORT}/" >/dev/null || { cat "$WORK/vite.log"; echo "vite not ready" >&2; exit 1; }

echo "== browser: $SCRIPT"
DASHBOARD_URL="http://127.0.0.1:${WEB_PORT}" node "$SCRIPT"
