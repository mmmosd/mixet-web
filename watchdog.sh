#!/bin/bash
# Restarts mixet when it stops answering. Run every minute by the audio-cloud-watchdog.timer user unit
# (see UPDATE-UBUNTU-USER.md). Three tries 10 seconds apart, so a normal restart is not mistaken for a hang.
set -u
DIR="$(cd "$(dirname "$0")" && pwd)"
HOST=$(grep -E '^HOST=' "$DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2-)
PORT=$(grep -E '^PORT=' "$DIR/.env" 2>/dev/null | tail -1 | cut -d= -f2-)
URL="http://${HOST:-127.0.0.1}:${PORT:-3000}/healthz"
for attempt in 1 2 3; do
  if curl -s -m 15 -o /dev/null -w '%{http_code}' "$URL" | grep -q '^200$'; then exit 0; fi
  sleep 10
done
echo "mixet did not answer at $URL: restarting"
systemctl --user restart audio-cloud
