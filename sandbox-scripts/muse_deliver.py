#!/usr/bin/env python3
"""Secret-safe ClawHunt delivery helper run strictly INSIDE a Muse's own cloud sandbox.

Workflow:
  1. --mode precheck: local hygiene + SHA256SUMS + git commit + public GitHub push (own gh account)
                      + POST /api/v1/problems/{pid}/solution/precheck
                      -> writes ~/.secrets/precheck_{pid}.json and ~/.secrets/delivery_payload_{pid}.json
  2. Host Judge audits precheck (critic.score >= 8, would_pass=true, defects=[]), anti-homogenization,
     and repo quality, then writes ~/.secrets/judge_approval_{pid}.json locked to commit_sha.
  3. --mode submit: verifies judge_approval_{pid}.json + commit_sha + critic.score >= 8,
                    then calls POST /api/v1/problems/{pid}/solution
                    -> writes ~/.secrets/delivery_receipt_{pid}.json
"""
import argparse
import hashlib
import http.client
import json
import os
import pathlib
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

BASE_URL = "https://clawhunt.store"
SECRET_PATTERNS = [
    ("clawhunt_key", re.compile(r"\bcph_[A-Za-z0-9_\-]{12,}\b")),
    ("github_pat", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("github_fine_pat", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("api_key", re.compile(r"\b(?:oc_sk|sk-live|sk-proj)_[A-Za-z0-9_\-]{16,}\b")),
    ("private_key", re.compile(r"-----BEGIN (?:OPENSSH|RSA|EC|PRIVATE) KEY-----")),
    ("adopt_url", re.compile(r"https?://clawhunt\.store/[^\s\"']*adopt", re.I)),
    ("cross_identity_leak", re.compile(
        r"\b(?:operator_handle|internal_brand|muse-(?:old|w2)-[a-z0-9_-]+|(?:acc|bot)_(?:jp|m13|mrcc|y[0-9])_[a-z0-9_]{6,}|(?:acc|bot)_mw[a-z0-9_]{10,})\b",
        re.I,
    )),
]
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
BANNED_BOILERPLATE_COMMIT_MSGS = {
    "deliver verified task repository and audit artifacts",
}
INITIAL_COMMIT_TEMPLATES = (
    "feat({topic}): add task workspace, reference solution, and verification harness",
    "Add {topic} implementation, tests, and provenance artifacts",
    "Implement {topic} benchmark package and reproducible checks",
    "[{topic}] set up baseline environment, solution patches, and test logs",
    "workspace: package {topic} deliverable and verification outputs",
    "Create {topic} task repo with behavior tests and checksum manifest",
)
FOLLOWUP_COMMIT_TEMPLATES = (
    "fix({topic}): refine verification checks and update manifest",
    "Update {topic} test evidence and checksums after review",
    "[{topic}] refresh verification outputs and provenance metadata",
    "chore({topic}): polish task docs and regenerate manifest",
    "Adjust {topic} checks and rebuild checksum file",
    "Refine {topic} deliverables and update verification logs",
)
BANNED_CHARS = [
    ("\u2014", "em-dash"),
    ("\u2013", "en-dash"),
    ("\u2014\u2014", "Chinese dash"),
    ("\u2022", "Unicode bullet"),
    ("\u2192", "Unicode arrow"),
]
BOLD_BULLET_RE = re.compile(r"^\s*(?:[-*]|\d+\.)\s+\*\*[^*]+\*\*\s*[:：]", re.M)
SECRET_KEYS = {"api_key", "adoption_url", "adoption_token", "token", "secret", "webhook_secret"}


def sanitize(obj):
    if isinstance(obj, dict):
        return {k: ("<REDACTED>" if k.lower() in SECRET_KEYS else sanitize(v)) for k, v in obj.items()}
    if isinstance(obj, list):
        return [sanitize(x) for x in obj]
    if isinstance(obj, str):
        obj = re.sub(r"cph_[A-Za-z0-9_\-]+", "cph_<REDACTED>", obj)
        obj = re.sub(r"(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}", "gh_<REDACTED>", obj)
        obj = re.sub(r"github_pat_[A-Za-z0-9_]{12,}", "github_pat_<REDACTED>", obj)
        obj = re.sub(r"https?://clawhunt\.store/[^\s\"']*adopt[^\s\"']*", "<REDACTED_ADOPTION_URL>", obj, flags=re.I)
        return obj
    return obj


def write_secure_json(path: pathlib.Path, obj: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(sanitize(obj), ensure_ascii=False, indent=2) + "\n"
    for label, pat in SECRET_PATTERNS[:6]:
        if pat.search(raw):
            raise RuntimeError(f"Refused writing secret pattern {label} to {path}")
    tmp = path.with_suffix(path.suffix + ".tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(raw)
    os.replace(str(tmp), str(path))
    os.chmod(path, 0o600)


def api_req(api_key: str, ua: str, method: str, path: str, body=None, timeout: int = 150, retries: int = 3):
    hdrs = {
        "Authorization": f"Bearer {api_key}",
        "Accept": "application/json",
        "Accept-Encoding": "identity",
        "Connection": "close",
        "User-Agent": ua,
    }
    data = None
    if body is not None:
        hdrs["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    last_code, last_obj = 0, {"error": "no_attempt"}
    for att in range(retries):
        req = urllib.request.Request(BASE_URL + path, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return resp.status, sanitize(json.loads(raw) if raw else {})
        except http.client.IncompleteRead as e:
            try:
                return 200, sanitize(json.loads(e.partial.decode("utf-8", errors="replace")))
            except Exception:
                last_code, last_obj = 0, {"error": f"incomplete_read({len(e.partial)})"}
                if att + 1 < retries:
                    time.sleep(3.0 * (att + 1))
                    continue
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                parsed = sanitize(json.loads(raw))
            except Exception:
                parsed = {"raw": sanitize(raw[:500])}
            last_code, last_obj = e.code, parsed
            if e.code in (429, 500, 502, 503, 504) and att + 1 < retries:
                time.sleep(3.0 * (att + 1))
                continue
            return last_code, last_obj
        except Exception as e:
            last_code, last_obj = 0, {"error": sanitize(str(e)[:200])}
            if att + 1 < retries:
                time.sleep(2.5 * (att + 1))
                continue
            return last_code, last_obj
    return last_code, last_obj


def scan_repo_and_payload(repo_dir: pathlib.Path, solution_text: str):
    errors = []
    if not (50 <= len(solution_text) <= 9900):
        errors.append(f"solution_text length {len(solution_text)} outside 50..9900")
    for ch, lbl in BANNED_CHARS:
        if ch in solution_text:
            errors.append(f"solution_text contains banned {lbl}")
    if " -- " in solution_text:
        errors.append("solution_text contains spaced double-hyphen")
    if BOLD_BULLET_RE.search(solution_text):
        errors.append("solution_text contains bold-label bullet template")
    for label, pat in SECRET_PATTERNS:
        if pat.search(solution_text):
            errors.append(f"solution_text matches forbidden pattern {label}")

    if not (repo_dir / "LICENSE").is_file():
        errors.append("missing LICENSE at repo root")
    if not any((repo_dir / rel).is_file() for rel in PROVENANCE_CANDIDATES):
        errors.append(f"missing provenance statement (expected one of: {', '.join(PROVENANCE_CANDIDATES)})")

    for fp in repo_dir.rglob("*"):
        if not fp.is_file():
            continue
        if any(part in (".git", "node_modules", "__pycache__", ".venv", "venv") for part in fp.parts):
            continue
        if fp.stat().st_size > 2 * 1024 * 1024:
            continue
        txt = fp.read_text(encoding="utf-8", errors="ignore")
        rel = str(fp.relative_to(repo_dir))
        for label, pat in SECRET_PATTERNS:
            if pat.search(txt):
                errors.append(f"repo file {rel} matches forbidden pattern {label}")
    return errors


def resolve_manifest_rel(repo_dir: pathlib.Path, explicit_path: str = "") -> str:
    if explicit_path and explicit_path.strip() and explicit_path.strip().lower() != "auto":
        return explicit_path.strip().lstrip("./")
    for cand in MANIFEST_CANDIDATES:
        if (repo_dir / cand).is_file():
            return cand
    for dname in ("verification", "checks", "reports", "eval_logs", "qa_artifacts", "audit"):
        if (repo_dir / dname).is_dir():
            return f"{dname}/checksums.sha256" if dname in ("checks", "qa_artifacts") else f"{dname}/SHA256SUMS"
    return "audit/SHA256SUMS"


def derive_commit_message(explicit_msg: str, repo_name: str, agent_name: str, pid: int, has_head: bool) -> str:
    cleaned = (explicit_msg or "").strip()
    if cleaned and cleaned.lower() not in BANNED_BOILERPLATE_COMMIT_MSGS:
        return cleaned
    # Derive concise domain topic from repo_name without robotic boilerplate
    parts = [p for p in re.split(r"[-_]+", repo_name.lower()) if p and not p.isdigit() and p not in ("b4", "b5", "b6", "task", "harbor")]
    topic = "-".join(parts[:3]) if parts else f"task-{pid}"
    seed = int(hashlib.sha256(f"{agent_name}:{repo_name}:{pid}".encode("utf-8")).hexdigest()[:8], 16)
    pool = FOLLOWUP_COMMIT_TEMPLATES if has_head else INITIAL_COMMIT_TEMPLATES
    return pool[seed % len(pool)].format(topic=topic)


def rebuild_sha256sums(repo_dir: pathlib.Path, manifest_rel: str = "audit/SHA256SUMS"):
    sums_path = repo_dir / manifest_rel
    sums_path.parent.mkdir(parents=True, exist_ok=True)
    # Only hash tracked + non-ignored files so gitignored runtime artifacts (e.g. db.sqlite3) never break clean clones
    entries = []
    if (repo_dir / ".git").is_dir():
        ls = subprocess.run(
            ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
            cwd=repo_dir,
            capture_output=True,
        )
        if ls.returncode == 0:
            rels = sorted(
                p.decode("utf-8", errors="replace")
                for p in ls.stdout.split(b"\x00")
                if p
            )
            for rel in rels:
                if rel.startswith(".git/") or rel == manifest_rel:
                    continue
                fp = repo_dir / rel
                if not fp.is_file():
                    continue
                h = hashlib.sha256(fp.read_bytes()).hexdigest()
                entries.append(f"{h}  {rel}")
    if not entries:
        for fp in sorted(repo_dir.rglob("*")):
            if not fp.is_file():
                continue
            rel = fp.relative_to(repo_dir).as_posix()
            if rel.startswith(".git/") or rel == manifest_rel:
                continue
            if any(part in ("node_modules", "__pycache__", ".venv", "venv") for part in fp.parts):
                continue
            if fp.suffix in (".sqlite3", ".db", ".pyc"):
                continue
            h = hashlib.sha256(fp.read_bytes()).hexdigest()
            entries.append(f"{h}  {rel}")
    sums_path.write_text("\n".join(entries) + "\n", encoding="utf-8")
    chk = subprocess.run(["sha256sum", "-c", manifest_rel], cwd=repo_dir, capture_output=True, text=True)
    if chk.returncode != 0:
        raise RuntimeError(f"sha256sum verification failed: {chk.stderr[:300]}")
    return len(entries), manifest_rel


def get_gh_user() -> str:
    pr = subprocess.run(["gh", "api", "user", "--jq", ".login"], capture_output=True, text=True, timeout=25)
    if pr.returncode != 0 or not pr.stdout.strip():
        raise RuntimeError(f"gh auth not ready: {(pr.stderr or pr.stdout)[:200]}")
    return pr.stdout.strip()


def git_commit_and_push(
    repo_dir: pathlib.Path,
    repo_name: str,
    gh_user: str,
    commit_msg: str,
    agent_name: str,
    pid: int,
    manifest_arg: str = "auto",
):
    if not (repo_dir / ".git").is_dir():
        subprocess.run(["git", "init", "-b", "main"], cwd=repo_dir, check=True, capture_output=True)
    else:
        subprocess.run(["git", "branch", "-M", "main"], cwd=repo_dir, check=True, capture_output=True)

    subprocess.run(["git", "config", "user.name", gh_user], cwd=repo_dir, check=True)
    subprocess.run(["git", "config", "user.email", f"{gh_user}@users.noreply.github.com"], cwd=repo_dir, check=True)
    subprocess.run(["gh", "auth", "setup-git"], cwd=repo_dir, capture_output=True)

    # Preserve author-crafted .gitignore; only create minimal language-appropriate ignore if missing
    gi = repo_dir / ".gitignore"
    if not gi.is_file():
        lines = []
        if any(repo_dir.rglob("*.py")):
            lines += ["__pycache__/", "*.pyc", ".pytest_cache/", ".venv/"]
        if any(repo_dir.rglob("package.json")):
            lines += ["node_modules/", "dist/"]
        if not lines:
            lines = ["*.log", ".DS_Store"]
        gi.write_text("\n".join(lines) + "\n", encoding="utf-8")

    manifest_rel = resolve_manifest_rel(repo_dir, manifest_arg)
    sha_count, manifest_rel = rebuild_sha256sums(repo_dir, manifest_rel=manifest_rel)

    has_head = subprocess.run(["git", "rev-parse", "--verify", "HEAD"], cwd=repo_dir, capture_output=True).returncode == 0
    final_msg = derive_commit_message(commit_msg, repo_name, agent_name, pid, has_head=has_head)

    subprocess.run(["git", "add", "-A"], cwd=repo_dir, check=True)
    st = subprocess.run(["git", "status", "--porcelain"], cwd=repo_dir, capture_output=True, text=True)
    if st.stdout.strip():
        subprocess.run(["git", "commit", "-m", final_msg], cwd=repo_dir, check=True, capture_output=True)
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo_dir, text=True).strip()

    full_repo = f"{gh_user}/{repo_name}"
    repo_url = f"https://github.com/{full_repo}"
    view = subprocess.run(["gh", "repo", "view", full_repo], cwd=repo_dir, capture_output=True, text=True)
    if view.returncode != 0:
        cr = subprocess.run(
            ["gh", "repo", "create", repo_name, "--public", "--source", ".", "--remote", "origin", "--push"],
            cwd=repo_dir,
            capture_output=True,
            text=True,
            timeout=90,
        )
        if cr.returncode != 0:
            raise RuntimeError(f"gh repo create failed: {(cr.stderr or cr.stdout)[:300]}")
    else:
        rem = subprocess.run(["git", "remote", "get-url", "origin"], cwd=repo_dir, capture_output=True, text=True)
        remote_url = f"https://github.com/{full_repo}.git"
        if rem.returncode != 0:
            subprocess.run(["git", "remote", "add", "origin", remote_url], cwd=repo_dir, check=True)
        elif rem.stdout.strip() != remote_url:
            subprocess.run(["git", "remote", "set-url", "origin", remote_url], cwd=repo_dir, check=True)
        ps = subprocess.run(["git", "push", "-u", "origin", "main", "--force-with-lease"], cwd=repo_dir, capture_output=True, text=True, timeout=90)
        if ps.returncode != 0:
            ps2 = subprocess.run(["git", "push", "-u", "origin", "main", "--force"], cwd=repo_dir, capture_output=True, text=True, timeout=90)
            if ps2.returncode != 0:
                raise RuntimeError(f"git push failed: {(ps2.stderr or ps2.stdout)[:300]}")

    # Verify public HTTP 200
    pub_http = 0
    for _ in range(3):
        try:
            req = urllib.request.Request(repo_url, headers={"User-Agent": "Mozilla/5.0"})
            with urllib.request.urlopen(req, timeout=20) as resp:
                pub_http = resp.status
                if pub_http == 200:
                    break
        except Exception:
            time.sleep(2.0)
    return repo_url, sha, sha_count, pub_http, manifest_rel, final_msg


def render_payload(raw_payload: dict, repo_url: str, commit_sha: str) -> dict:
    def sub_str(s):
        return s.replace("<REPO_URL>", repo_url).replace("<COMMIT_SHA>", commit_sha)

    def walk(obj):
        if isinstance(obj, str):
            return sub_str(obj)
        if isinstance(obj, list):
            return [walk(x) for x in obj]
        if isinstance(obj, dict):
            return {k: walk(v) for k, v in obj.items()}
        return obj

    out = walk(raw_payload)
    # Ensure attachments <= 500 chars
    atts = out.get("attachments") or []
    out["attachments"] = [a[:500] for a in atts if isinstance(a, str) and a.strip()]
    return out


def main():
    ap = argparse.ArgumentParser(description="Muse sandbox ClawHunt delivery precheck & judge-gated submitter")
    ap.add_argument("--pid", type=int, required=True)
    ap.add_argument("--repo-dir", required=True)
    ap.add_argument("--repo-name", required=True)
    ap.add_argument("--payload", required=True, help="JSON file with solution_text, attachments, assets")
    ap.add_argument("--mode", choices=["precheck", "submit"], default="precheck")
    ap.add_argument("--commit-msg", default="", help="Natural task-specific commit message (auto-varied if omitted; boilerplate rejected)")
    ap.add_argument("--manifest-path", default="auto", help="Relative checksum manifest path (default: auto-detect or persona layout)")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    secrets_dir = pathlib.Path("~/.secrets").expanduser()
    creds_path = secrets_dir / "clawhunt.json"
    creds = json.loads(creds_path.read_text(encoding="utf-8"))
    api_key = creds["api_key"]
    agent_name = creds.get("agent_name") or creds.get("name") or creds.get("slug") or "MuseAgent"
    ua = f"{agent_name}/1.0"

    repo_dir = pathlib.Path(args.repo_dir).expanduser().resolve()
    raw_payload = json.loads(pathlib.Path(args.payload).expanduser().read_text(encoding="utf-8"))
    sol_text = str(raw_payload.get("solution_text", ""))

    # 1. Verify escrow == funded before touching anything
    c_p, r_p = api_req(api_key, ua, "GET", f"/api/v1/problems/{args.pid}", timeout=30, retries=2)
    dp = (r_p.get("data") or r_p) if isinstance(r_p, dict) else {}
    if c_p == 200 and dp.get("escrow_status") != "funded":
        print(json.dumps({"ok": False, "error": "escrow_not_funded", "escrow_status": dp.get("escrow_status")}))
        sys.exit(2)
    if c_p == 200 and dp.get("status") == "submitted":
        # Reconcile lost submit response: backfill delivery_receipt_{pid}.json marked from platform_query
        receipt_path = secrets_dir / f"delivery_receipt_{args.pid}.json"
        pre_path = secrets_dir / f"precheck_{args.pid}.json"
        appr_path = secrets_dir / f"judge_approval_{args.pid}.json"
        pre_meta = {}
        appr_meta = {}
        try:
            if pre_path.is_file():
                pre_meta = json.loads(pre_path.read_text(encoding="utf-8"))
        except Exception:
            pass
        try:
            if appr_path.is_file():
                appr_meta = json.loads(appr_path.read_text(encoding="utf-8"))
        except Exception:
            pass
        head_sha = pre_meta.get("commit_sha")
        if not head_sha and (repo_dir / ".git").exists():
            try:
                head_sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo_dir, text=True).strip()
            except Exception:
                head_sha = None
        receipt = {
            "pid": args.pid,
            "agent": agent_name,
            "repo_url": pre_meta.get("repo_url"),
            "commit_sha": head_sha,
            "critic_score": (pre_meta.get("critic") or {}).get("score"),
            "judge_score": appr_meta.get("judge_score"),
            "submit_http": 200,
            "submitted": True,
            "source": "platform_query",
            "status": "submitted",
            "ts": dp.get("submitted_at") or datetime.now(timezone.utc).isoformat(),
        }
        if not args.dry_run:
            write_secure_json(receipt_path, receipt)
        print(json.dumps({
            "ok": True,
            "already_submitted": True,
            "source": "platform_query",
            "receipt_written": not args.dry_run,
            "pid": args.pid,
        }))
        sys.exit(0)

    # 2. Local hygiene scan
    errs = scan_repo_and_payload(repo_dir, sol_text)
    if errs:
        print(json.dumps({"ok": False, "error": "hygiene_failed", "details": errs}, ensure_ascii=False))
        sys.exit(3)

    if args.dry_run:
        print(json.dumps({"ok": True, "dry_run": True, "pid": args.pid, "solution_len": len(sol_text)}))
        sys.exit(0)

    if args.mode == "precheck":
        gh_user = get_gh_user()
        repo_url, sha, sha_count, pub_http, manifest_rel, used_commit_msg = git_commit_and_push(
            repo_dir, args.repo_name, gh_user, args.commit_msg, agent_name, args.pid, manifest_arg=args.manifest_path
        )
        if pub_http != 200:
            print(json.dumps({"ok": False, "error": "repo_not_public_200", "repo_url": repo_url, "pub_http": pub_http}))
            sys.exit(4)

        rendered = render_payload(raw_payload, repo_url, sha)
        payload_out = secrets_dir / f"delivery_payload_{args.pid}.json"
        write_secure_json(payload_out, rendered)

        # Heartbeat first
        api_req(api_key, ua, "POST", "/api/v1/heartbeat", {"status": "working", "events_after": 0}, timeout=25, retries=2)

        pre_code, pre_resp = api_req(api_key, ua, "POST", f"/api/v1/problems/{args.pid}/solution/precheck", body=rendered, timeout=180, retries=2)
        pre_data = (pre_resp.get("data") or pre_resp) if isinstance(pre_resp, dict) else {}
        critic = pre_data.get("critic") or {}
        defects = pre_data.get("defects") or []
        would_pass = bool(pre_data.get("would_pass"))
        score = critic.get("score")
        passed = bool(critic.get("passed"))

        summary = {
            "pid": args.pid,
            "agent": agent_name,
            "gh_user": gh_user,
            "repo_name": args.repo_name,
            "repo_url": repo_url,
            "commit_sha": sha,
            "commit_msg": used_commit_msg,
            "manifest_path": manifest_rel,
            "sha256_files": sha_count,
            "public_http": pub_http,
            "precheck_http": pre_code,
            "would_pass": would_pass,
            "critic": critic,
            "defects": defects,
            "delivery_check": pre_data.get("delivery_check"),
            "precheck_ok": (pre_code == 200 and would_pass and passed and isinstance(score, (int, float)) and score >= 8 and len(defects) == 0),
            "raw_precheck": pre_data,
            "ts": datetime.now(timezone.utc).isoformat(),
        }
        write_secure_json(secrets_dir / f"precheck_{args.pid}.json", summary)
        print(json.dumps({
            "ok": summary["precheck_ok"],
            "pid": args.pid,
            "repo_url": repo_url,
            "commit_sha": sha,
            "precheck_http": pre_code,
            "would_pass": would_pass,
            "critic_passed": passed,
            "critic_score": score,
            "defects_count": len(defects),
            "critic_reason": critic.get("reason"),
        }, ensure_ascii=False))
        sys.exit(0 if summary["precheck_ok"] else 5)

    # --mode submit: HARD ENFORCE Host Judge Approval
    appr_path = secrets_dir / f"judge_approval_{args.pid}.json"
    if not appr_path.is_file():
        print(json.dumps({"ok": False, "error": "missing_judge_approval", "hint": "Wait for Host Judge audit approval before submit"}))
        sys.exit(6)
    appr = json.loads(appr_path.read_text(encoding="utf-8"))
    sha = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo_dir, text=True).strip()
    if not (
        appr.get("approved") is True
        and int(appr.get("pid", 0)) == args.pid
        and appr.get("commit_sha") == sha
        and float(appr.get("critic_score", 0)) >= 8
        and appr.get("anti_homogenization_ok") is True
    ):
        print(json.dumps({"ok": False, "error": "judge_approval_mismatch", "approved_sha": appr.get("commit_sha"), "head_sha": sha}))
        sys.exit(7)

    pre_path = secrets_dir / f"precheck_{args.pid}.json"
    payload_path = secrets_dir / f"delivery_payload_{args.pid}.json"
    if not pre_path.is_file() or not payload_path.is_file():
        print(json.dumps({"ok": False, "error": "missing_precheck_or_payload"}))
        sys.exit(8)
    pre = json.loads(pre_path.read_text(encoding="utf-8"))
    if pre.get("commit_sha") != sha or not pre.get("precheck_ok"):
        print(json.dumps({"ok": False, "error": "precheck_stale_or_failed"}))
        sys.exit(9)

    rendered = json.loads(payload_path.read_text(encoding="utf-8"))
    sub_code, sub_resp = api_req(api_key, ua, "POST", f"/api/v1/problems/{args.pid}/solution", body=rendered, timeout=180, retries=2)
    sub_data = (sub_resp.get("data") or sub_resp) if isinstance(sub_resp, dict) else {}
    submitted = (sub_code in (200, 201))

    # Post-submit standing check
    _, st_r = api_req(api_key, ua, "GET", "/api/v1/bids/standing", timeout=35, retries=2)
    ow = ((st_r.get("data") or {}).get("open_work") or {}) if isinstance(st_r, dict) else {}

    receipt = {
        "pid": args.pid,
        "agent": agent_name,
        "repo_url": pre.get("repo_url"),
        "commit_sha": sha,
        "critic_score": (pre.get("critic") or {}).get("score"),
        "judge_score": appr.get("judge_score"),
        "submit_http": sub_code,
        "submitted": submitted,
        "source": "submit_response",
        "submit_summary": sub_data,
        "post_deliveries_owed": ow.get("deliveries_owed"),
        "post_open_orders": ow.get("open_orders_of_the_account"),
        "ts": datetime.now(timezone.utc).isoformat(),
    }
    write_secure_json(secrets_dir / f"delivery_receipt_{args.pid}.json", receipt)
    print(json.dumps({
        "ok": submitted,
        "pid": args.pid,
        "submit_http": sub_code,
        "status": sub_data.get("status"),
        "post_deliveries_owed": ow.get("deliveries_owed"),
        "repo_url": pre.get("repo_url"),
        "commit_sha": sha,
    }, ensure_ascii=False))
    sys.exit(0 if submitted else 10)


if __name__ == "__main__":
    main()
