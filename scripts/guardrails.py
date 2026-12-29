#!/usr/bin/env python3
"""Config-driven deterministic guardrails: claim locks, proxy isolation, secret scan, bid validation, anti-homogenization similarity gate, and stagger pacing."""
import argparse, fcntl, hashlib, json, os, pathlib, random, re, sys, time, urllib.parse, urllib.request

GENERIC_SECRET_PATTERNS = [
    ("github_pat", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("github_fine_pat", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b")),
    ("api_secret_key", re.compile(r"\b(?:cph|oc_sk|sk-live|sk-proj)_[A-Za-z0-9_-]{16,}\b")),
    ("private_key", re.compile(r"-----BEGIN (?:OPENSSH|RSA|EC|PRIVATE) KEY-----")),
]

FORBIDDEN_CHARS = [
    ("\u2014", "em-dash"),
    ("\u2013", "en-dash"),
    ("\u2014\u2014", "Chinese dash"),
    ("\u2022", "Unicode bullet"),
    ("\u2192", "Unicode arrow"),
]
BOLD_BULLET_RE = re.compile(r"^\s*(?:[-*]|\d+\.)\s+\*\*[^*]+\*\*\s*[:：]", re.M)
PLACEHOLDER_RE = re.compile(r"^\s*(?:\[|\(|【)?\s*(?:placeholder|占位|lorem ipsum|todo\b)", re.I)
DIR_RE = re.compile(r"\(([a-z0-9][a-z0-9_\-]{4,}/)\)")
PRECHECK_FORBID_WORDS_RE = re.compile(r"\b(?:secrets|forbidden|credentials)\b", re.I)
MUTATION_RE = re.compile(r"\b(?:mutmut|mutation[ _-]test(?:ing)?|mutants?)\b", re.I)

SCOPE_LIMITS = {
    "deliverables": 1500,
    "format": 300,
    "exclusions": 1000,
    "materials": 1000,
    "timeline": 300,
    "evidence": 1000,
}

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
DEFAULT_CONFIG = SCRIPT_DIR.parent / "config" / "guardrails.json"
DEFAULT_ENV_FILE = pathlib.Path(os.environ.get("BOTARK_ENV_FILE", "/opt/botark-cloud/.env"))


def _read_env_file(path: pathlib.Path = DEFAULT_ENV_FILE) -> dict:
    env = {}
    if not path.is_file():
        return env
    try:
        for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            env[k.strip()] = v.strip()
    except Exception:
        pass
    return env


def _shared_hub_cfg():
    file_env = _read_env_file()
    base = (os.environ.get("SHARED_HUB_URL") or file_env.get("SHARED_HUB_URL") or "http://127.0.0.1:18790").rstrip("/")
    token = os.environ.get("SHARED_TOKEN") or file_env.get("SHARED_TOKEN") or ""
    return base, token


def mirror_to_shared_hub(cfg, action: str, task_id: str, owner: str = "", status: str = "", ttl_min: int = 90, note: str = "", force: bool = False):
    """Best-effort non-blocking mirror to shared-hub (18790) so claims & SSE stay visible on dashboard.
    Never fails or delays local atomic flock claims if shared-hub is unreachable."""
    if os.environ.get("GUARDRAILS_MIRROR_SHARED_HUB", "1").strip() in ("0", "false", "no"):
        return False
    # Skip mirroring when running isolated tests against /tmp state files unless SHARED_HUB_URL is explicitly overridden
    state_str = str(cfg.get("state_file") or "")
    if state_str.startswith("/tmp/") and not os.environ.get("SHARED_HUB_URL"):
        return False
    base, token = _shared_hub_cfg()
    if not token:
        return False

    def _req(method: str, path: str, body=None):
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
        data = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode("utf-8")
        req = urllib.request.Request(f"{base}{path}", data=data, headers=headers, method=method)
        with urllib.request.urlopen(req, timeout=3) as resp:
            resp.read()

    try:
        if action == "claim":
            _req(
                "POST",
                "/claims",
                {
                    "task_id": task_id,
                    "agent": owner,
                    "title": note or f"ClawHunt {task_id}",
                    "group": "fleet",
                    "ttl_minutes": max(5, min(1440, int(ttl_min))),
                    "force": bool(force),
                },
            )
        elif action == "release":
            if status == "submitted":
                _req(
                    "POST",
                    "/claims/done",
                    {
                        "task_id": task_id,
                        "agent": owner or "clawhunt-host",
                        "result": note or "submitted",
                        "group": "fleet",
                        "allow_unclaimed": True,
                    },
                )
            else:
                q = urllib.parse.urlencode({"task_id": task_id})
                _req("DELETE", f"/claims?{q}")
        _req(
            "POST",
            "/api/clawhunt/notify",
            {
                "event": f"claim_{action}",
                "task_id": task_id,
                "owner": owner,
                "status": status or ("active" if action == "claim" else "released"),
                "note": note,
                "actor": "clawhunt-guard",
            },
        )
        return True
    except Exception:
        return False

def load_config(config_path):
    fallback = DEFAULT_CONFIG if DEFAULT_CONFIG.exists() else pathlib.Path("/opt/botark-cloud/guardrails.json")
    path = pathlib.Path(config_path or os.environ.get("GUARDRAILS_CONFIG") or fallback)
    cfg = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    state_file = pathlib.Path(os.environ.get("GUARDRAILS_STATE_FILE") or cfg.get("stateFile") or "/tmp/task-claims.json")
    profiles_file = pathlib.Path(os.environ.get("GUARDRAILS_PROFILES_FILE") or cfg.get("profilesFile") or "/srv/muse-shared/.state/account-profiles.json")
    fingerprints_file = pathlib.Path(os.environ.get("GUARDRAILS_FINGERPRINTS_FILE") or cfg.get("fingerprintsFile") or "/srv/muse-shared/.state/bid-fingerprints.json")
    pacing_file = pathlib.Path(os.environ.get("GUARDRAILS_PACING_FILE") or cfg.get("pacingFile") or "/srv/muse-shared/.state/dispatch-pacing.json")
    board_file = pathlib.Path(os.environ.get("GUARDRAILS_BOARD_FILE") or cfg.get("boardFile") or "/srv/muse-shared/.state/goal_mission_board.json")
    env_hosts = [h.strip() for h in os.environ.get("GUARDRAILS_FORBIDDEN_HOSTS", "").split(",") if h.strip()]
    forbidden_hosts = env_hosts or cfg.get("forbiddenHosts", [])
    port_prefixes = cfg.get("forbiddenProxyPortPrefixes", [])
    extra_patterns = [
        (item["name"], re.compile(item["regex"], re.I))
        for item in cfg.get("extraScanPatterns", [])
        if isinstance(item, dict) and item.get("name") and item.get("regex")
    ]
    return {
        "state_file": state_file,
        "profiles_file": profiles_file,
        "fingerprints_file": fingerprints_file,
        "pacing_file": pacing_file,
        "board_file": board_file,
        "forbidden_hosts": forbidden_hosts,
        "port_prefixes": port_prefixes,
        "max_similarity": float(cfg.get("maxCrossAccountSimilarity", 0.35)),
        "shingle_cap": int(cfg.get("shingleCap", 600)),
        "max_per_kind": int(cfg.get("maxFingerprintsPerKind", 400)),
        "min_global_gap_sec": int(cfg.get("minGlobalDispatchGapSec", 12)),
        "min_owner_gap_sec": int(cfg.get("minOwnerDispatchGapSec", 30)),
        "patterns": GENERIC_SECRET_PATTERNS + extra_patterns,
    }

def with_locked_json(state_file: pathlib.Path, default_factory, fn):
    state_file.parent.mkdir(parents=True, exist_ok=True)
    with open(state_file, "a+", encoding="utf-8") as f:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        f.seek(0)
        raw = f.read().strip()
        data = json.loads(raw) if raw else default_factory()
        now = int(time.time())
        result = fn(data, now)
        f.seek(0)
        f.truncate()
        f.write(json.dumps(data, ensure_ascii=False, indent=2) + "\n")
        f.flush()
        os.fsync(f.fileno())
        return result

def normalize_for_similarity(text: str) -> str:
    # Remove quoted Chinese problem titles/criteria 「...」 and dollar amounts so shared problem wording does not trigger false positives.
    s = re.sub(r"「[^」]{1,120}」", " ", text)
    s = re.sub(r"\$\d+(?:\.\d{1,2})?", " $AMT ", s)
    s = re.sub(r"\b\d+h\b", " NH ", s)
    s = s.lower()
    s = re.sub(r"[^a-z0-9\u4e00-\u9fff]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()

def build_shingles(text: str, k_words: int = 4, k_chars: int = 6, max_shingles: int = 600):
    norm = normalize_for_similarity(text)
    tokens = norm.split()
    shingles = set()
    if len(tokens) >= k_words:
        for i in range(len(tokens) - k_words + 1):
            shingles.add("w:" + " ".join(tokens[i:i + k_words]))
    compact = re.sub(r"\s+", "", norm)
    if len(compact) >= k_chars:
        for i in range(0, len(compact) - k_chars + 1, 2):
            shingles.add("c:" + compact[i:i + k_chars])
    # Store compact bottom-k MinHash sketch (10 hex chars each, capped at max_shingles)
    # Truncating BEFORE comparison guarantees symmetric unbiased Jaccard estimation.
    hashed = sorted({hashlib.sha1(s.encode("utf-8")).hexdigest()[:10] for s in shingles})[:max_shingles]
    opening = hashlib.sha1(norm[:100].encode("utf-8")).hexdigest()[:16] if norm else ""
    return hashed, opening

def jaccard(a_list, b_list, cap: int = 600) -> float:
    """Bottom-k MinHash Jaccard estimator symmetric across truncated and untruncated sketches."""
    a_sorted = sorted(set(a_list))[:cap] if a_list else []
    b_sorted = sorted(set(b_list))[:cap] if b_list else []
    if not a_sorted or not b_sorted:
        return 0.0
    sa, sb = set(a_sorted), set(b_sorted)
    if len(a_sorted) < cap and len(b_sorted) < cap:
        return len(sa & sb) / float(len(sa | sb))
    # Restrict both sets to the common bottom-k hash horizon so length asymmetry cannot distort Jaccard.
    cutoffs = []
    if len(a_sorted) >= cap:
        cutoffs.append(a_sorted[-1])
    if len(b_sorted) >= cap:
        cutoffs.append(b_sorted[-1])
    cutoff = min(cutoffs)
    sa_c = {h for h in sa if h <= cutoff}
    sb_c = {h for h in sb if h <= cutoff}
    union_c = sa_c | sb_c
    if not union_c:
        return 0.0
    return len(sa_c & sb_c) / float(len(union_c))

def build_sibling_identity_patterns(cfg, owner: str = ""):
    """Build owner-aware regexes for OTHER fleet accounts' agent names and GitHub handles."""
    if not owner:
        return []
    owner_low = owner.strip().lower()
    groups = []

    def _add_group(tokens):
        cleaned = {str(t).strip().lower() for t in tokens if isinstance(t, str) and len(str(t).strip()) >= 5}
        if not cleaned:
            return
        # Merge into existing group if any identifier overlaps (e.g. same slug/github_user across board & roster)
        matched = [g for g in groups if g & cleaned]
        if matched:
            merged = set(cleaned)
            for g in matched:
                merged |= g
                groups.remove(g)
            groups.append(merged)
        else:
            groups.append(cleaned)

    board_file = cfg.get("board_file")
    if board_file and board_file.exists():
        try:
            board = json.loads(board_file.read_text(encoding="utf-8"))
            for o in board.get("orders", []):
                _add_group([o.get("accountId"), o.get("slug"), o.get("agent"), o.get("github_user")])
        except Exception:
            pass

    for rrel in ("data/wave1/roster_wave1.json", "data/wave2/roster_19.json"):
        rp = SCRIPT_DIR.parent / rrel
        if not rp.exists():
            continue
        try:
            rd = json.loads(rp.read_text(encoding="utf-8"))
            for slug, info in (rd.get("assignments") or {}).items():
                if not isinstance(info, dict):
                    continue
                _add_group([
                    slug,
                    info.get("accountId"),
                    info.get("account_id"),
                    info.get("bot_id"),
                    info.get("clawhunt_name"),
                    info.get("owner_username"),
                    info.get("agent_name"),
                    info.get("name"),
                    info.get("github_user"),
                ])
        except Exception:
            pass

    own_tokens = {owner_low}
    other_tokens = set()
    for g in groups:
        if owner_low in g:
            own_tokens |= g
        else:
            other_tokens |= g

    other_tokens -= own_tokens
    other_tokens = {t for t in other_tokens if len(t) >= 6 and t not in {"muse-agent", "default"}}
    if not other_tokens:
        return []
    escaped = "|".join(re.escape(t) for t in sorted(other_tokens))
    return [("cross_account_sibling_leak", re.compile(rf"\b(?:{escaped})\b", re.I))]

def load_owner_profile(profiles_file: pathlib.Path, owner: str):
    if not profiles_file.exists():
        return None
    data = json.loads(profiles_file.read_text(encoding="utf-8"))
    return data.get("profiles", {}).get(owner)

def check_similarity_against_store(cfg, owner: str, kind: str, text: str, dirs=None, commit: bool = False, ref_id: str = ""):
    cap = int(cfg.get("shingle_cap", 600))
    max_per_kind = int(cfg.get("max_per_kind", 400))
    shingles, opening = build_shingles(text, max_shingles=cap)
    dirs = sorted(set(dirs or []))
    max_sim = cfg["max_similarity"]

    def op(data, now):
        records = data.setdefault("records", [])
        dir_owners = data.setdefault("dirs", {})
        collisions = []
        dir_conflicts = []
        best_sim = 0.0
        best_owner = None

        for d in dirs:
            prev = dir_owners.get(d)
            if prev and prev.get("owner") != owner:
                dir_conflicts.append({"dir": d, "existingOwner": prev.get("owner"), "refId": prev.get("refId")})

        for rec in records:
            if rec.get("owner") == owner:
                continue
            if rec.get("kind") != kind:
                continue
            sim = jaccard(shingles, rec.get("shingles", []), cap=cap)
            same_open = bool(opening and rec.get("opening") and opening == rec.get("opening"))
            if sim > best_sim:
                best_sim = sim
                best_owner = rec.get("owner")
            if sim > max_sim or same_open:
                collisions.append({
                    "owner": rec.get("owner"),
                    "refId": rec.get("refId", ""),
                    "similarity": round(sim, 4),
                    "identicalOpening": same_open,
                })

        ok = len(collisions) == 0 and len(dir_conflicts) == 0
        if ok and commit:
            records.append({
                "owner": owner,
                "kind": kind,
                "refId": ref_id,
                "at": now,
                "opening": opening,
                "shingles": shingles[:cap],
            })
            # Retain rolling window independently per kind (bid/report/code) so high-volume bids never evict reports/code.
            buckets = {}
            for r in records:
                buckets.setdefault(r.get("kind", "unknown"), []).append(r)
            trimmed = []
            for arr in buckets.values():
                trimmed.extend(arr[-max_per_kind:])
            trimmed.sort(key=lambda r: int(r.get("at", 0)))
            data["records"] = trimmed
            for d in dirs:
                dir_owners[d] = {"owner": owner, "refId": ref_id, "at": now}
        return ok, {
            "ok": ok,
            "code": "ok" if ok else ("dir_collision" if dir_conflicts else "homogenized_content"),
            "owner": owner,
            "kind": kind,
            "maxCrossAccountSimilarity": round(best_sim, 4),
            "closestOtherOwner": best_owner,
            "threshold": max_sim,
            "shingleCap": cap,
            "collisions": collisions[:5],
            "dirConflicts": dir_conflicts[:5],
            "committed": bool(ok and commit),
        }

    return with_locked_json(cfg["fingerprints_file"], lambda: {"records": [], "dirs": {}}, op)

def main():
    p = argparse.ArgumentParser(description="Config-driven outer task and anti-homogenization guardrails")
    p.add_argument("--config", help="Path to guardrails.json (env: GUARDRAILS_CONFIG)")
    sub = p.add_subparsers(dest="cmd", required=True)

    c = sub.add_parser("claim")
    c.add_argument("task_id")
    c.add_argument("--owner", required=True)
    c.add_argument("--ttl-min", type=int, default=90)
    c.add_argument("--note", default="")
    c.add_argument("--force", action="store_true")

    r = sub.add_parser("release")
    r.add_argument("task_id")
    r.add_argument("--status", choices=["released", "submitted", "escalated"], default="released")
    r.add_argument("--note", default="")

    sub.add_parser("list")
    sub.add_parser("check-env")

    s = sub.add_parser("scan")
    s.add_argument("path")
    s.add_argument("--owner", default="", help="Optional accountId/slug to enable sibling agent/GitHub cross-leak checks")

    sim = sub.add_parser("check-similarity")
    sim.add_argument("path")
    sim.add_argument("--owner", required=True)
    sim.add_argument("--kind", choices=["bid", "report", "code"], default="bid")
    sim.add_argument("--ref-id", default="")
    sim.add_argument("--commit", action="store_true")

    bid = sub.add_parser("check-bid")
    bid.add_argument("path", help="JSON file containing {pid, amount, est, message, proposal, scope}")
    bid.add_argument("--owner", required=True)
    bid.add_argument("--budget-cents", type=int, default=0)
    bid.add_argument("--category", default="", help="Optional category e.g. B4, B5, B6")
    bid.add_argument("--commit", action="store_true")

    stg = sub.add_parser("check-stagger")
    stg.add_argument("--owner", required=True)
    stg.add_argument("--min-global-gap-sec", type=int, default=0)
    stg.add_argument("--min-owner-gap-sec", type=int, default=0)
    stg.add_argument("--record", action="store_true")

    args = p.parse_args()
    cfg = load_config(args.config)

    if args.cmd == "claim":
        def op(data, now):
            data["claims"] = {
                k: v for k, v in data.get("claims", {}).items()
                if v.get("status") != "active" or v.get("expiresAt", 0) > now
            }
            existing = data["claims"].get(args.task_id)
            if existing and existing.get("status") == "active" and existing.get("owner") != args.owner:
                return False, {"ok": False, "code": "already_claimed", "claim": existing}
            if existing and existing.get("status") == "submitted" and not args.force:
                return False, {"ok": False, "code": "already_submitted", "claim": existing}
            claim = {
                "taskId": args.task_id,
                "owner": args.owner,
                "status": "active",
                "claimedAt": now,
                "expiresAt": now + args.ttl_min * 60,
                "note": args.note or "",
            }
            data["claims"][args.task_id] = claim
            return True, {"ok": True, "claim": claim}
        ok, res = with_locked_json(cfg["state_file"], lambda: {"claims": {}}, op)
        if ok:
            res["sharedHubMirrored"] = mirror_to_shared_hub(
                cfg, "claim", args.task_id, owner=args.owner, status="active", ttl_min=args.ttl_min, note=args.note, force=args.force
            )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if ok else 2)

    if args.cmd == "release":
        released_owner = ""
        def op(data, now):
            nonlocal released_owner
            existing = data.get("claims", {}).get(args.task_id)
            if not existing:
                return True, {"ok": True, "removed": False}
            released_owner = str(existing.get("owner") or "")
            if args.status in ("submitted", "escalated"):
                existing["status"] = args.status
                existing["updatedAt"] = now
                if args.note:
                    existing["note"] = args.note
                return True, {"ok": True, "claim": existing}
            data["claims"].pop(args.task_id, None)
            return True, {"ok": True, "removed": True}
        ok, res = with_locked_json(cfg["state_file"], lambda: {"claims": {}}, op)
        if ok:
            res["sharedHubMirrored"] = mirror_to_shared_hub(
                cfg, "release", args.task_id, owner=released_owner, status=args.status, note=args.note
            )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if ok else 1)

    if args.cmd == "list":
        def op(data, now):
            data["claims"] = {
                k: v for k, v in data.get("claims", {}).items()
                if v.get("status") != "active" or v.get("expiresAt", 0) > now
            }
            return True, {"ok": True, "claims": list(data["claims"].values())}
        _, res = with_locked_json(cfg["state_file"], lambda: {"claims": {}}, op)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return

    if args.cmd == "check-env":
        violations = []
        warnings = []
        for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            v = os.environ.get(k, "")
            if any(bad.lower() in v.lower() for bad in cfg["forbidden_hosts"]) or any(pref in v for pref in cfg["port_prefixes"]):
                violations.append(f"Env {k} matches forbidden proxy/host policy")
        file_env = _read_env_file()
        vnc_bind = (os.environ.get("VNC_BIND_ADDR") or file_env.get("VNC_BIND_ADDR") or "127.0.0.1").strip()
        if vnc_bind in ("0.0.0.0", "*", "::"):
            violations.append(f"VNC_BIND_ADDR={vnc_bind} exposes noVNC publicly; bind to 127.0.0.1")
        cdp_flag = (os.environ.get("BOTARK_ENABLE_CDP") or file_env.get("BOTARK_ENABLE_CDP") or "1").strip()
        if cdp_flag != "0":
            warnings.append("BOTARK_ENABLE_CDP is enabled (recommend setting BOTARK_ENABLE_CDP=0 once botark-hub runs upgraded 19480 API)")
        out = {
            "ok": len(violations) == 0,
            "violations": violations,
            "warnings": warnings,
            "vncBindAddr": vnc_bind,
            "botarkCdpEnabled": cdp_flag != "0",
            "sharedHubConfigured": bool(_shared_hub_cfg()[1]),
        }
        print(json.dumps(out, ensure_ascii=False, indent=2))
        sys.exit(0 if out["ok"] else 3)

    if args.cmd == "scan":
        root = pathlib.Path(args.path)
        findings = []
        scan_patterns = cfg["patterns"] + build_sibling_identity_patterns(cfg, args.owner)
        files = [root] if root.is_file() else [fp for fp in root.rglob("*") if fp.is_file() and ".git" not in fp.parts and "node_modules" not in fp.parts]
        for fp in files:
            if fp.stat().st_size > 2 * 1024 * 1024:
                continue
            try:
                text = fp.read_text(encoding="utf-8", errors="ignore")
            except Exception:
                continue
            for label, pat in scan_patterns:
                m = pat.search(text)
                if m:
                    findings.append({"file": str(fp), "rule": label, "match": m.group(0)[:32] if label.startswith("cross_") else "<REDACTED>"})
        out = {"ok": len(findings) == 0, "scannedFiles": len(files), "findings": findings}
        print(json.dumps(out, ensure_ascii=False, indent=2))
        sys.exit(0 if out["ok"] else 4)

    if args.cmd == "check-similarity":
        text = pathlib.Path(args.path).read_text(encoding="utf-8")
        ok, res = check_similarity_against_store(cfg, args.owner, args.kind, text, commit=args.commit, ref_id=args.ref_id)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if ok else 5)

    if args.cmd == "check-bid":
        obj = json.loads(pathlib.Path(args.path).read_text(encoding="utf-8"))
        errors = []
        pid = str(obj.get("pid", ""))
        amt = int(obj.get("amount", 0) or 0)
        msg = str(obj.get("message", ""))
        prop = str(obj.get("proposal", ""))
        scope = obj.get("scope") if isinstance(obj.get("scope"), dict) else {}
        prof = load_owner_profile(cfg["profiles_file"], args.owner)

        if not (200 <= len(msg) <= 950):
            errors.append(f"message length {len(msg)} outside 200..950")
        if not (2500 <= len(prop) <= 4820):
            errors.append(f"proposal length {len(prop)} outside 2500..4820")
        if prop.count("\n") < 18:
            errors.append(f"proposal too dense (newlines={prop.count(chr(10))}, need >=18)")

        if amt > 0:
            usd_str = f"${amt // 100}" if amt % 100 == 0 else f"${amt / 100:.2f}"
            for fn, txt in (("message", msg), ("proposal", prop)):
                if usd_str not in txt:
                    errors.append(f"{fn} missing exact price {usd_str}")
            if args.budget_cents > 0:
                ratio = amt / float(args.budget_cents)
                lo = float(prof["priceBandMin"]) if prof else 0.76
                hi = float(prof["priceBandMax"]) if prof else 0.94
                if not (lo - 0.01 <= ratio <= hi + 0.01):
                    errors.append(f"price ratio {ratio:.3f} outside owner differentiated band [{lo:.2f}, {hi:.2f}]")

        dirs = sorted(set(DIR_RE.findall(prop)))
        if not dirs:
            errors.append("proposal missing package dir (<dir_name>/)")

        fields = [("message", msg), ("proposal", prop)]
        for sk, lim in SCOPE_LIMITS.items():
            v = scope.get(sk, "")
            if not isinstance(v, str) or not v.strip() or len(v) > lim:
                errors.append(f"scope.{sk} invalid len={len(str(v))} (max {lim})")
            fields.append((f"scope.{sk}", str(v)))
        revs = scope.get("revisions")
        if not isinstance(revs, int) or not (1 <= revs <= 5):
            errors.append("scope.revisions must be int in 1..5")

        cat = args.category.strip().upper()
        bid_patterns = cfg["patterns"] + build_sibling_identity_patterns(cfg, args.owner)
        for fn, txt in fields:
            if PLACEHOLDER_RE.search(txt):
                errors.append(f"{fn} starts with placeholder")
            if " -- " in txt:
                errors.append(f"{fn} contains spaced double-hyphen")
            if BOLD_BULLET_RE.search(txt):
                errors.append(f"{fn} contains bold-label bullet template")
            for ch, lbl in FORBIDDEN_CHARS:
                if ch in txt:
                    errors.append(f"{fn} contains forbidden {lbl}")
            if PRECHECK_FORBID_WORDS_RE.search(txt):
                errors.append(f"{fn} contains precheck-sensitive word")
            if cat and cat != "B4" and MUTATION_RE.search(txt):
                errors.append(f"{fn} mentions mutation testing in non-B4 category ({cat})")
            for label, pat in bid_patterns:
                if pat.search(txt):
                    errors.append(f"{fn} violates pattern {label}")

        sim_ok, sim_res = check_similarity_against_store(
            cfg,
            args.owner,
            "bid",
            msg + "\n" + prop,
            dirs=dirs,
            commit=(args.commit and len(errors) == 0),
            ref_id=pid,
        )
        ok = len(errors) == 0 and sim_ok
        out = {
            "ok": ok,
            "code": "ok" if ok else ("bid_validation_failed" if errors else sim_res["code"]),
            "owner": args.owner,
            "pid": pid,
            "dirs": dirs,
            "errors": errors,
            "antiHomogenization": sim_res,
        }
        print(json.dumps(out, ensure_ascii=False, indent=2))
        sys.exit(0 if ok else (4 if errors else 5))

    if args.cmd == "check-stagger":
        min_g = args.min_global_gap_sec or cfg["min_global_gap_sec"]
        min_o = args.min_owner_gap_sec or cfg["min_owner_gap_sec"]
        def op(data, now):
            last_g = int(data.get("lastGlobalAt", 0))
            by_owner = data.setdefault("byOwner", {})
            last_o = int(by_owner.get(args.owner, 0))
            wait_g = max(0, (last_g + min_g) - now)
            wait_o = max(0, (last_o + min_o) - now)
            wait_sec = max(wait_g, wait_o)
            if wait_sec > 0:
                jitter = random.randint(2, 9)
                return False, {"ok": False, "code": "rate_stagger_wait", "waitSeconds": wait_sec + jitter, "owner": args.owner}
            if args.record:
                data["lastGlobalAt"] = now
                by_owner[args.owner] = now
            return True, {"ok": True, "owner": args.owner, "recorded": bool(args.record)}
        ok, res = with_locked_json(cfg["pacing_file"], lambda: {"lastGlobalAt": 0, "byOwner": {}}, op)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if ok else 6)

if __name__ == "__main__":
    main()
