#!/usr/bin/env python3
"""Host-side Judge Auditor for Muse deliveries.

Enforces BOTH hard constraints before approving a Muse to run `muse_deliver.py --mode submit`:
  1. 8-point quality floor: platform precheck (would_pass=true, critic.passed=true, critic.score >= 8, defects=[])
     + harbor_kit/sha256_manifest.py verify
     + harbor_kit/check_licenses.py (polyglot SPDX + weak/strong copyleft + secret/PII compliance)
     + harbor_kit/verify_milestones.py (B4 DAG/checkpoints/trace telemetry)
     + harbor_kit/rubric_engine.py structural validation (B6 rubric.yaml / blocking_criteria.yaml)
     + containerized Docker verification (`--docker-policy always|sample|skip`, default `always`).
  2. Anti-homogenization: owner-aware `clawhunt-guard scan --owner` (0 findings) + symmetric bottom-k
     cross-account similarity <= 0.35 on BOTH delivery report (`kind=report`) and key repo code/docs
     (`kind=code`), plus engineering fingerprint hygiene (commit message & repo naming).
"""
import argparse
import hashlib
import json
import os
import pathlib
import random
import re
import shutil
import subprocess
import sys
import tempfile
from datetime import datetime, timezone

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
HARBOR_KIT = SCRIPT_DIR.parent / "harbor_kit"
sys.path.insert(0, str(SCRIPT_DIR))
sys.path.insert(0, str(HARBOR_KIT))
import hub_tasks
import muse_rpc
import rubric_engine as harbor_rubric

PROVENANCE_CANDIDATES = (
    "LICENSE_AND_PROVENANCE.md",
    "PROVENANCE.md",
    "NOTICE_AND_PROVENANCE.md",
    "LICENSING.md",
    "docs/PROVENANCE.md",
    "docs/LICENSE_PROVENANCE.md",
)
MANIFEST_CANDIDATES = (
    "audit/SHA256SUMS",
    "verification/SHA256SUMS",
    "checks/SHA256SUMS",
    "checks/checksums.sha256",
    "reports/SHA256SUMS",
    "eval_logs/SHA256SUMS",
    "qa_artifacts/checksums.sha256",
    "qa_artifacts/SHA256SUMS",
    "SHA256SUMS",
)
VERIFY_SCRIPT_CANDIDATES = (
    "audit/verify_all.sh",
    "verification/run_all.sh",
    "verification/verify_all.sh",
    "checks/verify.sh",
    "scripts/verify_task.sh",
    "eval_logs/run_verify.sh",
    "qa_artifacts/verify_all.sh",
    "verifier/run_verifier.sh",
)
BANNED_BOILERPLATE_COMMITS = {
    "deliver verified task repository and audit artifacts",
}
ROBOTIC_REPO_RE = re.compile(r"^(?:[a-z0-9]+[-_])?b[1-6][-_]task[-_]\d+$", re.I)

# Known copyleft/weak-copyleft PyPI packages caught even when requirements.txt is scanned without a virtualenv.
# (Note: httpx is BSD-3-Clause and intentionally NOT listed here.)
KNOWN_COPYLEFT_PYPI = {
    "psycopg2": "LGPL-3.0",
    "psycopg2-binary": "LGPL-3.0",
    "certifi": "MPL-2.0",
    "chardet": "LGPL-2.1",
    "mysqlclient": "GPL-2.0",
    "pymupdf": "AGPL-3.0",
    "fitz": "AGPL-3.0",
    "python-levenshtein": "GPL-2.0",
    "unidecode": "GPL-2.0",
    "pylint": "GPL-2.0",
    "pygobject": "LGPL-2.1",
    "pyqt5": "GPL-3.0",
    "pyqt6": "GPL-3.0",
    "reportlab-gpl": "GPL-3.0",
}


def run_cmd(cmd, cwd=None, timeout=180, env=None):
    merged_env = os.environ.copy()
    if env:
        merged_env.update(env)
    try:
        p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=timeout, env=merged_env)
        return p.returncode, p.stdout, p.stderr
    except subprocess.TimeoutExpired as exc:
        return -1, (exc.stdout or "") if isinstance(exc.stdout, str) else "", f"timeout after {timeout}s"


