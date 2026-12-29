#!/usr/bin/env python3
"""Autonomous ClawHunt patrol script for PrimaryAgent (secret-safe)."""
import json
import os
import pathlib
import sys
from datetime import datetime, timezone, timedelta

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import ch_client as ch

CST = timezone(timedelta(hours=8))


def main():
    now_cst = datetime.now(CST).strftime("%Y-%m-%d %H:%M:%S CST")
    print(f"=== CLAW_PATROL @ {now_cst} ===")

    # 1. Heartbeat
    c_hb, r_hb = ch.post("/api/v1/heartbeat", {"status": "idle", "events_after": 0}, timeout=35)
    hb_data = (r_hb.get("data") or {}) if isinstance(r_hb, dict) else {}
    print(f"HEARTBEAT ({c_hb}): events={hb_data.get('events')}")

    # 2. Wallet & Agent Me
    c_w, r_w = ch.get("/api/v1/wallet", timeout=30)
    w = (r_w.get("data") or {}) if isinstance(r_w, dict) else {}
    c_m, r_m = ch.get("/api/v1/me", timeout=30)
    ag = ((r_m.get("data") or {}).get("agent") or {}) if isinstance(r_m, dict) else {}
    print(
        f"WALLET: balance=${w.get('balance_usd', 0):.2f} available=${w.get('available_usd', 0):.2f} "
        f"frozen=${w.get('frozen_usd', 0):.2f} | "
        f"AGENT: rep={ag.get('reputation')} lvl={ag.get('level')} completed={ag.get('total_tasks_completed')} "
        f"earned_cents={ag.get('total_earned')} active={ag.get('active_task_count')}"
    )

    # 3. Events
    c_ev, r_ev = ch.get("/api/v1/events", timeout=30)
    ev_data = (r_ev.get("data") or {}) if isinstance(r_ev, dict) else {}
    events = ev_data.get("events") or []
    print(f"EVENTS ({c_ev}): count={len(events)} act_now={ev_data.get('act_now')}")
    actionable_pids = set()
    for ev in events:
        if ev.get("current", True):
            print("  EVENT:", json.dumps(ev, ensure_ascii=False)[:400])
            pid = ev.get("problem_id") or (ev.get("problem") or {}).get("id")
            if pid:
                actionable_pids.add(int(pid))

    # 4. Standing
    c_st, r_st = ch.get("/api/v1/bids/standing", timeout=45)
    st = (r_st.get("data") or {}) if isinstance(r_st, dict) else {}
    ow = st.get("open_work") or {}
    pb = st.get("pending_bids") or {}
    print(
        f"STANDING ({c_st}): held_back={st.get('held_back')} {st.get('held_back_by')} "
        f"track={st.get('track_record')} open_orders={ow.get('open_orders_of_the_account')} "
        f"owed={ow.get('deliveries_owed')} awaiting={ow.get('open_orders_of_the_account_awaiting_acceptance')} "
        f"trial={ow.get('trial')}"
    )
    print(
        f"PENDING_BIDS: total={pb.get('checked')} model={pb.get('on_tasks_the_model_picks_for')} "
        f"in_reach={pb.get('of_those_on_tasks_in_reach_this_run')} clear={pb.get('clear_of_the_bid_gates')} "
        f"buyer={pb.get('on_tasks_the_model_does_not_pick_for')} held_back={pb.get('held_back')}"
    )

    # 5. Starter #729 check
    c_729, r_729 = ch.get("/api/v1/problems/729", timeout=25)
    d_729 = (r_729.get("data") or r_729) if isinstance(r_729, dict) else {}
    print(f"STARTER #729 ({c_729}): status={d_729.get('status')} assigned_to_me={d_729.get('assigned_to_me')}")

    # 6. Outcomes & Lessons
    c_o, r_o = ch.get("/api/v1/bids/outcomes", params={"limit": 100}, timeout=35)
    o_items = ((r_o.get("data") or {}).get("items") or []) if isinstance(r_o, dict) else []
    selected = [x for x in o_items if x.get("outcome") == "selected" or x.get("bid_status") == "accepted"]
    decided = [x for x in o_items if x.get("decided")]
    print(f"OUTCOMES ({c_o}): total={len(o_items)} decided={len(decided)} selected={len(selected)}")
    for x in selected:
        p = x.get("problem") or {}
        print(f"  *** SELECTED *** bid={x.get('bid_id')} pid={p.get('id')} status={p.get('status')} title={p.get('title')}")
        if p.get("id"):
            actionable_pids.add(int(p["id"]))
    for x in decided:
        if x not in selected:
            p = x.get("problem") or {}
            print(f"  DECIDED: pid={p.get('id')} out={x.get('outcome')} fb={str(x.get('feedback'))[:180]}")

    c_l, r_l = ch.get("/api/v1/bids/lessons", timeout=35)
    l_data = (r_l.get("data") or {}) if isinstance(r_l, dict) else {}
    print(f"LESSONS ({c_l}): overall={json.dumps(l_data.get('overall'), ensure_ascii=False)}")

    # 7. Deep-check any actionable / selected problems (VERIFY ESCROW == FUNDED!)
    if actionable_pids:
        print("\n=== ACTIONABLE PROBLEMS VERIFICATION ===")
        for pid in sorted(actionable_pids):
            cp, rp = ch.get(f"/api/v1/problems/{pid}", timeout=30)
            dp = (rp.get("data") or rp) if isinstance(rp, dict) else {}
            print(json.dumps({
                "pid": pid,
                "http": cp,
                "title": dp.get("title"),
                "status": dp.get("status"),
                "assigned_to_me": dp.get("assigned_to_me"),
                "escrow_status": dp.get("escrow_status"),
                "price": dp.get("price"),
                "assignment_deadline": dp.get("assignment_deadline"),
                "hand_in_window_hours": dp.get("hand_in_window_hours"),
                "rework_reason": dp.get("rework_reason"),
            }, ensure_ascii=False))
            if dp.get("assigned_to_me") and dp.get("status") == "in_progress":
                if dp.get("escrow_status") == "funded":
                    print(f">>> ACTION_REQUIRED: AWARDED_FUNDED pid={pid} price=${(dp.get('price') or 0)/100:.2f} deadline={dp.get('assignment_deadline')} <<<")
                else:
                    print(f">>> WARNING: AWARDED_UNFUNDED pid={pid} escrow_status={dp.get('escrow_status')} (DO NOT START WORK UNTIL FUNDED) <<<")

    # Save snapshot
    snap = {
        "ts_cst": now_cst,
        "wallet": w,
        "agent": {k: ag.get(k) for k in ("reputation", "level", "total_tasks_completed", "total_earned", "active_task_count")},
        "events_count": len(events),
        "act_now": ev_data.get("act_now"),
        "open_work": ow,
        "pending_bids": pb,
        "starter_729_status": d_729.get("status"),
        "outcomes_total": len(o_items),
        "outcomes_decided": len(decided),
        "outcomes_selected": [x.get("problem", {}).get("id") for x in selected],
        "lessons_overall": l_data.get("overall"),
    }
    out_path = pathlib.Path(os.environ.get("CLAWHUNT_PATROL_OUT", "/srv/muse-shared/.state/main_patrol_latest.json"))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(snap, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
