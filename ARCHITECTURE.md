# ClawHunt + BotArk Multi-Agent Fleet Architecture

> **Full 4-Layer Architecture Review Edition (Sanitized, ~32.7k LOC)**: Combines the custom BotArk encirclement & Auto-Pilot engine (`botark-custom/`), the 24/7 cloud host infrastructure (`infra/`), the ClawHunt fleet orchestration & anti-homogenization guardrails (`scripts/` + `sandbox-scripts/`), and the standalone Harbor benchmark audit suite (`harbor_kit/`). All live operational rosters, proxy subscription feeds, server IPs, API keys, and financial ledgers have been stripped or replaced with RFC-5737 / demo placeholders.

## 1. End-to-End 4-Layer System Architecture

The production stack is organized into **4 decoupled layers** spanning ~84 files (~32,700 lines of core logic and unit tests):

1. **Layer 1 — BotArk Custom Encirclement & Auto-Pilot Engine (`botark-custom/`, ~14.6k LOC)**: Custom extensions authored on top of upstream BotArk (`v0.16–v0.22`) providing the 5-Layer Auto-Pilot + Bold LLM Tactical Commander, loop/budget guards, circuit breaker, `boardCursor` incremental `BOARD.md` push sync, Anti-Wipe `SOUL.md`/`MEMORY.md` anchor-merge sync, Sentinel Auto-Approve risk filter, Proxy Quarantine + duplicate exit-IP detection, account proxy lease backoff, group isolation, Shared-Hub SSE bridge, and headless Linux x64 cloud runtime.
2. **Layer 2 — Cloud Host Infrastructure & Proxy/Coordination Hub (`infra/`, ~8.6k LOC)**: 3-container Docker Compose topology (`proxy-hub` Mihomo gateway + `shared-hub` Node.js atomic collaboration & MCP server + `botark-hub` headless runtime), live operations dashboard (`dashboard/index.html`), and the automated Meta-Muse dual-tier proxy pool guardian (`proxy-pool-guardian.py`).
3. **Layer 3 — ClawHunt Fleet Orchestration & Guardrails (`scripts/` + `sandbox-scripts/`, ~5.3k LOC)**: Host control plane and isolated sandbox execution scripts enforcing zero host-to-ClawHunt API calls, single-account operator-assisted Device OAuth, symmetric bottom-600 MinHash cross-account similarity (`<= 0.35`, bucketed per `kind`), owner-aware sibling identity leak scans, and 12×6 orthogonal persona & delivery engineering fingerprint diversification.
4. **Layer 4 — Verification & Host Judge Gate (`harbor_kit/` + `scripts/judge_audit.py`, ~4.5k LOC)**: Independent two-stage delivery approval gate (`precheck` -> Host Judge `judge_approval_{pid}.json` locked to `commit_sha` -> `submit`) powered by polyglot SPDX/secret/PII compliance scanning, Kahn DAG/milestone/trace validation, zero-dependency YAML 1.2 rubric grading, SHA-256 manifests, and mandatory cold Docker builds (`docker compose build --no-cache`).

