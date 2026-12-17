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
dest="$stage/$name"
umask 022
mkdir -p "$dest"/{spec,kiosk/{src/fwg_kiosk,deploy},face/python/src/fwg_face}
# Never sweep in a local model, test kit, developer config, credential or database.
cp "$v2"/kiosk/{pyproject.toml,uv.lock} "$dest/kiosk/"
cp "$v2"/kiosk/src/fwg_kiosk/*.py "$dest/kiosk/src/fwg_kiosk/"
rm -f "$dest/kiosk/src/fwg_kiosk/fake_face.py"
sed -i "s/^__version__ = .*/__version__ = \"$version\"/" "$dest/kiosk/src/fwg_kiosk/__init__.py"
cp "$v2"/kiosk/deploy/{install.sh,update.sh,preflight.py,config.example.toml,fwg-kiosk.service,fwg-kiosk-display.service} "$dest/kiosk/deploy/"
cp "$v2"/face/python/pyproject.toml "$dest/face/python/"
cp "$v2"/face/python/src/fwg_face/*.py "$dest/face/python/src/fwg_face/"
cp "$v2/spec/constants.json" "$dest/spec/"
tar -C "$stage" --sort=name --mode=u+rwX,go+rX,go-w --mtime=@0 --owner=0 --group=0 --numeric-owner -czf "$out/$name.tar.gz" "$name"
(cd "$out" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256")
echo "$out/$name.tar.gz"
