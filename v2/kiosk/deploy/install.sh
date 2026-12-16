#!/usr/bin/env bash
# install.sh TARBALL [--prepare-only] — first-time setup on the Pi (run as root): user, dirs, systemd units, first release.
# Later updates: sudo fwg-kiosk-update fwg-kiosk-VERSION.tar.gz
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
archive=$(readlink -f "${1:?usage: install.sh fwg-kiosk-VERSION.tar.gz}")
command -v uv >/dev/null || { echo "Install uv on the root PATH first" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
id fwg-kiosk >/dev/null 2>&1 || useradd --system --create-home --home-dir /var/lib/fwg-kiosk \
  --groups video --shell /usr/sbin/nologin fwg-kiosk
install -d -o root -g root -m 0755 /opt/fwg-kiosk /opt/fwg-kiosk/releases  # code is not writable by the service
install -d -o fwg-kiosk -g fwg-kiosk -m 0700 /var/lib/fwg-kiosk /var/lib/fwg-kiosk/models
install -d -o root -g fwg-kiosk -m 0750 /etc/fwg-kiosk
[ -f /etc/fwg-kiosk/config.toml ] || install -o root -g fwg-kiosk -m 0640 "$here/config.example.toml" /etc/fwg-kiosk/config.toml
[ -f /etc/fwg-kiosk/credential ] || install -o fwg-kiosk -g fwg-kiosk -m 0600 /dev/null /etc/fwg-kiosk/credential
if [[ ${2:-} == --prepare-only ]]; then echo "Directories and configuration prepared. No service started."; exit 0; fi
# No service enablement or model downloads during incomplete first-time setup.
python3 -I "$here/preflight.py" /etc/fwg-kiosk/config.toml
install -m 0644 "$here/fwg-kiosk.service" "$here/fwg-kiosk-display.service" /etc/systemd/system/
install -m 0755 "$here/update.sh" /usr/local/sbin/fwg-kiosk-update
systemctl daemon-reload
FWG_ROOT=/opt/fwg-kiosk /usr/local/sbin/fwg-kiosk-update "$archive"
systemctl enable fwg-kiosk.service
echo "Service installed. Start the display in the desktop session and verify the dashboard heartbeat and roster."
