#!/usr/bin/env bash
# Liveness watchdog for the WhatsApp bot. Run by whatsapp-bot-watchdog.timer (every ~2 min).
#
# Recovers two failure modes the systemd Restart= directive alone cannot:
#   1. Process alive but event loop frozen (OOM/swap thrash) — Restart= never fires because the
#      process doesn't exit. We detect it via a stale heartbeat file and force a restart.
#   2. Unit gave up after hitting StartLimitBurst — we reset-failed + restart so back-off can't
#      permanently kill the bot.
set -euo pipefail

UNIT="whatsapp-bot"
HB="${HEARTBEAT_PATH:-/opt/whatsapp-bot/.heartbeat}"
THRESHOLD_SECS=300   # restart if the heartbeat is older than 5 min (bot writes it every 60s)

revive() {
  logger -t wa-watchdog "$1; restarting $UNIT"
  systemctl reset-failed "$UNIT" 2>/dev/null || true
  systemctl restart "$UNIT"
}

# Not running at all (inactive/failed) -> bring it back.
if ! systemctl is-active --quiet "$UNIT"; then
  revive "$UNIT not active"
  exit 0
fi

# Running but heartbeat stale -> event loop is wedged.
if [[ -f "$HB" ]]; then
  age=$(( $(date +%s) - $(stat -c %Y "$HB") ))
  if (( age > THRESHOLD_SECS )); then
    revive "heartbeat stale ${age}s > ${THRESHOLD_SECS}s"
  fi
fi
