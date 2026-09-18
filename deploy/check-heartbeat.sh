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

# Let systemd's scheduled automatic restart finish without racing it.
state=$(systemctl show "$UNIT" -p ActiveState --value)
if [[ "$state" == "activating" || "$state" == "deactivating" ]]; then
  exit 0
fi

# Not running at all (inactive/failed) -> bring it back.
if [[ "$state" != "active" ]]; then
  revive "$UNIT not active"
  exit 0
fi

# Give each new process time to connect, even when its previous heartbeat is stale/missing.
# Monotonic boot-relative timestamps avoid wall-clock adjustments affecting this grace period.
started_us=$(systemctl show "$UNIT" -p ActiveEnterTimestampMonotonic --value)
read -r uptime_secs _ < /proc/uptime
running_secs=$(( ${uptime_secs%%.*} - started_us / 1000000 ))
if (( running_secs <= THRESHOLD_SECS )); then
  exit 0
fi

# Running but heartbeat stale or absent -> WhatsApp is not healthy.
if [[ -f "$HB" ]]; then
  age=$(( $(date +%s) - $(stat -c %Y "$HB") ))
  if (( age > THRESHOLD_SECS )); then
    revive "heartbeat stale ${age}s > ${THRESHOLD_SECS}s"
  fi
else
  revive "heartbeat missing after ${running_secs}s"
fi
