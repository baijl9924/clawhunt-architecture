#!/usr/bin/env python3
"""Phase 2 helper: allocate fresh zero-collision PIDs to a delivered Muse and dispatch >=0.90 bid authoring.

Strict sandbox isolation: NEVER performs host-to-ClawHunt HTTP calls.
Specs are resolved strictly from local offline caches or fetched by the target Muse inside its own cloud sandbox via `muse_fetch_queue.py`.
"""
import argparse
import fcntl
import json
import os
import pathlib
import subprocess
import sys
from datetime import datetime, timezone

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
SANDBOX_SCRIPTS_DIR = SCRIPT_DIR.parent / "sandbox-scripts"
sys.path.insert(0, str(SCRIPT_DIR))
import muse_rpc

CAND_PATH = pathlib.Path(os.environ.get("CLAWHUNT_CAND_FILE", "/srv/muse-shared/.state/fresh_queue_candidates.json"))
BOARD_PATH = pathlib.Path(os.environ.get("CLAWHUNT_BOARD_FILE", "/srv/muse-shared/.state/goal_mission_board.json"))
PROFILES_PATH = pathlib.Path(os.environ.get("CLAWHUNT_PROFILES_FILE", "/srv/muse-shared/.state/account-profiles.json"))
DEFAULT_SPECS_CACHE = pathlib.Path(os.environ.get("CLAWHUNT_SPECS_CACHE", "/srv/muse-shared/.state/undelivered_specs_28.json"))


def load_local_specs_cache(extra_cache_path: str = "") -> dict:
    """Load locally cached problem specs without making any host-side network call."""
    merged = {}
    candidates = [DEFAULT_SPECS_CACHE]
    if extra_cache_path:
        candidates.append(pathlib.Path(extra_cache_path))
    for p in candidates:
        if not p.is_file():
            continue
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
            specs = raw.get("specs") if isinstance(raw, dict) and isinstance(raw.get("specs"), dict) else raw
            if isinstance(specs, dict):
                for k, v in specs.items():
                    if isinstance(v, dict):
                        merged[str(k)] = v
        except Exception:
            continue
    return merged


def allocate_candidates_locked(cand_path: pathlib.Path, slug: str, aid: str, round_no: int, count: int, dry_run: bool):
    with open(cand_path, "a+", encoding="utf-8") as f:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        f.seek(0)
        raw = f.read().strip()
        cand_doc = json.loads(raw) if raw else {"candidates": [], "allocated": {}}
        allocated = cand_doc.setdefault("allocated", {})
        already = {int(k) for k in allocated.keys() if str(k).isdigit()}

        pool = [
            c for c in cand_doc.get("candidates", [])
            if c["pid"] not in already and c.get("stack_preferred", True) and c.get("budget_cents", 0) >= 8500
        ]
        pool.sort(key=lambda c: (not c.get("in_reach"), c.get("live_bids", 99), -c.get("budget_cents", 0), c.get("rank", 999)))
        chosen = pool[:count]
        if chosen and not dry_run:
            now_iso = datetime.now(timezone.utc).isoformat()
            for c in chosen:
                allocated[str(int(c["pid"]))] = {
                    "slug": slug,
                    "accountId": aid,
                    "round": round_no,
                    "at": now_iso,
                }
            f.seek(0)
            f.truncate()
            f.write(json.dumps(cand_doc, ensure_ascii=False, indent=2) + "\n")
            f.flush()
            os.fsync(f.fileno())
        return chosen


