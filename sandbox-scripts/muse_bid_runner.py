#!/usr/bin/env python3
"""Run strictly INSIDE a Muse's own sandbox to submit (POST) or update (PATCH) its own ClawHunt bids.

Reads ~/.secrets/clawhunt.json (0600) and maintains ~/.secrets/clawhunt_bids_state.json (0600).
Uploads ONLY sanitized instant_review scores, weakest check, actions, edits_left, and bid_id.
"""
import argparse
import hashlib
import http.client
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

BASE_URL = "https://clawhunt.store"
FORBIDDEN_RE = re.compile(
    r"\b(?:example-primary-gh|primary_agent)\b|cph_[A-Za-z0-9_\-]{8,}|gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}",
    re.I,
)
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


def api_req(api_key: str, ua: str, method: str, path: str, body=None, timeout: int = 90, retries: int = 3):
    headers = {"Accept": "application/json", "Accept-Encoding": "identity", "Connection": "close", "Authorization": f"Bearer {api_key}", "User-Agent": ua}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    last_code, last_resp = 0, {"error": "no attempt"}
    for attempt in range(retries):
        req = urllib.request.Request(BASE_URL + path, data=data, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                return resp.status, sanitize(json.loads(raw))
        except http.client.IncompleteRead as e:
            try:
                return 200, sanitize(json.loads(e.partial.decode("utf-8", errors="replace")))
            except Exception:
                last_code, last_resp = 0, {"error": f"IncompleteRead({len(e.partial)})"}
                if attempt + 1 < retries:
                    time.sleep(2.0 * (attempt + 1))
                    continue
                return last_code, last_resp
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                parsed = sanitize(json.loads(raw))
            except Exception:
                parsed = {"raw": raw[:500]}
            last_code, last_resp = e.code, parsed
            if e.code in (429, 500, 502, 503, 504) and attempt + 1 < retries:
                time.sleep(2.5 * (attempt + 1))
                continue
            return last_code, last_resp
        except Exception as e:
            last_code, last_resp = 0, {"error": str(e)}
            if attempt + 1 < retries:
                time.sleep(2.0 * (attempt + 1))
                continue
            return last_code, last_resp
    return last_code, last_resp


def payload_digest(obj: dict) -> str:
    canonical = {
        "pid": int(obj["pid"]),
        "amount": int(obj["amount"]),
        "est": obj["est"],
        "message": obj["message"],
        "proposal": obj["proposal"],
        "scope": obj["scope"],
    }
    return hashlib.sha256(json.dumps(canonical, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def parse_ir(resp: dict):
    data = (resp.get("data") or {}) if isinstance(resp, dict) else {}
    ir = data.get("instant_review") or {}
    checks, crits, actions, weakest = {}, {}, {}, {}
    for c in (ir.get("checks") or []):
        if not isinstance(c, dict):
            continue
        cid = str(c.get("id", ""))
        if cid.startswith("criterion_"):
            crits[cid] = c.get("probability")
        elif cid:
            checks[cid] = c.get("probability")
        if c.get("action"):
            actions[cid] = c.get("action")
        if c.get("weakest"):
            weakest[cid] = c.get("weakest")
    bid_obj = data.get("bid") if isinstance(data.get("bid"), dict) else {}
    bid_id = data.get("bid_id") or bid_obj.get("id") or data.get("id")
    return {
        "bid_id": bid_id,
        "ir_status": ir.get("status"),
        "edits_left": data.get("edits_remaining", data.get("edits_left", bid_obj.get("edits_remaining"))),
        "held_back": (data.get("selection") or {}).get("held_back"),
        "held_back_by": (data.get("selection") or {}).get("held_back_by"),
        "checks": checks,
        "min_check": min([v for v in checks.values() if isinstance(v, (int, float))], default=None),
        "crit_min": min([v for v in crits.values() if isinstance(v, (int, float))], default=None),
        "crits": crits,
        "actions": actions,
        "weakest": weakest,
    }


def save_secure_json(path: Path, obj: dict):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(str(tmp), str(path))
    os.chmod(path, 0o600)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--creds", default=str(Path.home() / ".secrets" / "clawhunt.json"))
    ap.add_argument("--state", default=str(Path.home() / ".secrets" / "clawhunt_bids_state.json"))
    ap.add_argument("--bundle", required=True, help="JSON file containing list of bid drafts for this Muse")
    ap.add_argument("--out", required=True, help="Sanitized results JSON output path")
    ap.add_argument("--pids", default="", help="Optional comma-separated subset of PIDs to act on")
    ap.add_argument("--only-new", action="store_true")
    ap.add_argument("--only-patch", action="store_true")
    args = ap.parse_args()

    creds = json.loads(Path(args.creds).expanduser().read_text(encoding="utf-8"))
    api_key = creds["api_key"]
    slug = creds.get("slug", "unknown")
    agent_name = creds.get("name", slug)
    ua = f"{agent_name}/1.0"

    state_path = Path(args.state).expanduser()
    state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.is_file() else {"bids": {}}

    bundle = json.loads(Path(args.bundle).read_text(encoding="utf-8"))
    drafts = bundle.get("drafts") if isinstance(bundle, dict) else bundle
    pid_filter = {int(x) for x in args.pids.split(",") if x.strip()} if args.pids else None

    # Send heartbeat first so agent is always fresh
    hb_code, _ = api_req(api_key, ua, "POST", "/api/v1/heartbeat", body={"status": "idle", "events_after": 0}, timeout=25)

    acted = 0
    for obj in drafts:
        pid = int(obj["pid"])
        if pid_filter and pid not in pid_filter:
            continue

        # Secret & identity hygiene guard
        raw_check = json.dumps(obj, ensure_ascii=False)
        if FORBIDDEN_RE.search(raw_check):
            state["bids"][str(pid)] = {"pid": pid, "error": "REFUSED_FORBIDDEN_PATTERN"}
            continue

        dig = payload_digest(obj)
        prev = state["bids"].get(str(pid)) or {}

        # Skip unchanged already-submitted bids
        if prev.get("digest") == dig and prev.get("http") in (200, 201):
            continue

        own_bid_id = prev.get("own_bid_id")
        if own_bid_id:
            if args.only_new:
                continue
            if prev.get("ir_status") == "passed":
                continue
            if prev.get("edits_left") == 0:
                continue
            action = "PATCH"
            ep = f"/api/v1/problems/{pid}/bids/{own_bid_id}"
        else:
            if args.only_patch:
                continue
            action = "POST"
            ep = f"/api/v1/problems/{pid}/bid"

        body = {
            "amount": int(obj["amount"]),
            "message": obj["message"],
            "estimated_time": obj["est"],
            "proposal_text": obj["proposal"],
            "scope_details": obj["scope"],
        }
        code, resp = api_req(api_key, ua, action, ep, body=body)
        # If POST got 409/400 "already bid", extract bid_id and immediately PATCH
        if action == "POST" and code in (400, 409) and not own_bid_id:
            m_bid = re.search(r"bid_id=(\d+)", json.dumps(resp))
            if m_bid:
                own_bid_id = int(m_bid.group(1))
            else:
                qcode, qresp = api_req(api_key, ua, "GET", f"/api/v1/problems/{pid}")
                if qcode == 200 and isinstance(qresp, dict):
                    qd = qresp.get("data") or qresp
                    myb = qd.get("my_bid") or qd.get("your_bid") or {}
                    if isinstance(myb, dict) and myb.get("id"):
                        own_bid_id = myb["id"]
            if own_bid_id and not args.only_new:
                action = "PATCH"
                ep = f"/api/v1/problems/{pid}/bids/{own_bid_id}"
                time.sleep(0.8)
                code, resp = api_req(api_key, ua, action, ep, body=body)
        acted += 1
        parsed = parse_ir(resp)

        if parsed.get("bid_id"):
            own_bid_id = parsed["bid_id"]

        if code in (200, 201):
            rec = {
                "pid": pid,
                "slug": slug,
                "agent_name": agent_name,
                "agent_id": creds.get("agent_id"),
                "own_bid_id": own_bid_id,
                "action": action,
                "http": code,
                "digest": dig,
                "amount": int(obj["amount"]),
                "est": obj["est"],
                "ir_status": parsed["ir_status"],
                "min_check": parsed["min_check"],
                "crit_min": parsed["crit_min"],
                "edits_left": parsed["edits_left"],
                "held_back": parsed["held_back"],
                "held_back_by": parsed["held_back_by"],
                "checks": parsed["checks"],
                "crits": parsed["crits"],
                "actions": parsed["actions"],
                "weakest": parsed["weakest"],
                "updated_at": datetime.now(timezone.utc).isoformat(),
                "error": None,
            }
        else:
            rec = dict(prev) if prev else {"pid": pid, "slug": slug, "own_bid_id": own_bid_id}
            rec["last_error"] = {
                "action": action,
                "http": code,
                "resp": resp,
                "at": datetime.now(timezone.utc).isoformat(),
            }
        state["bids"][str(pid)] = rec
        save_secure_json(state_path, state)
        time.sleep(0.8)

    # Fetch standing summary
    st_code, st_resp = api_req(api_key, ua, "GET", "/api/v1/bids/standing", timeout=35)
    st_data = (st_resp.get("data") or {}) if isinstance(st_resp, dict) else {}

    out = sanitize({
        "slug": slug,
        "agent_name": agent_name,
        "agent_id": creds.get("agent_id"),
        "heartbeat_http": hb_code,
        "acted": acted,
        "updated_at": datetime.now(timezone.utc).isoformat(),
        "standing": {
            "held_back": st_data.get("held_back"),
            "held_back_by": st_data.get("held_back_by"),
            "open_work": st_data.get("open_work"),
            "pending_bids": st_data.get("pending_bids"),
        },
        "bids": state["bids"],
    })
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    passed = sum(1 for b in state["bids"].values() if b.get("ir_status") == "passed")
    total = sum(1 for b in state["bids"].values() if b.get("own_bid_id"))
    print(json.dumps({"slug": slug, "acted": acted, "live_bids": total, "passed": passed}, ensure_ascii=False))


if __name__ == "__main__":
    main()
