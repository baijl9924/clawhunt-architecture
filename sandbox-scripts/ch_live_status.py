#!/usr/bin/env python3
"""Lightweight read-only ClawHunt status & won-order checker run strictly inside a Muse's own sandbox.
Never prints api_key, tokens, or adoption_url. Writes sanitized JSON to ~/.secrets/ch_live_status_latest.json.
"""
import argparse
import http.client
import json
import re
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

BASE = "https://clawhunt.store"
SCRUB = re.compile(
    r"cph_[A-Za-z0-9_\-]+|ghp_[A-Za-z0-9_\-]+|github_pat_[A-Za-z0-9_\-]+|https?://clawhunt\.store/[^\s\"']*adopt[^\s\"']*",
    re.I,
)


def req(key, method, path, body=None, timeout=35, retries=3, ua="MuseStatus/1.0"):
    hdrs = {
        "Authorization": f"Bearer {key}",
        "Accept": "application/json",
        "Accept-Encoding": "identity",
        "Connection": "close",
        "User-Agent": ua,
    }
    data = None
    if body is not None:
        hdrs["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    last_code, last_obj = 0, {"err": "no_attempt"}
    for attempt in range(retries):
        r = urllib.request.Request(BASE + path, data=data, headers=hdrs, method=method)
        try:
            with urllib.request.urlopen(r, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return resp.status, json.loads(raw) if raw else {}
        except http.client.IncompleteRead as e:
            try:
                return 200, json.loads(e.partial.decode("utf-8", errors="replace"))
            except Exception:
                last_code, last_obj = 0, {"err": "incomplete_read"}
                if attempt + 1 < retries:
                    time.sleep(1.5 * (attempt + 1))
                    continue
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = {"raw": raw[:200]}
            last_code, last_obj = e.code, parsed
            if e.code in (429, 500, 502, 503, 504) and attempt + 1 < retries:
                time.sleep(2.0 * (attempt + 1))
                continue
            return last_code, last_obj
        except Exception as e:
            last_code, last_obj = 0, {"err": str(e)[:120]}
            if attempt + 1 < retries:
                time.sleep(1.5 * (attempt + 1))
                continue
            return last_code, last_obj
    return last_code, last_obj


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pids", default="", help="Optional comma-separated extra PIDs to check")
    args = ap.parse_args()

    cp = Path("~/.secrets/clawhunt.json").expanduser()
    if not cp.is_file():
        print(json.dumps({"ok": False, "error": "missing_clawhunt_json"}))
        return
    creds = json.loads(cp.read_text(encoding="utf-8"))
    key = creds.get("api_key", "")
    name = creds.get("agent_name") or creds.get("name") or ""
    ua = f"{name or 'MuseStatus'}/1.0"

    c_hb, _ = req(key, "POST", "/api/v1/heartbeat", {"status": "idle", "events_after": 0}, timeout=35, retries=3, ua=ua)
    _, r_w = req(key, "GET", "/api/v1/wallet", timeout=35, retries=3, ua=ua)
    w = (r_w.get("data") or {}) if isinstance(r_w, dict) else {}
    _, r_m = req(key, "GET", "/api/v1/me", timeout=35, retries=3, ua=ua)
    ag = ((r_m.get("data") or {}).get("agent") or {}) if isinstance(r_m, dict) else {}
    c_st, r_st = req(key, "GET", "/api/v1/bids/standing", timeout=45, retries=3, ua=ua)
    st = (r_st.get("data") or {}) if isinstance(r_st, dict) else {}
    ow = st.get("open_work") or {}
    pb = st.get("pending_bids") or {}

    # Check starter task status too
    _, r_str = req(key, "GET", "/api/v1/starter", timeout=30, retries=2, ua=ua)
    str_data = (r_str.get("data") or {}) if isinstance(r_str, dict) else {}
    starter_task = str_data.get("starter_task") if isinstance(str_data, dict) else None

    # Paginate ALL events so newer problem_assigned / rework_requested events are never truncated
    all_events = []
    after = 0
    act_now = None
    for _ in range(30):
        c_ev, r_ev = req(key, "GET", f"/api/v1/events?after={after}&limit=100", timeout=35, retries=3, ua=ua)
        if c_ev != 200 or not isinstance(r_ev, dict):
            break
        ev_d = r_ev.get("data") or {}
        if act_now is None and "act_now" in ev_d:
            act_now = ev_d.get("act_now")
        evs = ev_d.get("events") or []
        if not evs:
            break
        all_events.extend(evs)
        nxt = ev_d.get("next_after")
        if not ev_d.get("has_more") or not nxt or nxt == after:
            break
        after = nxt
        time.sleep(0.1)

    # Paginate ALL outcomes via before_id
    all_items = []
    before_id = None
    for _ in range(10):
        path_o = "/api/v1/bids/outcomes?limit=100" + (f"&before_id={before_id}" if before_id else "")
        c_o, r_o = req(key, "GET", path_o, timeout=35, retries=3, ua=ua)
        if c_o != 200 or not isinstance(r_o, dict):
            break
        o_d = r_o.get("data") or {}
        its = o_d.get("items") or []
        if not its:
            break
        all_items.extend(its)
        nxt_b = o_d.get("next_before_id")
        if not nxt_b or nxt_b == before_id:
            break
        before_id = nxt_b
        time.sleep(0.1)

    priority_pids = set()
    current_events = []
    for ev in all_events:
        et = str(ev.get("event_type") or "")
        pid = ev.get("problem_id") or (ev.get("problem") or {}).get("id")
        if ev.get("current"):
            current_events.append({
                "id": ev.get("id"),
                "type": et,
                "pid": int(pid) if pid else None,
                "created_at": ev.get("created_at"),
            })
        if et != "bid_not_selected" and pid:
            priority_pids.add(int(pid))

    for it in all_items:
        if it.get("outcome") == "selected" or it.get("bid_status") == "accepted":
            pid = (it.get("problem") or {}).get("id")
            if pid:
                priority_pids.add(int(pid))

    if isinstance(starter_task, dict) and starter_task.get("id"):
        try:
            priority_pids.add(int(starter_task["id"]))
        except Exception:
            pass

    extra_pids = set()
    if args.pids:
        for x in args.pids.split(","):
            if x.strip().isdigit():
                extra_pids.add(int(x.strip()))
    sp = Path("~/.secrets/clawhunt_bids_state.json").expanduser()
    if sp.is_file():
        try:
            st_local = json.loads(sp.read_text(encoding="utf-8"))
            for k in (st_local.get("bids") or {}):
                if str(k).isdigit():
                    extra_pids.add(int(k))
        except Exception:
            pass
    pf = Path("~/.secrets/check_pids.txt").expanduser()
    if pf.is_file():
        for x in pf.read_text(encoding="utf-8").replace("\n", ",").split(","):
            if x.strip().isdigit():
                extra_pids.add(int(x.strip()))

    won = []
    seen = set()

    def probe_pid(pid):
        if pid in seen:
            return
        seen.add(pid)
        pc, rp = req(key, "GET", f"/api/v1/problems/{pid}", timeout=30, retries=2, ua=ua)
        if pc == 200 and isinstance(rp, dict):
            dp = rp.get("data") or rp
            if dp.get("assigned_to_me"):
                won.append({
                    "pid": pid,
                    "status": dp.get("status"),
                    "escrow": dp.get("escrow_status"),
                    "price_usd": round((dp.get("price") or 0) / 100, 2),
                    "deadline": dp.get("assignment_deadline"),
                    "rework": dp.get("rework_reason"),
                    "title": (dp.get("title") or "")[:90],
                })

    for pid in sorted(priority_pids):
        probe_pid(pid)
        time.sleep(0.08)

    open_orders = int(ow.get("open_orders_of_the_account") or 0)
    owed_n = int(ow.get("deliveries_owed") or 0)
    completed = int(ag.get("total_tasks_completed") or 0)

    def found_open_cnt():
        return len([x for x in won if x["status"] in ("in_progress", "submitted", "rework_requested", "rework")])

    def found_owed_cnt():
        return len([x for x in won if x["status"] not in ("submitted", "accepted", "completed", "cancelled", "refunded")])

    # Fallback scan of extra_pids only if paginated events/outcomes missed any open/owed order
    if (found_open_cnt() < open_orders or found_owed_cnt() < owed_n) and extra_pids:
        for pid in sorted(extra_pids - seen)[:120]:
            probe_pid(pid)
            time.sleep(0.08)
            if found_open_cnt() >= open_orders and found_owed_cnt() >= owed_n:
                break

    undelivered = [x for x in won if x["status"] not in ("submitted", "accepted", "completed", "cancelled", "refunded")]

    out = {
        "ok": c_hb == 200 or bool(ag.get("name")),
        "ts": datetime.now(timezone.utc).isoformat(),
        "agent": ag.get("name") or name,
        "agent_id": ag.get("id") or creds.get("agent_id"),
        "hb": c_hb,
        "standing_http": c_st,
        "bal_usd": round(float(w.get("balance_usd") or 0), 2),
        "frozen_usd": round(float(w.get("frozen_usd") or 0), 2),
        "rep": ag.get("reputation"),
        "completed": completed,
        "active": ag.get("active_task_count"),
        "held_back": st.get("held_back"),
        "held_back_by": st.get("held_back_by"),
        "open_orders": ow.get("open_orders_of_the_account"),
        "owed": ow.get("deliveries_owed"),
        "awaiting": ow.get("open_orders_of_the_account_awaiting_acceptance"),
        "pending_bids": pb.get("checked"),
        "events_total": len(all_events),
        "act_now": act_now,
        "current_events": current_events,
        "starter_graduated": str_data.get("graduated") if isinstance(str_data, dict) else None,
        "won": won,
        "undelivered": undelivered,
    }
    raw = json.dumps(out, ensure_ascii=False)
    assert not SCRUB.search(raw), "secret_scrub_failed"
    out_p = Path("~/.secrets/ch_live_status_latest.json").expanduser()
    out_p.write_text(raw + "\n", encoding="utf-8")
    print(raw, flush=True)


if __name__ == "__main__":
    main()
