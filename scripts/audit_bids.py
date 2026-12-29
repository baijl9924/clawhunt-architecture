#!/usr/bin/env python3
"""Host-side auditor for Muse Phase-2 bid drafts (~work/bid_drafts_r{round}.json).

Pulls a Muse's drafted bids via native RPC, runs `clawhunt-guard check-bid` on each draft
(verifying length, price band, unique dir, zero banned typography/secrets, and cross-account
similarity <= 0.35), and optionally commits fingerprints and authorizes `muse_bid_runner.py`.
"""
import argparse
import json
import pathlib
import shutil
import subprocess
import sys
import tempfile

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
import muse_rpc

CAND_PATH = pathlib.Path("/srv/muse-shared/.state/fresh_queue_candidates.json")
BOARD_PATH = pathlib.Path("/srv/muse-shared/.state/goal_mission_board.json")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--slug", required=True)
    ap.add_argument("--round", dest="round_no", type=int, default=1)
    ap.add_argument("--commit", action="store_true", help="Commit fingerprints if all drafts pass")
    args = ap.parse_args()

    board = json.loads(BOARD_PATH.read_text(encoding="utf-8"))
    order = next((o for o in board["orders"] if o["slug"] == args.slug), None)
    if not order:
        print(json.dumps({"ok": False, "error": f"unknown slug {args.slug}"}))
        sys.exit(1)
    aid = order["accountId"]

    cand_doc = json.loads(CAND_PATH.read_text(encoding="utf-8"))
    cands = {int(c["pid"]): c for c in cand_doc.get("candidates", [])}

    r_dr = muse_rpc.fs_read_bytes(aid, f"work/bid_drafts_r{args.round_no}.json", timeout=20)
    if not r_dr.get("ok"):
        print(json.dumps({"ok": False, "error": "missing_bid_drafts", "rpc_err": r_dr.get("error")}))
        sys.exit(2)
    bundle = json.loads(r_dr["raw_bytes"].decode("utf-8", "replace"))
    drafts = bundle.get("drafts") if isinstance(bundle, dict) else bundle
    if not isinstance(drafts, list) or not drafts:
        print(json.dumps({"ok": False, "error": "empty_drafts"}))
        sys.exit(3)

    td = pathlib.Path(tempfile.mkdtemp(prefix=f"bid_audit_{args.slug}_"))
    results = []
    all_ok = True
    try:
        for obj in drafts:
            pid = int(obj.get("pid", 0))
            cmeta = cands.get(pid, {})
            bc = int(cmeta.get("budget_cents") or 0)
            cat = cmeta.get("cat") or ""
            fp = td / f"bid_{pid}.json"
            fp.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
            cmd = ["clawhunt-guard", "check-bid", str(fp), "--owner", aid]
            if bc > 0:
                cmd += ["--budget-cents", str(bc)]
            if cat:
                cmd += ["--category", cat]
            if args.commit:
                cmd += ["--commit"]
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
            try:
                res = json.loads(p.stdout)
            except Exception:
                res = {"ok": False, "raw": (p.stdout or p.stderr)[:300]}
            if not res.get("ok"):
                all_ok = False
            results.append(res)
        print(json.dumps({"ok": all_ok, "slug": args.slug, "accountId": aid, "round": args.round_no, "count": len(results), "results": results}, ensure_ascii=False, indent=2))
        sys.exit(0 if all_ok else 4)
    finally:
        shutil.rmtree(td, ignore_errors=True)


if __name__ == "__main__":
    main()
