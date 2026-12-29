#!/usr/bin/env python3
"""BotArk native Muse RPC & sandbox filesystem helper (zero chat messages).

Transport priority:
  1. Authenticated BotArk Muse Control HTTP API (`http://127.0.0.1:19480`, Bearer token).
     Zero `docker exec`, zero renderer store coupling, works even when `BOTARK_ENABLE_CDP=0`.
  2. Automatic graceful fallback to Electron CDP (`9223`) ONLY when the running `19480` server
     returns HTTP 404/501 (pre-upgrade runtime image) AND `BOTARK_ALLOW_CDP_FALLBACK != "0"`.
"""
import argparse
import base64
import json
import os
import pathlib
import socket
import struct
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request

DEFAULT_CONTAINER = os.environ.get("BOTARK_DOCKER_CONTAINER", "botark-hub")
DEFAULT_CDP_PORT = int(os.environ.get("BOTARK_CDP_PORT", "9223"))
DEFAULT_ENV_FILE = os.environ.get("BOTARK_ENV_FILE", "/opt/botark-cloud/.env")


def _load_env_file(path_str: str = DEFAULT_ENV_FILE) -> dict:
    env = {}
    if not path_str:
        return env
    p = pathlib.Path(path_str)
    if p.is_file():
        for line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
            s = line.strip()
            if not s or s.startswith("#") or "=" not in s:
                continue
            k, v = s.split("=", 1)
            env[k.strip()] = v.strip()
    return env


def _http_api_request(method: str, path: str, body=None, timeout: int = 45):
    """Call authenticated BotArk 19480 HTTP API. Returns (status_code, parsed_json_or_none)."""
    file_env = _load_env_file()
    port = os.environ.get("BOTARK_MUSE_API_PORT") or file_env.get("BOTARK_MUSE_API_PORT") or "19480"
    base_url = (os.environ.get("BOTARK_MUSE_API_URL") or f"http://127.0.0.1:{port}").rstrip("/")
    token = os.environ.get("BOTARK_MUSE_API_TOKEN") or file_env.get("BOTARK_MUSE_API_TOKEN") or ""
    if not token:
        return 0, None
    headers = {"Accept": "application/json", "Authorization": f"Bearer {token}"}
    data = None
    if body is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(body).encode("utf-8")
    req = urllib.request.Request(f"{base_url}{path}", data=data, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"ok": False, "error": raw[:300]}
    except Exception:
        return 0, None


def _allow_cdp_fallback() -> bool:
    return os.environ.get("BOTARK_ALLOW_CDP_FALLBACK", "1").strip() not in ("0", "false", "no")


def _is_route_missing(code: int, res) -> bool:
    if code == 501:
        return True
    if code == 404 and isinstance(res, dict):
        msg = str(res.get("message") or res.get("error") or "")
        if msg.startswith("No route for "):
            return True
    return False


_EXTENDED_HTTP_CACHE = None


def has_extended_http_api(timeout: int = 8, force: bool = False) -> bool:
    """Return True if the running 19480 Control API exposes the extended v0.29+ RPC/proxy/fs routes."""
    global _EXTENDED_HTTP_CACHE
    if _EXTENDED_HTTP_CACHE is not None and not force:
        return bool(_EXTENDED_HTTP_CACHE)
    code, res = _http_api_request("GET", "/v1/groups", timeout=timeout)
    _EXTENDED_HTTP_CACHE = bool(code == 200 and isinstance(res, dict) and res.get("ok"))
    return bool(_EXTENDED_HTTP_CACHE)


