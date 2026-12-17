#!/usr/bin/env bash
# Run after npm ci --include=dev. Build only, never deploy or access the backend.
set -euo pipefail
cd "$(dirname "$0")/.."

# These public client URLs are intentionally separate. Never infer the target from a local .env file.
case "${1:-}" in
  staging) expected=https://deafening-marlin-724.convex.cloud; title="STAGING · FW Gatekeeper" ;;
  production) expected=https://formal-goldfinch-568.convex.cloud; title="FW Gatekeeper V2" ;;
  *) echo "Usage: bash scripts/build-hosted-dashboard.sh staging|production" >&2; exit 2 ;;
esac
if [[ ${VITE_CONVEX_URL:-} != "$expected" ]]; then
  echo "VITE_CONVEX_URL must match the approved $1 deployment." >&2
  exit 1
fi

# Hosted enrollment must never publish the private model cache.
FWG_ENABLE_FACE_MODELS=upstream npm run build
if [[ -e dist/models || -n $(find dist -iname '*.onnx' -print -quit) ]]; then
  echo "Refusing to publish local model files." >&2
  exit 1
fi
grep -Fq "$expected" dist/assets/*.js
test -n "$(find dist/assets -name 'Enroll-*.js' -print -quit)"
test -n "$(find dist/assets -name 'ort-*.wasm' -print -quit)"

# Render serves extensionless paths, with an additional /people/* rewrite for worker details.
grep -Fq '<title>FW Gatekeeper</title>' dist/index.html
sed -i "s|<title>FW Gatekeeper</title>|<meta name=\"robots\" content=\"noindex,nofollow\"><title>$title</title>|" dist/index.html
for route in login review people kiosks records settings 404; do
  cp dist/index.html "dist/$route.html"
done