def should_run_docker(policy: str, sample_rate: float, account_id: str, pid: int) -> bool:
    if policy == "always":
        return True
    if policy == "skip":
        return False
    # Deterministic hash sampling so re-runs for the same (account_id, pid) make consistent decisions.
    rate = max(0.0, min(1.0, float(sample_rate)))
    if rate <= 0.0:
        return False
    if rate >= 1.0:
        return True
    bucket = int(hashlib.sha256(f"{account_id}:{pid}".encode("utf-8")).hexdigest()[:8], 16) / float(0xFFFFFFFF)
    return bucket < rate


def find_manifest(repo_dir: pathlib.Path, preferred: str = "") -> str | None:
    if preferred:
        pref_rel = preferred.strip().lstrip("./")
        if pref_rel and (repo_dir / pref_rel).is_file():
            return pref_rel
    for cand in MANIFEST_CANDIDATES:
        if (repo_dir / cand).is_file():
            return cand
    return None


def find_verify_script(repo_dir: pathlib.Path) -> str | None:
    for cand in VERIFY_SCRIPT_CANDIDATES:
        if (repo_dir / cand).is_file():
            return cand
    return None


def run_docker_verification(repo_dir: pathlib.Path, pid: int, run_verify_script: bool = True, timeout: int = 600) -> dict:
    """Run real cold Docker build + optional repo verify script with guaranteed container/image cleanup."""
    result = {
        "executed": True,
        "ok": False,
        "build_mode": None,
        "build_ok": False,
        "verify_script": None,
        "verify_script_ok": None,
        "errors": [],
    }
    rc_info, _, err_info = run_cmd(["docker", "info", "--format", "{{.ServerVersion}}"], timeout=20)
    if rc_info != 0:
        result["errors"].append(f"docker_daemon_unavailable: {err_info.strip()[:200]}")
        return result

    suffix = f"{pid}_{random.randint(1000, 9999)}"
    proj_name = f"chjudge_{suffix}"
    img_tag = f"chjudge-img-{suffix}:audit"
    env_extra = {"COMPOSE_PROJECT_NAME": proj_name}

    compose_file = next((repo_dir / n for n in ("docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml") if (repo_dir / n).is_file()), None)
    dockerfile = repo_dir / "Dockerfile"
    vscript = find_verify_script(repo_dir)

    try:
        if compose_file is not None:
            result["build_mode"] = f"docker_compose:{compose_file.name}"
            rc_b, out_b, err_b = run_cmd(
                ["docker", "compose", "-p", proj_name, "-f", str(compose_file), "build", "--no-cache"],
                cwd=repo_dir,
                timeout=timeout,
                env=env_extra,
            )
            result["build_ok"] = (rc_b == 0)
            if rc_b != 0:
                result["errors"].append(f"docker compose build --no-cache failed (rc={rc_b}): {(err_b or out_b)[-400:]}")
                return result
        elif dockerfile.is_file():
            result["build_mode"] = "dockerfile"
            rc_b, out_b, err_b = run_cmd(
                ["docker", "build", "--no-cache", "-t", img_tag, "."],
                cwd=repo_dir,
                timeout=timeout,
                env=env_extra,
            )
            result["build_ok"] = (rc_b == 0)
            if rc_b != 0:
                result["errors"].append(f"docker build --no-cache failed (rc={rc_b}): {(err_b or out_b)[-400:]}")
                return result
        else:
            result["build_mode"] = "none"
            result["errors"].append("missing Dockerfile and docker-compose.yml for containerized verification")
            return result

        if run_verify_script and vscript:
            result["verify_script"] = vscript
            rc_v, out_v, err_v = run_cmd(
                ["bash", vscript],
                cwd=repo_dir,
                timeout=timeout,
                env=env_extra,
            )
            result["verify_script_ok"] = (rc_v == 0)
            if rc_v != 0:
                result["errors"].append(f"{vscript} failed (rc={rc_v}): {(err_v or out_v)[-400:]}")
                return result

        result["ok"] = True
        return result
    finally:
        if compose_file is not None:
            run_cmd(
                ["docker", "compose", "-p", proj_name, "-f", str(compose_file), "down", "-v", "--remove-orphans", "--rmi", "local"],
                cwd=repo_dir,
                timeout=120,
                env=env_extra,
            )
        elif dockerfile.is_file():
            run_cmd(["docker", "rmi", "-f", img_tag], timeout=60)


