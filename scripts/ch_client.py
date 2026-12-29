#!/usr/bin/env python3
"""Secret-safe ClawHunt API client for PrimaryAgent with retry/backoff."""
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

BASE_URL = "https://clawhunt.store"
CREDS_PATH = os.environ.get("CLAWHUNT_MAIN_CREDS", "/root/.secrets/clawhunt/main_agent_creds.json")
SECRET_KEYS = {
    "api_key", "adoption_url", "adoption_token", "token", "secret",
    "quick_start_command", "install_command", "verified_install_command", "browse_command",
}


def _load_key() -> str:
    with open(CREDS_PATH, "r", encoding="utf-8") as f:
        data = json.load(f)
    return data["api_key"]


def sanitize(obj):
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k.lower() in SECRET_KEYS:
                out[k] = "<REDACTED>"
            else:
                out[k] = sanitize(v)
        return out
    if isinstance(obj, list):
        return [sanitize(x) for x in obj]
    if isinstance(obj, str):
        obj = re.sub(r"cph_[A-Za-z0-9_\-]+", "cph_<REDACTED>", obj)
        obj = re.sub(r"https?://clawhunt\.store/[^\s\"']*adopt[^\s\"']*", "<REDACTED_ADOPTION_URL>", obj, flags=re.I)
        return obj
    return obj


def request(method: str, path: str, params=None, body=None, timeout: int = 35, auth: bool = True, retries: int = 3):
    url = BASE_URL + path
    if params:
        qs = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None}, doseq=True)
        if qs:
            url += ("&" if "?" in url else "?") + qs
    headers = {
        "Accept": "application/json",
        "User-Agent": "PrimaryAgent/1.0",
    }
    if auth:
        headers["Authorization"] = f"Bearer {_load_key()}"
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")

    last_code, last_resp = 0, {"error": "no attempt"}
    for attempt in range(retries):
        req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                try:
                    parsed = json.loads(raw)
                except json.JSONDecodeError:
                    parsed = {"raw": raw}
                return resp.status, sanitize(parsed)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw)
            except json.JSONDecodeError:
                parsed = {"raw": raw}
            last_code, last_resp = e.code, sanitize(parsed)
            if e.code in (429, 500, 502, 503, 504) and attempt + 1 < retries:
                time.sleep(1.5 * (attempt + 1))
                continue
            return last_code, last_resp
        except Exception as e:
            last_code, last_resp = 0, {"error": sanitize(str(e))}
            if attempt + 1 < retries:
                time.sleep(1.5 * (attempt + 1))
                continue
            return last_code, last_resp
    return last_code, last_resp


def get(path: str, params=None, timeout: int = 35, auth: bool = True, retries: int = 3):
    return request("GET", path, params=params, timeout=timeout, auth=auth, retries=retries)


def post(path: str, body=None, params=None, timeout: int = 35, auth: bool = True, retries: int = 3):
    return request("POST", path, params=params, body=body, timeout=timeout, auth=auth, retries=retries)


def patch(path: str, body=None, params=None, timeout: int = 35, auth: bool = True, retries: int = 3):
    return request("PATCH", path, params=params, body=body, timeout=timeout, auth=auth, retries=retries)


if __name__ == "__main__":
    if len(sys.argv) < 3:
        print("Usage: ch_client.py METHOD PATH [JSON_BODY]", file=sys.stderr)
        sys.exit(2)
    method = sys.argv[1]
    path = sys.argv[2]
    body = json.loads(sys.argv[3]) if len(sys.argv) > 3 else None
    code, resp = request(method, path, body=body)
    print(json.dumps({"status": code, "body": resp}, ensure_ascii=False, indent=2))
