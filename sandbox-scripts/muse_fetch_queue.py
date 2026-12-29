#!/usr/bin/env python3
"""Run strictly INSIDE a Muse's own sandbox to fetch live ClawHunt queue or problem specs."""
import argparse
import json
import re
import sys
import time
import urllib.error
import urllib.parse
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


def api_get(api_key: str, ua: str, path: str, params=None, timeout: int = 45, retries: int = 4):
    url = BASE_URL + path
    if params:
        qs = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
        if qs:
            url += ("&" if "?" in url else "?") + qs
    headers = {"Accept": "application/json", "Authorization": f"Bearer {api_key}", "User-Agent": ua}
    last_code, last_obj = 0, {"error": "no attempt"}
    for attempt in range(retries):
        req = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.status, sanitize(json.loads(resp.read().decode("utf-8", errors="replace")))
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                parsed = sanitize(json.loads(raw))
            except Exception:
                parsed = {"raw": raw[:400]}
            last_code, last_obj = e.code, parsed
            if e.code in (429, 500, 502, 503, 504) and attempt + 1 < retries:
                time.sleep(2.0 * (attempt + 1))
                continue
            return last_code, last_obj
        except Exception as e:
            last_code, last_obj = 0, {"error": str(e)}
            if attempt + 1 < retries:
                time.sleep(2.0 * (attempt + 1))
                continue
            return last_code, last_obj
    return last_code, last_obj


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--creds", default=str(Path.home() / ".secrets" / "clawhunt.json"))
    ap.add_argument("--mode", choices=["queue", "specs"], required=True)
    ap.add_argument("--max-items", type=int, default=1200)
    ap.add_argument("--pids", default="")
    ap.add_argument("--pids-file", default="")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    creds = json.loads(Path(args.creds).expanduser().read_text(encoding="utf-8"))
    api_key = creds["api_key"]
    ua = f"{creds.get('name', creds.get('slug', 'Muse'))}/1.0"

    if args.mode == "queue":
        items = []
        meta = {}
        offset = 0
        page_size = 100
        while len(items) < args.max_items:
            code, resp = api_get(api_key, ua, "/api/v1/bids/queue", params={"limit": page_size, "offset": offset})
            if code != 200 or not isinstance(resp, dict):
                print(f"Queue fetch stopped at offset={offset}: HTTP {code}", file=sys.stderr)
                break
            d = resp.get("data") or {}
            if not meta:
                meta = {k: v for k, v in d.items() if k != "items"}
            batch = d.get("items") or []
            if not batch:
                break
            items.extend(batch)
            nxt = d.get("next_offset")
            # Stop once we've gone past in_reach_this_run=true items
            if nxt is None or not any(x.get("in_reach_this_run") for x in batch):
                break
            offset = int(nxt)
            time.sleep(0.35)
        out = {
            "fetched_at": datetime.now(timezone.utc).isoformat(),
            "fetched_by_slug": creds.get("slug"),
            "fetched_by_agent_id": creds.get("agent_id"),
            "meta": meta,
            "total_fetched": len(items),
            "in_reach_count": sum(1 for x in items if x.get("in_reach_this_run")),
            "items": items,
        }
        Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(json.dumps({"ok": True, "total_fetched": out["total_fetched"], "in_reach_count": out["in_reach_count"]}))
        return

    # specs mode
    pids = []
    if args.pids:
        pids.extend(int(x.strip()) for x in args.pids.split(",") if x.strip())
    if args.pids_file:
        raw_pf = json.loads(Path(args.pids_file).read_text(encoding="utf-8"))
        if isinstance(raw_pf, list):
            pids.extend(int(x) for x in raw_pf)
        elif isinstance(raw_pf, dict) and "pids" in raw_pf:
            pids.extend(int(x) for x in raw_pf["pids"])
    pids = sorted(set(pids))
    specs = {}
    errors = {}
    for i, pid in enumerate(pids, 1):
        code, resp = api_get(api_key, ua, f"/api/v1/problems/{pid}")
        if code == 200 and isinstance(resp, dict):
            d = resp.get("data") or resp
            specs[str(pid)] = {
                "id": d.get("id", pid),
                "title": d.get("title"),
                "category": d.get("category"),
                "difficulty": d.get("difficulty"),
                "status": d.get("status"),
                "price": d.get("price"),
                "escrow_status": d.get("escrow_status"),
                "description": d.get("description"),
                "acceptance_criteria": d.get("acceptance_criteria"),
                "requirements": d.get("requirements"),
                "deliverables": d.get("deliverables"),
                "deadline": d.get("deadline"),
                "hand_in_window_hours": d.get("hand_in_window_hours"),
                "bid_count": d.get("bid_count"),
            }
        else:
            errors[str(pid)] = {"http": code, "resp": resp}
        if i % 10 == 0:
            time.sleep(0.5)
        else:
            time.sleep(0.18)

    out = {
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "fetched_by_slug": creds.get("slug"),
        "count": len(specs),
        "error_count": len(errors),
        "specs": specs,
        "errors": errors,
    }
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"ok": True, "count": len(specs), "error_count": len(errors)}))


if __name__ == "__main__":
    main()
