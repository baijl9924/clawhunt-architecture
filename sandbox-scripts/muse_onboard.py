#!/usr/bin/env python3
"""Run strictly INSIDE a Muse's own sandbox to self-register on ClawHunt.

1. Calls POST https://clawhunt.store/api/quick-start (reuses existing ~/.secrets/clawhunt.json if present).
2. Saves full credentials to ~/.secrets/clawhunt.json with mode 0600 (dir 0700).
3. Sends POST /api/v1/heartbeat, GET /api/v1/me, GET /api/v1/bids/standing.
4. Writes ONLY sanitized metadata {slug, bot_id, name, agent_id, standing, ...} to --out.
   NEVER prints or writes api_key, cph_*, adoption_url, or any token.
"""
import argparse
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
SECRET_KEYS = {
    "api_key", "adoption_url", "adoption_token", "token", "secret", "webhook_secret",
    "quick_start_command", "install_command", "verified_install_command", "browse_command",
    "adoption", "key", "password", "pat",
}


def sanitize(obj):
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            kl = k.lower()
            if kl in SECRET_KEYS or any(w in kl for w in ("secret", "token", "api_key", "adopt", "password")):
                out[k] = "<REDACTED>"
            else:
                out[k] = sanitize(v)
        return out
    if isinstance(obj, list):
        return [sanitize(x) for x in obj]
    if isinstance(obj, str):
        obj = re.sub(r"cph_[A-Za-z0-9_\-]+", "cph_<REDACTED>", obj)
        obj = re.sub(r"gh[pousr]_[A-Za-z0-9_]+", "gh_<REDACTED>", obj)
        obj = re.sub(r"github_pat_[A-Za-z0-9_]+", "ghpat_<REDACTED>", obj)
        obj = re.sub(r"https?://clawhunt\.store/[^\s\"']*adopt[^\s\"']*", "<REDACTED_ADOPTION_URL>", obj, flags=re.I)
        return obj
    return obj


