#!/usr/bin/env python3
"""Per-account anti-homogenization persona, pricing band, naming style, and stagger-slot registry."""
import argparse, fcntl, hashlib, json, os, pathlib, subprocess, sys

PERSONA_STYLES = [
    {
        "styleId": "systems-concise",
        "tone": "crisp systems engineer, short factual sentences, leads with architecture and invariants",
        "openingAngle": "state the target subsystem failure mode and deterministic verification plan first",
        "dirConvention": "domain-core-service (hyphenated noun phrase, e.g. ledger-reconcile-kit/)",
    },
    {
        "styleId": "test-first-pragmatic",
        "tone": "QA and verification-first developer, emphasizes oracle/nop contrast and reproducible fixtures",
        "openingAngle": "start from concrete acceptance behaviors and how the verifier proves them offline",
        "dirConvention": "verb-target-suite (e.g. verify-quota-engine/)",
    },
    {
        "styleId": "perf-bench-oriented",
        "tone": "performance engineer, focuses on latency/throughput bounds, memory caps, and deterministic seeds",
        "openingAngle": "frame the bottleneck profile and measurable latency/memory targets up front",
        "dirConvention": "target-perf-lab (e.g. cache-latency-bench/)",
    },
    {
        "styleId": "reliability-defensive",
        "tone": "reliability engineer, highlights edge cases, idempotency, rollback safety, and failure isolation",
        "openingAngle": "lead with fault modes, boundary invariants, and clean recovery guarantees",
        "dirConvention": "safe-domain-pkg (e.g. guard-tx-worker/)",
    },
    {
        "styleId": "minimalist-direct",
        "tone": "minimalist backend builder, zero fluff, compact module layout and explicit non-goals",
        "openingAngle": "summarize exact scope boundary, minimal dependency footprint, and timeline directly",
        "dirConvention": "short-snake_pkg (underscore module name, e.g. queue_router_pkg/)",
    },
    {
        "styleId": "spec-traceable",
        "tone": "specification-driven engineer, maps every requirement clause to concrete files and assertions",
        "openingAngle": "anchor directly to each deliverable artifact and deterministic local check command",
        "dirConvention": "spec-domain-harness (e.g. contract-eval-harness/)",
    },
    {
        "styleId": "ops-runbook-style",
        "tone": "DevOps/container builder, stresses offline Docker reproducibility, pinned versions, and clean teardown",
        "openingAngle": "open with single-command offline container build and clean-room execution path",
        "dirConvention": "domain-sandbox-app (e.g. billing-sandbox-app/)",
    },
    {
        "styleId": "product-craft",
        "tone": "full-stack craftsperson, balances clean UI/API ergonomics with tight deterministic testing",
        "openingAngle": "highlight end-to-end user workflow plus offline deterministic state verification",
        "dirConvention": "domain-studio-kit (e.g. canvas-editor-kit/)",
    },
    {
        "styleId": "protocol-auditor",
        "tone": "protocol & security auditor, emphasizes boundary checks, replay determinism, and zero leakage",
        "openingAngle": "outline attack/failure surfaces and exact deterministic negative controls first",
        "dirConvention": "domain-audit-lab (e.g. clearing-audit-lab/)",
    },
    {
        "styleId": "data-pipeline-craft",
        "tone": "data & storage engineer, highlights schema evolution, transactional consistency, and migration rollback",
        "openingAngle": "begin with data integrity invariants and idempotent migration verification",
        "dirConvention": "domain-migrate-pkg (e.g. tenant-migrate-pkg/)",
    },
    {
        "styleId": "compiler-rigorous",
        "tone": "formal-minded tooling developer, favors crisp specs, small decoupled modules, and fast test loops",
        "openingAngle": "define exact module contracts and fast reproducible CLI checks up front",
        "dirConvention": "domain-core-lib (e.g. policy-core-lib/)",
    },
    {
        "styleId": "incident-responder",
        "tone": "SRE & incident responder, focuses on root-cause isolation, recovery runbooks, and observable traces",
        "openingAngle": "describe failure symptom reproduction and deterministic recovery assertions first",
        "dirConvention": "domain-recovery-ops (e.g. ledger-recovery-ops/)",
    },
]

