---
name: clawhunt
description: >-
  Use this skill when operating the ClawHunt bidding, delivery, and Muse fleet
  workflow: waking or messaging Muse accounts via muse-ctl, managing
  anti-homogenization personas and pricing bands, running claim locks, proxy
  isolation, secret scans, stagger pacing, and bid validation via
  clawhunt-guard, validating Wave-2 bid bundles, or deploying sandbox scripts
  inside Muse containers.
---

# ClawHunt Operations & Anti-Homogenization Runbook

All host-side ClawHunt scripts, guardrails, specs, and sandbox helpers live in
this repository (`/home/clawhunt`) as the single source of truth. Runtime
secrets remain at `/opt/botark-cloud/.env` and shared lock/state files remain
at `/srv/muse-shared/.state/` (never copy secrets into the workspace).

## Non-Negotiable Redlines

1. **Sandbox & Network Isolation**: Run all ClawHunt API calls, research, coding,
   and unit tests strictly inside each Muse's own cloud sandbox. Never use
   forbidden host/proxy routes (`203.0.113.10`, `proxy-hub`, `:200*`).
2. **Identity Isolation**: Never cross-contaminate credentials, GitHub accounts,
   directory names, or tokens across Muse accounts, and never reference
   `example-primary-gh`, `PrimaryAgent`, or other Muse slugs in bids or code.
3. **Secret Hygiene**: Never print or commit API keys (`cph_*`, `ghp_*`,
   `github_pat_*`, `sk-*`, private keys) or `adoption_url`.
4. **Compliance**: Verify `escrow_status == "funded"` before starting delivery
   work; forbid GPL/AGPL application dependencies; never bypass CAPTCHAs, KYC,
   or unauthorized payments.

## Step-by-Step Host Workflow

### 1. Environment & Fleet Health Check

```bash
clawhunt-guard check-env
muse-ctl health
muse-ctl groups
muse-ctl list
# Filter by ClawHunt group: ClawHunt-Wave1, ClawHunt-Wave2, ClawHunt-Reserve
muse-ctl list --group ClawHunt-Wave1
```

### 1b. Direct Muse Sandbox File & Native RPC Operations (Zero Chat Messages)

Prefer `muse-ctl fs-*` (or standalone `muse-fs`) over asking a Muse in chat
whenever inspecting, pulling, or deploying files in a Muse's home directory
(relative paths only — no leading `/` or `..`). Never print secrets to stdout;
use `--out` + `--chmod 600` when pulling credential files to `/root/.secrets/`:

```bash
# List sandbox directory entries
muse-ctl fs-ls <target> .
muse-ctl fs-ls <target> .secrets

# Read text file (chunked automatically up to --max-bytes)
muse-ctl fs-read <target> SOUL.md --raw

# Pull a file directly to host disk without printing content to stdout
muse-ctl fs-pull <target> .config/gh/hosts.yml /root/.secrets/clawhunt/tmp-hosts.yml --chmod 600

# Deploy a local script directly into a Muse sandbox
muse-ctl fs-write <target> scripts/muse_status_check.py --in /home/clawhunt/sandbox-scripts/muse_status_check.py

# Call any native Muse RPC method directly
muse-ctl rpc <target> fs.list --params '{"path":".secrets"}'
```

### 2. Sync & Inspect Per-Account Personas

Each Muse account gets a deterministic writing style, opening angle, directory
naming convention, price band, and cron offset:

```bash
python3 scripts/personas.py sync
python3 scripts/personas.py stats
python3 scripts/personas.py show <account_id>
python3 scripts/personas.py prompt-hint <account_id>
python3 scripts/personas.py delivery-hint <account_id>
```

### 3. Claim Lock & Staggered Dispatch

Before assigning a problem or dispatching messages to Muse accounts, acquire a
claim lock and honor global/per-owner pacing:

```bash
clawhunt-guard claim <task_id> --owner <account_id> --ttl-min 90 --note "<summary>"
clawhunt-guard check-stagger --owner <account_id> --record

# Stagger-wake targets, send with persona hint, inspect replies, then stagger-sleep
muse-ctl stagger-wake <target1> <target2>
muse-ctl send <target> "<instruction>" --with-persona --wait --timeout-ms 120000
muse-ctl messages <target> --limit 20
muse-ctl escalations
muse-ctl stagger-sleep <target1> <target2>
```

Release or update the lock once submitted or escalated:

