#!/usr/bin/env python3
"""Fast zero-chat-message RPC monitor for all ClawHunt /goal Muses."""
import json
import pathlib
import subprocess
import sys
from datetime import datetime, timezone

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
import muse_rpc

BOARD_PATH = pathlib.Path("/srv/muse-shared/.state/goal_mission_board.json")


def main():
    board = json.loads(BOARD_PATH.read_text(encoding="utf-8"))
    orders = board["orders"]
    changed = False

    ready_for_judge = []
    submitted_list = []
    working_list = []
    precheck_failed = []
    bid_drafts_ready = []
    queued_list = []

    for o in orders:
        st = o.get("status")
        if st in ("queued", "gateway_blocked"):
            queued_list.append(o["slug"])
            continue
        aid = o["accountId"]
        pid = o["pid"]
        slug = o["slug"]

        # Check delivery_receipt first
        r_rec = muse_rpc.fs_read_bytes(aid, f".secrets/delivery_receipt_{pid}.json", timeout=10)
        if r_rec.get("ok"):
            try:
                rec = json.loads(r_rec["raw_bytes"].decode("utf-8", "replace"))
                if rec.get("submitted") or rec.get("post_deliveries_owed") == 0:
                    if o.get("status") not in ("submitted", "bidding_r1", "bid_r1_done", "bidding_r2", "bid_r2_done"):
                        o["status"] = "submitted"
                        o["submitted_at"] = rec.get("ts")
                        o["repo_url"] = rec.get("repo_url")
                        o["commit_sha"] = rec.get("commit_sha")
                        o["precheck_score"] = rec.get("critic_score")
                        changed = True
                    submitted_list.append((slug, pid, rec.get("critic_score"), o.get("status")))
                    # Also check if Phase 2 bid drafts are ready
                    r_bd = muse_rpc.fs_read_bytes(aid, "work/bid_drafts_r1.json", timeout=10)
                    if r_bd.get("ok"):
                        bid_drafts_ready.append((slug, pid))
                    continue
            except Exception:
                pass

        # Check precheck result
        r_pre = muse_rpc.fs_read_bytes(aid, f".secrets/precheck_{pid}.json", timeout=10)
        if r_pre.get("ok"):
            try:
                pre = json.loads(r_pre["raw_bytes"].decode("utf-8", "replace"))
                sc = (pre.get("critic") or {}).get("score")
                wp = pre.get("would_pass")
                defs = pre.get("defects") or []
                sha = pre.get("commit_sha")
                o["precheck_score"] = sc
                o["repo_url"] = pre.get("repo_url")
                o["commit_sha"] = sha
                if pre.get("precheck_ok"):
                    if o.get("status") != "approved_wait_submit":
                        o["status"] = "ready_for_judge"
                        changed = True
                    ready_for_judge.append((slug, pid, sc, sha[:10] if sha else "", pre.get("repo_url")))
                else:
                    o["status"] = "precheck_below_bar"
                    changed = True
                    precheck_failed.append((slug, pid, sc, wp, len(defs), (pre.get("critic") or {}).get("reason")))
                continue
            except Exception:
                pass

        # Still building — check files inside work/<dir_name>
        ls_d = muse_rpc.fs_list(aid, f"work/{o['dir_name']}", timeout=10)
        n_files = 0
        if ls_d.get("ok"):
            dt = ls_d.get("data") or {}
            its = dt.get("entries") or dt.get("files") or (dt if isinstance(dt, list) else [])
            n_files = len(its)
        working_list.append((slug, pid, o["category"], n_files, o.get("status")))

    if changed:
        board["updated_at_utc"] = datetime.now(timezone.utc).isoformat()
        BOARD_PATH.write_text(json.dumps(board, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    # Check escalations
    esc_p = subprocess.run(["muse-ctl", "escalations"], capture_output=True, text=True, timeout=15)
    esc_txt = esc_p.stdout.strip()[:400]

    print(f"=== GOAL MONITOR @ {datetime.now(timezone.utc).strftime('%Y-%m-%d %H:%M:%S UTC')} ===")
    print(f"SUBMITTED ({len(submitted_list)}): {submitted_list}")
    print(f"READY_FOR_JUDGE ({len(ready_for_judge)}): {ready_for_judge}")
    print(f"PRECHECK_BELOW_BAR ({len(precheck_failed)}): {precheck_failed}")
    print(f"WORKING ({len(working_list)}): {working_list}")
    print(f"BID_DRAFTS_READY ({len(bid_drafts_ready)}): {bid_drafts_ready}")
    print(f"QUEUED ({len(queued_list)}): {queued_list}")
    print(f"ESCALATIONS: {esc_txt}")


if __name__ == "__main__":
    main()
