#!/usr/bin/env python3
"""Generic CLI for BotArk Muse Control API (REST + MCP)."""
import argparse, json, os, pathlib, random, subprocess, sys, time, urllib.error, urllib.parse, urllib.request

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))
import muse_rpc

def load_env_file(path_str):
    env = {}
    if not path_str:
        return env
    p = pathlib.Path(path_str)
    if p.exists():
        for line in p.read_text().splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            env[k.strip()] = v.strip()
    return env

def api_call(args, method, path, body=None, timeout=30, require_auth=True):
    env_file = args.env_file or os.environ.get("BOTARK_ENV_FILE") or "/opt/botark-cloud/.env"
    file_env = load_env_file(env_file)
    port = os.environ.get("BOTARK_MUSE_API_PORT") or file_env.get("BOTARK_MUSE_API_PORT") or "19480"
    base_url = (
        args.base_url
        or os.environ.get("BOTARK_MUSE_API_URL")
        or f"http://127.0.0.1:{port}"
    ).rstrip("/")
    token = args.token or os.environ.get("BOTARK_MUSE_API_TOKEN") or file_env.get("BOTARK_MUSE_API_TOKEN") or ""
    url = f"{base_url}{path}"
    headers = {"Accept": "application/json"}
    if require_auth:
        headers["Authorization"] = f"Bearer {token}"
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"ok": False, "error": raw}