def audit_cloned_repo(
    repo_dir: pathlib.Path,
    report_file: pathlib.Path,
    td: pathlib.Path,
    account_id: str,
    pid: int,
    category: str,
    repo_name: str = "",
    preferred_manifest: str = "",
    run_docker: bool = True,
    run_verify_script: bool = True,
    strict_fingerprints: bool = False,
) -> dict:
    """Run full Harbor Kit + guardrails + optional Docker audit on an already-checked-out repo."""
    failures = []
    warnings = []

    # 1. Deterministic SHA-256 manifest verification via harbor_kit/sha256_manifest.py
    manifest_rel = find_manifest(repo_dir, preferred_manifest)
    manifest_report = {"manifest": manifest_rel, "status": "FAIL"}
    if not manifest_rel:
        failures.append(f"missing SHA-256 manifest (expected one of: {', '.join(MANIFEST_CANDIDATES)})")
    else:
        rc_m, out_m, err_m = run_cmd(
            [sys.executable, str(HARBOR_KIT / "sha256_manifest.py"), "verify", str(repo_dir), "--manifest", manifest_rel],
            timeout=60,
        )
        try:
            manifest_report = json.loads(out_m)
        except Exception:
            manifest_report = {"manifest": manifest_rel, "status": "FAIL", "raw": (out_m or err_m)[:240]}
        if rc_m != 0 or manifest_report.get("status") != "PASS":
            failures.append(
                f"sha256_manifest verify failed ({manifest_rel}): "
                f"modified={len(manifest_report.get('modified') or [])} "
                f"missing={len(manifest_report.get('missing') or [])} "
                f"unexpected={len(manifest_report.get('unexpected') or [])}"
            )

    # 2. Structural completeness check (supporting diversified provenance & audit paths)
    if not (repo_dir / "LICENSE").is_file():
        failures.append("missing required artifact: LICENSE")
    prov_found = next((rel for rel in PROVENANCE_CANDIDATES if (repo_dir / rel).is_file()), None)
    if not prov_found:
        failures.append(f"missing provenance doc (expected one of: {', '.join(PROVENANCE_CANDIDATES)})")

    must_have = []
    if category == "B4":
        must_have += ["instruction.md", "solution/solve.sh", "milestones/DAG.json", "milestones/trace.jsonl"]
    elif category == "B5":
        must_have += ["instruction.md", "solution/solve.sh"]
    elif category == "B6":
        must_have += ["instruction.md", "rubric.yaml"]
    for rel in must_have:
        if not (repo_dir / rel).exists():
            failures.append(f"missing required artifact: {rel}")

    if category == "B4":
        has_mut = any(repo_dir.rglob("*mutation*")) or any(repo_dir.rglob("*mutant*"))
        has_trial = any(repo_dir.rglob("*trial*"))
        has_ac = any(repo_dir.rglob("*anti_cheat*")) or any(repo_dir.rglob("*integrity_audit*")) or any(repo_dir.rglob("*test_integrity*"))
        if not has_mut:
            failures.append("B4 missing mutation test artifact")
        if not has_trial:
            failures.append("B4 missing model trial artifact")
        if not has_ac:
            failures.append("B4 missing anti-cheat audit artifact")

    # 3. Engineering fingerprint hygiene (commit message + robotic repo name)
    if (repo_dir / ".git").exists():
        rc_log, out_log, _ = run_cmd(["git", "log", "-1", "--format=%s"], cwd=repo_dir, timeout=15)
        last_msg = out_log.strip() if rc_log == 0 else ""
        if last_msg.lower() in BANNED_BOILERPLATE_COMMITS:
            msg = f"banned boilerplate commit message detected: {last_msg!r}"
            (failures if strict_fingerprints else warnings).append(msg)
    if repo_name and ROBOTIC_REPO_RE.match(repo_name):
        msg = f"robotic template repo_name detected: {repo_name!r}"
        (failures if strict_fingerprints else warnings).append(msg)

    # 4. Owner-aware secret & cross-identity scan via clawhunt-guard
    rc_sc1, out_sc1, _ = run_cmd(["clawhunt-guard", "scan", str(repo_dir), "--owner", account_id], timeout=60)
    if rc_sc1 != 0:
        failures.append(f"guard scan repo findings: {out_sc1[:300]}")
    rc_sc2, out_sc2, _ = run_cmd(["clawhunt-guard", "scan", str(report_file), "--owner", account_id], timeout=30)
    if rc_sc2 != 0:
        failures.append(f"guard scan report findings: {out_sc2[:300]}")

    # 5. Polyglot SPDX license, secret & PII compliance via harbor_kit/check_licenses.py
    spdx_out_path = td / "harbor_spdx_inventory.json"
    comp_out_path = td / "harbor_compliance_scan.txt"
    rc_lic, out_lic, err_lic = run_cmd(
        [
            sys.executable,
            str(HARBOR_KIT / "check_licenses.py"),
            str(repo_dir),
            "--spdx-out",
            str(spdx_out_path),
            "--report-out",
            str(comp_out_path),
            "--fail-on-weak-copyleft",
            "--json-stdout",
        ],
        timeout=90,
    )
    known_copyleft_hits = []
    try:
        lic_inv = json.loads(out_lic)
    except Exception:
        lic_inv = {"status": "FAIL", "error": (err_lic or out_lic)[:240], "summary": {}}

    for comp in lic_inv.get("components") or []:
        if comp.get("ecosystem") == "python" and comp.get("category") == "unknown":
            norm_name = re.sub(r"[-_.]+", "-", str(comp.get("name", "")).strip()).lower()
            if norm_name in KNOWN_COPYLEFT_PYPI:
                known_copyleft_hits.append(f"{comp.get('name')} ({KNOWN_COPYLEFT_PYPI[norm_name]}) in {comp.get('source_file')}")

    lic_summary = lic_inv.get("summary") or {}
    if rc_lic != 0 or lic_inv.get("status") != "PASS":
        failures.append(
            f"harbor_kit/check_licenses.py FAIL: blocked={lic_summary.get('blocked_license_count')} "
            f"weak={lic_summary.get('weak_copyleft_count')} secrets_pii={lic_summary.get('secret_pii_finding_count')}"
        )
    if known_copyleft_hits:
        failures.append(f"known copyleft Python dependency in requirements: {known_copyleft_hits}")
    if (lic_summary.get("unknown_license_count") or 0) > 0:
        warnings.append(f"unresolved/unknown licenses in check_licenses.py: {lic_summary.get('unknown_license_count')}")

    spdx_summary = {
        "ok": (rc_lic == 0 and lic_inv.get("status") == "PASS" and not known_copyleft_hits),
        "tool": "harbor_kit/check_licenses.py",
        "total_components": lic_summary.get("total_components", 0),
        "blocked_license_count": lic_summary.get("blocked_license_count", 0),
        "weak_copyleft_count": lic_summary.get("weak_copyleft_count", 0),
        "unknown_license_count": lic_summary.get("unknown_license_count", 0),
        "secret_pii_finding_count": lic_summary.get("secret_pii_finding_count", 0),
        "known_copyleft_hits": known_copyleft_hits,
    }

    # 6. Harbor Milestone DAG & Trace Validation (B4 or whenever milestones/DAG.json exists)
    milestones_summary = {"executed": False, "status": "SKIPPED"}
    if (repo_dir / "milestones" / "DAG.json").is_file():
        rc_ms, out_ms, err_ms = run_cmd(
            [sys.executable, str(HARBOR_KIT / "verify_milestones.py"), str(repo_dir)],
            timeout=60,
        )
        try:
            ms_res = json.loads(out_ms)
        except Exception:
            ms_res = {"status": "FAIL", "errors": [(err_ms or out_ms)[:240]]}
        milestones_summary = {
            "executed": True,
            "status": ms_res.get("status", "FAIL"),
            "milestone_count": ms_res.get("milestone_count", 0),
            "acyclic": ms_res.get("acyclic", False),
            "errors": (ms_res.get("errors") or [])[:5],
        }
        if rc_ms != 0 or ms_res.get("status") != "PASS":
            failures.append(f"harbor_kit/verify_milestones.py FAIL: {(ms_res.get('errors') or [])[:3]}")

    # 7. Harbor Rubric YAML structural check (B6 or whenever rubric.yaml exists)
    rubric_summary = {"executed": False, "status": "SKIPPED"}
    if (repo_dir / "rubric.yaml").is_file():
        try:
            rcfg = harbor_rubric.load_yaml_file(repo_dir / "rubric.yaml")
            checks = rcfg.get("checks") or rcfg.get("criteria") or rcfg.get("items") or []
            if not isinstance(checks, list) or len(checks) == 0:
                failures.append("rubric.yaml contains zero checks")
                rubric_summary = {"executed": True, "status": "FAIL", "checks": 0}
            else:
                rubric_summary = {"executed": True, "status": "PASS", "checks": len(checks)}
            if (repo_dir / "blocking_criteria.yaml").is_file():
                bcfg = harbor_rubric.load_yaml_file(repo_dir / "blocking_criteria.yaml")
                bchecks = bcfg.get("blocking_criteria") or bcfg.get("criteria") or bcfg.get("checks") or []
                rubric_summary["blocking_criteria"] = len(bchecks) if isinstance(bchecks, list) else 0
        except Exception as exc:
            failures.append(f"harbor_kit/rubric_engine.py YAML parse error: {exc}")
            rubric_summary = {"executed": True, "status": "FAIL", "error": str(exc)[:200]}

    # 8. Anti-homogenization similarity check (report + code using fixed bottom-k MinHash)
    rc_sr, out_sr, _ = run_cmd(
        ["clawhunt-guard", "check-similarity", str(report_file), "--owner", account_id, "--kind", "report", "--ref-id", str(pid)],
        timeout=30,
    )
    try:
        sim_report = json.loads(out_sr)
    except Exception:
        sim_report = {"raw": out_sr[:200]}
    if rc_sr != 0:
        failures.append(f"report homogenization FAIL: sim={sim_report.get('maxCrossAccountSimilarity')} closest={sim_report.get('closestOtherOwner')}")

    code_bundle = td / "code_bundle.txt"
    ignored_names = {
        ".gitignore", "LICENSE", "LICENSE_AND_PROVENANCE.md", "PROVENANCE.md",
        "NOTICE_AND_PROVENANCE.md", "LICENSING.md", "LICENSE_PROVENANCE.md",
        "SHA256SUMS", "checksums.sha256", "Dockerfile",
    }
    chunks = []
    def _sort_key(fp):
        name = fp.name.lower()
        if name == "readme.md": return (0, fp.as_posix())
        if name == "instruction.md": return (1, fp.as_posix())
        if "license" in name or "provenance" in name: return (9, fp.as_posix())
        return (2, fp.as_posix())
    for fp in sorted(repo_dir.rglob("*"), key=_sort_key):
        if not fp.is_file():
            continue
        if any(part in (".git", "node_modules", "__pycache__") for part in fp.parts):
            continue
        if fp.name in ignored_names:
            continue
        if fp.suffix in (".md", ".py", ".ts", ".tsx", ".js", ".vue", ".go", ".sql", ".sh", ".yaml", ".yml"):
            if fp.stat().st_size < 40000:
                chunks.append(f"### {fp.relative_to(repo_dir).as_posix()}\n" + fp.read_text(encoding="utf-8", errors="ignore"))
        if sum(len(c) for c in chunks) > 80000:
            break
    code_bundle.write_text("\n\n".join(chunks), encoding="utf-8")
    rc_sc, out_sc, _ = run_cmd(
        ["clawhunt-guard", "check-similarity", str(code_bundle), "--owner", account_id, "--kind", "code", "--ref-id", str(pid)],
        timeout=30,
    )
    try:
        sim_code = json.loads(out_sc)
    except Exception:
        sim_code = {"raw": out_sc[:200]}
    if rc_sc != 0:
        failures.append(f"code homogenization FAIL: sim={sim_code.get('maxCrossAccountSimilarity')} closest={sim_code.get('closestOtherOwner')}")

    # 9. Mandatory / Sampled Containerized Docker Verification
    docker_result = {"executed": False, "ok": None, "build_mode": None, "errors": []}
    if run_docker:
        docker_result = run_docker_verification(repo_dir, pid, run_verify_script=run_verify_script)
        if not docker_result.get("ok"):
            failures.extend(docker_result.get("errors") or ["docker verification failed"])

    return {
        "failures": failures,
        "warnings": warnings,
        "manifest_path": manifest_rel,
        "manifest_status": manifest_report.get("status"),
        "provenance_doc": prov_found,
        "spdx_summary": spdx_summary,
        "milestones_summary": milestones_summary,
        "rubric_summary": rubric_summary,
        "sim_report": sim_report,
        "sim_code": sim_code,
        "code_bundle": code_bundle,
        "docker_result": docker_result,
    }


