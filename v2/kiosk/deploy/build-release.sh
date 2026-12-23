#!/usr/bin/env bash
# build-release.sh VERSION [OUT_DIR] — fwg-kiosk-VERSION.tar.gz (+ .sha256) with kiosk/, face/python/,
# spec/constants.json and the lock file. No git, tests, venvs or data on the device.
set -euo pipefail
version=${1:?usage: build-release.sh VERSION [OUT_DIR]}
[[ $version =~ ^[0-9A-Za-z][0-9A-Za-z._+-]*$ ]] || { echo "Invalid version" >&2; exit 1; }
out=$(readlink -f "${2:-.}")
v2=$(cd "$(dirname "$0")/../.." && pwd)
name="fwg-kiosk-$version"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/$name/spec" "$stage/$name/face"
copy() { tar -C "$v2" --exclude=.venv --exclude=__pycache__ --exclude=.pytest_cache --exclude=tests \
  --exclude=data --exclude=models -cf - "$1" | tar -C "$stage/$name" -xf -; }
copy kiosk
copy face/python
cp "$v2/spec/constants.json" "$stage/$name/spec/"
tar -C "$stage" --sort=name --owner=0 --group=0 --numeric-owner -czf "$out/$name.tar.gz" "$name"
(cd "$out" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
echo "$out/$name.tar.gz"
