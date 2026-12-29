#!/usr/bin/env python3
"""Direct BotArk native Muse RPC & sandbox filesystem helper (zero chat messages)."""
import argparse
import base64
import json
import os
import pathlib
import socket
import struct
import subprocess
import sys
import urllib.request

DEFAULT_CONTAINER = os.environ.get("BOTARK_DOCKER_CONTAINER", "botark-hub")
DEFAULT_CDP_PORT = int(os.environ.get("BOTARK_CDP_PORT", "9223"))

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
    """Evaluate async JS inside BotArk main Electron renderer via CDP (container or direct loopback)."""
    # Try direct host loopback first if explicitly configured, otherwise docker exec into botark-hub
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
    return json.loads(out) if out else {"ok": False, "error": "empty_response"}


def rpc_call(target: str, method: str, params=None, timeout: int = 45):
    params = params if isinstance(params, dict) else {}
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
    return rpc_call(target, "fs.list", {"path": path or "."}, timeout=timeout)


def fs_read_bytes(target: str, path: str, offset: int = 0, max_bytes: int = 524288, chunk_size: int = 65536, timeout: int = 60):
    """Read a sandbox file directly via chunked fs.read RPC (returns dict with raw bytes under 'bytes')."""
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
    return rpc_call(
        target,
        "fs.write",
        {
            "path": path,
            "data_base64": b64,
            "overwrite": bool(overwrite),
            "append": bool(append),
            "create_parent": bool(create_parent),
        },
        timeout=timeout,
    )


def list_groups(timeout: int = 20):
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


def main():
    ap = argparse.ArgumentParser(description="Direct BotArk native Muse RPC & sandbox filesystem CLI")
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


if __name__ == "__main__":
    main()
