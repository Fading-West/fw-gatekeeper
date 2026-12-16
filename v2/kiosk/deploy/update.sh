#!/usr/bin/env bash
# update.sh TARBALL — install a kiosk release and switch to it, rolling back if /healthz fails.
# Layout: $FWG_ROOT/releases/<version>/ and the symlink $FWG_ROOT/current (CONTRACT 8).
# Env overrides (tests): FWG_ROOT SYSTEMCTL FWG_UV CURL HEALTH_URL HEALTH_TIMEOUT HEALTH_INTERVAL KEEP_RELEASES
set -euo pipefail

ROOT=${FWG_ROOT:-/opt/fwg-kiosk}
SYSTEMCTL=${SYSTEMCTL:-systemctl}
UV=${FWG_UV:-uv}  # not $UV: `uv run` exports UV=<its own path>
CURL=${CURL:-curl}
HEALTH_URL=${HEALTH_URL:-http://127.0.0.1:5555/healthz}
HEALTH_TIMEOUT=${HEALTH_TIMEOUT:-90}
HEALTH_INTERVAL=${HEALTH_INTERVAL:-2}
KEEP=${KEEP_RELEASES:-3}
SERVICE=fwg-kiosk

die() { echo "update: $*" >&2; exit 1; }

tarball=$(readlink -f "${1:?usage: update.sh fwg-kiosk-VERSION.tar.gz}")
name=$(basename "$tarball")
[[ $name =~ ^fwg-kiosk-([0-9A-Za-z][0-9A-Za-z._+-]*)\.tar\.gz$ ]] || die "unexpected file name $name"
version=${BASH_REMATCH[1]}
[ -f "$tarball.sha256" ] || die "missing $name.sha256"
(cd "$(dirname "$tarball")" && sha256sum -c --status "$name.sha256") || die "checksum mismatch for $name"

mkdir -p "$ROOT/releases"
exec 9>"$ROOT/.update.lock"
flock -n 9 || die "another update is running"

release="$ROOT/releases/$version"
previous=$(readlink "$ROOT/current" 2>/dev/null || true)
[ "$previous" != "$release" ] || die "$version is already the current release"

rm -rf "$release"
mkdir -p "$release"
tar -xzf "$tarball" -C "$release" --strip-components=1
# Any Python uv downloads lives under $ROOT so the service user can read it.
export UV_PYTHON_INSTALL_DIR=${UV_PYTHON_INSTALL_DIR:-$ROOT/python}
(cd "$release/kiosk" && "$UV" sync --frozen --no-dev) || { rm -rf "$release"; die "dependency install failed; nothing changed"; }

switch_to() {  # atomic: rename(2) of a fresh symlink over the old one
  ln -sfn "$1" "$ROOT/current.new"
  mv -T "$ROOT/current.new" "$ROOT/current"
}

healthy() {
  local deadline=$((SECONDS + HEALTH_TIMEOUT))
  while [ "$SECONDS" -lt "$deadline" ]; do
    if "$CURL" -fsS --max-time 3 "$HEALTH_URL" 2>/dev/null | grep -Eq '"ok": *true'; then
      return 0
    fi
    sleep "$HEALTH_INTERVAL"
  done
  return 1
}

switch_to "$release"
if "$SYSTEMCTL" restart "$SERVICE" && healthy; then  # a failed restart rolls back too (not set -e)
  echo "update: now running $version"
  ls -1dt "$ROOT"/releases/*/ | tail -n +$((KEEP + 1)) | while read -r old; do
    [ "${old%/}" = "$release" ] || [ "${old%/}" = "$previous" ] || rm -rf "$old"
  done
  exit 0
fi

if [ -n "$previous" ]; then
  echo "update: $version failed its health check; rolling back to $(basename "$previous")" >&2
  switch_to "$previous"
  "$SYSTEMCTL" restart "$SERVICE"
else
  "$SYSTEMCTL" stop "$SERVICE" || true
  rm -f "$ROOT/current"
  echo "update: $version failed its health check and there is no previous release" >&2
fi
exit 1
