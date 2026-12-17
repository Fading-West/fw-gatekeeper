#!/usr/bin/env bash
# End-to-end check (CONTRACT 11). Owner: builder A; everyone keeps it green.
#
#   npm run e2e                      # full: fwg-face enroll -> seed -> fwg-kiosk (image camera) -> Today shows "in";
#                                    #   then a manual punch whose sealed supervisor PIN the server checks
#   npm run e2e -- --backend-only    # no face/kiosk code: a curl "kiosk" posts the punch instead
#   npm run e2e -- --keep            # leave the local backend running for step 6 (manual dashboard check)
#
# Full mode needs E2E_ENROLL_IMAGES (three images of one public-domain face, space separated) and
# E2E_PROBE_IMAGE (another image of the same face); without them the script falls back to backend-only.
# Ports default to the contract's 3210/3211; override with E2E_CLOUD_PORT / E2E_SITE_PORT when another
# backend is using them. Only the local anonymous backend is touched (state in v2/.convex/).
set -euo pipefail
cd "$(dirname "$0")/.."
V2="$PWD"

MODE=full
KEEP=0
for arg in "$@"; do
  case "$arg" in
    --backend-only) MODE=backend ;;
    --keep) KEEP=1 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done
if [[ "$MODE" == full && ( -z "${E2E_ENROLL_IMAGES:-}" || -z "${E2E_PROBE_IMAGE:-}" ) ]]; then
  echo "e2e: E2E_ENROLL_IMAGES / E2E_PROBE_IMAGE not set; running backend-only (steps 2 and 4 simulated)."
  MODE=backend
fi

CLOUD_PORT="${E2E_CLOUD_PORT:-3210}"
SITE_PORT="${E2E_SITE_PORT:-3211}"
SITE="http://127.0.0.1:${SITE_PORT}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/fwg-e2e.XXXXXX")"
PIDS=()
export CONVEX_AGENT_MODE=anonymous

kill_tree() { local p; for p in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$p"; done; kill "$1" 2>/dev/null || true; }
cleanup() {
  local status=$?
  if [[ "$KEEP" == 1 && $status == 0 ]]; then
    echo "e2e: backend left running (pid ${PIDS[0]:-?}); logs in $WORK"
    return
  fi
  for p in "${PIDS[@]}"; do kill_tree "$p"; done
  wait 2>/dev/null || true
  [[ $status == 0 ]] && rm -rf "$WORK" || echo "e2e: logs kept in $WORK"
}
trap cleanup EXIT

step() { printf '\n== %s\n' "$*"; }
json() { node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const v=JSON.parse(s);console.log(($1)(v))})"; }

# ---------------------------------------------------------------- 1. local backend + dev tools
step "1. local Convex backend on ports ${CLOUD_PORT}/${SITE_PORT}"
npm run --silent convex:local -- --local-cloud-port "$CLOUD_PORT" --local-site-port "$SITE_PORT" --tail-logs disable --typecheck disable \
  >"$WORK/convex.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 120); do
  grep -q "Convex functions ready" "$WORK/convex.log" && break
  if ! kill -0 "${PIDS[0]}" 2>/dev/null; then cat "$WORK/convex.log"; echo "e2e: backend exited" >&2; exit 1; fi
  sleep 1
done
grep -q "Convex functions ready" "$WORK/convex.log" || { cat "$WORK/convex.log"; echo "e2e: backend not ready after 120 s" >&2; exit 1; }
npx convex env set FWG_DEV_TOOLS 1 >/dev/null
if [[ -z "$(npx convex env get KIOSK_PIN_SEALING_KEY 2>/dev/null)" ]]; then
  # Private key for manual-punch PINs (docs/CUTOVER.md "PIN sealing key"); kiosks get the public half.
  echo "creating the manual-punch PIN sealing key for this local backend"
  npx convex env set KIOSK_PIN_SEALING_KEY -- "$(npm run --silent pin-sealing-key)" >/dev/null
fi
if [[ -z "$(npx convex env get JWKS 2>/dev/null)" ]]; then
  echo "creating Convex Auth signing keys for this local backend"
  # Convex Auth signing keys for password sign-in on this local backend (what `npx @convex-dev/auth` sets up).
  KEYS="$(node --input-type=module -e '
    const { generateKeyPair, exportPKCS8, exportJWK } = await import("jose");
    const k = await generateKeyPair("RS256", { extractable: true });
    const jwk = await exportJWK(k.publicKey);
    console.log(JSON.stringify({ priv: (await exportPKCS8(k.privateKey)).trimEnd().replace(/\n/g, " "), jwks: JSON.stringify({ keys: [{ use: "sig", ...jwk }] }) }));')"
  npx convex env set JWT_PRIVATE_KEY -- "$(json 'r=>r.priv' <<<"$KEYS")" >/dev/null
  npx convex env set JWKS -- "$(json 'r=>r.jwks' <<<"$KEYS")" >/dev/null
  npx convex env set SITE_URL "${E2E_DASHBOARD_URL:-http://localhost:5173}" >/dev/null