def main():
    p = argparse.ArgumentParser(description="Control BotArk Muse accounts via local REST/MCP API")
    p.add_argument("--base-url", help="Override API base URL (env: BOTARK_MUSE_API_URL)")
    p.add_argument("--token", help="Override Bearer token (env: BOTARK_MUSE_API_TOKEN)")
    p.add_argument("--env-file", help="Path to .env file (env: BOTARK_ENV_FILE)")
    sub = p.add_subparsers(dest="cmd", required=True)

    sub.add_parser("health")
    p_list = sub.add_parser("list")
    p_list.add_argument("--status")
    p_list.add_argument("--group")
    p_list.add_argument("--dormant", choices=["true", "false"])
    p_wake = sub.add_parser("wake")
    p_wake.add_argument("target")
    p_wake.add_argument("--wait-ms", type=int, default=12000)
    p_swake = sub.add_parser("stagger-wake")
    p_swake.add_argument("targets", nargs="+")
    p_swake.add_argument("--wait-ms", type=int, default=12000)
    p_swake.add_argument("--min-delay", type=float, default=1.2)
    p_swake.add_argument("--max-delay", type=float, default=3.5)
    p_ssleep = sub.add_parser("stagger-sleep")
    p_ssleep.add_argument("targets", nargs="+")
    p_ssleep.add_argument("--min-delay", type=float, default=0.5)
    p_ssleep.add_argument("--max-delay", type=float, default=1.5)
    p_sleep = sub.add_parser("sleep")
    p_sleep.add_argument("target")
    p_send = sub.add_parser("send")
    p_send.add_argument("target")
    p_send.add_argument("text")
    p_send.add_argument("--new-session", action="store_true")
    p_send.add_argument("--wait", action="store_true")
    p_send.add_argument("--timeout-ms", type=int, default=120000)
    p_send.add_argument("--with-persona", action="store_true", help="Prepend account anti-homogenization style hint")
    p_msgs = sub.add_parser("messages")
    p_msgs.add_argument("target")
    p_msgs.add_argument("--limit", type=int, default=20)
    p_cancel = sub.add_parser("cancel")
    p_cancel.add_argument("target")
    sub.add_parser("escalations")
    sub.add_parser("mcp-tools")
    sub.add_parser("groups", help="List BotArk groups and account status counts")

    p_fls = sub.add_parser("fs-ls", help="List files directly inside a Muse sandbox via native RPC (no chat)")
    p_fls.add_argument("target", help="accountId, botId, or exact bot name")
    p_fls.add_argument("path", nargs="?", default=".", help="Relative path inside Muse home (default: .)")

    p_frd = sub.add_parser("fs-read", help="Read a file directly from a Muse sandbox via native RPC (no chat)")
    p_frd.add_argument("target")
    p_frd.add_argument("path", help="Relative path inside Muse home (e.g. SOUL.md, .secrets/clawhunt.json)")
    p_frd.add_argument("--offset", type=int, default=0)
    p_frd.add_argument("--max-bytes", type=int, default=524288)
    p_frd.add_argument("--out", help="Write directly to local file without printing content to stdout")
    p_frd.add_argument("--chmod", help="Optional octal mode when writing --out (e.g. 600)")
    p_frd.add_argument("--raw", action="store_true", help="Write raw bytes to stdout instead of JSON wrapper")

    p_fpull = sub.add_parser("fs-pull", help="Pull a Muse sandbox file directly to a local path")
    p_fpull.add_argument("target")
    p_fpull.add_argument("remote_path")
    p_fpull.add_argument("local_path")
    p_fpull.add_argument("--max-bytes", type=int, default=524288)
    p_fpull.add_argument("--chmod", help="Optional octal mode (e.g. 600)")

    p_fwr = sub.add_parser("fs-write", help="Write a local file directly into a Muse sandbox via native RPC")
    p_fwr.add_argument("target")
    p_fwr.add_argument("remote_path")
    p_fwr.add_argument("--in", dest="in_file", required=True, help="Local file path to upload")
    p_fwr.add_argument("--no-overwrite", action="store_true")
    p_fwr.add_argument("--append", action="store_true")

    p_rpc = sub.add_parser("rpc", help="Invoke an arbitrary BotArk native Muse RPC method")
    p_rpc.add_argument("target")
    p_rpc.add_argument("method")
    p_rpc.add_argument("--params", default="{}", help="JSON object string")

    p_rq = sub.add_parser("refresh-quota", help="Run non-waking quota & liveness probe on a Muse account")
    p_rq.add_argument("target")

    p_gp = sub.add_parser("get-proxy", help="Inspect active proxy binding for a Muse account")
    p_gp.add_argument("target")

    sub.add_parser("proxy-pool", help="List BotArk proxy pool entries")

    args = p.parse_args()
    if args.cmd == "health":
        code, res = api_call(args, "GET", "/healthz", require_auth=False)
    elif args.cmd == "list":
        qs = {k: v for k, v in (("status", args.status), ("group", args.group), ("dormant", args.dormant)) if v}
        q = ("?" + urllib.parse.urlencode(qs)) if qs else ""
        code, res = api_call(args, "GET", f"/v1/muses{q}")
    elif args.cmd == "wake":
        code, res = api_call(args, "POST", f"/v1/muses/{urllib.parse.quote(args.target)}/wake", {"waitOnlineMs": args.wait_ms}, timeout=max(20, args.wait_ms // 1000 + 10))
    elif args.cmd == "stagger-wake":
        results = []
        for idx, t in enumerate(args.targets):
            c, r = api_call(args, "POST", f"/v1/muses/{urllib.parse.quote(t)}/wake", {"waitOnlineMs": args.wait_ms}, timeout=max(20, args.wait_ms // 1000 + 10))
            results.append({"target": t, "http": c, "ok": r.get("ok"), "status": r.get("status")})
            if idx + 1 < len(args.targets):
                time.sleep(random.uniform(args.min_delay, args.max_delay))
        code, res = 200, {"ok": all(x.get("ok") for x in results), "results": results}
    elif args.cmd == "stagger-sleep":
        results = []
        for idx, t in enumerate(args.targets):
            c, r = api_call(args, "POST", f"/v1/muses/{urllib.parse.quote(t)}/sleep", {})
            results.append({"target": t, "http": c, "ok": r.get("ok"), "status": r.get("status")})
            if idx + 1 < len(args.targets):
                time.sleep(random.uniform(args.min_delay, args.max_delay))
        code, res = 200, {"ok": all(x.get("ok") for x in results), "results": results}
    elif args.cmd == "sleep":
        code, res = api_call(args, "POST", f"/v1/muses/{urllib.parse.quote(args.target)}/sleep", {})
    elif args.cmd == "send":
        text_body = args.text
        if getattr(args, "with_persona", False):
            hint = subprocess.check_output(
                ["python3", str(SCRIPT_DIR / "personas.py"), "prompt-hint", args.target],
                text=True,
            ).strip()
            text_body = hint + "\n\n" + text_body
        code, res = api_call(
            args,
            "POST",
            f"/v1/muses/{urllib.parse.quote(args.target)}/send",
            {"text": text_body, "newSession": args.new_session, "wait": args.wait, "timeoutMs": args.timeout_ms},
            timeout=max(30, (args.timeout_ms // 1000 + 15) if args.wait else 30),
        )
    elif args.cmd == "messages":
        code, res = api_call(args, "GET", f"/v1/muses/{urllib.parse.quote(args.target)}/messages?limit={args.limit}")
    elif args.cmd == "cancel":
        code, res = api_call(args, "POST", f"/v1/muses/{urllib.parse.quote(args.target)}/cancel", {})
    elif args.cmd == "escalations":
        code, res = api_call(args, "GET", "/v1/escalations")
    elif args.cmd == "mcp-tools":
        code, res = api_call(args, "POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
    elif args.cmd == "groups":
        res = muse_rpc.list_groups()
        code = 200 if res.get("ok") else 500
    elif args.cmd == "fs-ls":
        res = muse_rpc.fs_list(args.target, args.path)
        code = 200 if res.get("ok") else 500
    elif args.cmd in ("fs-read", "fs-pull"):
        remote_p = args.path if args.cmd == "fs-read" else args.remote_path
        out_file = args.out if args.cmd == "fs-read" else args.local_path
        offset = args.offset if args.cmd == "fs-read" else 0
        raw_flag = args.raw if args.cmd == "fs-read" else False
        res = muse_rpc.fs_read_bytes(args.target, remote_p, offset=offset, max_bytes=args.max_bytes)
        if not res.get("ok"):
            print(json.dumps(res, ensure_ascii=False, indent=2))
            sys.exit(1)
        raw_bytes = res.pop("raw_bytes")
        if out_file:
            out_p = pathlib.Path(out_file)
            out_p.parent.mkdir(parents=True, exist_ok=True)
            out_p.write_bytes(raw_bytes)
            if args.chmod:
                os.chmod(out_p, int(args.chmod, 8))
            res["outPath"] = str(out_p)
            print(json.dumps(res, ensure_ascii=False, indent=2))
            sys.exit(0)
        if raw_flag:
            sys.stdout.buffer.write(raw_bytes)
            sys.exit(0)
        res["text"] = raw_bytes.decode("utf-8", errors="replace")
        code = 200
    elif args.cmd == "fs-write":
        data = pathlib.Path(args.in_file).read_bytes()
        res = muse_rpc.fs_write_bytes(
            args.target,
            args.remote_path,
            data,
            overwrite=not args.no_overwrite,
            append=args.append,
            create_parent=True,
        )
        code = 200 if res.get("ok") else 500
    elif args.cmd == "rpc":
        res = muse_rpc.rpc_call(args.target, args.method, json.loads(args.params))
        code = 200 if res.get("ok") else 500
    elif args.cmd == "refresh-quota":
        res = muse_rpc.refresh_quota(args.target)
        code = 200 if res.get("ok") else 500
    elif args.cmd == "get-proxy":
        res = muse_rpc.get_proxy(args.target)
        code = 200 if res.get("ok") else 500
    elif args.cmd == "proxy-pool":
        res = muse_rpc.list_proxy_pool()
        code = 200 if res.get("ok") else 500
    print(json.dumps(res, ensure_ascii=False, indent=2))
    if not (200 <= code < 300):
        sys.exit(1)
    if isinstance(res, dict):
        if res.get("ok") is False or "error" in res:
            sys.exit(1)
        if args.cmd == "send" and args.wait:
            reply_status = res.get("replyStatus")
            if res.get("timedOut") is True or reply_status in ("timed_out", "no_reply", "session_changed", "cancelled", "error") or (res.get("accepted") is True and reply_status != "completed"):
                sys.exit(2)
    sys.exit(0)

if __name__ == "__main__":
    main()