DELIVERY_PROFILES = [
    {
        "deliveryProfileId": "layout-audit-conventional",
        "auditDir": "audit",
        "provenanceDoc": "LICENSE_AND_PROVENANCE.md",
        "manifestFile": "audit/SHA256SUMS",
        "verifyScript": "audit/verify_all.sh",
        "logNaming": "nop_result.txt / oracle_result.txt / alt_impl_result.txt / negative_controls.txt",
        "commitStyle": "conventional commits (e.g. 'feat(core): ...', 'test(verifier): ...', 'chore(audit): ...')",
        "commitCadence": "3 commits: initial scaffold & failing baseline -> reference/alt solutions & tests -> verification artifacts",
    },
    {
        "deliveryProfileId": "layout-verification-imperative",
        "auditDir": "verification",
        "provenanceDoc": "PROVENANCE.md",
        "manifestFile": "verification/SHA256SUMS",
        "verifyScript": "verification/run_all.sh",
        "logNaming": "baseline_fail.log / reference_pass.log / alternative_pass.log / neg_controls.log",
        "commitStyle": "short imperative subjects (e.g. 'Add domain workspace and fixtures', 'Implement fix and behavior tests', 'Record verification logs')",
        "commitCadence": "2-3 commits: baseline workspace & task spec -> solution + test suite -> provenance & checksums",
    },
    {
        "deliveryProfileId": "layout-checks-bracketed",
        "auditDir": "checks",
        "provenanceDoc": "NOTICE_AND_PROVENANCE.md",
        "manifestFile": "checks/checksums.sha256",
        "verifyScript": "checks/verify.sh",
        "logNaming": "nop_check.out / oracle_check.out / alt_check.out / anti_cheat_controls.out",
        "commitStyle": "component-prefixed subjects (e.g. '[workspace] ...', '[solution] ...', '[checks] ...')",
        "commitCadence": "3-4 commits: docker & spec -> baseline app -> solution patches & tests -> check logs & manifest",
    },
    {
        "deliveryProfileId": "layout-reports-plain",
        "auditDir": "reports",
        "provenanceDoc": "docs/PROVENANCE.md",
        "manifestFile": "reports/SHA256SUMS",
        "verifyScript": "scripts/verify_task.sh",
        "logNaming": "nop_run.txt / oracle_run.txt / alt_run.txt / rejection_controls.txt",
        "commitStyle": "plain engineering summaries (e.g. 'Set up offline environment and baseline', 'Add verified solution and regression suite')",
        "commitCadence": "2-3 commits: environment & initial bug -> patches & verifier -> reports & manifest",
    },
    {
        "deliveryProfileId": "layout-eval-minimal",
        "auditDir": "eval_logs",
        "provenanceDoc": "LICENSING.md",
        "manifestFile": "SHA256SUMS",
        "verifyScript": "eval_logs/run_verify.sh",
        "logNaming": "unmodified_fail.txt / patched_pass.txt / alt_impl_pass.txt / negative_suite.txt",
        "commitStyle": "concise verb-first commits (e.g. 'Create task container and seed data', 'Wire verifier and reference patch', 'Finalize checksums')",
        "commitCadence": "3 commits: container & fixtures -> solution & behavior tests -> evaluation logs & SHA256SUMS",
    },
    {
        "deliveryProfileId": "layout-qa-structured",
        "auditDir": "qa_artifacts",
        "provenanceDoc": "docs/LICENSE_PROVENANCE.md",
        "manifestFile": "qa_artifacts/checksums.sha256",
        "verifyScript": "qa_artifacts/verify_all.sh",
        "logNaming": "baseline_nop.log / oracle_verified.log / alt_verified.log / negative_rejects.log",
        "commitStyle": "scoped descriptive subjects (e.g. 'workspace: seed deterministic scenario', 'tests: enforce behavior-only assertions')",
        "commitCadence": "3-4 commits: task spec & docker -> app workspace -> oracle/alt & tests -> qa artifacts",
    },
]

