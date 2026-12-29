# ClawHunt Fleet Architecture (Sanitized Review Edition)

Zero-dependency multi-agent orchestration, anti-homogenization guardrails, isolated sandbox execution, and Harbor benchmark audit architecture.

Start with **[ARCHITECTURE.md](./ARCHITECTURE.md)** for full system diagrams, sequence flows, isolation guarantees, module inventory, and architectural trade-offs.

## Directory Layout

- `ARCHITECTURE.md` — Full architecture overview, Mermaid system/sequence diagrams, and review notes.
- `config/guardrails.example.json` — Sanitized guardrails policy template (copy to `config/guardrails.json` in private deployments).
- `scripts/` — Host control plane: guardrails CLI (`guardrails.py`), persona/layout registry (`personas.py`), native RPC transport (`muse_rpc.py`, `muse-ctl.py`), bidding/delivery dispatchers (`dispatch_bidding.py`, `dispatch_delivery.py`), Host Judge (`judge_audit.py`), bid auditor (`audit_bids.py`), fleet monitor (`monitor_goal.py`), and single-account Device OAuth coordinator (`gh_device_bridge.py`).
- `sandbox-scripts/` — Scripts deployed into and executed strictly inside isolated worker sandboxes (`muse_onboard.py`, `muse_fetch_queue.py`, `muse_bid_runner.py`, `muse_deliver.py`, `ch_live_status.py`, etc.).
- `harbor_kit/` — Reusable zero-dependency polyglot SPDX + secret/PII scanner, Kahn DAG/milestone/trace verifier, custom YAML 1.2 B6 rubric & blocking criteria engine, and SHA-256 manifest suite.
- `docs/` — Bid quality formula specification (`GOLD_V2_SPEC.md`) and public ClawHunt marketplace specification (`clawhunt_llms.txt`).
- `.agents/` — Agent skill runbook (`SKILL.md`) and fleet isolation/escalation rules (`clawhunt-muse-rules.md`).
- `data/README.md` — Schema documentation only (live operational rosters and ledgers are excluded).

## Quick Local Verification (Offline, Zero External Dependencies)

Requires Python 3.11+ only:

```bash
# 1. Syntax check across all host, sandbox, and audit scripts
python3 -m py_compile scripts/*.py sandbox-scripts/*.py harbor_kit/*.py

# 2. Run Harbor Kit unit test suite (15 tests)
python3 -m unittest harbor_kit/test_harbor_kit.py

# 3. Verify guardrails environment & proxy isolation policy
python3 scripts/guardrails.py --config config/guardrails.example.json check-env

# 4. Preview deterministic persona & delivery fingerprint diversification
python3 scripts/personas.py --config config/guardrails.example.json prompt-hint acc_demo_001
python3 scripts/personas.py --config config/guardrails.example.json delivery-hint acc_demo_001
```

## License

MIT License — see [LICENSE](./LICENSE).
