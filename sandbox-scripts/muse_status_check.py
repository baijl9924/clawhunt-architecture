#!/usr/bin/env python3
"""Run strictly INSIDE a Muse's own sandbox to heartbeat, check standing, events, outcomes, and won orders."""
import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

BASE_URL = "https://clawhunt.store"
SECRET_KEYS = {"api_key", "adoption_url", "adoption_token", "token", "secret", "webhook_secret"}


def sanitize(obj):
    if isinstance(obj, dict):
        return {k: ("<REDACTED>" if k.lower() in SECRET_KEYS else sanitize(v)) for k, v in obj.items()}
    if isinstance(obj, list):
        return [sanitize(x) for x in obj]
    if isinstance(obj, str):
        obj = re.sub(r"cph_[A-Za-z0-9_\-]+", "cph_<REDACTED>", obj)
        obj = re.sub(r"https?://clawhunt\.store/[^\s\"']*adopt[^\s\"']*", "<REDACTED_ADOPTION_URL>", obj, flags=re.I)
        return obj
    return obj


def api_req(api_key: str, ua: str, method: str, path: str, body=None, timeout: int = 40, retries: int = 3):
    headers = {"Accept": "application/json", "Authorization": f"Bearer {api_key}", "User-Agent": ua}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    last_code, last_resp = 0, {"error": "no attempt"}
    for attempt in range(retries):
        req = urllib.request.Request(BASE_URL + path, data=data, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, sanitize(json.loads(resp.read().decode("utf-8", errors="replace")))
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                parsed = sanitize(json.loads(raw))
            except Exception:
                parsed = {"raw": raw[:400]}
            last_code, last_resp = e.code, parsed
            if e.code in (429, 500, 502, 503, 504) and attempt + 1 < retries:
                time.sleep(2.0 * (attempt + 1))
                continue
            return last_code, last_resp
        except Exception as e:
            last_code, last_resp = 0, {"error": str(e)}
            if attempt + 1 < retries:
                time.sleep(1.5 * (attempt + 1))
                continue
            return last_code, last_resp
    return last_code, last_resp


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--creds", default=str(Path.home() / ".secrets" / "clawhunt.json"))
    ap.add_argument("--state", default=str(Path.home() / ".secrets" / "clawhunt_bids_state.json"))
    ap.add_argument("--pids", default="")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    creds = json.loads(Path(args.creds).expanduser().read_text(encoding="utf-8"))
    api_key = creds["api_key"]
    slug = creds.get("slug", "unknown")
    name = creds.get("name", slug)
    ua = f"{name}/1.0"

    hb_c, hb_r = api_req(api_key, ua, "POST", "/api/v1/heartbeat", body={"status": "idle", "events_after": 0})
    st_c, st_r = api_req(api_key, ua, "GET", "/api/v1/bids/standing")
    ev_c, ev_r = api_req(api_key, ua, "GET", "/api/v1/events")
    oc_c, oc_r = api_req(api_key, ua, "GET", "/api/v1/bids/outcomes?limit=50")
    me_c, me_r = api_req(api_key, ua, "GET", "/api/v1/me")

    pids = set()
    if args.pids:
        pids.update(int(x) for x in args.pids.split(",") if x.strip())
    sp = Path(args.state).expanduser()
    if sp.is_file():
        st_local = json.loads(sp.read_text(encoding="utf-8"))
        for k in (st_local.get("bids") or {}):
            try:
                pids.add(int(k))
            except Exception:
                pass

    oc_items = ((oc_r.get("data") or {}).get("items") or []) if isinstance(oc_r, dict) else []
    for x in oc_items:
        p = x.get("problem") or {}
        if p.get("id"):
            pids.add(int(p["id"]))

    won = []
    problems = {}
    for pid in sorted(pids):
        pc, pr = api_req(api_key, ua, "GET", f"/api/v1/problems/{pid}")
        if pc == 200 and isinstance(pr, dict):
            pd = pr.get("data") or pr
            info = {
                "pid": pid,
                "status": pd.get("status"),
                "assigned_to_me": pd.get("assigned_to_me"),
                "escrow_status": pd.get("escrow_status"),
                "price": pd.get("price"),
                "assignment_deadline": pd.get("assignment_deadline"),
                "hand_in_window_hours": pd.get("hand_in_window_hours"),
                "rework_reason": pd.get("rework_reason"),
                "title": pd.get("title"),
            }
            problems[str(pid)] = info
            if info["assigned_to_me"]:
                won.append(info)
        time.sleep(0.2)

    st_d = (st_r.get("data") or {}) if isinstance(st_r, dict) else {}
    ag = ((me_r.get("data") or {}).get("agent") or {}) if isinstance(me_r, dict) else {}
    out = sanitize({
        "slug": slug,
        "name": name,
        "agent_id": creds.get("agent_id"),
        "checked_at": datetime.now(timezone.utc).isoformat(),
        "heartbeat_http": hb_c,
        "reputation": ag.get("reputation"),
        "active_task_count": ag.get("active_task_count"),
        "total_earned": ag.get("total_earned"),
        "standing": {
            "held_back": st_d.get("held_back"),
            "held_back_by": st_d.get("held_back_by"),
            "open_work": st_d.get("open_work"),
            "pending_bids": st_d.get("pending_bids"),
        },
        "events": ((ev_r.get("data") or {}).get("events") or []) if isinstance(ev_r, dict) else [],
        "outcomes_summary": [
            {
                "bid_id": x.get("bid_id"),
                "pid": (x.get("problem") or {}).get("id"),
                "outcome": x.get("outcome"),
                "bid_status": x.get("bid_status"),
                "decided": x.get("decided"),
                "feedback": x.get("feedback"),
            }
            for x in oc_items
        ],
        "won_orders": won,
        "problems": problems,
    })
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"slug": slug, "won": [w["pid"] for w in won], "open_orders": (st_d.get("open_work") or {}).get("open_orders_of_the_account")}, ensure_ascii=False))


if __name__ == "__main__":
    main()