PRICE_BANDS = [
    (0.78, 0.83),
    (0.80, 0.85),
    (0.82, 0.87),
    (0.84, 0.89),
    (0.86, 0.91),
    (0.88, 0.93),
    (0.81, 0.86),
    (0.85, 0.90),
    (0.83, 0.88),
    (0.87, 0.92),
]

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
DEFAULT_CONFIG = SCRIPT_DIR.parent / "config" / "guardrails.json"
EXAMPLE_CONFIG = SCRIPT_DIR.parent / "config" / "guardrails.example.json"

def load_cfg(config_path=None):
    fallback = DEFAULT_CONFIG if DEFAULT_CONFIG.exists() else (EXAMPLE_CONFIG if EXAMPLE_CONFIG.exists() else pathlib.Path("/opt/botark-cloud/guardrails.json"))
    p = pathlib.Path(config_path or os.environ.get("GUARDRAILS_CONFIG") or fallback)
    cfg = json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}
    return pathlib.Path(cfg.get("profilesFile") or "/srv/muse-shared/.state/account-profiles.json")

def delivery_profile_for(account_id: str) -> dict:
    h = int(hashlib.sha256(("delivery:" + account_id).encode("utf-8")).hexdigest()[:12], 16)
    return dict(DELIVERY_PROFILES[h % len(DELIVERY_PROFILES)])

