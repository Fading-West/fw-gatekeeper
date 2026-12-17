#!/usr/bin/env bash
# Assemble only committed V2 sources. There is no live build, fetch, push or install mode.
set -euo pipefail
umask 077
out=$(realpath -m "${1:?Supply a new output directory outside the checkout}")
cd "$(dirname "$0")/.."
root=$(git rev-parse --show-toplevel)
rev=$(git rev-parse HEAD)
[[ "$out" != "$root" && "$out" != "$root/"* && ! -e "$out" ]] || { echo "Choose a new external output directory." >&2; exit 1; }
[[ -z $(git status --porcelain -- .) ]] || { echo "Commit the V2 inputs before packaging." >&2; exit 1; }
py=$(realpath -s "${KIOSK_DEV_PYTHON:?Set KIOSK_DEV_PYTHON to the existing kiosk development interpreter}")
[[ -x "$py" && -x node_modules/.bin/vite ]]
mkdir -p "$(dirname "$out")"
work=$(mktemp -d "$(dirname "$out")/.fwg-build.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir "$work"/{home,tmp,checkout,artifact,unpacked}
git -C "$root" archive "$rev" v2 | tar xf - -C "$work/checkout"
git -C "$root" archive --format=tar.gz --output="$work/artifact/source.tar.gz" "$rev" v2
ln -s "$PWD/node_modules" "$work/checkout/v2/node_modules"
printf '%s\n' "$rev" > "$work/artifact/REVISION"
env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" HOME="$work/home" TMPDIR="$work/tmp" \
  CI=1 TZ=UTC NO_COLOR=1 npm_config_offline=true OPENBLAS_NUM_THREADS=1 KIOSK_DEV_PYTHON="$py" \
  unshare --user --map-root-user --net -- bash -euo pipefail -s -- "$work" "${rev:0:12}" <<'INNER'
ip link set lo up
[[ -z $(ip route) ]]
cd "$1/checkout/v2"
out="$1/artifact"
version="2.0.0-local.$2"
[[ -z $(find . -name '.env*' -o -name '*.onnx' -o -name '*.sqlite' -o -name '*.pem') ]]
npm run typecheck
node scripts/build-backend.mjs "$out/backend"
# Include the production React code and enrollment loader. No hosted target or model files.
VITE_CONVEX_URL=https://synthetic.invalid FWG_ENABLE_FACE_MODELS=upstream npm run build
[[ ! -d dist/models && -z $(find dist -iname '*.onnx') ]]
grep -Fq 'https://synthetic.invalid' dist/assets/*.js
test -n "$(find dist/assets -name 'Enroll-*.js')"
test -n "$(find dist/assets -name 'ort-*.wasm')"
mv dist "$out/dashboard"
bash kiosk/deploy/build-release.sh "$version" "$out"
tar xzf "$out/fwg-kiosk-$version.tar.gz" -C "$1/unpacked"
release="$1/unpacked/fwg-kiosk-$version"
cmp spec/constants.json "$release/spec/constants.json"
[[ ! -e "$release/kiosk/src/fwg_kiosk/fake_face.py" ]]
export FWG_PRODUCT_TEST=isolated FWG_PRODUCT_RELEASE="$release" FWG_PRODUCT_BACKEND="$out/backend"
node_modules/.bin/vitest run --config scripts/product.vitest.ts
cp docs/PRODUCT.md "$out/README.md"
cd "$out"
find . -type f ! -name SHA256SUMS -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS
sha256sum -c --quiet SHA256SUMS
INNER
mv -T "$work/artifact" "$out"
echo "Local candidate $rev built and checked at $out"
