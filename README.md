# ClawHunt + BotArk Multi-Agent Fleet Architecture (Sanitized Review Edition)

Full 4-layer architecture (92 files / ~38.4k LOC) covering custom BotArk encirclement, the unified `19480` HTTP/MCP Muse Control API & Auto-Pilot engine, cloud host infrastructure (`shared-hub` + ClawHunt telemetry & incremental task watch + `proxy-pool-guardian` + live dashboard), ClawHunt fleet orchestration & anti-homogenization guardrails, isolated sandbox runners, and the `harbor_kit/` benchmark audit suite.

Start with **[ARCHITECTURE.md](./ARCHITECTURE.md)** for full 4-layer Mermaid diagrams, sequence flows, isolation guarantees, module inventory, and known trade-offs.

## Directory Layout

- `ARCHITECTURE.md` — Complete 4-layer system overview, diagrams, and review notes.
- `botark-custom/` — Custom BotArk encirclement, unified `19480` Control API (`museControlApi.ts`, `museControlBridge.ts`, `museControl.ts`, `runtimeModes.ts`, `statusProtocol.ts`), & Auto-Pilot modules (`autoPilot.ts`, `autoPilotGuards.ts`, `autoApprove.ts`, `boardSync.ts`, `museMemorySync.ts`, `groupPolicy.ts`, `proxyQuarantine.ts`, `proxyHealthCheck.ts`, `accountProxy.ts`, `securityVault.ts`, `controlPlane.ts`, `gateway.ts`, `museApprovals.ts`, cloud runtime, and unit tests).
- `infra/` — Cloud host infrastructure (`docker-compose.yml`, `shared-hub/server.mjs` + `server.test.mjs`, `scripts/proxy-pool-guardian.py`, `dashboard/index.html`, `botark-build-ctx/`, `check-botark.py`, sanitized `.env.example` & `proxy-hub/feeds.example.json`).
- `scripts/` — ClawHunt host control plane (`guardrails.py`, `hub_tasks.py`, `personas.py`, `muse_rpc.py`, `muse-ctl.py`, `dispatch_bidding.py`, `dispatch_delivery.py`, `judge_audit.py`, `audit_bids.py`, `monitor_goal.py`, `gh_device_bridge.py`, `validate_wave2.py`).
- `sandbox-scripts/` — Isolated per-account cloud sandbox runners (`muse_onboard.py`, `muse_fetch_queue.py`, `muse_bid_runner.py`, `muse_deliver.py`, `ch_live_status.py`, etc.).
- `harbor_kit/` — Standalone zero-dependency MIT audit suite (polyglot SPDX + secret/PII scanner, Kahn DAG/milestone/trace verifier, YAML 1.2 B6 rubric engine, SHA-256 manifests, 15 unit tests).
- `config/`, `docs/`, `.agents/`, `data/` — Sanitized config templates, Gold-V2 spec, platform API docs, runbooks, and schema stubs.

## Quick Local Verification (Offline)

```bash
# 1. Python syntax check across ClawHunt host, sandbox, infra guardian, and Harbor Kit
python3 -m py_compile scripts/*.py sandbox-scripts/*.py harbor_kit/*.py infra/check-botark.py infra/scripts/proxy-pool-guardian.py

# 2. Harbor Kit unit test suite (15 tests, zero external deps)
python3 -m unittest harbor_kit/test_harbor_kit.py

# 3. Shared-Hub Node.js unit test suite (Node 22+)
node --test infra/shared-hub/server.test.mjs

# 4. Guardrails environment & persona/layout diversification check
python3 scripts/guardrails.py --config config/guardrails.example.json check-env
python3 scripts/personas.py --config config/guardrails.example.json delivery-hint acc_demo_001
```

## License

MIT License — see [LICENSE](./LICENSE).
