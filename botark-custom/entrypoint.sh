#!/usr/bin/env bash
set -euo pipefail

export HOME=/home/botark
export DISPLAY=:1
export XDG_RUNTIME_DIR=/tmp/runtime-botark
mkdir -p "$XDG_RUNTIME_DIR" "$HOME/.vnc" "$HOME/.config/botark" "$HOME/.local/share/keyrings" "$HOME/.local/share/pki/nssdb" "$HOME/shared"
chmod 700 "$XDG_RUNTIME_DIR" "$HOME/.vnc" "$HOME/.local/share/keyrings"

# Start session D-Bus
DBUS_ADDR="unix:path=$XDG_RUNTIME_DIR/bus"
dbus-daemon --session --address="$DBUS_ADDR" --nofork --nopidfile --syslog-only &
export DBUS_SESSION_BUS_ADDRESS="$DBUS_ADDR"
sleep 0.5

# Persist a per-host master unlock password for gnome-keyring so safeStorage
# survives container restarts/rebuilds without losing encrypted proxy credentials.
MASTER_FILE="$HOME/.local/share/keyrings/.keyring_master"
if [ ! -s "$MASTER_FILE" ]; then
  umask 077
  head -c 32 /dev/urandom | base64 | tr -d '\n' > "$MASTER_FILE"
fi
chmod 600 "$MASTER_FILE"
MASTER_PASS="$(cat "$MASTER_FILE")"

# Start & unlock gnome-keyring-daemon (Secret Service backend for Electron safeStorage)
eval "$(printf '%s\n' "$MASTER_PASS" | gnome-keyring-daemon --unlock --replace --components=secrets 2>/dev/null || true)"
export GNOME_KEYRING_CONTROL="${GNOME_KEYRING_CONTROL:-}"

# Set VNC password from env
VNC_PASS="${VNC_PASSWORD:-}"
if [ -z "$VNC_PASS" ]; then
  echo "[botark-hub] ERROR: VNC_PASSWORD must be set" >&2
  exit 1
fi
VNCPASSWD="$(command -v vncpasswd || command -v tigervncpasswd || true)"
if [ -z "$VNCPASSWD" ]; then
  echo "[botark-hub] ERROR: vncpasswd/tigervncpasswd not found" >&2
  exit 1
fi
printf '%s\n' "$VNC_PASS" | "$VNCPASSWD" -f > "$HOME/.vnc/passwd"
chmod 600 "$HOME/.vnc/passwd"

# Clean stale X locks
rm -f /tmp/.X1-lock /tmp/.X11-unix/X1

# Start TigerVNC (localhost only, exposed via websockify/noVNC)
Xtigervnc :1 \
  -geometry "${VNC_GEOMETRY:-1440x900}" \
  -depth 24 \
  -rfbport 5901 \
  -localhost yes \
  -SecurityTypes VncAuth \
  -PasswordFile "$HOME/.vnc/passwd" \
  -AcceptSetDesktopSize=1 &
sleep 1

# Lightweight window manager so BotArk fills the viewport cleanly
openbox-session &
sleep 0.5

# Start optional loopback relay only when explicitly enabled via BOTARK_ENABLE_RELAY=1
if [ "${BOTARK_ENABLE_RELAY:-0}" = "1" ]; then
  RELAY_SCRIPT="${BOTARK_RELAY_SCRIPT:-/usr/local/bin/opencode-go-relay.mjs}"
  if [ -f "$RELAY_SCRIPT" ]; then
    node "$RELAY_SCRIPT" >/tmp/botark-relay.log 2>&1 &
  fi
fi

# Start noVNC web gateway
websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5901 &

BOTARK_BIN="/opt/botark/botark"
[ -x "$BOTARK_BIN" ] || BOTARK_BIN="/opt/botark/BotArk"

export BOTARK_REDUCED_MOTION=1
CDP_ARGS=()
if [ "${BOTARK_ENABLE_CDP:-1}" = "1" ]; then
  CDP_ARGS=(--remote-debugging-address=127.0.0.1 --remote-debugging-port=9223)
fi
# Keep BotArk running continuously with auto-restart
while true; do
  echo "[botark-hub] launching $BOTARK_BIN (cdp=${BOTARK_ENABLE_CDP:-1})..."
  "$BOTARK_BIN" \
    --no-sandbox \
    --disable-gpu \
    --disable-dev-shm-usage \
    --force-prefers-reduced-motion \
    --password-store=gnome-libsecret \
    "${CDP_ARGS[@]}" \
    --start-maximized || true
  echo "[botark-hub] BotArk exited, restarting in 3s..."
  sleep 3
done
