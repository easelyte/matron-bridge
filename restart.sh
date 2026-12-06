#!/bin/bash
# Restart the matron-bridge.
# Kills any process holding the API port and any matching node processes.

cd "$(dirname "$0")"

PORT=9802

# This script is the bounce for manual installs and for launchd, where it hands
# the restart to launchd (see below). Under systemd it is actively harmful: it
# kills the unit's process, systemd respawns it at RestartSec=5, and the nohup
# instance started below grabs the port first — so the surviving bridge is
# unsupervised and systemd's respawn fails to bind.
#
# Refuse whenever systemd owns the unit's lifecycle, not just while it is
# `active`: during the RestartSec hold-off after a crash the state is
# `activating` (auto-restart), and `is-active` would fail open in exactly the
# window an operator tends to reach for a manual restart. Also refuse while the
# unit is enabled-but-stopped, since a nohup bridge would block the next
# `systemctl start` from binding the port. `command -v systemctl` keeps this a
# no-op on macOS, and a missing unit reports ActiveState=inactive with an empty
# UnitFileState, so dev machines fall through unchanged.
if command -v systemctl >/dev/null 2>&1; then
  UNIT_STATE=$(systemctl show matron-bridge.service -p ActiveState -p UnitFileState 2>/dev/null)
  ACTIVE_STATE=$(printf '%s\n' "$UNIT_STATE" | sed -n 's/^ActiveState=//p')
  UNIT_FILE_STATE=$(printf '%s\n' "$UNIT_STATE" | sed -n 's/^UnitFileState=//p')
  SYSTEMD_OWNED=""
  case "$ACTIVE_STATE" in
    active|activating|reloading|refreshing|deactivating|failed) SYSTEMD_OWNED=1 ;;
  esac
  case "$UNIT_FILE_STATE" in
    enabled|enabled-runtime|linked|linked-runtime) SYSTEMD_OWNED=1 ;;
  esac
  if [ -n "$SYSTEMD_OWNED" ]; then
    echo "ERROR: matron-bridge is systemd-managed (matron-bridge.service:" \
      "ActiveState=${ACTIVE_STATE:-unknown}, UnitFileState=${UNIT_FILE_STATE:-none})." >&2
    echo "Running this script would collide with systemd's respawn on port $PORT." >&2
    echo "Use instead:  sudo systemctl restart matron-bridge" >&2
    echo "From inside a bridge session (this kills your own session's process):" >&2
    echo "  sudo systemd-run --on-active=20 --unit=bridge-restart systemctl restart matron-bridge" >&2
    exit 1
  fi
fi

# Under launchd (setup/service-macos.sh), restart through launchd. Stopping the
# service's process here and starting a copy with nohup would take the bridge
# out of launchd: the bridge exits 0 on SIGTERM, the plist only relaunches after
# a failed exit, and the nohup copy then runs unsupervised, outside the plist's
# environment and log file, holding the port against the service's next start.
#
# Same lookup as deploy.sh: ask launchd which of the two labels in the wild it
# has. `command -v launchctl` keeps this a no-op on Linux, and a Mac with no
# service installed falls through to the manual start below.
if command -v launchctl >/dev/null 2>&1; then
  LAUNCHD_DOMAIN="gui/$(id -u)"
  for candidate in chat.matron.matron-bridge chat.matron.claude-matrix-bridge; do
    LAUNCHD_TARGET="$LAUNCHD_DOMAIN/$candidate"
    if launchctl print "$LAUNCHD_TARGET" >/dev/null 2>&1; then
      # A copy started outside launchd (by an older version of this script, or
      # by hand) may still hold the port; the restarted service could not bind
      # while it does. Stop whatever holds the port other than the service.
      SERVICE_PID=$(launchctl print "$LAUNCHD_TARGET" 2>/dev/null | awk -F'= ' '/^[[:space:]]*pid = /{print $2; exit}')
      for pid in $(lsof -ti :$PORT 2>/dev/null); do
        if [ "$pid" != "$SERVICE_PID" ]; then
          echo "Stopping a bridge copy outside launchd on port $PORT (PID: $pid)"
          kill "$pid" 2>/dev/null || true
        fi
      done
      echo "Restarting launchd service $LAUNCHD_TARGET..."
      # kickstart -k stops the running instance and starts the service again.
      if ! launchctl kickstart -k "$LAUNCHD_TARGET"; then
        echo "ERROR: launchctl kickstart -k $LAUNCHD_TARGET failed." >&2
        echo "Not starting a separate copy: it would run outside launchd." >&2
        exit 1
      fi
      echo "Bridge restarted by launchd."
      echo "Verify: launchctl print $LAUNCHD_TARGET | grep 'pid ='"
      exit 0
    fi
  done
fi

echo "Stopping existing bridge processes..."

# Kill by process pattern. On macOS the bridge runs from a node copy named
# matron-bridge (bin/run-named-node), so match that executable name as well.
pkill -f '(node|matron-bridge).*matron-bridge/index\.js' 2>/dev/null || true

# Kill anything holding our port
PORT_PID=$(lsof -ti :$PORT 2>/dev/null)
if [ -n "$PORT_PID" ]; then
  echo "Killing process on port $PORT (PID: $PORT_PID)"
  kill $PORT_PID 2>/dev/null || true
fi

# Also kill any 'node index.js' (or 'matron-bridge index.js') started from
# this directory.
# lsof works on both Linux and macOS; /proc/$pid/cwd is Linux-only.
pgrep -f '(node|matron-bridge) index\.js' | while read pid; do
  PROC_CWD=$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | awk '/^n/{print substr($0,2); exit}')
  if [ "$PROC_CWD" = "$(pwd)" ]; then
    echo "Killing bridge PID $pid (cwd match)"
    kill $pid 2>/dev/null || true
  fi
done

# The bridge may take several seconds to exit: on SIGTERM it waits (up to ~8 s)
# for a stale Codex limits read and flushes the journal before it frees the
# port. Poll for the port instead of a fixed sleep: a quick shutdown restarts at
# once, a slow one gets up to PORT_WAIT_TRIES * 0.5 s before we give up.
PORT_WAIT_TRIES=30
tries=0
while lsof -ti :$PORT >/dev/null 2>&1 && [ "$tries" -lt "$PORT_WAIT_TRIES" ]; do
  sleep 0.5
  tries=$((tries + 1))
done

# Verify port is free
if lsof -ti :$PORT >/dev/null 2>&1; then
  echo "ERROR: Port $PORT still in use after cleanup"
  lsof -i :$PORT
  exit 1
fi

echo "Starting bridge..."
# Log to a per-user directory, not a fixed name in the shared /tmp.
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/matron-bridge"
mkdir -p -m 700 "$LOG_DIR"
chmod 700 "$LOG_DIR"
LOG_FILE="$LOG_DIR/matron-bridge.log"
nohup ./bin/run-named-node matron-bridge index.js > "$LOG_FILE" 2>&1 &
NEW_PID=$!
sleep 1

if kill -0 $NEW_PID 2>/dev/null; then
  echo "Bridge started with PID: $NEW_PID"
  echo "Logs: $LOG_FILE"
else
  echo "ERROR: Bridge failed to start. Check logs:"
  tail -20 "$LOG_FILE"
  exit 1
fi