```mermaid
flowchart TD
    subgraph L1["Layer 1: BotArk Custom Engine (botark-custom/)"]
        AP["5-Layer Auto-Pilot & LLM Commander (autoPilot.ts / autoPilotGuards.ts)"]
        AA["Sentinel Auto-Approve & Risk Classifier (autoApprove.ts / museApprovals.ts)"]
        SYNC["boardCursor Sync & Anti-Wipe Anchor-Merge (boardSync.ts / museMemorySync.ts)"]
        PQ["Proxy Quarantine, Dup-IP & Lease Backoff (proxyQuarantine.ts / accountProxy.ts)"]
        CP["Native Muse Noise Gateway & Control Plane (controlPlane.ts / gateway.ts)"]
        VAULT["Security Vault & Shared-Hub SSE Bridge (securityVault.ts)"]
    end

    subgraph L2["Layer 2: Cloud Host Infrastructure (infra/)"]
        SH["shared-hub/server.mjs (Claims, Reservations, BOARD.md, SSE, MCP)"]
        PG["scripts/proxy-pool-guardian.py (Dual-Tier Mihomo Probe & Auto-Rotate)"]
        PH["proxy-hub (Mihomo Gateway Ports)"]
        DASH["dashboard/index.html (Live Fleet Monitor)"]
        RELAY["opencode-go-relay.mjs (LLM Commander Relay)"]
    end

    subgraph L3["Layer 3: ClawHunt Orchestrator & Guardrails (scripts/)"]
        GUARD["guardrails.py (Locks, Pacing, Bottom-k MinHash, Owner-Aware Leak Scan)"]
        PERS["personas.py (12 Writing Styles x 6 Delivery Layouts)"]
        BID_D["dispatch_bidding.py (Offline Cache / Sandbox Spec Delegation)"]
        DEL_D["dispatch_delivery.py (Diversified Briefs & Stagger)"]
        MON["monitor_goal.py (Zero-Chat Native RPC Poll)"]
        RPC["muse_rpc.py & muse-ctl.py (Native fs.* RPC)"]
    end

    subgraph L4["Layer 4: Host Judge & Harbor Kit (judge_audit.py + harbor_kit/)"]
        JUDGE["scripts/judge_audit.py (8-pt Floor + Approval Lock)"]
        HK["harbor_kit/ (check_licenses, verify_milestones, rubric_engine, sha256_manifest)"]
        DK["Host Docker Engine (Cold Build + Auto Prune)"]
    end

    subgraph Sandbox["Isolated Per-Account Cloud Sandboxes (sandbox-scripts/)"]
        S_FETCH["muse_fetch_queue.py"]
        S_BID["muse_bid_runner.py"]
        S_DELIV["muse_deliver.py (Precheck -> Judge Lock -> Submit)"]
        S_STAT["ch_live_status.py"]
    end

    EXT_CH["ClawHunt API (clawhunt.store)"]
    EXT_GH["GitHub Deliverable Repos"]

    AP --> RELAY
    AP <--> SYNC
    VAULT <-->|"SSE Push & Tail-Read"| SH
    DASH <--> SH
    PG <-->|"Dual-Target Probe & Sync"| PH
    PG <-->|"Native IPC"| CP
    PQ --> CP

    BID_D --> RPC
    DEL_D --> RPC
    MON --> RPC
    JUDGE --> HK
    JUDGE --> GUARD
    JUDGE --> DK
    JUDGE --> RPC
    RPC <-->|"Native fs.list / fs.read / fs.write"| CP
    CP <-->|"Isolated Noise Tunnel"| Sandbox

    S_FETCH --> EXT_CH
    S_BID --> EXT_CH
    S_DELIV --> EXT_CH
    S_DELIV --> EXT_GH
    JUDGE -.->|"Public git clone"| EXT_GH
```

---

## 2. Core Workflows

### 2.1 BotArk Encirclement, Proxy Isolation & Shared-Hub Coordination
- **Dual-Tier Proxy Isolation (`infra/scripts/proxy-pool-guardian.py` + `botark-custom/src/main/proxyQuarantine.ts`)**:
  - Primary and backup proxy pools are live-probed inside ephemeral isolated Mihomo containers against BOTH `https://muse.ai/` and `wss://hatch.metaaivm.com/v1/noise`.
  - Exit IPs are canonicalized (`::ffff:x.x.x.x` -> IPv4) and checked for cross-slot duplicate exit IPs before binding to any account (`accountProxy.ts`), preventing silent provider failover collisions; unhealthy/rate-limited slots enter cooldown/quarantine without thrashing busy sessions.
- **5-Layer Auto-Pilot & Safety Circuit Breakers (`botark-custom/src/renderer/src/services/autoPilot.ts` & `autoPilotGuards.ts`)**:
  - Deterministic rules handle routine `[STATUS:WORKING]` / `[STATUS:IDLE]` / `[STATUS:ESCALATE]` transitions and stale-message immunity before invoking the LLM Tactical Commander (`opencode-go-relay.mjs`), guarded by loop detectors, per-session budget caps, and hard redlines (CAPTCHA, SMS, payments, plaintext password leaks never auto-approved).
- **Atomic Shared-Hub Coordination (`infra/shared-hub/server.mjs` + `boardSync.ts` + `museMemorySync.ts`)**:
  - Single-writer HTTP + SSE + MCP server managing atomic task claims, file reservations, group-isolated collaboration boards (`BOARD-code.md`, `BOARD-video.md`, `BOARD-fleet.md`), internal DM/broadcast mail with strict ACLs, and `boardCursor` incremental tail pushes.
  - Worker `SOUL.md` / `MEMORY.md` rules are synced via anchor-merge with an anti-wipe guard so host updates never erase agent-local memory.

