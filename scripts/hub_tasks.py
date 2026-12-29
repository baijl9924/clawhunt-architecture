#!/usr/bin/env python3
"""Shared-Hub incremental task observer and best-effort state reporter.

Usage:
  python3 hub_tasks.py watch                     # print incremental events since last cursor, then exit
  python3 hub_tasks.py watch --follow 15         # poll incremental events every 15s (zero sandbox RPCs)
  python3 hub_tasks.py list [--state approved]   # list active tasks and remaining lease TTL
  python3 hub_tasks.py heartbeat <agent>         # silently extend active leases without event-log bloat
  python3 hub_tasks.py transition <task_id> <agent> <state> [--note ...] [--log ...]
"""
import argparse
import fcntl
import json
import os
import pathlib
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_ENV_FILE = pathlib.Path(os.environ.get("BOTARK_ENV_FILE", "/opt/botark-cloud/.env"))
DEFAULT_CURSOR = pathlib.Path(os.environ.get("HUB_CURSOR_FILE", "/srv/muse-shared/.state/hub-watch-cursor"))
BASE_EVENT_TYPES = "claim_created,claim_transitioned,claim_done,claim_expired,claim_released,help_opened"
CLAWHUNT_EVENT_TYPES = "clawhunt_board_updated,clawhunt_claim_claim,clawhunt_claim_release"


def _read_env_file(path: pathlib.Path = DEFAULT_ENV_FILE) -> dict:
    out = {}
    if not path.is_file():
        return out
    try:
        for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            out[k.strip()] = v.strip()
    except Exception:
        pass
    return out


def _hub_config():
    fenv = _read_env_file()
    base = (
        os.environ.get("HUB_URL")
        or os.environ.get("SHARED_HUB_URL")
        or fenv.get("SHARED_HUB_URL")
        or "http://127.0.0.1:18790"
    ).rstrip("/")
    tok = (
        os.environ.get("HUB_TOKEN")
        or os.environ.get("SHARED_TOKEN")
        or fenv.get("SHARED_TOKEN")
        or ""
    ).strip()
    return base, tok