def release_candidates_locked(cand_path: pathlib.Path, pids: list, slug: str, aid: str):
    """Return allocated PIDs back to the candidate pool when sandbox write or send fails."""
    if not pids or not cand_path.is_file():
        return 0
    pid_keys = {str(int(p)) for p in pids}
    with open(cand_path, "r+", encoding="utf-8") as f:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX)
        raw = f.read().strip()
        cand_doc = json.loads(raw) if raw else {"candidates": [], "allocated": {}}
        allocated = cand_doc.setdefault("allocated", {})
        released = 0
        for pk in pid_keys:
            rec = allocated.get(pk)
            if isinstance(rec, dict) and rec.get("slug") == slug and rec.get("accountId") == aid:
                allocated.pop(pk, None)
                released += 1
        if released > 0:
            f.seek(0)
            f.truncate()
            f.write(json.dumps(cand_doc, ensure_ascii=False, indent=2) + "\n")
            f.flush()
            os.fsync(f.fileno())
        return released


def check_bidding_already_sent(aid: str, rpath: str, limit: int = 10) -> bool:
    try:
        res = subprocess.run(["muse-ctl", "messages", aid, "--limit", str(limit)], capture_output=True, text=True, timeout=20)
        if res.returncode != 0:
            return False
        data = json.loads(res.stdout)
        for m in (data.get("messages") if isinstance(data, dict) else []) or []:
            if isinstance(m, dict) and m.get("role") == "user" and rpath in str(m.get("text") or ""):
                return True
    except Exception:
        return False
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--slug", required=True)
    ap.add_argument("--count", type=int, default=3, help="Number of fresh zero-collision PIDs to assign")
    ap.add_argument("--round", dest="round_no", type=int, default=1)
    ap.add_argument("--specs-cache", default="", help="Optional local JSON spec cache file (host NEVER fetches clawhunt.store directly)")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    board = json.loads(BOARD_PATH.read_text(encoding="utf-8"))
    order = next((o for o in board["orders"] if o["slug"] == args.slug), None)
    if not order:
        print(f"Unknown slug: {args.slug}", file=sys.stderr)
        sys.exit(1)

    aid = order["accountId"]
    profs = json.loads(PROFILES_PATH.read_text(encoding="utf-8")).get("profiles", {}) if PROFILES_PATH.is_file() else {}
    prof = profs.get(aid) or {}
    lo = float(prof.get("priceBandMin", 0.80))
    hi = float(prof.get("priceBandMax", 0.86))
    mid = (lo + hi) / 2.0

    chosen = allocate_candidates_locked(CAND_PATH, args.slug, aid, args.round_no, args.count, dry_run=args.dry_run)
    if not chosen:
        print(json.dumps({"ok": False, "error": "no_candidates_left"}))
        sys.exit(2)

    local_specs = load_local_specs_cache(args.specs_cache)
    tasks_out = []
    sandbox_fetch_pids = []
    for c in chosen:
        pid = int(c["pid"])
        bc = int(c["budget_cents"])
        usd = int(round((bc / 100.0) * mid))
        amt_cents = usd * 100
        cached = local_specs.get(str(pid)) or {}
        desc = cached.get("original_description") or cached.get("description") or c.get("description")
        ac = cached.get("original_acceptance_criteria") or cached.get("acceptance_criteria") or c.get("acceptance_criteria")
        needs_sandbox_fetch = not (desc and ac)
        if needs_sandbox_fetch:
            sandbox_fetch_pids.append(pid)
        tasks_out.append({
            "pid": pid,
            "cat": c["cat"],
            "rank": c["rank"],
            "in_reach": c["in_reach"],
            "live_bids": c["live_bids"],
            "budget_cents": bc,
            "recommended_amount_cents": amt_cents,
            "recommended_usd": usd,
            "band_min_pct": int(round(lo * 100)),
            "band_max_pct": int(round(hi * 100)),
            "title": cached.get("title") or c["title"],
            "description": desc,
            "acceptance_criteria": ac,
            "spec_source": "sandbox_fetch_required" if needs_sandbox_fetch else "local_cache",
        })

    if args.dry_run:
        print(json.dumps({
            "ok": True,
            "slug": args.slug,
            "host_api_calls": 0,
            "sandbox_fetch_pids": sandbox_fetch_pids,
            "chosen": [{"pid": t["pid"], "cat": t["cat"], "usd": t["recommended_usd"], "budget": t["budget_cents"] // 100, "spec_source": t["spec_source"]} for t in tasks_out],
        }, ensure_ascii=False, indent=2))
        return

    allocated_pids = [t["pid"] for t in tasks_out]
    # Ensure muse_fetch_queue.py is present in the Muse's own sandbox when sandbox spec fetching is required
    if sandbox_fetch_pids:
        fetcher_src = SANDBOX_SCRIPTS_DIR / "muse_fetch_queue.py"
        if fetcher_src.is_file():
            wf = muse_rpc.fs_write_bytes(
                aid,
                "scripts/muse_fetch_queue.py",
                fetcher_src.read_bytes(),
                overwrite=True,
                create_parent=True,
                timeout=25,
            )
            if not wf.get("ok"):
                released = release_candidates_locked(CAND_PATH, allocated_pids, args.slug, aid)
                print(json.dumps({"ok": False, "error": f"fetcher_upload_failed: {wf.get('error')}", "released_pids": released}))
                sys.exit(3)

    packet = {
        "round": args.round_no,
        "slug": args.slug,
        "agent": order["agent"],
        "persona": {
            "styleId": prof.get("styleId"),
            "tone": prof.get("tone"),
            "openingAngle": prof.get("openingAngle"),
            "dirConvention": prof.get("dirConvention"),
            "priceBandPct": [int(round(lo * 100)), int(round(hi * 100))],
        },
        "sandbox_fetch_pids": sandbox_fetch_pids,
        "sandbox_fetch_cmd": (
            f"python3 ~/scripts/muse_fetch_queue.py --mode specs --pids {','.join(str(p) for p in sandbox_fetch_pids)} --out ~/work/specs_r{args.round_no}.json"
            if sandbox_fetch_pids else None
        ),
        "gold_rules_summary": {
            "message_chars": "460..640 (hard cap 680); open directly with exact Chinese series/domain/difficulty label from title, fixed $X price matching amount, delivery hours (<72h), concrete domain problem, deliverables + MIT AI-training/eval license.",
            "proposal_chars": "3850..4600 (hard cap 4750, >= 22 newlines); airy 7 sections with blank lines; MUST wrap unique package dir in ASCII parentheses like (<dir_name>/) matching your dirConvention; dedicated Dependencies, Access & Feasible Path section stating exact pinned offline Docker base image & zero GPL/AGPL/LGPL deps, 2 vCPU / 4 GB RAM cap, explicit Access line (zero external APIs, paid SaaS, cloud accounts, or buyer data; local deterministic seed/virtual clock), realistic ~1100-1400 LOC, 4 time-boxed hour milestones summing to est (<72h), plus for B4 explicit fast AST mutant runner (<3 min) and 1 headless isolated trial (~15 min); single top-level offline verify command plus AC1 (「exact Chinese AC」)..ACN naming exact artifact files and pass/fail exit codes; NO mutation testing outside B4; NO em/en/Chinese dash, NO spaced --, NO Unicode bullets/arrows, NO bold-label bullets (- **Label**:); NO forbidden words (secrets/forbidden/credentials); NO other account mentions.",
            "scope_object": {"deliverables": "<=1500", "format": "<=300", "exclusions": "<=1000", "materials": "<=1000", "timeline": "<=300", "evidence": "<=1000", "revisions": 3},
            "target_score": "instant_review status == passed (all 6 checks >= 0.90 and all criterion_i >= 0.90 on first POST)",
        },
        "tasks": tasks_out,
    }

    rpath = f"work/bid_targets_r{args.round_no}.json"
    w = muse_rpc.fs_write_bytes(aid, rpath, (json.dumps(packet, ensure_ascii=False, indent=2) + "\n").encode("utf-8"), overwrite=True, create_parent=True, timeout=25)
    if not w.get("ok"):
        released = release_candidates_locked(CAND_PATH, allocated_pids, args.slug, aid)
        print(json.dumps({"ok": False, "error": w.get("error"), "released_pids": released}))
        sys.exit(3)

    pids_str = ", ".join(f"#{t['pid']}({t['cat']}, ${t['recommended_usd']})" for t in tasks_out)
    fetch_step = ""
    if sandbox_fetch_pids:
        fetch_step = (
            f"0) 为了严格保持云沙盒网络隔离，请先在你自己的沙盒内运行以下命令拉取完整赛题规格到 `~/work/specs_r{args.round_no}.json`：\n"
            f"   `{packet['sandbox_fetch_cmd']}`\n"
        )
    prompt = (
        f"[Account Style: {prof.get('styleId')}] Voice: {prof.get('tone')}. Opening angle: {prof.get('openingAngle')}. Dir convention: {prof.get('dirConvention')}.\n\n"
        f"恭喜你已完成当前单子的交付！现在进入下一阶段：为你分配了 {len(tasks_out)} 道全新零冲突高优赛题（{pids_str}），任务清单与 Gold-V2 规范已写入 `~/{rpath}`。\n\n"
        f"请你独立完成标书起草（目标全部达到 `>= 0.90` / `PASSED`）：\n"
        f"{fetch_step}"
        f"1) 读取 `~/{rpath}`" + (f" 与 `~/work/specs_r{args.round_no}.json`" if sandbox_fetch_pids else "") + f"，按你自己的人设风格与目录命名规范，为每道题撰写原创且防同质化的标书草稿，保存到 `~/work/bid_drafts_r{args.round_no}.json`（格式：`{{\"drafts\": [{{\"pid\": ..., \"amount\": <整数美分>, \"est\": \"52 hours\", \"message\": \"...\", \"proposal\": \"...\", \"scope\": {{...}}}}]}}`）。\n"
        f"2) 严守 Gold-V2 红线：`message` 460-640 字符，`proposal` 3850-4600 字符且 >=22 换行，`amount` 与全文 `$X` 完全一致，非 B4 严禁提变异测试，严禁破折号/Unicode 列表符/加粗标签列表/`secrets`/`credentials`/`forbidden` 等敏感词，严禁提及任何其他账号或内部 slug。\n"
        f"3) **写完草稿后先暂停，不要直接调用 `muse_bid_runner.py` 提交**，回复 `BID_DRAFTS_READY round={args.round_no} pids={allocated_pids} [STATUS:WAIT_REVIEW:round={args.round_no}]`；我先用 `clawhunt-guard check-bid` 做防同化与质量复核，通过后由你运行 `muse_bid_runner.py` 正式投标并根据 `instant_review` 打磨到 >= 0.90 分。"
    )
    subprocess.run(["clawhunt-guard", "check-stagger", "--owner", aid, "--record"], capture_output=True, text=True)
    ok_send = False
    timed_out = False
    try:
        sp_res = subprocess.run(["muse-ctl", "send", aid, prompt, "--new-session"], capture_output=True, text=True, timeout=35)
        ok_send = (sp_res.returncode == 0)
    except subprocess.TimeoutExpired:
        timed_out = True
        ok_send = check_bidding_already_sent(aid, rpath)

    released = 0
    if not ok_send and not timed_out:
        released = release_candidates_locked(CAND_PATH, allocated_pids, args.slug, aid)
    elif timed_out and not ok_send:
        released = release_candidates_locked(CAND_PATH, allocated_pids, args.slug, aid)

    print(json.dumps({
        "ok": ok_send,
        "slug": args.slug,
        "round": args.round_no,
        "pids": allocated_pids,
        "sandbox_fetch_pids": sandbox_fetch_pids,
        "timed_out": timed_out,
        "released_pids": released,
        "host_api_calls": 0,
    }, ensure_ascii=False))
    if not ok_send:
        sys.exit(4)


if __name__ == "__main__":
    main()