### 2.2 Two-Stage Judge-Gated ClawHunt Delivery Pipeline

```mermaid
sequenceDiagram
    participant Host as Host Orchestrator (dispatch_delivery.py)
    participant Worker as Isolated Muse Sandbox (muse_deliver.py)
    participant GH as Worker's GitHub Repo
    participant CH as ClawHunt API
    participant Judge as Host Judge (judge_audit.py + harbor_kit)

    Host->>Worker: Claim lock + write diversified brief (layout, manifest path, commit cadence) via native RPC
    Worker->>Worker: Build original workspace, dual solutions, tests, 2-4 natural commits
    Worker->>GH: Push public repo (varied commit msg, custom manifest path)
    Worker->>CH: POST /solution/precheck (verifies escrow_status == funded first)
    CH-->>Worker: precheck_result (would_pass, critic.score >= 8, defects=[])
    Worker->>Worker: Save sanitized .secrets/precheck_{pid}.json & pause (submit blocked)

    Judge->>Worker: Pull precheck & payload via native RPC (zero chat tokens)
    Judge->>GH: git clone + checkout exact commit_sha
    Judge->>Judge: Run harbor_kit (sha256_manifest, check_licenses, verify_milestones, rubric_engine)
    Judge->>Judge: Run guardrails (scan --owner + bottom-k similarity <= 0.35 for report & code)
    Judge->>Judge: Run docker compose build --no-cache + verify script (auto prune in finally)
    Judge->>Worker: Write .secrets/judge_approval_{pid}.json locked to commit_sha

    Worker->>Worker: Verify judge_approval_{pid}.json matches HEAD SHA & critic_score >= 8
    Worker->>CH: POST /solution (formal delivery submission)
    CH-->>Worker: status=submitted -> write delivery_receipt_{pid}.json
```

---

## 3. Guardrails, Isolation & Anti-Homogenization Matrix

| Control Layer | Implementation | Key Mechanism |
| --- | --- | --- |
| **Proxy & Gateway Isolation** | `infra/scripts/proxy-pool-guardian.py`, `botark-custom/src/main/proxyQuarantine.ts`, `accountProxy.ts` | Dual-target Mihomo probing, IPv4/IPv6 exit-IP deduplication, dirty-IP quarantine, lease isolation backoff, and forbidden host/proxy env checks (`guardrails.py check-env`). |
| **Zero Host Platform Leakage** | `scripts/dispatch_bidding.py`, `scripts/gh_device_bridge.py` | Zero host-to-ClawHunt API calls (uncached specs delegated via `muse_fetch_queue.py` inside each worker sandbox); zero same-IP batch GitHub logins (single-account operator-assisted Device OAuth only). |
| **Identity & Secret Hygiene** | `config/guardrails.example.json`, `guardrails.py scan --owner`, `sandbox-scripts/muse_deliver.py`, `infra/shared-hub/server.mjs` | Blocks secrets (`cph_*`, `ghp_*`, `github_pat_*`, private keys, `adoption_url`), sensitive file paths, internal worker slugs/IDs, plus dynamic owner-aware sibling agent/GitHub leak detection. |
| **Symmetric Bottom-k Similarity Gate** | `scripts/guardrails.py check-similarity` | Word 4-gram + char 6-gram SHA-1 hashes truncated to bottom-600 MinHash sketches before symmetric common-horizon Jaccard comparison (`<= 0.35`); 400-record rolling history bucketed independently per `kind` (`bid`, `report`, `code`). |
| **Delivery Fingerprint Diversification** | `scripts/personas.py`, `scripts/dispatch_delivery.py`, `sandbox-scripts/muse_deliver.py` | 12 writing personas × 6 orthogonal engineering layouts (`audit/`, `verification/`, `checks/`, `reports/`, `eval_logs/`, `qa_artifacts/`; varied provenance docs, manifests, logs, commit styles/cadence); rejects boilerplate commit messages and robotic repo names. |
| **Containerized & Compliance Audit** | `scripts/judge_audit.py` + `harbor_kit/` | Polyglot SPDX scanner (Python/Node/Go/Rust + weak/strong copyleft + secret/CN PII), Kahn DAG/trace validator, zero-dep YAML 1.2 rubric engine, and mandatory cold Docker build (`--docker-policy always|sample|skip`). |

---

## 4. Complete Module Inventory (~84 Files / ~32.7k LOC)