INNER_CDP_PY = r"""
import base64, json, socket, struct, sys, urllib.request
port = int(sys.argv[1])
timeout = int(sys.argv[2])
expr = sys.stdin.read()
pages = json.loads(urllib.request.urlopen(f"http://127.0.0.1:{port}/json/list", timeout=10).read())
main_p = next((p for p in pages if p.get("type") == "page" and "index.html" in p.get("url", "")), None)
if not main_p:
    print(json.dumps({"ok": False, "error": "botark_main_page_not_found"}))
    sys.exit(1)
path = main_p["webSocketDebuggerUrl"].split(f"127.0.0.1:{port}", 1)[1]
s = socket.create_connection(("127.0.0.1", port), timeout=timeout)
key = base64.b64encode(b"0123456789abcdef").decode()
s.sendall(
    f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
    f"Upgrade: websocket\r\nConnection: Upgrade\r\n"
    f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode()
)
buf = b""
while b"\r\n\r\n" not in buf:
    buf += s.recv(4096)
state = {"rest": buf.split(b"\r\n\r\n", 1)[1]}

def send_msg(obj):
    payload = json.dumps(obj).encode()
    mask = b"\x12\x34\x56\x78"
    header = bytearray([0x81])
    n = len(payload)
    if n < 126:
        header.append(0x80 | n)
    elif n < 65536:
        header.append(0x80 | 126)
        header += struct.pack("!H", n)
    else:
        header.append(0x80 | 127)
        header += struct.pack("!Q", n)
    header += mask
    s.sendall(bytes(header) + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

def read_frame():
    while True:
        while len(state["rest"]) < 2:
            chunk = s.recv(65536)
            if not chunk:
                raise EOFError("CDP socket closed")
            state["rest"] += chunk
        r = state["rest"]
        op = r[0] & 0x0F
        ln = r[1] & 0x7F
        idx = 2
        if ln == 126:
            while len(state["rest"]) < 4:
                state["rest"] += s.recv(65536)
            r = state["rest"]
            ln = struct.unpack("!H", r[2:4])[0]
            idx = 4
        elif ln == 127:
            while len(state["rest"]) < 10:
                state["rest"] += s.recv(65536)
            r = state["rest"]
            ln = struct.unpack("!Q", r[2:10])[0]
            idx = 10
        while len(state["rest"]) < idx + ln:
            state["rest"] += s.recv(65536)
        r = state["rest"]
        data = r[idx : idx + ln]
        state["rest"] = r[idx + ln :]
        if op == 1:
            return json.loads(data.decode())

send_msg({
    "id": 1,
    "method": "Runtime.evaluate",
    "params": {"returnByValue": True, "awaitPromise": True, "expression": expr},
})
while True:
    m = read_frame()
    if m.get("id") == 1:
        res = m.get("result", {})
        if "exceptionDetails" in res:
            exc = res["exceptionDetails"]
            desc = (exc.get("exception") or {}).get("description") or exc.get("text") or str(exc)
            print(json.dumps({"ok": False, "error": desc}, ensure_ascii=False))
            sys.exit(1)
        val = (res.get("result") or {}).get("value")
        print(json.dumps(val, ensure_ascii=False))
        break
s.close()
"""

RESOLVE_TARGET_JS = """
  const resolveAccountId = (target) => {
    const st = window.__botarkOps?.useBotStore?.getState?.();
    if (!st) return target;
    if (st.accounts && st.accounts[target]) return target;
    const byBot = (st.bots || []).find(b => b.id === target || b.activeAccountId === target || b.name === target);
    return byBot ? byBot.activeAccountId : target;
  };
"""


def eval_botark_js(js_expr: str, timeout: int = 45, container: str = DEFAULT_CONTAINER, port: int = DEFAULT_CDP_PORT):
    """Legacy CDP fallback inside BotArk Electron renderer (used only when 19480 endpoint is absent)."""
    use_direct = os.environ.get("BOTARK_CDP_DIRECT", "0") == "1"
    if use_direct:
        proc = subprocess.run(
            [sys.executable, "-c", INNER_CDP_PY, str(port), str(timeout)],
            input=js_expr,
            text=True,
            capture_output=True,
            timeout=timeout + 10,
        )
    else:
        proc = subprocess.run(
            ["docker", "exec", "-i", container, "python3", "-c", INNER_CDP_PY, str(port), str(timeout)],
            input=js_expr,
            text=True,
            capture_output=True,
            timeout=timeout + 10,
        )
    out = proc.stdout.strip()
    if proc.returncode != 0:
        try:
            err_obj = json.loads(out) if out else {"ok": False, "error": proc.stderr.strip() or f"exit {proc.returncode}"}
        except Exception:
            err_obj = {"ok": False, "error": (out or proc.stderr or f"exit {proc.returncode}")[:400]}
        return err_obj
    res = json.loads(out) if out else {"ok": False, "error": "empty_response"}
    if isinstance(res, dict):
        res.setdefault("transport", "cdp_9223_fallback")
    return res


