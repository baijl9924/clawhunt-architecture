# BotArk Cloud Host Infrastructure (`infra/`)

Sanitized host-side orchestration and proxy/coordination stack from `/opt/botark-cloud/`.

## Components

- `docker-compose.yml` — 3-container host topology (`proxy-hub` Mihomo gateway + `shared-hub` Node.js coordination server + `botark-hub` headless Electron/Muse runtime).
- `shared-hub/server.mjs` (+ `server.test.mjs`) — Atomic task claims, file reservations, group-isolated `BOARD.md` collaboration boards, internal mail, KB, HMAC auth, SSE event streaming, and MCP endpoint (`/mcp`).
- `scripts/proxy-pool-guardian.py` — Automated Meta-Muse primary/backup proxy pool guardian: live dual-target Mihomo probing (`muse.ai` + Noise gateway), collision-free port rotation with cooldown/quarantine, and non-waking account liveness classification.
- `dashboard/index.html` — Live single-file operations dashboard consuming `shared-hub` HTTP/SSE APIs (static fallback roster anonymized).
- `botark-build-ctx/` — Headless Linux x64 cloud container `entrypoint.sh` and `opencode-go-relay.mjs` LLM commander relay.
- `check-botark.py`, `scripts/backup-botark.sh`, `scripts/disk-hygiene.sh` — CDP health check, backup, and disk hygiene helpers.
- `.env.example`, `proxy-hub/feeds.example.json` — Sanitized configuration templates (all live proxy configs, feeds, and secrets omitted).
