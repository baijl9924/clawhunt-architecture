#!/usr/bin/env bash
set -euo pipefail
BACKUP_DIR="/opt/botark-cloud/backups"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
TS="$(date -u +%Y%m%d-%H%M%S)"
OUT="$BACKUP_DIR/botark-tx2-${TS}.tar.gz"
TMP="${OUT}.tmp"
tar -czf "$TMP" \
  --exclude="*/Cache/*" \
  --exclude="*/Code Cache/*" \
  --exclude="*/GPUCache/*" \
  --exclude="*/DawnGraphiteCache/*" \
  --exclude="*/DawnWebGPUCache/*" \
  --exclude="*/Service Worker/CacheStorage/*" \
  --exclude="*/node_modules/*" \
  --exclude="*/.venv/*" \
  --exclude="*/__pycache__/*" \
  --exclude="*/builds/*" \
  --exclude="*.tar.gz" \
  --exclude="*.zip" \
  /srv/botark-data \
  /srv/botark-keyring \
  /srv/muse-shared/.state \
  /srv/muse-shared/work/clawhunt-migrated \
  /opt/botark-cloud/.env \
  /opt/botark-cloud/docker-compose.yml \
  /opt/botark-cloud/guardrails.json \
  /opt/botark-cloud/rules \
  /opt/botark-cloud/clawhunt-guardrails \
  /home/clawhunt \
  /opt/botark-cloud/proxy-hub/config.yaml \
  2>/dev/null || true
chmod 600 "$TMP"
gzip -t "$TMP"
mv "$TMP" "$OUT"
# Keep 5 latest rolling snapshots (~1G total max)
ls -1t "$BACKUP_DIR"/botark-tx2-*.tar.gz | tail -n +6 | xargs -r rm -f
echo "[$(date -u +%FT%TZ)] backup OK: $OUT ($(du -h "$OUT" | cut -f1))" >> "$BACKUP_DIR/backup.log"