def rpc_call(target: str, method: str, params=None, timeout: int = 45):
    params = params if isinstance(params, dict) else {}
    code, res = _http_api_request(
        "POST",
        f"/v1/muses/{urllib.parse.quote(target, safe='')}/rpc",
        {"method": method, "params": params},
        timeout=timeout,
    )
    if code and not _is_route_missing(code, res) and isinstance(res, dict):
        res["transport"] = "http_19480"
        return res
    if not _allow_cdp_fallback():
        return {"ok": False, "error": f"http_19480_unavailable (http={code}) and CDP fallback disabled"}
    js = f"""(async () => {{
{RESOLVE_TARGET_JS}
  const aid = resolveAccountId({json.dumps(target)});
  try {{
    const data = await window.electron.muse.rpc({{ accountId: aid, method: {json.dumps(method)}, params: {json.dumps(params)} }});
    return {{ ok: true, accountId: aid, method: {json.dumps(method)}, data }};
  }} catch (e) {{
    return {{ ok: false, accountId: aid, method: {json.dumps(method)}, error: String(e) }};
  }}
}})()"""
    return eval_botark_js(js, timeout=timeout)


def fs_list(target: str, path: str = ".", timeout: int = 30):
    rel = path or "."
    q = urllib.parse.urlencode({"path": rel})
    code, res = _http_api_request(
        "GET",
        f"/v1/muses/{urllib.parse.quote(target, safe='')}/fs/list?{q}",
        timeout=timeout,
    )
    if code and not _is_route_missing(code, res) and isinstance(res, dict):
        res["transport"] = "http_19480"
        return res
    return rpc_call(target, "fs.list", {"path": rel}, timeout=timeout)


def fs_read_bytes(target: str, path: str, offset: int = 0, max_bytes: int = 524288, chunk_size: int = 65536, timeout: int = 60):
    """Read a sandbox file directly via 19480 HTTP API (fallback: chunked CDP fs.read RPC)."""
    code, res = _http_api_request(
        "POST",
        f"/v1/muses/{urllib.parse.quote(target, safe='')}/fs/read",
        {"path": path, "offset": int(offset), "maxBytes": int(max_bytes), "chunkSize": int(chunk_size)},
        timeout=timeout,
    )
    if code and not _is_route_missing(code, res) and isinstance(res, dict):
        res["transport"] = "http_19480"
        if not res.get("ok"):
            return res
        raw = base64.b64decode(res.pop("data_base64", "") or "")
        res["raw_bytes"] = raw
        res["bytes"] = len(raw)
        return res
    if not _allow_cdp_fallback():
        return {"ok": False, "path": path, "error": f"http_19480_unavailable (http={code}) and CDP fallback disabled"}

    js = f"""(async () => {{
{RESOLVE_TARGET_JS}
  const aid = resolveAccountId({json.dumps(target)});
  const relPath = {json.dumps(path)};
  let off = {int(offset)};
  const maxBytes = {int(max_bytes)};
  const chunkSize = {int(chunk_size)};
  const chunks = [];
  let total = 0;
  let eof = false;
  try {{
    while (total < maxBytes) {{
      const want = Math.min(chunkSize, maxBytes - total);
      const r = await window.electron.muse.rpc({{
        accountId: aid,
        method: "fs.read",
        params: {{ path: relPath, offset: off, len: want }}
      }});
      const b64 = r?.data_base64 || "";
      if (b64) chunks.push(b64);
      const got = Number(r?.len || 0);
      total += got;
      off += got;
      eof = Boolean(r?.eof);
      if (eof || got === 0) break;
    }}
    return {{ ok: true, accountId: aid, path: relPath, bytes: total, eof, chunks_b64: chunks }};
  }} catch (e) {{
    return {{ ok: false, accountId: aid, path: relPath, error: String(e) }};
  }}
}})()"""
    res = eval_botark_js(js, timeout=timeout)
    if not res.get("ok"):
        return res
    raw = b"".join(base64.b64decode(c) for c in res.pop("chunks_b64", []))
    res["raw_bytes"] = raw
    res["bytes"] = len(raw)
    return res