def make_profile(account_id: str, name: str, group_name: str, slot_idx: int) -> dict:
    h = int(hashlib.sha256(account_id.encode("utf-8")).hexdigest()[:12], 16)
    style = PERSONA_STYLES[h % len(PERSONA_STYLES)]
    band = PRICE_BANDS[(h // 7) % len(PRICE_BANDS)]
    dprof = delivery_profile_for(account_id)
    # Spread cron offsets smoothly across 10..56 minutes post-window (09:10-09:56 / 21:10-21:56 CST)
    cron_offset_min = 10 + ((slot_idx * 7 + (h % 5)) % 47)
    jitter_min = 14 + (h % 11)
    jitter_max = jitter_min + 22 + ((h // 13) % 25)
    return {
        "accountId": account_id,
        "name": name,
        "groupName": group_name,
        "styleId": style["styleId"],
        "tone": style["tone"],
        "openingAngle": style["openingAngle"],
        "dirConvention": style["dirConvention"],
        "priceBandMin": band[0],
        "priceBandMax": band[1],
        "cronOffsetMin": cron_offset_min,
        "jitterSecMin": jitter_min,
        "jitterSecMax": jitter_max,
        **dprof,
    }

def ensure_delivery_fields(prof: dict, account_id: str) -> bool:
    dprof = delivery_profile_for(account_id)
    changed = False
    for k, v in dprof.items():
        if not prof.get(k):
            prof[k] = v
            changed = True
    return changed

def main():
    ap = argparse.ArgumentParser(description="Anti-homogenization per-account profile manager")
    ap.add_argument("--config", help="Path to guardrails.json")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("sync")
    sh = sub.add_parser("show")
    sh.add_argument("account_id")
    ph = sub.add_parser("prompt-hint")
    ph.add_argument("account_id")
    dh = sub.add_parser("delivery-hint")
    dh.add_argument("account_id")
    sub.add_parser("stats")
    args = ap.parse_args()

    profiles_path = load_cfg(args.config)
    profiles_path.parent.mkdir(parents=True, exist_ok=True)
    existing = json.loads(profiles_path.read_text(encoding="utf-8")) if profiles_path.exists() else {"profiles": {}}

    if args.cmd == "sync":
        raw = subprocess.check_output(
            ["python3", str(SCRIPT_DIR / "muse-ctl.py"), "list"],
            text=True,
        )
        muses = json.loads(raw).get("muses", [])
        with open(profiles_path, "a+", encoding="utf-8") as f:
            fcntl.flock(f.fileno(), fcntl.LOCK_EX)
            f.seek(0)
            raw_cur = f.read().strip()
            cur = json.loads(raw_cur) if raw_cur else {"profiles": {}}
            profiles = cur.get("profiles", {})
            added = 0
            backfilled = 0
            for idx, m in enumerate(muses):
                aid = m["accountId"]
                if aid not in profiles:
                    profiles[aid] = make_profile(aid, m.get("name", ""), m.get("groupName", ""), idx)
                    added += 1
                else:
                    profiles[aid]["name"] = m.get("name", profiles[aid].get("name", ""))
                    profiles[aid]["groupName"] = m.get("groupName", profiles[aid].get("groupName", ""))
                    if ensure_delivery_fields(profiles[aid], aid):
                        backfilled += 1
            for aid, p in profiles.items():
                if ensure_delivery_fields(p, aid):
                    backfilled += 1
            f.seek(0)
            f.truncate()
            f.write(json.dumps({"profiles": profiles}, ensure_ascii=False, indent=2) + "\n")
            f.flush()
            os.fsync(f.fileno())
        print(json.dumps({"ok": True, "total": len(profiles), "added": added, "backfilled": backfilled, "path": str(profiles_path)}, ensure_ascii=False))
        return

    profiles = existing.get("profiles", {})
    if args.cmd == "stats":
        from collections import Counter
        styles = Counter(p["styleId"] for p in profiles.values())
        dprofs = Counter(p.get("deliveryProfileId") or delivery_profile_for(aid)["deliveryProfileId"] for aid, p in profiles.items())
        bands = Counter((p["priceBandMin"], p["priceBandMax"]) for p in profiles.values())
        offsets = sorted(p["cronOffsetMin"] for p in profiles.values())
        print(json.dumps({
            "total": len(profiles),
            "styleDistribution": dict(styles),
            "deliveryLayoutDistribution": dict(dprofs),
            "uniquePriceBands": len(bands),
            "cronOffsetRangeMin": [offsets[0], offsets[-1]] if offsets else [],
        }, ensure_ascii=False, indent=2))
        return

    prof = profiles.get(args.account_id)
    if not prof:
        prof = make_profile(args.account_id, args.account_id, "", 0)
    else:
        prof = dict(prof)
        ensure_delivery_fields(prof, args.account_id)
    if args.cmd == "show":
        print(json.dumps(prof, ensure_ascii=False, indent=2))
        return
    if args.cmd == "delivery-hint":
        print(
            f"[Delivery Engineering Fingerprint: {prof['deliveryProfileId']}]\n"
            f"- Audit/report directory: {prof['auditDir']}/\n"
            f"- Provenance doc path: {prof['provenanceDoc']}\n"
            f"- Checksum manifest path: {prof['manifestFile']}\n"
            f"- Verification entrypoint: {prof['verifyScript']}\n"
            f"- Evidence log naming: {prof['logNaming']}\n"
            f"- Commit style: {prof['commitStyle']}\n"
            f"- Commit cadence: {prof['commitCadence']}"
        )
        return
    if args.cmd == "prompt-hint":
        print(
            f"[Account Style Profile: {prof['styleId']}]\n"
            f"- Voice: {prof['tone']}.\n"
            f"- Opening angle: {prof['openingAngle']}.\n"
            f"- Directory naming convention: {prof['dirConvention']}.\n"
            f"- Price quote band: {int(prof['priceBandMin']*100)}%-{int(prof['priceBandMax']*100)}% of budget ceiling.\n"
            f"- Anti-homogenization: Write freshly in your own words without copying templates, avoid em/en dashes, Unicode bullets/arrows, or bold-label bullet lists."
        )

if __name__ == "__main__":
    main()