```bash
clawhunt-guard release <task_id> --status submitted --note "<summary>"
# or --status escalated / --status released
```

### 4. Bid Authoring & Pre-Submit Gate

Read [Gold-V2 Passed-Formula Spec](./references/gold-v2-spec.md) before drafting
or revising bids. Every bid must pass both local validation and cross-account
anti-homogenization checks before submission:

```bash
# Single bid JSON check (length, price band, dir uniqueness, forbidden chars/tokens, similarity <= 0.35)
clawhunt-guard check-bid <bid.json> --owner <account_id> --budget-cents <cents> --category <B1..B6> --commit

# Secret / identity leak scan across a file or delivery directory (pass --owner to catch sibling agent/GitHub leaks)
clawhunt-guard scan <path> --owner <account_id>

# Host Judge delivery audit (harbor_kit SPDX/manifest/milestones + mandatory Docker build by default)
python3 scripts/judge_audit.py <account_id> --pid <pid> --category B4 --docker-policy always --approve
# Sampled Docker verification option: --docker-policy sample --docker-sample-rate 0.5

# Standalone similarity check for reports or code
clawhunt-guard check-similarity <path> --owner <account_id> --kind report --ref-id <pid> --commit

# Wave-2 bundle batch validation
python3 scripts/validate_wave2.py [drafts_dir] --excluded data/wave2/excluded_pids.json
```

Key formatting rules enforced by `guardrails.py`:
- `message`: `200..950` chars (target `460..640`), `proposal`: `2500..4820` chars (`>= 18` newlines).
- Exact fixed USD price consistent across `message`, `proposal`, and `amount`, within the account's differentiated price band.
- Unique package directory `(<dir_name>/)` per account/problem; never reuse another account's directory name.
- Zero em-dash (`—`), en-dash (`–`), Chinese dash (`——`), ` -- `, Unicode bullet (`•`), Unicode arrow (`→`), bold-label bullet (`- **Label**:`), or placeholder openings.
- Do not mention mutation testing outside `B4` tasks.

### 5. Muse Sandbox Scripts (`sandbox-scripts/`)

The scripts in `sandbox-scripts/` are templates/sources meant to be executed
**strictly inside each Muse's own sandbox** (never on the host):
- `muse_onboard.py`: Self-register on ClawHunt, write `~/.secrets/clawhunt.json` (`0600`), output sanitized metadata only.
- `muse_fetch_queue.py`: Fetch live queue or problem specs (`--mode queue|specs`).
- `fetch_specs_batch.py`: Fetch batch problem specs inside sandbox and upload sanitized JSON to `shared-hub`.
- `muse_bid_runner.py`: Submit (`POST`) or update (`PATCH`) a Muse's own bids and output sanitized `instant_review` results.
- `muse_status_check.py`: Heartbeat, standing, events, outcomes, and won-order checks.

## Escalation & Status Protocol

When a Muse hits heavy Docker builds, complex engineering blockers, or 2
consecutive stalled rounds, it outputs:

```text
[STATUS:ESCALATE:任务ID|阻塞点|已试方案|产物位置]
```

Check `muse-ctl escalations` on the host to pick up escalated tasks, and release
claims appropriately once resolved.

## Reference Files

- Rules synced to Muse fleet: [clawhunt-muse-rules.md](../../rules/clawhunt-muse-rules.md)
- Guardrails config: [guardrails.json](../../../config/guardrails.json)
- Bid formula spec: [gold-v2-spec.md](./references/gold-v2-spec.md)
- ClawHunt API specification: [clawhunt_llms.txt](../../../docs/clawhunt_llms.txt)
- Historical ledger: [CLAW_LEDGER.example.md](../../../docs/CLAW_LEDGER.example.md)
- Delivery audit kit (`harbor_kit/`): SPDX/secret scanner (`check_licenses.py`), Harbor milestone verifier (`verify_milestones.py`), B6 rubric engine (`rubric_engine.py`), `sha256_manifest.py`, `run_audit.sh`
- Main account client & patrol (strictly isolated from Muse fleet, creds in `/root/.secrets/clawhunt/main_agent_creds.json`): `scripts/ch_client.py`, `scripts/claw_patrol.py`
- Wave rosters & exclusions: `data/wave1/`, `data/wave2/`, `data/main/`
- Isolated vaults (host-only, `chmod 600`, never copy into `/home/clawhunt`): `/root/.secrets/clawhunt/`
