# BotArk Custom Encirclement, Unified `19480` Control API & Auto-Pilot Modules (`botark-custom/`)

Curated extraction of the custom architectural modules authored on top of upstream BotArk (`v0.16–v0.29-muse-only`) to turn a desktop multi-bot client into a 24/7 autonomous multi-agent fleet engine. Upstream boilerplate UI/mobile apps are omitted so reviewers can focus directly on the custom control, isolation, and safety architecture.

## Included Custom Modules

### 1. Unified Authenticated `19480` HTTP/MCP Control API & Renderer Bridge
- `src/main/muse/museControlApi.ts` (+ `museControlApi.test.ts`) — Loopback Bearer-authenticated REST + MCP JSON-RPC 2.0 server (`19480`) exposing Muse lifecycle, group summaries (`/v1/groups`), sandbox filesystem & RPC (`/v1/muses/:target/fs/{list,read,write}`, `/rpc`), non-waking quota & liveness probes (`/refresh-quota`), and proxy pool orchestration (`/v1/proxy-pool`, `/proxy`).
- `src/renderer/src/services/museControlBridge.ts` (+ `museControlBridge.test.ts`) — Renderer bridge with relative sandbox path traversal protection, chunked base64 file reads, dormant-safe wake/sleep gating, and structured status tags.
- `src/shared/museControl.ts`, `src/shared/runtimeModes.ts`, `src/shared/statusProtocol.ts` — Shared Control API request/response contracts, runtime mode flags, and `[STATUS:*]` protocol parser.

### 2. 5-Layer Auto-Pilot, Safety Guards & Coordination (`src/renderer/src/services/`)
- `autoPilot.ts` (+ `autoPilot.test.ts`) — 5-layer autonomous supervisor + Bold LLM Tactical Commander with `[STATUS:*]` protocol parsing, stale-message immunity, and circuit breaker.
- `autoPilotGuards.ts` (+ `autoPilotGuards.test.ts`) — Loop detection, token/turn budget caps, and Shared-Hub target matching guards.
- `autoApprove.ts` (+ `autoApprove.test.ts`) — Deterministic Sentinel auto-approval filter preserving hard redlines (CAPTCHA, SMS, payment/card binding, plaintext password leaks).
- `boardSync.ts` (+ `boardSync.test.ts`) — `boardCursor` incremental `BOARD.md` tail-read and push synchronization.
- `museMemorySync.ts` (+ `museMemorySync.test.ts`) — Anchor-merge `SOUL.md` / `MEMORY.md` synchronization with anti-wipe protection.
- `groupPolicy.ts` (+ `groupPolicy.test.ts`) — Group isolation policies separating Code / Media / Fleet worker pools.

### 3. Proxy Quarantine, Account Isolation & Native Control Plane (`src/main/` & `src/shared/`)
- `src/main/proxyQuarantine.ts` (+ `proxyQuarantine.test.ts`) — Dirty-IP quarantine, IPv4/IPv6 exit-IP canonicalization, and duplicate exit-IP detection across slots.
- `src/main/proxyHealthCheck.ts` (+ `proxyHealthCheck.test.ts`) — Live proxy latency, transport, and exit-IP verification.
- `src/main/muse/accountProxy.ts` (+ `accountProxy.test.ts`) — Per-account proxy binding, lease isolation, and backoff.
- `src/main/muse/museMultiAccountIsolation.test.ts` — Multi-account session, partition, and proxy isolation test suite.
- `src/main/securityVault.ts` (+ `securityVault.test.ts`) — Encrypted local vault, Shared-Hub SSE push bridge, and LLM supervisor relay.
- `src/main/muse-native/controlPlane.ts` & `gateway.ts` (+ `gatewayHandshake.test.ts`) — Native Muse Noise gateway handshake and upstream `muse.ai` wake/lease/token control plane.
- `src/shared/museApprovals.ts` (+ `museApprovals.test.ts`) — Structured Sentinel approval risk classifier.

### 4. Cloud Headless Runtime & Ops Notes
- `AUTOPILOT-OPS.md`, `Dockerfile`, `entrypoint.sh` (with `BOTARK_ENABLE_CDP` gating), `opencode-go-relay.mjs`.