fi
npx convex run devtools:bootstrapAdmin '{"email":"admin@example.com","password":"Change-me-1","name":"Admin"}' >/dev/null 2>&1 || true
TODAY="$(node -e "console.log(new Intl.DateTimeFormat('en-CA',{timeZone:process.argv[1]}).format(new Date()))" "${E2E_TIMEZONE:-America/Chicago}")"
echo "factory date: $TODAY"

# ---------------------------------------------------------------- 2. template
step "2. enrollment template"
if [[ "$MODE" == full ]]; then
  export FWG_MODEL_DIR="${E2E_MODEL_DIR:-$V2/web/public/models}"
  # shellcheck disable=SC2086
  (cd face/python && uv run --frozen fwg-face enroll $E2E_ENROLL_IMAGES --json) >"$WORK/enroll.json"
  node -e "const r=require(process.argv[1]); if(!r.ok) {console.error('enrollment rejected', r); process.exit(1)}" "$WORK/enroll.json"
  TEMPLATE="$(json 'r=>JSON.stringify(r.template)' <"$WORK/enroll.json")"
else
  TEMPLATE="$(node -e "const v=Array.from({length:512},(_,i)=>Math.sin(i+1));const n=Math.hypot(...v);console.log(JSON.stringify(v.map(x=>x/n)))")"
  echo "synthetic 512-d template (no face pipeline in backend-only mode)"
fi

# ---------------------------------------------------------------- 3. seed
step "3. seed worker, kiosk and credential"
npx convex run devtools:seedE2E "{\"workerName\":\"E2E Worker\",\"embedding\":$TEMPLATE}" >"$WORK/seed.json"
WORKER_ID="$(json 'r=>r.workerId' <"$WORK/seed.json")"
KIOSK_ID="$(json 'r=>r.kioskId' <"$WORK/seed.json")"
TOKEN="$(json 'r=>r.token' <"$WORK/seed.json")"
post() {
  curl -sS -X POST "$SITE/kiosk/v1/$1" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -H "X-Kiosk-Clock-Ms: $(node -e 'console.log(Date.now())')" --data-binary "$2"
}
echo "worker $WORKER_ID"

# live subscription started before the kiosk runs (step 5 checks it printed the update)
npx convex run --watch devtools:todaySnapshot "{\"date\":\"$TODAY\"}" >"$WORK/watch.log" 2>&1 &
PIDS+=($!)
sleep 3

# ---------------------------------------------------------------- 4. kiosk
step "4. kiosk ($MODE)"
if [[ "$MODE" == full ]]; then
  mkdir -p "$WORK/kiosk-data"
  printf '%s' "$TOKEN" >"$WORK/credential"
  chmod 600 "$WORK/credential"
  cat >"$WORK/kiosk.toml" <<EOF
server_url = "$SITE"
credential_file = "$WORK/credential"
data_dir = "$WORK/kiosk-data"
model_dir = "$FWG_MODEL_DIR"
face_authorized = true
camera = "image:$E2E_PROBE_IMAGE"
camera_size = [640, 480]
ui_port = ${E2E_UI_PORT:-5555}
EOF
  (cd kiosk && exec uv run --frozen fwg-kiosk --config "$WORK/kiosk.toml") >"$WORK/kiosk.log" 2>&1 &
  PIDS+=($!)
else
  post heartbeat '{"ntpSynced":true,"health":{"cameraOk":true,"modelOk":true,"livenessAvailable":false,"rosterSize":1,"queuedPunches":0,"queuedAttempts":0,"quarantinedPunches":0,"lastScanAt":null,"degraded":[],"softwareVersion":"e2e","modelVersion":"e2e"}}' >/dev/null
  post roster '{"cursor":null}' | json 'r=>`roster: ${r.workers.length} worker(s), template ${r.workers[0].template ? "present" : "missing"}`'
  MODEL="$(node -e "console.log(require('./spec/constants.json').face.modelVersion)")"
  KEY="$(node -e 'console.log(crypto.randomUUID())')"
  PUNCH="{\"punches\":[{\"key\":\"$KEY\",\"workerId\":\"$WORKER_ID\",\"type\":\"in\",\"occurredAt\":$(node -e 'console.log(Date.now()-1000)'),\"source\":\"face\",\"score\":0.71,\"margin\":0.22,\"liveness\":\"not_checked\",\"clockSynced\":true,\"modelVersion\":\"$MODEL\",\"supervisorId\":null}]}"
  post punches "$PUNCH" | tee "$WORK/punch.json" | json 'r=>`punch: ${r.results[0].status}`'
  post punches "$PUNCH" | json 'r=>`resend: ${r.results[0].status}`'