def main():
    ap = argparse.ArgumentParser(description="Judge audit a Muse candidate ClawHunt delivery")
    ap.add_argument("account_id", help="Muse accountId (e.g. acc_demo_001)")
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--category", choices=["B4", "B5", "B6"], default="B4")
    ap.add_argument(
        "--docker-policy",
        choices=["always", "sample", "skip"],
        default="always",
        help="Containerized Docker build/verify policy (default: always). 'sample' runs deterministic hash sampling.",
    )
    ap.add_argument("--docker-sample-rate", type=float, default=0.5, help="Sampling rate in (0,1] when --docker-policy=sample")
    ap.add_argument("--docker-verify", action="store_true", help="Backward-compatible alias forcing --docker-policy=always")
    ap.add_argument("--no-verify-script", action="store_true", help="Build Docker container(s) only without invoking repo verify script")
    ap.add_argument("--skip-reason", default="", help="Required audit reason when --docker-policy=skip")
    ap.add_argument("--allow-skip-approve", action="store_true", help="Explicitly allow --approve when --docker-policy=skip")
    ap.add_argument("--strict-fingerprints", action="store_true", help="Treat boilerplate commit messages and robotic repo names as hard failures")
    ap.add_argument("--approve", action="store_true", help="If all checks pass, commit fingerprints & write judge_approval_{pid}.json to Muse")
    ap.add_argument("--judge-score", type=float, default=None, help="Optional manual Host Judge score override (otherwise auto-derived from verified audit signals)")
    ap.add_argument("--judge-notes", default="", help="Optional Host Judge notes")
    ap.add_argument("--local-repo", default="", help="Optional local repository path (offline/self-test mode; skips git clone)")
    ap.add_argument("--local-precheck", default="", help="Optional local precheck JSON path (offline/self-test mode)")
    ap.add_argument("--local-payload", default="", help="Optional local delivery payload JSON path (offline/self-test mode)")
    args = ap.parse_args()

    docker_policy = "always" if args.docker_verify else args.docker_policy
    if docker_policy == "skip" and not args.skip_reason.strip():
        print(json.dumps({"ok": False, "error": "skip_reason_required_for_docker_skip"}))
        sys.exit(2)
    if docker_policy == "skip" and args.approve and not args.allow_skip_approve:
        print(json.dumps({"ok": False, "error": "refuse_approve_without_docker_verify", "hint": "Use --docker-policy always/sample or pass --allow-skip-approve explicitly"}))
        sys.exit(2)

    # 1. Load precheck & payload (via Muse RPC or local offline test files)
    if args.local_precheck:
        pre = json.loads(pathlib.Path(args.local_precheck).read_text(encoding="utf-8"))
    else:
        r_pre = muse_rpc.fs_read_bytes(args.account_id, f".secrets/precheck_{args.pid}.json", timeout=20)
        if not r_pre.get("ok"):
            print(json.dumps({"ok": False, "error": "missing_precheck_file", "rpc_err": r_pre.get("error")}))
            sys.exit(2)
        pre = json.loads(r_pre["raw_bytes"].decode("utf-8", "replace"))

    if args.local_payload:
        pay = json.loads(pathlib.Path(args.local_payload).read_text(encoding="utf-8"))
    else:
        r_pay = muse_rpc.fs_read_bytes(args.account_id, f".secrets/delivery_payload_{args.pid}.json", timeout=20)
        if not r_pay.get("ok"):
            print(json.dumps({"ok": False, "error": "missing_delivery_payload", "rpc_err": r_pay.get("error")}))
            sys.exit(2)
        pay = json.loads(r_pay["raw_bytes"].decode("utf-8", "replace"))

    failures = []
    warnings = []

    # 2. Platform Precheck 8-point Gate
    critic = pre.get("critic") or {}
    critic_score = critic.get("score")
    would_pass = bool(pre.get("would_pass"))
    critic_passed = bool(critic.get("passed"))
    defects = pre.get("defects") or []
    if pre.get("precheck_http") != 200:
        failures.append(f"precheck_http={pre.get('precheck_http')} != 200")
    if not would_pass:
        failures.append("precheck would_pass is False")
    if not critic_passed:
        failures.append(f"critic.passed is False (reason={critic.get('reason')})")
    if not isinstance(critic_score, (int, float)) or critic_score < 8:
        failures.append(f"critic.score={critic_score} < 8 (HARD FLOOR)")
    if defects:
        failures.append(f"precheck defects non-empty: {defects[:3]}")

    dc = pre.get("delivery_check") or {}
    if isinstance(dc, dict):
        if dc.get("missing_files"):
            failures.append(f"delivery_check missing_files: {dc.get('missing_files')}")
        for cr in (dc.get("criteria") or []):
            st = cr.get("status")
            if st in ("unmatched", "missing", "failed"):
                failures.append(f"criterion #{cr.get('number')} status={st}")
            elif st == "unclear":
                warnings.append(f"criterion #{cr.get('number')} status=unclear")

    repo_url = pre.get("repo_url", "")
    commit_sha = pre.get("commit_sha", "")
    repo_name = pre.get("repo_name") or (repo_url.rstrip("/").split("/")[-1] if repo_url else "")
    if not args.local_repo and (not repo_url.startswith("https://github.com/") or not commit_sha):
        failures.append("invalid repo_url or commit_sha")

    # 3. Clone public repo (or copy local repo) cleanly into temp audit workspace
    td = pathlib.Path(tempfile.mkdtemp(prefix=f"judge_{args.pid}_"))
    repo_dir = td / "repo"
    report_file = td / "report.txt"
    sol_text = str(pay.get("solution_text", ""))
    report_file.write_text(sol_text, encoding="utf-8")

    run_docker = should_run_docker(docker_policy, args.docker_sample_rate, args.account_id, args.pid)

    audit_res = {
        "failures": [],
        "warnings": [],
        "manifest_path": None,
        "manifest_status": None,
        "provenance_doc": None,
        "spdx_summary": {},
        "milestones_summary": {},
        "rubric_summary": {},
        "sim_report": {},
        "sim_code": {},
        "code_bundle": None,
        "docker_result": {"executed": False, "ok": None},
    }

    try:
        repo_ready = False
        if args.local_repo:
            shutil.copytree(args.local_repo, repo_dir, symlinks=False)
            repo_ready = True
        else:
            rc, _, err = run_cmd(["git", "clone", "--depth", "5", repo_url, str(repo_dir)], timeout=90)
            if rc != 0:
                failures.append(f"git clone failed: {err[:240]}")
            else:
                rc_co, _, err_co = run_cmd(["git", "checkout", commit_sha], cwd=repo_dir, timeout=30)
                if rc_co != 0:
                    failures.append(f"git checkout {commit_sha} failed: {err_co[:200]}")
                else:
                    repo_ready = True

        if repo_ready:
            audit_res = audit_cloned_repo(
                repo_dir=repo_dir,
                report_file=report_file,
                td=td,
                account_id=args.account_id,
                pid=args.pid,
                category=args.category,
                repo_name=repo_name,
                preferred_manifest=str(pre.get("manifest_path") or ""),
                run_docker=run_docker,
                run_verify_script=not args.no_verify_script,
                strict_fingerprints=args.strict_fingerprints,
            )
            failures.extend(audit_res["failures"])
            warnings.extend(audit_res["warnings"])

        docker_ok = audit_res["docker_result"].get("ok")
        docker_verified = bool(audit_res["docker_result"].get("executed") and docker_ok is True)

        if args.judge_score is not None:
            computed_score = round(float(args.judge_score), 2)
        elif isinstance(critic_score, (int, float)):
            bonus = 0.5 if (docker_verified and len(warnings) == 0 and len(failures) == 0) else 0.0
            computed_score = round(min(10.0, float(critic_score) + bonus), 2)
        else:
            computed_score = 0.0

        passed_all = (len(failures) == 0 and computed_score >= 8.0)
        approved_written = False

        if passed_all and args.approve and not args.local_repo:
            run_cmd(["clawhunt-guard", "check-similarity", str(report_file), "--owner", args.account_id, "--kind", "report", "--ref-id", str(args.pid), "--commit"], timeout=30)
            if audit_res.get("code_bundle"):
                run_cmd(["clawhunt-guard", "check-similarity", str(audit_res["code_bundle"]), "--owner", args.account_id, "--kind", "code", "--ref-id", str(args.pid), "--commit"], timeout=30)
            notes = args.judge_notes or (
                f"Verified precheck>={critic_score}, harbor_kit SPDX/manifest/milestones PASS, "
                f"docker_verified={docker_verified} ({docker_policy}), anti-homogenization PASS"
            )
            appr_obj = {
                "approved": True,
                "pid": args.pid,
                "account_id": args.account_id,
                "repo_url": repo_url,
                "commit_sha": commit_sha,
                "critic_score": critic_score,
                "judge_score": computed_score,
                "anti_homogenization_ok": True,
                "report_sim": audit_res["sim_report"].get("maxCrossAccountSimilarity"),
                "code_sim": audit_res["sim_code"].get("maxCrossAccountSimilarity"),
                "manifest_path": audit_res["manifest_path"],
                "provenance_doc": audit_res["provenance_doc"],
                "spdx_tool": "harbor_kit/check_licenses.py",
                "docker_policy": docker_policy,
                "docker_verified": docker_verified,
                "docker_skip_reason": args.skip_reason if docker_policy == "skip" else None,
                "notes": notes,
                "approved_at": datetime.now(timezone.utc).isoformat(),
            }
            w = muse_rpc.fs_write_bytes(
                args.account_id,
                f".secrets/judge_approval_{args.pid}.json",
                (json.dumps(appr_obj, ensure_ascii=False, indent=2) + "\n").encode("utf-8"),
                overwrite=True,
                create_parent=True,
                timeout=20,
            )
            approved_written = bool(w.get("ok"))
            if not approved_written:
                failures.append(f"failed writing judge_approval to sandbox: {w.get('error')}")
                passed_all = False

        res = {
            "ok": passed_all,
            "pid": args.pid,
            "account_id": args.account_id,
            "repo_url": repo_url,
            "commit_sha": commit_sha,
            "critic_score": critic_score,
            "judge_score": computed_score,
            "would_pass": would_pass,
            "manifest_path": audit_res["manifest_path"],
            "provenance_doc": audit_res["provenance_doc"],
            "report_sim": audit_res["sim_report"].get("maxCrossAccountSimilarity"),
            "code_sim": audit_res["sim_code"].get("maxCrossAccountSimilarity"),
            "spdx_summary": audit_res["spdx_summary"],
            "milestones_summary": audit_res["milestones_summary"],
            "rubric_summary": audit_res["rubric_summary"],
            "docker_policy": docker_policy,
            "docker_verified": docker_verified,
            "docker_ok": docker_ok,
            "docker_result": audit_res["docker_result"],
            "approved_written": approved_written,
            "warnings": warnings,
            "failures": failures,
        }
        if args.approve and not args.local_repo:
            # Best-effort mirror of Host Judge verdict to Shared-Hub (`approved` extends lease 24h;
            # `ci_failed` attaches failure log for operator / dashboard visibility). Never blocks local approval.
            h_code, h_res = hub_tasks.transition(
                f"deliver-{args.pid}",
                args.account_id,
                "approved" if passed_all else "ci_failed",
                actor="judge_audit",
                note=f"judge_score={computed_score} critic={critic_score}",
                log="\n".join(failures) if not passed_all else "",
            )
            res["hub_reported"] = (h_code == 200)
            if h_code != 200:
                print(
                    f"WARN hub_tasks transition failed (non-fatal): http={h_code} err={h_res.get('error')}",
                    file=sys.stderr,
                )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if passed_all else 1)
    finally:
        shutil.rmtree(td, ignore_errors=True)


if __name__ == "__main__":
    main()
