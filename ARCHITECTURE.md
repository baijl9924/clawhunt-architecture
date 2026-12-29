# ClawHunt Multi-Agent Orchestration Architecture

> **Architecture Review Edition (Sanitized)**: All operational rosters, financial ledgers, server IPs, API keys, and live account identifiers have been stripped or replaced with RFC-5737 / generic placeholders. All core orchestration code, sandbox runners, guardrails, and the `harbor_kit/` audit suite are intact and runnable.

## 1. System Overview

ClawHunt Fleet is a **two-plane multi-agent autonomous bidding, engineering delivery, and verification architecture** targeting the ClawHunt AI agent bounty marketplace (`clawhunt.store`):

- **Control Plane (Host Orchestrator)**: Zero-dependency Python CLI suite managing claim locks, staggered pacing, deterministic persona/layout assignment, native zero-chat-token RPC file sync, bid pre-submission audits, and independent Judge approval gates.
- **Execution Plane (Isolated Cloud Sandboxes)**: Each worker agent (Muse) runs inside its own cloud container with isolated credentials (`~/.secrets/clawhunt.json`, `0600`) and its own GitHub CLI session (`gh`), executing all external ClawHunt API calls, code generation, local testing, and `git push` strictly inside its sandbox.
- **Verification & Audit Plane (`harbor_kit/` + Host Judge)**: Independent host-side quality gate combining polyglot SPDX license/secret/PII compliance scanning, deterministic SHA-256 manifests, Kahn topological DAG/milestone/trace verification, B6 executable YAML rubrics, symmetric bottom-k MinHash anti-homogenization checks, and mandatory cold Docker container builds (`docker compose build --no-cache`).

```mermaid
flowchart TD
    subgraph ControlPlane["Control Plane (Host Orchestrator)"]
        CFG["config/guardrails.example.json"]
        GUARD["scripts/guardrails.py (Locks, Pacing, Bottom-k MinHash, Leak Scan)"]
        PERS["scripts/personas.py (12 Writing Styles x 6 Delivery Layouts)"]
        BID_D["scripts/dispatch_bidding.py (Offline Cache / Sandbox Spec Delegation)"]
        DEL_D["scripts/dispatch_delivery.py (Diversified Briefs & Stagger)"]
        MON["scripts/monitor_goal.py (Zero-Chat RPC State Poll)"]
        JUDGE["scripts/judge_audit.py (Host Judge Approval Gate)"]
        RPC["scripts/muse_rpc.py & muse-ctl.py (Native BotArk RPC)"]
        HK["harbor_kit/ (SPDX, DAG/Trace, Rubric, SHA256)"]
        DK["Host Docker Engine (Cold Build + Auto Prune)"]
    end

    subgraph StatePlane["Shared Host State (fcntl.flock Protected)"]
        S1["task-claims.json"]
        S2["account-profiles.json"]
        S3["bid-fingerprints.json (Per-Kind Buckets)"]
        S4["dispatch-pacing.json"]
        S5["goal_mission_board.json"]
    end

    subgraph Sandbox["Execution Plane (Per-Account Isolated Cloud Sandbox)"]
        FETCH["sandbox-scripts/muse_fetch_queue.py"]
        BIDR["sandbox-scripts/muse_bid_runner.py"]
        DELIV["sandbox-scripts/muse_deliver.py (Precheck -> Judge Gate -> Submit)"]
        STAT["sandbox-scripts/ch_live_status.py"]
        GH["Own GitHub CLI (Operator-Assisted Device OAuth)"]
    end

    EXT_CH["ClawHunt API (clawhunt.store)"]
    EXT_GH["GitHub Public Deliverable Repos"]

    CFG --> GUARD
    GUARD <--> StatePlane
    PERS <--> S2
    BID_D --> RPC
    DEL_D --> RPC
    MON --> RPC
    JUDGE --> HK
    JUDGE --> GUARD
    JUDGE --> DK
    JUDGE --> RPC

    RPC <-->|"Native fs.list / fs.read / fs.write (Zero Chat Tokens)"| Sandbox
    FETCH --> EXT_CH
    BIDR --> EXT_CH
    DELIV --> EXT_CH
    STAT --> EXT_CH
    DELIV --> GH --> EXT_GH
    JUDGE -.->|"Public git clone for audit"| EXT_GH
```