def fs_write_bytes(target: str, path: str, data: bytes, overwrite: bool = True, append: bool = False, create_parent: bool = True, timeout: int = 45):
    b64 = base64.b64encode(data).decode("ascii")
    payload = {
        "path": path,
        "data_base64": b64,
        "overwrite": bool(overwrite),
        "append": bool(append),
        "create_parent": bool(create_parent),
    }
    code, res = _http_api_request(
        "POST",
        f"/v1/muses/{urllib.parse.quote(target, safe='')}/fs/write",
        payload,
        timeout=timeout,
    )
    if code and not _is_route_missing(code, res) and isinstance(res, dict):
        res["transport"] = "http_19480"
        return res
    return rpc_call(target, "fs.write", payload, timeout=timeout)


def list_groups(timeout: int = 20):
    code, res = _http_api_request("GET", "/v1/groups", timeout=timeout)
    if code and not _is_route_missing(code, res) and isinstance(res, dict):
        res["transport"] = "http_19480"
        return res
    if not _allow_cdp_fallback():
        return {"ok": False, "error": f"http_19480_unavailable (http={code}) and CDP fallback disabled"}
    js = """(() => {
  const st = window.__botarkOps?.useBotStore?.getState?.();
  if (!st) return { ok: false, error: "bot_store_unavailable" };
  const groups = (st.groups || []).map(g => {
    const bots = (st.bots || []).filter(b => b.groupId === g.id);
    const byStatus = {};
    for (const b of bots) {
      const s = st.accounts?.[b.activeAccountId]?.status || "unknown";
      byStatus[s] = (byStatus[s] || 0) + 1;
    }
    return { id: g.id, name: g.name, count: bots.length, statuses: byStatus };
  });
  return { ok: true, groups };
})()"""
    return eval_botark_js(js, timeout=timeout)


def refresh_quota(target: str, timeout: int = 30):
    code, res = _http_api_request(
        "POST",
        f"/v1/muses/{urllib.parse.quote(target, safe='')}/refresh-quota",
        {},
        timeout=timeout,
    )
    if code and not _is_route_missing(code, res) and isinstance(res, dict):
        res["transport"] = "http_19480"
        return res
    if not _allow_cdp_fallback():
        return {"ok": False, "error": f"http_19480_unavailable (http={code}) and CDP fallback disabled"}
    js = f"""(async () => {{
{RESOLVE_TARGET_JS}
  const aid = resolveAccountId({json.dumps(target)});
  try {{
    const quota = await window.electron.muse.refreshQuota(aid);
    return {{ ok: true, accountId: aid, quota }};
  }} catch (e) {{
    return {{ ok: false, accountId: aid, error: String(e) }};
  }}
}})()"""
    return eval_botark_js(js, timeout=timeout)


def get_proxy(target: str, timeout: int = 20):
    code, res = _http_api_request("GET", f"/v1/muses/{urllib.parse.quote(target, safe='')}/proxy", timeout=timeout)
    if code and not _is_route_missing(code, res) and isinstance(res, dict):
        res["transport"] = "http_19480"
        return res
    if not _allow_cdp_fallback():
        return {"ok": False, "error": f"http_19480_unavailable (http={code}) and CDP fallback disabled"}
    js = f"""(async () => {{
{RESOLVE_TARGET_JS}
  const aid = resolveAccountId({json.dumps(target)});
  try {{
    const proxy = await window.electron.muse.getProxy(aid);
    return {{ ok: true, accountId: aid, proxy }};
  }} catch (e) {{
    return {{ ok: false, accountId: aid, error: String(e) }};
  }}
}})()"""
    return eval_botark_js(js, timeout=timeout)


