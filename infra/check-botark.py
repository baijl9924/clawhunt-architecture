import json, urllib.request, socket, base64, struct, sys

def cdp_eval(expr, take_screenshot_path=None):
    pages = json.loads(urllib.request.urlopen("http://127.0.0.1:9223/json/list", timeout=8).read())
    main_p = next((p for p in pages if p.get("type") == "page" and "index.html" in p.get("url", "")), None)
    if not main_p:
        print(json.dumps({"error": "no_main_page", "pages": [p.get("url") for p in pages]}))
        return
    path = main_p["webSocketDebuggerUrl"].split("127.0.0.1:9223", 1)[1]
    s = socket.create_connection(("127.0.0.1", 9223), timeout=12)
    key = base64.b64encode(b"0123456789abcdef").decode()
    s.sendall(f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:9223\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n".encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        buf += s.recv(4096)
    rest = buf.split(b"\r\n\r\n", 1)[1]

    def send_msg(obj):
        payload = json.dumps(obj).encode()
        mask = b"\x12\x34\x56\x78"
        header = bytearray([0x81])
        n = len(payload)
        if n < 126: header.append(0x80 | n)
        elif n < 65536: header.append(0x80 | 126); header += struct.pack("!H", n)
        else: header.append(0x80 | 127); header += struct.pack("!Q", n)
        header += mask
        s.sendall(bytes(header) + bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))

    def read_frame():
        nonlocal rest
        while True:
            while len(rest) < 2: rest += s.recv(65536)
            op = rest[0] & 0x0f
            ln = rest[1] & 0x7f; idx = 2
            if ln == 126:
                while len(rest) < 4: rest += s.recv(65536)
                ln = struct.unpack("!H", rest[2:4])[0]; idx = 4
            elif ln == 127:
                while len(rest) < 10: rest += s.recv(65536)
                ln = struct.unpack("!Q", rest[2:10])[0]; idx = 10
            while len(rest) < idx + ln: rest += s.recv(65536)
            data = rest[idx:idx+ln]; rest = rest[idx+ln:]
            if op == 1:
                return json.loads(data.decode())

    send_msg({"id": 1, "method": "Runtime.evaluate", "params": {"returnByValue": True, "awaitPromise": True, "expression": expr}})
    while True:
        msg = read_frame()
        if msg.get("id") == 1:
            print(json.dumps(msg.get("result", {}).get("result", {}).get("value"), ensure_ascii=False, indent=2))
            break

    if take_screenshot_path:
        send_msg({"id": 2, "method": "Page.captureScreenshot", "params": {"format": "png"}})
        while True:
            msg = read_frame()
            if msg.get("id") == 2:
                b64 = msg.get("result", {}).get("data", "")
                if b64:
                    with open(take_screenshot_path, "wb") as f:
                        f.write(base64.b64decode(b64))
                    print("SCREENSHOT_SAVED", take_screenshot_path, len(b64))
                break
    s.close()

expr = """(async () => {
  const ws = JSON.parse(localStorage.getItem("bothub-workspace-v1") || "{}")?.state || {};
  const prefs = JSON.parse(localStorage.getItem("bothub-prefs-v1") || "{}")?.state || {};
  const modes = window.electron?.runtimeModes || null;
  const vault = window.electron?.vault?.status ? await window.electron.vault.status().catch(e => ({error: String(e)})) : null;
  const pool = window.electron?.muse?.listProxyPool ? await window.electron.muse.listProxyPool().catch(e => ({error: String(e)})) : null;
  const accs = Object.values(ws.accounts || {});
  const byStatus = {};
  const errSamples = [];
  for (const a of accs) {
    byStatus[a.status] = (byStatus[a.status] || 0) + 1;
    if (a.status === "error" || a.statusDetail) {
      errSamples.push({ id: a.id, status: a.status, detail: a.statusDetail });
    }
  }
  const groups = (ws.groups || []).map(g => {
    const gbots = (ws.bots || []).filter(b => b.groupId === g.id);
    const st = {};
    for (const b of gbots) {
      const s = ws.accounts?.[b.activeAccountId]?.status || "missing";
      st[s] = (st[s] || 0) + 1;
    }
    return { id: g.id, name: g.name, count: gbots.length, statuses: st };
  });
  return {
    title: document.title,
    runtimeModes: modes,
    vaultSafeStorage: vault ? { encryptionAvailable: vault.encryptionAvailable, backend: vault.backend, hasVaultFile: vault.hasVaultFile, secretCount: vault.secretCount } : null,
    proxyPoolCount: Array.isArray(pool) ? pool.length : pool,
    botsCount: (ws.bots || []).length,
    accountsCount: accs.length,
    byStatus,
    groups,
    errSamples: errSamples.slice(0, 10)
  };
})()"""
shot = sys.argv[1] if len(sys.argv) > 1 else None
cdp_eval(expr, shot)