fi

# ---------------------------------------------------------------- 5. checks
step "5. Today shows the worker in, within 30 s"
ok=0
for _ in $(seq 1 30); do
  if npx convex run devtools:todaySnapshot "{\"date\":\"$TODAY\"}" 2>/dev/null | tee "$WORK/today.json" \
    | json "r=>r.workers.some(w=>w.workerId==='$WORKER_ID'&&w.presence==='in')?'yes':'no'" | grep -q yes; then ok=1; break; fi
  sleep 1
done
[[ $ok == 1 ]] || { echo "e2e: worker not shown as in" >&2; cat "$WORK/today.json" >&2; [[ -f "$WORK/kiosk.log" ]] && tail -40 "$WORK/kiosk.log" >&2; exit 1; }
echo "today: worker is in"
FACE_PUNCHES="$(npx convex data punches --format jsonArray --limit 100 | json "r=>r.filter(p=>p.workerId==='$WORKER_ID'&&p.source==='face').length")"
[[ "$FACE_PUNCHES" == 1 ]] || { echo "e2e: expected exactly 1 face punch, found $FACE_PUNCHES" >&2; exit 1; }
echo "punches: exactly one face punch"
sleep 2
node -e "
const s=require('fs').readFileSync(process.argv[1],'utf8');
// The seeded worker has no schedule, so it only appears in Today once the kiosk punch lands.
// Keys print alphabetically, so \"presence\" can come before or after the worker id: look on both sides.
const hits=[...s.matchAll(new RegExp(process.argv[2],'g'))].map(m=>s.slice(Math.max(0,m.index-600),m.index+600));
if(!hits.some(w=>/\"presence\": \"in\"/.test(w))){console.error('watch did not print the update:\n'+s.slice(-2000));process.exit(1)}
console.log('watch: live subscription printed the update');" "$WORK/watch.log" "$WORKER_ID"

# ---------------------------------------------------------------- 6. manual punch (sealed PIN)
step "6. manual punch: the server opens the sealed supervisor PIN and checks it"
SUP_ID="$(npx convex run devtools:seedE2ESupervisor '{"pin":"482913"}' | json 'r=>r.memberId')"
SUPS="$(post supervisors '{}')"
json 'r=>r.sealingKey ? `sealing key ${r.sealingKey.keyId.slice(0,12)}…, ${r.supervisors.length} supervisor verifier(s), no hashes: ${!JSON.stringify(r).includes("hash")}` : "NO SEALING KEY"' <<<"$SUPS"
manual() { # TYPE PIN -> the row's status or rejection code
  local key at row seal
  key="$(node -e 'console.log(crypto.randomUUID())')"
  at="$(node -e 'console.log(Date.now()-1000)')"
  row="{\"kioskId\":\"$KIOSK_ID\",\"key\":\"$key\",\"workerId\":\"$WORKER_ID\",\"type\":\"$1\",\"occurredAt\":$at,\"supervisorId\":\"$SUP_ID\",\"clockSynced\":true}"
  seal="$(json 'r=>JSON.stringify(r.sealingKey)' <<<"$SUPS" | npm run --silent pin-sealing-key -- seal "$2" "$row")"
  post punches "{\"punches\":[{\"key\":\"$key\",\"workerId\":\"$WORKER_ID\",\"type\":\"$1\",\"occurredAt\":$at,\"source\":\"manual\",\"score\":null,\"margin\":null,\"liveness\":\"not_checked\",\"clockSynced\":true,\"modelVersion\":null,\"supervisorId\":\"$SUP_ID\",\"pinSeal\":$seal}]}" \
    | json 'r=>r.results ? (r.results[0].code ?? r.results[0].status) : JSON.stringify(r)'
}
WRONG="$(manual out 000000)"
RIGHT="$(manual out 482913)"
echo "wrong PIN: $WRONG; right PIN: $RIGHT"
[[ "$WRONG" == PIN_INVALID && "$RIGHT" == created ]] || { echo "e2e: manual punch PIN check failed" >&2; tail -40 "$WORK/convex.log" >&2; exit 1; }

step "7. manual: npm run dev, sign in as admin@example.com / Change-me-1; Today shows the worker (clocked out by the manual punch)."
echo "e2e: PASS ($MODE)"