def set_proxy(target: str, config: dict, disconnect_first: bool = False, timeout: int = 30):
    code, res = _http_api_request(
        "POST",
        f"/v1/muses/{urllib.parse.quote(target, safe='')}/proxy",
        {"config": config, "disconnectFirst": bool(disconnect_first)},
        timeout=timeout,
    )
    if code and not _is_route_missing(code, res) and isinstance(res, dict):
        res["transport"] = "http_19480"
        return res
    if not _allow_cdp_fallback():
        return {"ok": False, "error": f"http_19480_unavailable (http={code}) and CDP fallback disabled"}
    js = f"""(async () => {{
{RESOLVE_TARGET_JS}
  const aid = resolveAccountId({json.dumps(target)});
  try {{
    if ({json.dumps(bool(disconnect_first))}) await window.electron.muse.disconnect(aid).catch(() => void 0);
    const proxy = await window.electron.muse.setProxy(aid, {json.dumps(config)});
    return {{ ok: true, accountId: aid, proxy }};
  }} catch (e) {{
    return {{ ok: false, accountId: aid, error: String(e) }};
  }}
}})()"""
    return eval_botark_js(js, timeout=timeout)


def list_muses(status: str = "", group: str = "", dormant: str = "", timeout: int = 20):
    qs = {}
    if status:
        qs["status"] = status
    if group:
        qs["group"] = group
    if dormant in ("true", "false"):
        qs["dormant"] = dormant
    suffix = ("?" + urllib.parse.urlencode(qs)) if qs else ""
    code, res = _http_api_request("GET", f"/v1/muses{suffix}", timeout=timeout)
    if code and isinstance(res, dict):
        res["transport"] = "http_19480"
        return res
    return {"ok": False, "error": f"http_19480_list_muses_failed (http={code})"}


def list_proxy_pool(timeout: int = 20):
    code, res = _http_api_request("GET", "/v1/proxy-pool", timeout=timeout)
    if code and not _is_route_missing(code, res) and isinstance(res, dict):
        res["transport"] = "http_19480"
        return res
    if not _allow_cdp_fallback():
        return {"ok": False, "error": f"http_19480_unavailable (http={code}) and CDP fallback disabled"}
    js = """(async () => {
  try {
    const pool = await window.electron.muse.listProxyPool();
    const items = Array.isArray(pool) ? pool : (pool?.items || []);
    return { ok: true, items };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
})()"""
    return eval_botark_js(js, timeout=timeout)


def test_proxy_pool(ids=None, timeout: int = 90):
    payload = {"ids": list(ids)} if ids is not None else {}
    code, res = _http_api_request("POST", "/v1/proxy-pool/test", payload, timeout=timeout)
    if code and not _is_route_missing(code, res) and isinstance(res, dict):
        res["transport"] = "http_19480"
        return res
    if not _allow_cdp_fallback():
        return {"ok": False, "error": f"http_19480_unavailable (http={code}) and CDP fallback disabled"}
    js = f"""(async () => {{
  try {{
    const results = await window.electron.muse.testProxyPool({json.dumps(list(ids) if ids is not None else None)});
    return {{ ok: true, results: results || {{}} }};
  }} catch (e) {{
    return {{ ok: false, error: String(e) }};
  }}
}})()"""
    return eval_botark_js(js, timeout=timeout)


def import_proxy_pool(raw_text: str, default_mode: str = "http", timeout: int = 30):
    payload = {"rawText": raw_text, "defaultMode": default_mode}
    code, res = _http_api_request("POST", "/v1/proxy-pool/import", payload, timeout=timeout)
    if code and not _is_route_missing(code, res) and isinstance(res, dict):
        res["transport"] = "http_19480"
        return res
    if not _allow_cdp_fallback():
        return {"ok": False, "error": f"http_19480_unavailable (http={code}) and CDP fallback disabled"}
    js = f"""(async () => {{
  try {{
    const result = await window.electron.muse.importProxyPool({json.dumps(raw_text)}, {json.dumps(default_mode)});
    return {{ ok: true, result }};
  }} catch (e) {{
    return {{ ok: false, error: String(e) }};
  }}
}})()"""
    return eval_botark_js(js, timeout=timeout)


