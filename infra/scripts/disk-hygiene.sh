#!/usr/bin/env bash
set -euo pipefail
MODE="${1:-weekly}"
LOG="/opt/botark-cloud/backups/disk-hygiene.log"
ALERT="/opt/botark-cloud/backups/disk-alert.log"
mkdir -p /opt/botark-cloud/backups

pct() { df --output=pcent / | tail -n1 | tr -dc "0-9"; }
BEFORE="$(pct)"

run_clean() {
  # 1) Prune stale Docker build cache (>72h, or all on emergency) and dangling images
  if [ "$MODE" = "--emergency" ]; then
    docker builder prune -af >/dev/null 2>&1 || true
  else
    docker builder prune -af --filter "until=72h" >/dev/null 2>&1 || true
  fi
  docker image prune -f >/dev/null 2>&1 || true

  # 2) Clean BotArk Chromium static caches ONLY (never touch Cookies, Local Storage, IndexedDB)
  if [ -d /srv/botark-data/Partitions ]; then
    for sub in "Cache" "Code Cache" "GPUCache" "DawnGraphiteCache" "DawnWebGPUCache" "Service Worker/CacheStorage"; do
      find /srv/botark-data/Partitions -maxdepth 3 -path "*/${sub}" -type d -exec sh -c "rm -rf \"\$1\"/*" _ {} \; 2>/dev/null || true
    done
  fi

  # 3) Clean aged Antigravity step logs (>14 days) if Antigravity runs on tx2
  if [ -d /root/.gemini/antigravity/brain ]; then
    find /root/.gemini/antigravity/brain -path "*/.system_generated/steps/*" -type f -mtime +14 -delete 2>/dev/null || true
  fi

  # 4) Clean stale /tmp build dirs (>3 days)
  find /tmp -maxdepth 1 \( -name "botark-*" -o -name "asar-patch-*" -o -name "electron-download-*" \) -mtime +3 -exec rm -rf {} + 2>/dev/null || true

  # 5) Vacuum journald
  journalctl --vacuum-size=100M >/dev/null 2>&1 || true
}

if [ "$MODE" = "--watch" ]; then
  if [ "$BEFORE" -ge 75 ]; then
    MODE="--emergency"
    run_clean
    AFTER="$(pct)"
    echo "[$(date -u +%FT%TZ)] watermark trigger: ${BEFORE}% -> ${AFTER}%" >> "$LOG"
    if [ "$AFTER" -ge 85 ]; then
      echo "[$(date -u +%FT%TZ)] ALERT: root disk at ${AFTER}% after emergency hygiene" >> "$ALERT"
    fi
  fi
  # Also log Antigravity conversations size warning if > 5 GiB
  if [ -d /root/.gemini/antigravity/conversations ]; then
    CONV_MB="$(du -sm /root/.gemini/antigravity/conversations 2>/dev/null | cut -f1 || echo 0)"
    if [ "$CONV_MB" -ge 5120 ]; then
      echo "[$(date -u +%FT%TZ)] WARN: antigravity conversations=${CONV_MB}MiB (>5GiB), consider compacting/archiving old conversations" >> "$ALERT"
    fi
  fi
else
  run_clean
  AFTER="$(pct)"
  echo "[$(date -u +%FT%TZ)] hygiene ($MODE): ${BEFORE}% -> ${AFTER}%" >> "$LOG"
fi