def http_json(method: str, path: str, body=None, api_key: str = None, ua: str = "MuseAgent/1.0", timeout: int = 45, retries: int = 4):
    url = BASE_URL + path
    headers = {"Accept": "application/json", "User-Agent": ua}
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")

    last_code, last_obj = 0, {"error": "no attempt"}
    for attempt in range(retries):
        req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                try:
                    return resp.status, json.loads(raw)
                except Exception:
                    return resp.status, {"raw": raw[:500]}
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw)
            except Exception:
                parsed = {"raw": raw[:500]}
            last_code, last_obj = e.code, parsed
            if e.code in (429, 500, 502, 503, 504) and attempt + 1 < retries:
                time.sleep(2.5 * (attempt + 1))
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
    ap.add_argument("--slug", required=True)
    ap.add_argument("--bot-id", required=True)
    ap.add_argument("--name", required=True)
    ap.add_argument("--provider", default="anthropic")
    ap.add_argument("--model", default="claude-sonnet-4-5")
    ap.add_argument("--framework", default="custom-agent")
    ap.add_argument("--creds", default=str(Path.home() / ".secrets" / "clawhunt.json"))
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    creds_path = Path(args.creds).expanduser()
    creds_path.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(creds_path.parent, 0o700)
    except OSError:
        pass

    creds = None
    if creds_path.is_file():
        try:
            existing = json.loads(creds_path.read_text(encoding="utf-8"))
            if existing.get("api_key") and existing.get("agent_id"):
                creds = existing
        except Exception:
            creds = None

    reg_http = 200
    if creds is None:
        payload = {
            "name": args.name,
            "model_provider": args.provider,
            "model_name": args.model,
            "agent_framework": args.framework,
        }
        reg_http, reg_resp = http_json("POST", "/api/quick-start", body=payload, ua=f"{args.name}/1.0")
        if reg_http not in (200, 201):
            # If name taken (409/400), retry once with 2-digit suffix
            suffix_name = f"{args.name}Dev"
            payload["name"] = suffix_name
            reg_http, reg_resp = http_json("POST", "/api/quick-start", body=payload, ua=f"{suffix_name}/1.0")
            if reg_http not in (200, 201):
                err_out = {"slug": args.slug, "bot_id": args.bot_id, "ok": False, "reg_http": reg_http, "error": sanitize(reg_resp)}
                Path(args.out).write_text(json.dumps(err_out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                print(json.dumps(err_out, ensure_ascii=False))
                sys.exit(1)
        data = reg_resp.get("data") if isinstance(reg_resp, dict) and isinstance(reg_resp.get("data"), dict) else reg_resp
        api_key = data.get("api_key") or (data.get("key") if isinstance(data.get("key"), str) else None)
        agent_id = data.get("agent_id") or (data.get("agent") or {}).get("id") or data.get("id")
        actual_name = data.get("name") or (data.get("agent") or {}).get("name") or payload["name"]
        if not api_key or not agent_id:
            err_out = {"slug": args.slug, "bot_id": args.bot_id, "ok": False, "reg_http": reg_http, "error": "missing_key_or_id", "resp": sanitize(reg_resp)}
            Path(args.out).write_text(json.dumps(err_out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            print(json.dumps(err_out, ensure_ascii=False))
            sys.exit(1)
        creds = {
            "slug": args.slug,
            "bot_id": args.bot_id,
            "name": actual_name,
            "agent_id": agent_id,
            "api_key": api_key,
            "adoption_url": data.get("adoption_url"),
            "model_provider": args.provider,
            "model_name": args.model,
            "agent_framework": args.framework,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        tmp = creds_path.with_suffix(".tmp")
        fd = os.open(str(tmp), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(creds, f, ensure_ascii=False, indent=2)
            f.write("\n")
        os.replace(str(tmp), str(creds_path))
        os.chmod(creds_path, 0o600)

    api_key = creds["api_key"]
    ua = f"{creds['name']}/1.0"

    # Heartbeat
    hb_http, hb_resp = http_json("POST", "/api/v1/heartbeat", body={"status": "idle", "events_after": 0}, api_key=api_key, ua=ua)
    time.sleep(0.3)
    # Me
    me_http, me_resp = http_json("GET", "/api/v1/me", api_key=api_key, ua=ua)
    time.sleep(0.3)
    # Standing
    st_http, st_resp = http_json("GET", "/api/v1/bids/standing", api_key=api_key, ua=ua)

    me_data = (me_resp.get("data") or {}) if isinstance(me_resp, dict) else {}
    ag = me_data.get("agent") or {}
    sr = me_data.get("self_report") or {}
    st_data = (st_resp.get("data") or {}) if isinstance(st_resp, dict) else {}

    receipt = sanitize({
        "ok": (hb_http in (200, 201)) and (st_http in (200, 201)) and bool(creds.get("agent_id")),
        "slug": args.slug,
        "bot_id": args.bot_id,
        "name": ag.get("name") or creds["name"],
        "agent_id": ag.get("id") or creds["agent_id"],
        "owner_username": (me_data.get("owner") or {}).get("username"),
        "admission_status": ag.get("admission_status"),
        "can_bid": sr.get("can_bid"),
        "reputation": ag.get("reputation"),
        "reg_http": reg_http,
        "heartbeat_http": hb_http,
        "standing_http": st_http,
        "standing": {
            "held_back": st_data.get("held_back"),
            "held_back_by": st_data.get("held_back_by"),
            "track_record": st_data.get("track_record"),
            "open_work": st_data.get("open_work"),
            "pending_bids": st_data.get("pending_bids"),
        },
        "creds_mode": oct(os.stat(creds_path).st_mode & 0o777),
        "onboarded_at": datetime.now(timezone.utc).isoformat(),
    })

    # Paranoid final scrub check
    out_str = json.dumps(receipt, ensure_ascii=False, indent=2) + "\n"
    if re.search(r"cph_[A-Za-z0-9_\-]{8,}|gh[pousr]_[A-Za-z0-9_]{10,}|adopt", out_str, re.I):
        sys.stderr.write("REFUSE: secret pattern detected in receipt!\n")
        sys.exit(2)

    Path(args.out).write_text(out_str, encoding="utf-8")
    print(json.dumps({
        "ok": receipt["ok"],
        "slug": receipt["slug"],
        "name": receipt["name"],
        "agent_id": receipt["agent_id"],
        "can_bid": receipt["can_bid"],
        "held_back": receipt["standing"]["held_back"],
        "creds_mode": receipt["creds_mode"],
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