def main():
    ap = argparse.ArgumentParser(description="BotArk native Muse RPC & sandbox filesystem CLI (19480 HTTP primary, CDP fallback)")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_ls = sub.add_parser("ls", help="List files inside a Muse sandbox")
    p_ls.add_argument("target", help="accountId, botId, or exact bot name")
    p_ls.add_argument("path", nargs="?", default=".", help="Relative path inside Muse home (default: .)")

    p_rd = sub.add_parser("read", help="Read a file directly from a Muse sandbox")
    p_rd.add_argument("target")
    p_rd.add_argument("path", help="Relative path inside Muse home (e.g. SOUL.md, .config/gh/hosts.yml)")
    p_rd.add_argument("--offset", type=int, default=0)
    p_rd.add_argument("--max-bytes", type=int, default=524288)
    p_rd.add_argument("--out", help="Write bytes directly to local file instead of printing content")
    p_rd.add_argument("--chmod", help="Optional octal mode for --out file (e.g. 600)")
    p_rd.add_argument("--raw", action="store_true", help="Print raw UTF-8 text to stdout instead of JSON wrapper")

    p_wr = sub.add_parser("write", help="Write a local file directly into a Muse sandbox")
    p_wr.add_argument("target")
    p_wr.add_argument("remote_path")
    p_wr.add_argument("--in", dest="in_file", required=True, help="Local source file")
    p_wr.add_argument("--no-overwrite", action="store_true")
    p_wr.add_argument("--append", action="store_true")

    p_rpc = sub.add_parser("rpc", help="Invoke an arbitrary Muse native RPC method")
    p_rpc.add_argument("target")
    p_rpc.add_argument("method")
    p_rpc.add_argument("--params", default="{}", help="JSON object string")

    sub.add_parser("groups", help="List BotArk groups and account status counts")

    p_q = sub.add_parser("refresh-quota", help="Run non-waking quota & liveness probe on a Muse account")
    p_q.add_argument("target")

    p_gp = sub.add_parser("get-proxy", help="Inspect active proxy binding for a Muse account")
    p_gp.add_argument("target")

    sub.add_parser("proxy-pool", help="List BotArk proxy pool items")

    args = ap.parse_args()
    if args.cmd == "ls":
        res = fs_list(args.target, args.path)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)

    if args.cmd == "read":
        res = fs_read_bytes(args.target, args.path, offset=args.offset, max_bytes=args.max_bytes)
        if not res.get("ok"):
            print(json.dumps(res, ensure_ascii=False, indent=2))
            sys.exit(1)
        raw = res.pop("raw_bytes")
        if args.out:
            out_p = pathlib.Path(args.out)
            out_p.parent.mkdir(parents=True, exist_ok=True)
            out_p.write_bytes(raw)
            if args.chmod:
                os.chmod(out_p, int(args.chmod, 8))
            res["outPath"] = str(out_p)
            print(json.dumps(res, ensure_ascii=False, indent=2))
        elif args.raw:
            sys.stdout.buffer.write(raw)
        else:
            res["text"] = raw.decode("utf-8", errors="replace")
            print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0)

    if args.cmd == "write":
        data = pathlib.Path(args.in_file).read_bytes()
        res = fs_write_bytes(
            args.target,
            args.remote_path,
            data,
            overwrite=not args.no_overwrite,
            append=args.append,
            create_parent=True,
        )
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)

    if args.cmd == "rpc":
        params = json.loads(args.params)
        res = rpc_call(args.target, args.method, params)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)

    if args.cmd == "groups":
        res = list_groups()
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)

    if args.cmd == "refresh-quota":
        res = refresh_quota(args.target)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)

    if args.cmd == "get-proxy":
        res = get_proxy(args.target)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)

    if args.cmd == "proxy-pool":
        res = list_proxy_pool()
        print(json.dumps(res, ensure_ascii=False, indent=2))
        sys.exit(0 if res.get("ok") else 1)


if __name__ == "__main__":
    main()