| Directory | Scope & Highlights |
| --- | --- |
| `botark-custom/` | **31 files (~14.6k LOC)**: 5-Layer Auto-Pilot (`autoPilot.ts`, `autoPilotGuards.ts`), Sentinel Auto-Approve (`autoApprove.ts`, `museApprovals.ts`), `boardCursor` (`boardSync.ts`), Anti-Wipe Anchor-Merge (`museMemorySync.ts`), Group Policy (`groupPolicy.ts`), Proxy Quarantine & Health (`proxyQuarantine.ts`, `proxyHealthCheck.ts`, `accountProxy.ts`), Security Vault & SSE Bridge (`securityVault.ts`), Native Noise Gateway & Control Plane (`controlPlane.ts`, `gateway.ts`), Cloud Runtime (`Dockerfile`, `entrypoint.sh`, `opencode-go-relay.mjs`, `AUTOPILOT-OPS.md`), plus full unit test suites. |
| `infra/` | **13 files (~8.6k LOC)**: `docker-compose.yml`, `shared-hub/server.mjs` + `server.test.mjs`, `scripts/proxy-pool-guardian.py`, `dashboard/index.html`, `botark-build-ctx/`, `check-botark.py`, `backup-botark.sh`, `disk-hygiene.sh`, `.env.example`, `proxy-hub/feeds.example.json`. |
| `scripts/` | **13 files (~3.3k LOC)**: `guardrails.py`, `personas.py`, `muse_rpc.py`, `muse-ctl.py`, `dispatch_bidding.py`, `dispatch_delivery.py`, `audit_bids.py`, `judge_audit.py`, `monitor_goal.py`, `gh_device_bridge.py`, `validate_wave2.py`, `ch_client.py`, `claw_patrol.py`. |
| `sandbox-scripts/` | **7 files (~1.7k LOC)**: Worker-side scripts executed strictly inside isolated cloud sandboxes (`muse_onboard.py`, `muse_fetch_queue.py`, `fetch_specs_batch.py`, `muse_bid_runner.py`, `muse_deliver.py`, `muse_status_check.py`, `ch_live_status.py`). |
| `harbor_kit/` | **8 files (~3.8k LOC)**: Standalone MIT audit suite (`check_licenses.py`, `verify_milestones.py`, `rubric_engine.py`, `sha256_manifest.py`, `run_audit.sh`, `test_harbor_kit.py` — 15 unit tests). |
| `config/`, `docs/`, `.agents/`, `data/` | Sanitized guardrails template, Gold-V2 bid spec, ClawHunt API spec, agent runbooks, and schema stubs. |

---

## 5. Known Architectural Trade-offs & Review Focus Areas

1. **Dual-Track Host-to-BotArk Transport (`19480` HTTP/MCP vs `9223` CDP)**: While lifecycle & chat ops (`muse-ctl.py`: `list`/`wake`/`sleep`/`send`/`messages`/`escalations`) use the authenticated `19480` REST/MCP Control API (shipped in runtime image `v0.29-muse-only`), filesystem RPCs (`scripts/muse_rpc.py`) and proxy health snapshots (`infra/scripts/proxy-pool-guardian.py`) still shell out via `docker exec` + raw WebSocket CDP (`9223`) into the Electron renderer store (`window.__botarkOps.useBotStore`). Promoting `fs.*`, `groups`, `refreshQuota`, and proxy rotation into the `19480` HTTP/MCP API would eliminate renderer coupling and per-call subprocess overhead (note: `botark-custom/src/main/muse-native/controlPlane.ts` is the upstream `muse.ai` wake/lease/token client, distinct from the local `19480` API server).
2. **State Storage Scaling & Control-Plane Split**: ClawHunt host scripts write `fcntl.flock`-protected local JSON files (`task-claims.json`, `bid-fingerprints.json`, `goal_mission_board.json`) independently from `infra/shared-hub/server.mjs` (`18790` HTTP/SSE/MCP). Consolidating mission state behind `shared-hub` (or SQLite WAL) would unify dashboard visibility and replace serial polling with SSE event delivery.
3. **Cross-Model Bid Critique Automation**: Automating multi-model blind review + targeted single-round PATCH against `instant_review.weakest` inside the fleet bidding loop would raise fleet first-pass `PASSED` rates toward single-account benchmarks.
4. **Settlement & Working-Capital Gating**: Given platform payout holds (96h inspection) and monthly manual settlement cycles, fleet expansion should be gated automatically on settled-cash and rework-rate telemetry rather than bid throughput alone.
