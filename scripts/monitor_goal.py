#!/usr/bin/env python3
"""Fast zero-chat-message RPC monitor for all ClawHunt /goal Muses."""
import fcntl
import json
import os
import pathlib
import subprocess
import sys
import urllib.request
from datetime import datetime, timezone

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
import hub_tasks
import muse_rpc

BOARD_PATH = pathlib.Path(os.environ.get("CLAWHUNT_BOARD_PATH", "/srv/muse-shared/.state/goal_mission_board.json"))
BOARD_LOCK_PATH = pathlib.Path(os.environ.get("CLAWHUNT_BOARD_LOCK_PATH", "/tmp/clawhunt-mission-board.lock"))


def _notify_shared_hub(event: str, note: str = ""):
    """Best-effort non-blocking notification to shared-hub (18790) on board updates."""
    file_env = muse_rpc._load_env_file()
    base = (os.environ.get("SHARED_HUB_URL") or file_env.get("SHARED_HUB_URL") or "http://127.0.0.1:18790").rstrip("/")
    token = os.environ.get("SHARED_TOKEN") or file_env.get("SHARED_TOKEN") or ""
    if not token:
        return
    try:
        req = urllib.request.Request(
            f"{base}/api/clawhunt/notify",
            data=json.dumps({"event": event, "note": note, "actor": "monitor_goal"}).encode("utf-8"),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=3) as resp:
            resp.read()
    except Exception:
        pass


def atomic_merge_board_updates(updates_by_pid: dict):
    """Merge probed order field updates into BOARD_PATH under exclusive flock + atomic rename."""
    if not updates_by_pid:
        return
    BOARD_LOCK_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(BOARD_LOCK_PATH, "w", encoding="utf-8") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            fresh = json.loads(BOARD_PATH.read_text(encoding="utf-8"))
            for order in fresh.get("orders", []):
                patch = updates_by_pid.get(order.get("pid"))
                if patch:
                    order.update(patch)
            fresh["updated_at_utc"] = datetime.now(timezone.utc).isoformat()
            tmp = BOARD_PATH.with_suffix(".json.tmp")
            with open(tmp, "w", encoding="utf-8") as tf:
                tf.write(json.dumps(fresh, ensure_ascii=False, indent=2) + "\n")
                tf.flush()
                os.fsync(tf.fileno())
            tmp.replace(BOARD_PATH)
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def main():
    board = json.loads(BOARD_PATH.read_text(encoding="utf-8"))
    orders = board["orders"]
    updates_by_pid = {}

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

        # Check delivery_receipt first — strictly require explicit `submitted is True`
        # (never treat `post_deliveries_owed == 0` alone as submitted, which could misclassify HTTP 500 failures).
        r_rec = muse_rpc.fs_read_bytes(aid, f".secrets/delivery_receipt_{pid}.json", timeout=10)
        if r_rec.get("ok"):
            try:
                rec = json.loads(r_rec["raw_bytes"].decode("utf-8", "replace"))
                if rec.get("submitted") is True:
                    if o.get("status") not in ("submitted", "bidding_r1", "bid_r1_done", "bidding_r2", "bid_r2_done"):
                        patch = {
                            "status": "submitted",
                            "submitted_at": rec.get("ts"),
                            "repo_url": rec.get("repo_url"),
                            "commit_sha": rec.get("commit_sha"),
                            "precheck_score": rec.get("critic_score"),
                            "receipt_source": rec.get("source") or "submit_response",
                        }
                        o.update(patch)
                        updates_by_pid[pid] = patch
                        # Mirror verified receipt to Shared-Hub (never trusting unverified chat claims)
                        hub_tasks.done(
                            f"deliver-{pid}",
                            aid,
                            result=f"sha={(rec.get('commit_sha') or '')[:12]} score={rec.get('critic_score')}",
                        )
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
                patch = {
                    "precheck_score": sc,
                    "repo_url": pre.get("repo_url"),
                    "commit_sha": sha,
                }
                if pre.get("precheck_ok"):
                    if o.get("status") != "approved_wait_submit":
                        patch["status"] = "ready_for_judge"
                        if o.get("status") != "ready_for_judge":
                            # Verified precheck passed -> transition hub claim to `in_review` (24h review hold TTL)
                            hub_tasks.transition(
                                f"deliver-{pid}",
                                aid,
                                "in_review",
                                actor="monitor_goal",
                                note=f"precheck_score={sc} sha={(sha or '')[:10]}",
                            )
                    ready_for_judge.append((slug, pid, sc, sha[:10] if sha else "", pre.get("repo_url")))
                else:
                    patch["status"] = "precheck_below_bar"
                    precheck_failed.append((slug, pid, sc, wp, len(defs), (pre.get("critic") or {}).get("reason")))
                if any(o.get(k) != v for k, v in patch.items()):
                    o.update(patch)
                    updates_by_pid[pid] = patch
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
        if n_files > 0:
            # Silently extend active lease in Shared-Hub (zero SSE event-log churn)
            hub_tasks.heartbeat(aid, ttl_minutes=90)
        working_list.append((slug, pid, o["category"], n_files, o.get("status")))

    if updates_by_pid:
        atomic_merge_board_updates(updates_by_pid)
        _notify_shared_hub(
            "board_updated",
            note=f"updated={len(updates_by_pid)} submitted={len(submitted_list)} ready={len(ready_for_judge)} working={len(working_list)}",
        )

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
