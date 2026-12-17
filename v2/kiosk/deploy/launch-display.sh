#!/usr/bin/env bash
# Start inside the desktop session. Accept HTTP 503 so the kiosk can show a fault.
set -eu
until curl --silent --max-time 3 --output /dev/null http://127.0.0.1:5555/healthz; do
  sleep 2
done
exec chromium --password-store=basic --kiosk --incognito --no-first-run http://127.0.0.1:5555/