def call(method: str, path: str, body=None, timeout: int = 8):
    """Call Shared-Hub authenticated JSON API. Returns (http_status, parsed_json). Status 0 means unreachable."""
    base, tok = _hub_config()
    if not tok:
        return 0, {"ok": False, "error": "shared_hub_token_not_configured"}
    headers = {"Authorization": f"Bearer {tok}", "Accept": "application/json"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(base + path, data=data, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", "replace")
            return resp.status, (json.loads(raw) if raw.strip() else {})
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"ok": False, "error": raw[:240] or f"HTTP {e.code}"}
    except (OSError, ValueError) as e:
        return 0, {"ok": False, "error": str(e)}


def heartbeat(agent: str, ttl_minutes: int = 60, timeout: int = 4):
    """Silently extend active leases for an agent (emits no SSE event)."""
    return call("POST", "/claims/heartbeat", {"agent": agent, "ttl_minutes": int(ttl_minutes)}, timeout=timeout)


def transition(
    task_id: str,
    agent: str,
    state: str,
    actor: str = "judge",
    note: str = "",
    log: str = "",
    auto_mail: bool = True,
    timeout: int = 5,
):
    payload = {
        "task_id": task_id,
        "author": agent,
        "actor": actor,
        "state": state,
        "note": note,
        "auto_mail": bool(auto_mail),
    }
    if log:
        payload["ci_log"] = log
    return call("POST", "/claims/transition", payload, timeout=timeout)


def done(task_id: str, agent: str, result: str = "", artifact_path: str = "", group: str = "fleet", timeout: int = 5):
    payload = {
        "task_id": task_id,
        "agent": agent,
        "result": result,
        "group": group,
        "allow_unclaimed": True,
    }
    if artifact_path:
        payload["artifact_path"] = artifact_path
    return call("POST", "/claims/done", payload, timeout=timeout)


def show_claims(state: str = "", group: str = "") -> bool:
    qs = {}
    if state:
        qs["state"] = state
    if group:
        qs["group"] = group
    suffix = ("?" + urllib.parse.urlencode(qs)) if qs else ""
    code, r = call("GET", f"/claims{suffix}")
    if code != 200 or not isinstance(r, dict):
        print(f"HUB_ERROR {code} {r.get('error') if isinstance(r, dict) else r}")
        return False
    active = r.get("active") or []
    if not active:
        print("ACTIVE_CLAIMS: 0")
        return True
    now_s = time.time()
    for c in active:
        left_min = int((float(c.get("expires_at") or 0) / 1000.0 - now_s) / 60.0)
        note = str(c.get("state_note") or c.get("title") or "").strip()
        extra = f" note={note[:80]}" if note else ""
        print(f"ACTIVE {c.get('task_id')} {c.get('agent')} state={c.get('state') or 'claimed'} lease={left_min}min{extra}")
    return True


def _format_event_line(e: dict) -> str:
    et = str(e.get("type") or "")
    task = str(e.get("task_id") or e.get("entity_id") or "")
    who = str(e.get("agent") or e.get("owner") or "")
    if et == "claim_transitioned":
        return f"STATE {task} {who} {e.get('from_state')} -> {e.get('to_state')} (by {e.get('actor') or '-'})"
    labels = {
        "claim_created": "DISPATCHED",
        "claim_done": "SUBMITTED",
        "claim_released": "RELEASED",
        "claim_expired": "OFFLINE",
        "help_opened": "ESCALATE",
    }
    label = labels.get(et, et.upper())
    detail = str(e.get("title") or e.get("note") or "").strip()
    return " ".join(x for x in (label, task, who, detail[:100]) if x)


def watch_once(cursor_path: pathlib.Path = DEFAULT_CURSOR, include_clawhunt: bool = False) -> bool:
    """Read incremental hub events under an exclusive cursor flock so concurrent watchers never race."""
    cursor_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = cursor_path.with_suffix(cursor_path.suffix + ".lock")
    types = f"{BASE_EVENT_TYPES},{CLAWHUNT_EVENT_TYPES}" if include_clawhunt else BASE_EVENT_TYPES
    with open(lock_path, "w", encoding="utf-8") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            cur = cursor_path.read_text(encoding="utf-8").strip() if cursor_path.is_file() else ""
            since_val = cur if cur.isdigit() else "0"
            q = urllib.parse.urlencode({"format": "json", "limit": "500", "types": types, "since": since_val})
            code, r = call("GET", f"/events?{q}")
            if code != 200 or not isinstance(r, dict):
                print(f"HUB_ERROR {code} {r.get('error') if isinstance(r, dict) else r}")
                return False
            if not cur or r.get("truncated"):
                print("RESYNC")
                if not show_claims():
                    return False
            else:
                for ev in r.get("events") or []:
                    print(_format_event_line(ev))
            tmp = cursor_path.with_suffix(cursor_path.suffix + ".tmp")
            tmp.write_text(str(r.get("last_id", 0)) + "\n", encoding="utf-8")
            tmp.replace(cursor_path)
            return True
        finally:
            fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def main():
    ap = argparse.ArgumentParser(description="Shared-Hub incremental task watcher and state client")
    sub = ap.add_subparsers(dest="cmd", required=True)

    pw = sub.add_parser("watch", help="Print incremental task events since last cursor")
    pw.add_argument("--follow", type=int, default=0, metavar="SEC", help="Keep polling every N seconds")
    pw.add_argument("--cursor-file", default=str(DEFAULT_CURSOR), help="Path to cursor file")
    pw.add_argument("--include-clawhunt", action="store_true", help="Also print clawhunt_* host notifications")

    pl = sub.add_parser("list", help="List active tasks in Shared-Hub")
    pl.add_argument("--state", choices=["claimed", "in_review", "approved", "ci_failed"], default="")
    pl.add_argument("--group", choices=["all", "code", "video", "fleet"], default="")

    ph = sub.add_parser("heartbeat", help="Silently extend active leases for an agent")
    ph.add_argument("agent")
    ph.add_argument("--ttl-min", type=int, default=60)

    pt = sub.add_parser("transition", help="Transition an active task claim state")
    pt.add_argument("task_id")
    pt.add_argument("agent")
    pt.add_argument("state", choices=["claimed", "in_review", "approved", "ci_failed"])
    pt.add_argument("--actor", default="host")
    pt.add_argument("--note", default="")
    pt.add_argument("--log", default="")

    args = ap.parse_args()
    if args.cmd == "list":
        sys.exit(0 if show_claims(state=args.state, group=args.group) else 1)
    if args.cmd == "heartbeat":
        code, r = heartbeat(args.agent, ttl_minutes=args.ttl_min)
        print(json.dumps(r, ensure_ascii=False, indent=2))
        sys.exit(0 if code == 200 else 1)
    if args.cmd == "transition":
        code, r = transition(args.task_id, args.agent, args.state, actor=args.actor, note=args.note, log=args.log)
        print(json.dumps(r, ensure_ascii=False, indent=2))
        sys.exit(0 if code == 200 else 1)

    cpath = pathlib.Path(args.cursor_file)
    while True:
        ok = watch_once(cursor_path=cpath, include_clawhunt=args.include_clawhunt)
        if not args.follow:
            sys.exit(0 if ok else 1)
        time.sleep(max(1, args.follow))


if __name__ == "__main__":
    main()