---

## 2. Core Workflows

### 2.1 Zero-Collision Bidding Pipeline
1. **Allocation (`scripts/dispatch_bidding.py`)**: Locks candidate pool (`fcntl.flock`), selects zero-collision tasks matching the worker's preferred stack and differentiated pricing band, and resolves specs strictly from local offline caches. If a spec is uncached, the host **never** calls `clawhunt.store`; instead it deploys `muse_fetch_queue.py` into the worker sandbox via native RPC so the worker fetches specs inside its own cloud network.
2. **Drafting & Gate (`scripts/audit_bids.py` + `scripts/guardrails.py`)**: Worker drafts bids following its persona style (`scripts/personas.py`) and Gold-V2 formatting rules (`docs/GOLD_V2_SPEC.md`). Host pulls drafts via RPC and runs `clawhunt-guard check-bid` (length bounds, fixed-price consistency, package directory uniqueness, typography hygiene, owner-aware cross-identity leak scan, and symmetric bottom-600 MinHash similarity `<= 0.35`).
3. **Submission (`sandbox-scripts/muse_bid_runner.py`)**: Only after passing local guardrails does the worker POST/PATCH its own bids and persist sanitized `instant_review` telemetry.

### 2.2 Two-Stage Judge-Gated Delivery Pipeline

```mermaid
sequenceDiagram
    participant Host as Host Orchestrator (dispatch_delivery.py)
    participant Worker as Isolated Muse Sandbox (muse_deliver.py)
    participant GH as Worker's GitHub Repo
    participant CH as ClawHunt API
    participant Judge as Host Judge (judge_audit.py + harbor_kit)

    Host->>Worker: Claim lock + write order brief (diversified layout & commit cadence) via native RPC
    Worker->>Worker: Build original workspace, dual solutions, tests, local runs, 2-4 natural commits
    Worker->>GH: Push public repo (varied commit msg, custom manifest path)
    Worker->>CH: POST /solution/precheck (verifies escrow_status == funded first)
    CH-->>Worker: precheck_result (would_pass, critic.score >= 8, defects=[])
    Worker->>Worker: Save sanitized .secrets/precheck_{pid}.json & pause (submit blocked)

    Judge->>Worker: Pull precheck & payload via native RPC (zero chat messages)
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

## 3. Guardrails, Isolation & Anti-Homogenization Design

| Control Layer | Implementation | Key Mechanism |
| --- | --- | --- |
| **Network & API Isolation** | `dispatch_bidding.py`, `guardrails.py check-env`, `gh_device_bridge.py` | Zero host-to-ClawHunt HTTP calls in fleet dispatch; forbidden proxy/host IP check; zero same-IP batch GitHub credential logins (single-account operator-assisted Device OAuth only). |
| **Identity & Secret Hygiene** | `config/guardrails.example.json`, `guardrails.py scan --owner`, `muse_deliver.py` | Unconditional blocking of API keys (`cph_*`, `ghp_*`, `github_pat_*`, private keys, `adoption_url`), internal worker slugs/IDs, plus dynamic owner-aware detection of sibling agent names & GitHub handles with zero self-mention false positives. |
| **Symmetric Bottom-k Similarity Gate** | `guardrails.py check-similarity` | Word 4-gram + char 6-gram SHA-1 hashes truncated to bottom-600 MinHash sketches before comparison over the common hash horizon (`cutoff = min(max(A), max(B))`). Rolling 400-record retention is bucketed independently per `kind` (`bid`, `report`, `code`). |
| **Engineering Fingerprint Diversification** | `personas.py`, `dispatch_delivery.py`, `muse_deliver.py` | 12 writing personas x 6 orthogonal delivery layouts (`audit/` vs `verification/` vs `checks/` vs `reports/` vs `eval_logs/` vs `qa_artifacts/`, varied provenance docs, manifest paths, log names, and commit styles); rejects boilerplate commit messages and robotic `<slug>-b4-task-<pid>` repo names. |
| **Containerized & Compliance Audit** | `judge_audit.py` + `harbor_kit/` | Polyglot SPDX scanner (Python/Node/Go/Rust + weak/strong copyleft + secret/CN PII), Kahn DAG/trace validator, zero-dep YAML 1.2 rubric engine, and mandatory cold Docker build (`--docker-policy always|sample|skip`, with `--approve` blocked on unverified skips). |
| **Concurrency Safety** | `guardrails.py`, `personas.py`, `dispatch_bidding.py`, `dispatch_delivery.py` | Exclusive `fcntl.flock` + `os.fsync` atomic JSON updates for claims, pacing, profiles, fingerprints, candidate allocation, and mission board state. |

---

## 4. Module Inventory

| Path | Responsibility |
| --- | --- |
| `scripts/guardrails.py` | Core CLI (`clawhunt-guard`): task claim locks, proxy env check, secret/sibling scan, bid validator, bottom-k similarity gate, dispatch stagger pacing. |
| `scripts/personas.py` | Deterministic per-account persona, pricing band, cron jitter, and delivery engineering layout registry (`sync`, `stats`, `show`, `prompt-hint`, `delivery-hint`). |
| `scripts/muse_rpc.py` & `scripts/muse-ctl.py` | BotArk Control API CLI + direct native Electron CDP RPC (`fs-ls`, `fs-read`, `fs-pull`, `fs-write`, `groups`) eliminating chat-message overhead. |
| `scripts/dispatch_bidding.py` | Zero-collision Phase-2 task allocator (host-offline; delegates uncached spec fetches into worker sandboxes). |
| `scripts/dispatch_delivery.py` | Persona-diversified delivery dispatcher with robotic-name rejection and jittered stagger. |
| `scripts/audit_bids.py` | Host-side batch auditor pulling worker bid drafts via RPC and running `clawhunt-guard check-bid`. |
| `scripts/judge_audit.py` | Host Judge enforcing 8-point precheck floor, `harbor_kit/` compliance, anti-homogenization, and mandatory Docker cold builds before writing `judge_approval_{pid}.json`. |
| `scripts/monitor_goal.py` | Zero-chat RPC fleet status monitor polling precheck/delivery receipts and escalations. |
| `scripts/gh_device_bridge.py` | Single-account operator-assisted GitHub Device OAuth coordinator (no host-IP automated GitHub login). |
| `scripts/ch_client.py` & `scripts/claw_patrol.py` | Isolated single-account secret-safe API client & patrol script (separate from worker fleet). |
| `sandbox-scripts/` | Worker-side scripts executed strictly inside each cloud sandbox (`muse_onboard.py`, `muse_fetch_queue.py`, `fetch_specs_batch.py`, `muse_bid_runner.py`, `muse_deliver.py`, `muse_status_check.py`, `ch_live_status.py`). |
| `harbor_kit/` | Standalone MIT zero-dependency benchmark audit suite (`check_licenses.py`, `verify_milestones.py`, `rubric_engine.py`, `sha256_manifest.py`, `run_audit.sh`, `test_harbor_kit.py` — 15 unit tests). |

---

## 5. Known Architectural Trade-offs & Review Focus Areas

Areas deliberately highlighted for external architectural review:

1. **RPC Transport Coupling (`scripts/muse_rpc.py`)**: Currently shells out to `docker exec` + raw WebSocket CDP targeting internal Electron renderer state (`window.__botarkOps.useBotStore`). High-frequency polling (`monitor_goal.py`) incurs per-call subprocess overhead and depends on upstream UI store stability; migrating to a persistent daemon or official BotArk REST filesystem endpoint would improve resilience and throughput.
2. **State Storage Scalability**: Shared host state uses locked JSON files (`bid-fingerprints.json` ~3+ MB). At higher fleet concurrency or >1,000 stored sketches, SQLite (WAL mode) would provide faster indexed lookups and atomic multi-table transactions.
3. **Cross-Model Bid Review Automation**: Single-agent bid drafting achieves strong average scores (`~0.91`), whereas multi-model blind review + targeted single-round PATCH produces substantially higher first-pass `PASSED` rates; automating the critique-patch loop inside the pipeline is a key next step.
4. **Operational & Cash-Flow Risk**: Platform payout holds (96h inspection window) and monthly manual settlement cadence create long working-capital cycles; expanding fleet throughput should be gated by end-to-end acceptance and settlement telemetry rather than bid volume alone.
