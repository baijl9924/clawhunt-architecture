#!/usr/bin/env python3
"""BotArk Meta-Muse Proxy Pool Guardian (Polling, Auto-Rotation & Backup Feed Maintenance).

Maintains BotArk's Meta-Muse gateway proxy pool (`proxy-hub:20001..20079` primary + `21001..21072` backup):
  - `patrol`: Every 10 min via cron+flock. Checks active Wave1/Wave2 Muse statuses and proxy health
    via BotArk's native Electron IPC. Auto-rotates any active Muse hitting proxy lease-isolation cooldown
    or dead transport onto the highest-priority fastest verified-healthy unassigned backup port
    (Tier-1 priority=1 premium slots first, then standard public pool; never colliding ports,
    never thrashing healthy/busy/session-logged-out accounts).
  - `refresh-backup`: Every 6 hours via cron+flock (or auto-triggered when healthy unassigned backups drop
    below threshold). Probes configured backup ports; if unhealthy/missing unassigned slots exist, fetches
    configured Clash feeds (honoring priority tiers and `exclude_name_regex`), live-tests candidates inside
    an ephemeral isolated mihomo container against BOTH `https://muse.ai/` and
    `wss://hatch.metaaivm.com/v1/noise`, replaces ONLY dead/missing unassigned slots (preserving primary
    `20001..20079` and all in-use backup ports), validates via `mihomo -t`, reloads `proxy-hub`, and syncs
    BotArk's proxy pool.
  - `rotate <target>`: Instant manual rotation of one Muse account onto a healthy unassigned backup port.
  - `check-accounts [--scope all|active|reserve]`: Lightweight non-waking Meta Muse account liveness audit
    using live `refreshQuota` (+ `listFiles` for active accounts). Classifies every account into `alive`,
    `dead_checkpoint`, `dead_banned`, `dead_session_expired`, `dead_signed_out`, `quota_exhausted`,
    `gateway_degraded`, or `transient_error`, persists history to `/srv/muse-shared/.state/muse-account-health.json`,
    and alerts on newly-dead or active-dead accounts.
  - `status`: Concise live health summary (primary pool, backup pool, active Muses, account liveness, recent rotations).
  - `add-feed <url>`: Safely register an additional Clash backup feed URL in `feeds.json` (`0600`).

Strictly secret-safe: never prints subscription URLs, proxy passwords, UUIDs, cookies, or API tokens.
ClawHunt traffic remains isolated inside each Muse's cloud sandbox; this daemon only manages BotArk's
Electron -> Meta Muse gateway connections.
"""
import argparse
import concurrent.futures
import fcntl
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timedelta, timezone

# Resolve sibling/workspace helper without hardcoding symlinked guardrails path
MUSE_RPC_DIR = pathlib.Path(os.environ.get("CLAWHUNT_SCRIPTS_DIR", "/home/clawhunt/scripts"))
if str(MUSE_RPC_DIR) not in sys.path:
    sys.path.insert(0, str(MUSE_RPC_DIR))
import muse_rpc  # noqa: E402

PROXY_HUB_DIR = pathlib.Path(os.environ.get("BOTARK_PROXY_HUB_DIR", "/opt/botark-cloud/proxy-hub"))
FEEDS_PATH = PROXY_HUB_DIR / "feeds.json"
CONFIG_PATH = PROXY_HUB_DIR / "config.yaml"
SLOTS_PATH = PROXY_HUB_DIR / "backup_slots.json"
MANIFEST_PATH = PROXY_HUB_DIR / "backup_pool_manifest.json"
PRIMARY_MANIFEST_PATH = PROXY_HUB_DIR / "primary_pool_manifest.json"
LOG_PATH = PROXY_HUB_DIR / "guardian.log"
STATE_PATH = pathlib.Path(os.environ.get("PROXY_POOL_STATE_PATH", "/srv/muse-shared/.state/proxy-pool-health.json"))
ACCOUNT_HEALTH_PATH = pathlib.Path(
    os.environ.get("MUSE_ACCOUNT_HEALTH_PATH", "/srv/muse-shared/.state/muse-account-health.json")
)
DEAD_VERDICTS = {"dead_checkpoint", "dead_banned", "dead_session_expired", "dead_signed_out"}

BEGIN_PROXIES = "# === BEGIN GUARDIAN BACKUP PROXIES ==="
END_PROXIES = "# === END GUARDIAN BACKUP PROXIES ==="
BEGIN_LISTENERS = "# === BEGIN GUARDIAN BACKUP LISTENERS ==="
END_LISTENERS = "# === END GUARDIAN BACKUP LISTENERS ==="

DEFAULT_POLICY = {
    "primary_port_min": 20001,
    "primary_port_max": 20079,
    "backup_port_min": 21001,
    "backup_port_max": 21030,
    "active_groups": ["ClawHunt-Wave1", "ClawHunt-Wave2"],
    "dead_groups": ["ClawHunt-Dead"],
    "port_cooldown_min": 180,
    "account_cooldown_min": 30,
    "consecutive_fails_to_rotate": 2,
    "min_healthy_unassigned_backups": 10,
    "refresh_trigger_healthy_below": 24,
    "max_per_24_subnet": 2,
    "risky_countries": ["CN", "HK", "MO", "RU", "BY", "IR", "KP", "CU", "SY", "VE"],
    "feeds": [],
}

ENC_TYPES = {"vless", "vmess", "trojan", "hysteria2", "hysteria", "ss", "anytls", "mieru", "tuic"}
SCRUB_RE = re.compile(
    r"(https?://[^\s\"']+/(?:feed|subforwow|s)/[^\s\"']+|://[^@\s]+@|(?:password|uuid|secret|token|cookie)[:=]\s*[^\s,\"']+)",
    re.I,
)


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


def iso_now() -> str:
    return now_utc().isoformat()


def scrub(text: str) -> str:
    return SCRUB_RE.sub("<REDACTED>", str(text))


def log_line(msg: str):
    ts = now_utc().strftime("%Y-%m-%d %H:%M:%S UTC")
    line = f"[{ts}] {scrub(msg)}"
    print(line, flush=True)
    # Trim log if > 2 MB
    try:
        if LOG_PATH.is_file() and LOG_PATH.stat().st_size > 2 * 1024 * 1024:
            tail = LOG_PATH.read_text(encoding="utf-8", errors="replace").splitlines()[-800:]
            LOG_PATH.write_text("\n".join(tail) + "\n", encoding="utf-8")
    except Exception:
        pass


def load_policy() -> dict:
    pol = dict(DEFAULT_POLICY)
    if FEEDS_PATH.is_file():
        try:
            pol.update(json.loads(FEEDS_PATH.read_text(encoding="utf-8")))
        except Exception as e:
            log_line(f"WARN failed reading feeds.json: {e}")
    return pol


def load_state() -> dict:
    if STATE_PATH.is_file():
        try:
            return json.loads(STATE_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {
        "updated_at_utc": None,
        "port_health": {},
        "port_cooldowns": {},
        "account_last_rotation": {},
        "rotations": [],
        "last_patrol": None,
        "last_refresh": None,
    }


def save_state(state: dict, merge_keys: tuple[str, ...] | None = None):
    """Atomic read-modify-write guarded by flock so concurrent patrol & refresh never clobber each other."""
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    lock_p = pathlib.Path("/tmp/proxy-pool-state.lock")
    with open(lock_p, "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        try:
            if merge_keys is not None and STATE_PATH.is_file():
                try:
                    cur = json.loads(STATE_PATH.read_text(encoding="utf-8"))
                except Exception:
                    cur = {}
                for k in merge_keys:
                    if k in state:
                        cur[k] = state[k]
                out = cur
            else:
                out = dict(state)
            out["updated_at_utc"] = iso_now()
            if len(out.get("rotations", [])) > 120:
                out["rotations"] = out["rotations"][-120:]
            tmp = STATE_PATH.with_suffix(".json.tmp")
            tmp.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            os.chmod(tmp, 0o600)
            tmp.replace(STATE_PATH)
        finally:
            fcntl.flock(lf, fcntl.LOCK_UN)


def botark_snapshot(active_groups: list[str], timeout: int = 35) -> dict:
    # Primary path: authenticated BotArk 19480 HTTP Control API (zero CDP, zero docker exec)
    if muse_rpc.has_extended_http_api() or not muse_rpc._allow_cdp_fallback():
        muses_res = muse_rpc.list_muses(timeout=min(20, timeout))
        pool_res = muse_rpc.list_proxy_pool(timeout=min(20, timeout))
        if muses_res.get("ok") and pool_res.get("ok"):
            group_set = set(active_groups)
            raw_pool = pool_res.get("items") or []
            active_accounts = []
            all_accounts_by_id = {}
            all_aids = []
            for m in muses_res.get("muses") or []:
                aid = m.get("accountId")
                if not aid:
                    continue
                all_aids.append(aid)
                gname = m.get("groupName") or ""
                row = {
                    "accountId": aid,
                    "botId": m.get("botId") or "",
                    "name": m.get("name") or "",
                    "group": gname,
                    "status": m.get("status") or "unknown",
                    "dormant": bool(m.get("dormant")),
                    "typing": bool(m.get("typing")),
                    "detail": m.get("statusDetail") or "",
                }
                all_accounts_by_id[aid] = row
                if gname in group_set:
                    active_accounts.append(row)

            actual_owner_by_port = {}
            actual_port_by_aid = {}

            def _fetch_proxy(aid: str):
                try:
                    gp = muse_rpc.get_proxy(aid, timeout=15)
                    cfg = gp.get("proxy") if isinstance(gp, dict) and gp.get("ok") else None
                    if isinstance(cfg, dict):
                        p = int(cfg.get("port") or 0)
                        host = cfg.get("host") or ""
                        if p > 0 and (host == "proxy-hub" or not host):
                            return aid, p
                except Exception:
                    pass
                return aid, 0

            with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
                for aid, p in pool.map(_fetch_proxy, all_aids):
                    if p > 0:
                        actual_port_by_aid[aid] = p
                        actual_owner_by_port.setdefault(p, aid)

            pool_items = []
            for it in raw_pool:
                port = int(it.get("port") or 0)
                pool_items.append({
                    "id": it.get("id"),
                    "mode": it.get("mode"),
                    "host": it.get("host"),
                    "port": port,
                    "assignedAccountId": actual_owner_by_port.get(port),
                })
            return {
                "ok": True,
                "transport": "http_19480",
                "poolItems": pool_items,
                "activeAccounts": active_accounts,
                "allAccountsById": all_accounts_by_id,
                "actualPortByAid": actual_port_by_aid,
            }
        if not muse_rpc._allow_cdp_fallback():
            raise RuntimeError(f"botark_snapshot_http_failed: muses={muses_res.get('error')} pool={pool_res.get('error')}")

    # Legacy CDP fallback (only while running pre-upgrade botark-hub container)
    js = f"""(async () => {{
  const st = window.__botarkOps?.useBotStore?.getState?.() || {{}};
  const groupNames = new Set({json.dumps(active_groups)});
  const groupsById = {{}};
  for (const g of (st.groups || [])) groupsById[g.id] = g.name;

  const pool = await window.electron.muse.listProxyPool();
  const rawPool = Array.isArray(pool) ? pool : (pool?.items || []);

  const activeAccounts = [];
  const allAccountsById = {{}};
  const allAids = [];
  for (const b of (st.bots || [])) {{
    const aid = b.activeAccountId;
    if (!aid) continue;
    allAids.push(aid);
    const acc = (st.accounts || {{}})[aid] || {{}};
    const gname = groupsById[b.groupId] || '';
    const row = {{
      accountId: aid, botId: b.id, name: b.name || '', group: gname,
      status: acc.status || 'unknown', dormant: Boolean(b.dormant),
      typing: Boolean(b.typing), detail: acc.statusDetail || '',
    }};
    allAccountsById[aid] = row;
    if (groupNames.has(gname)) activeAccounts.push(row);
  }}

  // Read ground-truth per-account proxy binding via getProxy(aid) so setProxy rotations
  // are never shadowed by stale listProxyPool().assignedAccountId metadata.
  const actualOwnerByPort = {{}};
  const actualPortByAid = {{}};
  await Promise.all(allAids.map(async (aid) => {{
    try {{
      const gp = await window.electron.muse.getProxy(aid);
      const p = Number(gp?.port || 0);
      if (p > 0 && (gp?.host === 'proxy-hub' || !gp?.host)) {{
        actualPortByAid[aid] = p;
        if (!actualOwnerByPort[p]) actualOwnerByPort[p] = aid;
      }}
    }} catch (_e) {{}}
  }}));

  const poolItems = rawPool.map(it => {{
    const port = Number(it.port);
    const assigned = actualOwnerByPort[port] || null;
    return {{
      id: it.id, mode: it.mode, host: it.host, port,
      assignedAccountId: assigned,
    }};
  }});
  return {{ ok: true, poolItems, activeAccounts, allAccountsById, actualPortByAid }};
}})()"""
    res = muse_rpc.eval_botark_js(js, timeout=timeout)
    if not isinstance(res, dict) or not res.get("ok"):
        raise RuntimeError(f"botark_snapshot_failed: {res}")
    return res


def botark_test_pool(pool_ids: list[str], timeout: int = 90) -> dict:
    if not pool_ids:
        return {}
    out = muse_rpc.test_proxy_pool(pool_ids, timeout=timeout)
    if isinstance(out, dict) and out.get("ok") and isinstance(out.get("results"), dict):
        return out["results"]
    return {}


def botark_swap_account_proxy(aid: str, new_port: int, old_port: int | None, donor_aid: str | None = None) -> dict:
    """Assign `new_port` to `aid`. If `donor_aid` held `new_port` (dormant account), give it `old_port`."""
    saved_port = None
    if muse_rpc.has_extended_http_api() or not muse_rpc._allow_cdp_fallback():
        if donor_aid and old_port:
            r_donor = muse_rpc.set_proxy(
                donor_aid,
                {"mode": "http", "host": "proxy-hub", "port": int(old_port)},
                disconnect_first=False,
                timeout=20,
            )
            if not r_donor.get("ok"):
                return {"ok": False, "error": f"donor_set_proxy_failed: {r_donor}"}
        r_save = muse_rpc.set_proxy(
            aid,
            {"mode": "http", "host": "proxy-hub", "port": int(new_port)},
            disconnect_first=True,
            timeout=30,
        )
        saved = r_save.get("proxy") if isinstance(r_save, dict) else None
        saved_port = (saved or {}).get("port") if isinstance(saved, dict) else None
        if not r_save.get("ok") or int(saved_port or 0) != int(new_port):
            return {"ok": False, "error": r_save}
    else:
        js = f"""(async () => {{
  try {{
    await window.electron.muse.disconnect({json.dumps(aid)}).catch(() => void 0);
    if ({json.dumps(donor_aid)} && {json.dumps(old_port)}) {{
      await window.electron.muse.setProxy({json.dumps(donor_aid)}, {{ mode: 'http', host: 'proxy-hub', port: {int(old_port) if old_port else 0} }});
    }}
    const saved = await window.electron.muse.setProxy({json.dumps(aid)}, {{ mode: 'http', host: 'proxy-hub', port: {int(new_port)} }});
    return {{ ok: Number(saved?.port) === {int(new_port)}, savedPort: saved?.port }};
  }} catch (e) {{
    return {{ ok: false, error: String(e) }};
  }}
}})()"""
        res = muse_rpc.eval_botark_js(js, timeout=30)
        if not isinstance(res, dict) or not res.get("ok"):
            return {"ok": False, "error": res}
        saved_port = res.get("savedPort")
    # Wake account cleanly via muse-ctl
    p = subprocess.run(["muse-ctl", "wake", aid, "--wait-ms", "15000"], capture_output=True, text=True, timeout=30)
    wake_status = None
    try:
        wake_status = json.loads(p.stdout).get("status")
    except Exception:
        pass
    return {"ok": True, "savedPort": saved_port, "wakeStatus": wake_status}


def is_cooldown_detail(detail: str) -> bool:
    d = (detail or "").lower()
    return ("冷却" in detail) or ("租约隔离" in detail) or ("lease-rejection" in d) or ("quarantine" in d)


def is_logged_out_detail(detail: str) -> bool:
    d = (detail or "").lower()
    return ("会话已失效" in detail) or ("被登出" in detail) or ("登录 muse.ai" in detail) or ("sign in" in d) or ("signed out" in d)


def port_in_cooldown(state: dict, port: int) -> bool:
    exp = (state.get("port_cooldowns") or {}).get(str(port))
    if not exp:
        return False
    try:
        return datetime.fromisoformat(exp) > now_utc()
    except Exception:
        return False


def account_in_cooldown(state: dict, aid: str, cooldown_min: int) -> bool:
    last = (state.get("account_last_rotation") or {}).get(aid)
    if not last:
        return False
    try:
        return datetime.fromisoformat(last) + timedelta(minutes=cooldown_min) > now_utc()
    except Exception:
        return False


def load_slot_meta() -> dict[str, dict]:
    if not SLOTS_PATH.is_file():
        return {}
    try:
        raw = json.loads(SLOTS_PATH.read_text(encoding="utf-8"))
        return {k: (v.get("meta") or {}) for k, v in raw.items() if isinstance(v, dict)}
    except Exception:
        return {}


def load_primary_meta() -> dict[str, dict]:
    if not PRIMARY_MANIFEST_PATH.is_file():
        return {}
    try:
        raw = json.loads(PRIMARY_MANIFEST_PATH.read_text(encoding="utf-8"))
        return {str(n["port"]): n for n in (raw.get("nodes") or []) if isinstance(n, dict) and n.get("port")}
    except Exception:
        return {}


def pick_best_candidate_port(
    pol: dict,
    state: dict,
    pool_items: list[dict],
    test_map: dict,
    all_accs: dict,
    active_aids: set[str],
    exclude_ports: set[int],
) -> tuple[dict | None, str | None]:
    """Return (pool_item, donor_aid_or_None). Priority order:
      Tier 0: Unassigned verified-healthy primary US static-ISP/residential ports (20001..20079)
      Tier 1: Unassigned verified-healthy backup ports (P1 premium 21061..21072 before P2 standard 21001..21060)
      Tier 2: Any other unassigned verified-healthy port
      Tier 3: Dormant non-active reserve account's verified-healthy port (last resort)."""
    pmin, pmax = int(pol["primary_port_min"]), int(pol["primary_port_max"])
    bmin, bmax = int(pol["backup_port_min"]), int(pol["backup_port_max"])
    prim_meta = load_primary_meta()
    slot_meta = load_slot_meta()
    cat_rank = {"static_isp": 0, "residential": 1, "private_cloud": 2}

    # Tier 0: Unassigned verified-healthy primary US static-ISP / residential hot-spare ports
    tier0 = []
    for it in pool_items:
        p = it["port"]
        if not (pmin <= p <= pmax):
            continue
        if it.get("assignedAccountId"):
            continue
        if p in exclude_ports or port_in_cooldown(state, p):
            continue
        tr = test_map.get(it["id"]) or {}
        if tr.get("ok"):
            cr = cat_rank.get((prim_meta.get(str(p)) or {}).get("cat"), 3)
            tier0.append((cr, tr.get("latencyMs") or 9999, p, it))
    if tier0:
        tier0.sort(key=lambda x: (x[0], x[1], x[2]))
        return tier0[0][3], None

    # Tier 1: Unassigned verified-healthy backup ports (priority=1 premium first, then lowest latencyMs)
    tier1 = []
    for it in pool_items:
        p = it["port"]
        if not (bmin <= p <= bmax):
            continue
        if it.get("assignedAccountId"):
            continue
        if p in exclude_ports or port_in_cooldown(state, p):
            continue
        tr = test_map.get(it["id"]) or {}
        if tr.get("ok"):
            prio = int((slot_meta.get(str(p)) or {}).get("priority", 2))
            tier1.append((prio, tr.get("latencyMs") or 9999, p, it))
    if tier1:
        tier1.sort(key=lambda x: (x[0], x[1], x[2]))
        return tier1[0][3], None

    # Tier 2: Unassigned verified-healthy any port
    tier2 = []
    for it in pool_items:
        p = it["port"]
        if it.get("assignedAccountId"):
            continue
        if p in exclude_ports or port_in_cooldown(state, p):
            continue
        tr = test_map.get(it["id"]) or {}
        if tr.get("ok"):
            tier2.append((tr.get("latencyMs") or 9999, p, it))
    if tier2:
        tier2.sort(key=lambda x: (x[0], x[1]))
        return tier2[0][2], None

    # Tier 3: Dormant/offline non-active reserve account's verified-healthy port (swap cleanly)
    tier3 = []
    for it in pool_items:
        p = it["port"]
        donor = it.get("assignedAccountId")
        if not donor or donor in active_aids:
            continue
        d_acc = all_accs.get(donor) or {}
        if d_acc.get("status") in ("online", "busy"):
            continue
        if p in exclude_ports or port_in_cooldown(state, p):
            continue
        tr = test_map.get(it["id"]) or {}
        if tr.get("ok"):
            tier3.append((tr.get("latencyMs") or 9999, p, it, donor))
    if tier3:
        tier3.sort(key=lambda x: (x[0], x[1]))
        return tier3[0][2], tier3[0][3]

    return None, None


def load_account_health() -> dict:
    if ACCOUNT_HEALTH_PATH.is_file():
        try:
            return json.loads(ACCOUNT_HEALTH_PATH.read_text(encoding="utf-8"))
        except Exception:
            pass
    return {
        "updated_at_utc": None,
        "last_full_check_utc": None,
        "last_active_check_utc": None,
        "summary": {},
        "accounts": {},
        "alerts": [],
    }


def classify_account_probe(rec: dict, is_active: bool) -> str:
    if rec.get("ok"):
        qst = rec.get("quotaStatus")
        pct = rec.get("percentUsed")
        topup = rec.get("topupBalance")
        if (qst and qst != "SUFFICIENT") or (pct is not None and pct >= 100 and (topup or 0) <= 0):
            return "quota_exhausted"
        if is_active and (rec.get("liveSignedIn") is False or rec.get("liveReady") is False or rec.get("fsOk") is False):
            return "gateway_degraded"
        return "alive"
    err = (rec.get("error") or "").lower()
    ec = (rec.get("errorCode") or "").lower()
    est = rec.get("errorStatus")
    lph = (rec.get("livePhase") or "").lower()
    if "checkpoint" in err:
        return "dead_checkpoint"
    if any(k in err for k in ("suspend", "banned", "disabled", "locked", "terminated", "deactivat")):
        return "dead_banned"
    if "session has expired" in err or "auth failed" in err or "token expired" in err:
        return "dead_session_expired"
    if ec == "signed_out" or est in (401, 403) or "not signed in" in err or "sign in to muse.ai" in err or lph == "signed-out":
        return "dead_signed_out"
    if any(k in err for k in ("timeout", "econn", "etimedout", "socket", "network", "proxy", "502", "503", "504", "fetch failed")):
        return "transient_error"
    return "error_other"


def botark_probe_accounts(
    targets: list[dict],
    check_fs_aids: set[str],
    concurrency: int = 5,
    timeout: int = 180,
) -> list[dict]:
    """Run lightweight non-waking refreshQuota + status (+ listFiles for active accounts only) in BotArk."""
    if not targets:
        return []
    # Primary path: authenticated BotArk 19480 HTTP Control API
    if muse_rpc.has_extended_http_api() or not muse_rpc._allow_cdp_fallback():
        conc = max(1, min(8, int(concurrency)))

        def _probe_one(item: dict) -> dict:
            t0 = time.monotonic()
            aid = item["accountId"]
            rq = None
            ls = None
            err = None
            try:
                resp = muse_rpc.refresh_quota(aid, timeout=20)
                if resp.get("ok"):
                    rq = resp.get("quota") if isinstance(resp.get("quota"), dict) else {}
                    ls = resp.get("liveStatus") if isinstance(resp.get("liveStatus"), dict) else None
                else:
                    err = str(resp.get("message") or resp.get("error") or "refresh_quota_failed")
            except Exception as e:
                err = str(e)

            fs_ok = None
            fs_err = None
            if aid in check_fs_aids and isinstance(rq, dict) and rq.get("success"):
                try:
                    fr = muse_rpc.fs_list(aid, ".", timeout=15)
                    fs_ok = bool(fr.get("ok"))
                    if not fs_ok:
                        fs_err = str(fr.get("message") or fr.get("error") or "fs_list_failed")
                except Exception as e:
                    fs_ok = False
                    fs_err = str(e)

            sub = (rq.get("subscription") or {}) if isinstance(rq, dict) else {}
            usage = (sub.get("usage") or {}) if isinstance(sub, dict) else {}
            return {
                "accountId": aid,
                "name": item.get("name"),
                "group": item.get("group"),
                "proxyPort": item.get("proxyPort"),
                "ms": int((time.monotonic() - t0) * 1000),
                "ok": bool(isinstance(rq, dict) and rq.get("success")),
                "errorCode": rq.get("errorCode") if isinstance(rq, dict) else None,
                "errorStatus": rq.get("errorStatus") if isinstance(rq, dict) else None,
                "error": (rq.get("error") if isinstance(rq, dict) else None) or err,
                "percentUsed": usage.get("percentUsed"),
                "quotaStatus": usage.get("quotaStatus"),
                "topupBalance": sub.get("topupBalance"),
                "resetsAt": usage.get("resetsAt"),
                "livePhase": ls.get("phase") if isinstance(ls, dict) else None,
                "liveSignedIn": bool(ls.get("signedIn")) if isinstance(ls, dict) else None,
                "liveReady": bool(ls.get("ready")) if isinstance(ls, dict) else None,
                "fsOk": fs_ok,
                "fsErr": fs_err,
            }

        with concurrent.futures.ThreadPoolExecutor(max_workers=conc) as pool:
            return list(pool.map(_probe_one, targets))

    # Legacy CDP fallback (only while running pre-upgrade botark-hub container)
    js = f"""(async () => {{
  const list = {json.dumps(targets)};
  const fsSet = new Set({json.dumps(sorted(check_fs_aids))});
  const conc = Math.max(1, Math.min(8, {int(concurrency)}));
  const withTimeout = (p, ms, tag) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(tag + '_timeout_' + ms + 'ms')), ms)),
  ]);
  const results = new Array(list.length);
  let cursor = 0;
  const worker = async () => {{
    while (true) {{
      const idx = cursor++;
      if (idx >= list.length) break;
      const item = list[idx];
      const t0 = Date.now();
      let rq = null, err = null;
      try {{
        rq = await withTimeout(window.electron.muse.refreshQuota(item.accountId), 15000, 'quota');
      }} catch (e) {{
        err = String(e?.message || e);
      }}
      const ls = await window.electron.muse.status(item.accountId).catch(() => null);
      let fsOk = null, fsErr = null;
      if (fsSet.has(item.accountId) && rq?.success) {{
        try {{
          await withTimeout(window.electron.muse.listFiles(item.accountId, '.'), 10000, 'fs');
          fsOk = true;
        }} catch (e) {{
          fsOk = false;
          fsErr = String(e?.message || e);
        }}
      }}
      const u = rq?.subscription?.usage || {{}};
      results[idx] = {{
        accountId: item.accountId,
        name: item.name,
        group: item.group,
        proxyPort: item.proxyPort,
        ms: Date.now() - t0,
        ok: Boolean(rq?.success),
        errorCode: rq?.errorCode || null,
        errorStatus: rq?.errorStatus ?? null,
        error: rq?.error || err || null,
        percentUsed: u.percentUsed ?? null,
        quotaStatus: u.quotaStatus || null,
        topupBalance: rq?.subscription?.topupBalance ?? null,
        resetsAt: u.resetsAt ?? null,
        livePhase: ls?.phase || null,
        liveSignedIn: ls ? Boolean(ls.signedIn) : null,
        liveReady: ls ? Boolean(ls.ready) : null,
        fsOk,
        fsErr,
      }};
    }}
  }};
  await Promise.all(Array.from({{ length: Math.min(conc, list.length) }}, () => worker()));
  return results;
}})()"""
    res = muse_rpc.eval_botark_js(js, timeout=timeout)
    if not isinstance(res, list):
        raise RuntimeError(f"botark_probe_accounts_failed: {res}")
    return res


def update_account_health_store(
    probed: list[dict],
    active_groups: set[str],
    scope: str,
    all_current_aids: set[str],
    dry_run: bool = False,
) -> dict:
    """Merge probed account results into ACCOUNT_HEALTH_PATH atomically and compute transitions/alerts."""
    ACCOUNT_HEALTH_PATH.parent.mkdir(parents=True, exist_ok=True)
    lock_p = pathlib.Path("/tmp/muse-account-health.lock")
    now_s = iso_now()

    with open(lock_p, "w") as lf:
        fcntl.flock(lf, fcntl.LOCK_EX)
        try:
            doc = load_account_health()
            accts = doc.setdefault("accounts", {})
            alerts = doc.setdefault("alerts", [])

            # Prune removed accounts only when we have full BotArk snapshot
            if all_current_aids:
                for old_aid in list(accts.keys()):
                    if old_aid not in all_current_aids:
                        accts.pop(old_aid, None)

            newly_dead = []
            newly_recovered = []
            probed_by_aid = {}

            for rec in probed:
                aid = rec["accountId"]
                is_active = rec["group"] in active_groups
                verdict = classify_account_probe(rec, is_active=is_active)
                prev = accts.get(aid) or {}
                prev_v = prev.get("verdict")
                is_dead = verdict in DEAD_VERDICTS
                was_dead = prev_v in DEAD_VERDICTS
                was_alive = prev_v in ("alive", "quota_exhausted", "gateway_degraded")

                first_dead_at = prev.get("first_dead_at")
                last_alive_at = prev.get("last_alive_at")
                consec_dead = int(prev.get("consecutive_dead_checks", 0))

                if verdict == "alive":
                    last_alive_at = now_s
                    first_dead_at = None
                    consec_dead = 0
                elif is_dead:
                    if not first_dead_at:
                        first_dead_at = now_s
                    consec_dead += 1
                elif verdict in ("quota_exhausted", "gateway_degraded"):
                    last_alive_at = now_s
                    consec_dead = 0

                entry = {
                    "accountId": aid,
                    "name": rec["name"],
                    "group": rec["group"],
                    "proxyPort": rec["proxyPort"],
                    "verdict": verdict,
                    "ok": rec["ok"],
                    "errorCode": rec["errorCode"],
                    "errorStatus": rec["errorStatus"],
                    "error": scrub(rec["error"]) if rec.get("error") else None,
                    "percentUsed": rec["percentUsed"],
                    "quotaStatus": rec["quotaStatus"],
                    "topupBalance": rec["topupBalance"],
                    "resetsAt": rec["resetsAt"],
                    "livePhase": rec["livePhase"],
                    "liveSignedIn": rec["liveSignedIn"],
                    "liveReady": rec["liveReady"],
                    "fsOk": rec["fsOk"],
                    "fsErr": scrub(rec["fsErr"]) if rec.get("fsErr") else None,
                    "probeMs": rec["ms"],
                    "first_dead_at": first_dead_at,
                    "last_alive_at": last_alive_at,
                    "consecutive_dead_checks": consec_dead,
                    "checked_at": now_s,
                }
                accts[aid] = entry
                probed_by_aid[aid] = entry

                if is_dead and was_alive:
                    ev = {
                        "at": now_s, "type": "newly_dead", "accountId": aid,
                        "name": rec["name"], "group": rec["group"], "proxyPort": rec["proxyPort"],
                        "from": prev_v, "to": verdict, "error": entry["error"],
                    }
                    newly_dead.append(ev)
                    alerts.append(ev)
                elif verdict == "alive" and was_dead:
                    ev = {
                        "at": now_s, "type": "newly_recovered", "accountId": aid,
                        "name": rec["name"], "group": rec["group"], "proxyPort": rec["proxyPort"],
                        "from": prev_v, "to": verdict,
                    }
                    newly_recovered.append(ev)
                    alerts.append(ev)

            # Recompute overall & per-group summaries across all known accounts
            by_group = {}
            totals = {
                "total": 0, "alive": 0, "quota_exhausted": 0, "gateway_degraded": 0,
                "dead_total": 0, "dead_checkpoint": 0, "dead_banned": 0,
                "dead_session_expired": 0, "dead_signed_out": 0, "transient_error": 0,
                "error_other": 0,
            }
            active_dead = []
            active_quota_warn = []
            alive_reserve = []

            for aid, e in sorted(accts.items()):
                g = e.get("group") or "(ungrouped)"
                v = e.get("verdict") or "error_other"
                gs = by_group.setdefault(g, {
                    "total": 0, "alive": 0, "quota_exhausted": 0, "gateway_degraded": 0,
                    "dead_total": 0, "dead_checkpoint": 0, "dead_banned": 0,
                    "dead_session_expired": 0, "dead_signed_out": 0, "transient_error": 0,
                    "error_other": 0,
                })
                totals["total"] += 1
                gs["total"] += 1
                if v in totals:
                    totals[v] += 1
                    gs[v] += 1
                else:
                    totals["error_other"] += 1
                    gs["error_other"] += 1
                if v in DEAD_VERDICTS:
                    totals["dead_total"] += 1
                    gs["dead_total"] += 1

                if g in active_groups:
                    if v in DEAD_VERDICTS:
                        active_dead.append({
                            "accountId": aid, "name": e["name"], "group": g,
                            "proxyPort": e.get("proxyPort"), "verdict": v,
                            "error": e.get("error"), "first_dead_at": e.get("first_dead_at"),
                        })
                    elif v == "quota_exhausted" or ((e.get("percentUsed") or 0) >= 85):
                        active_quota_warn.append({
                            "accountId": aid, "name": e["name"], "group": g,
                            "verdict": v, "percentUsed": e.get("percentUsed"),
                            "quotaStatus": e.get("quotaStatus"), "topupBalance": e.get("topupBalance"),
                        })
                elif v == "alive":
                    alive_reserve.append({
                        "accountId": aid, "name": e["name"], "group": g,
                        "proxyPort": e.get("proxyPort"), "percentUsed": e.get("percentUsed"),
                        "topupBalance": e.get("topupBalance"),
                    })

            alive_reserve.sort(key=lambda x: (x["percentUsed"] if x["percentUsed"] is not None else 999, x["accountId"]))

            summary = {
                "updated_at_utc": now_s,
                "last_scope": scope,
                "totals": totals,
                "by_group": by_group,
                "active_dead": active_dead,
                "active_quota_warn": active_quota_warn,
                "alive_reserve_count": len(alive_reserve),
                "alive_reserve": alive_reserve,
                "newly_dead": newly_dead,
                "newly_recovered": newly_recovered,
            }

            doc["updated_at_utc"] = now_s
            if scope == "all":
                doc["last_full_check_utc"] = now_s
                doc["last_active_check_utc"] = now_s
            elif scope == "active":
                doc["last_active_check_utc"] = now_s
            doc["summary"] = summary
            if len(alerts) > 100:
                doc["alerts"] = alerts[-100:]

            if not dry_run:
                tmp = ACCOUNT_HEALTH_PATH.with_suffix(".json.tmp")
                tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                os.chmod(tmp, 0o600)
                tmp.replace(ACCOUNT_HEALTH_PATH)

            return {
                "summary": summary,
                "probed_by_aid": probed_by_aid,
                "last_full_check_utc": doc.get("last_full_check_utc"),
                "last_active_check_utc": doc.get("last_active_check_utc"),
            }
        finally:
            fcntl.flock(lf, fcntl.LOCK_UN)


def detect_active_ip_collisions(active_accs: list[dict], by_aid_item: dict) -> dict:
    """Inspect live proxy-hub mihomo routing + manifests to detect any upstream node or exit IP collision
    among active Muse accounts (strictly read-only, zero disruption)."""
    m_proxies = {}
    try:
        raw = subprocess.check_output(
            ["docker", "exec", "proxy-hub", "wget", "-qO-", "http://127.0.0.1:9090/proxies"],
            text=True, timeout=10, stderr=subprocess.DEVNULL,
        )
        m_proxies = json.loads(raw).get("proxies", {})
    except Exception:
        pass

    prim_ip = {}
    if PRIMARY_MANIFEST_PATH.is_file():
        try:
            for n in (json.loads(PRIMARY_MANIFEST_PATH.read_text(encoding="utf-8")).get("nodes") or []):
                prim_ip[int(n["port"])] = (n.get("ip"), n.get("node"))
        except Exception:
            pass
    slot_meta = load_slot_meta()

    by_key: dict[str, list[dict]] = {}
    for a in active_accs:
        aid = a["accountId"]
        it = by_aid_item.get(aid)
        if not it:
            continue
        p = int(it["port"])
        ip = node = None
        if 20001 <= p <= 20079:
            bn = f"BOTARK-{p - 20000:02d}"
            node = (m_proxies.get(bn) or {}).get("now")
            pip, pnode = prim_ip.get(p, (None, None))
            if node and pnode and node == pnode and pip:
                ip = pip
            elif node:
                m_ip = re.search(r"(\d+\.\d+\.\d+\.\d+)", node)
                ip = m_ip.group(1) if m_ip else None
        else:
            sm = slot_meta.get(str(p)) or {}
            ip = sm.get("ip")
            node = sm.get("name")
        key = ip or node or f"port:{p}"
        by_key.setdefault(key, []).append({"accountId": aid, "name": a["name"], "port": p, "node": node, "ip": ip})

    collisions = [
        {"key": k, "count": len(v), "accounts": v}
        for k, v in sorted(by_key.items())
        if len(v) > 1
    ]
    return {
        "checked_active": sum(len(v) for v in by_key.values()),
        "unique_endpoints": len(by_key),
        "collision_count": len(collisions),
        "collisions": collisions,
    }


def cmd_patrol(args):
    pol = load_policy()
    state = load_state()
    snap = botark_snapshot(pol["active_groups"])
    pool_items = snap["poolItems"]
    active_accs = snap["activeAccounts"]
    all_accs = snap["allAccountsById"]
    active_aids = {a["accountId"] for a in active_accs}

    by_port_item = {it["port"]: it for it in pool_items}
    actual_port_by_aid = snap.get("actualPortByAid") or {}
    by_aid_item = {}
    for it in pool_items:
        if it.get("assignedAccountId"):
            by_aid_item[it["assignedAccountId"]] = it
    for aid, p in actual_port_by_aid.items():
        if p in by_port_item:
            by_aid_item[aid] = by_port_item[p]
    pmin, pmax = int(pol["primary_port_min"]), int(pol["primary_port_max"])
    bmin, bmax = int(pol["backup_port_min"]), int(pol["backup_port_max"])
    primary_unassigned_items = [it for it in pool_items if pmin <= it["port"] <= pmax and not it.get("assignedAccountId")]
    backup_items = [it for it in pool_items if bmin <= it["port"] <= bmax]
    active_items = [by_aid_item[a["accountId"]] for a in active_accs if a["accountId"] in by_aid_item]

    # Test active accounts' proxies + unassigned primary hot spares + backup pool ports in ONE batched call
    test_ids = sorted({it["id"] for it in (active_items + primary_unassigned_items + backup_items)})
    test_map = botark_test_pool(test_ids, timeout=120)

    # Also run lightweight live Meta account liveness probe on active Wave1/Wave2 accounts
    active_groups_set = set(pol["active_groups"])
    active_probe_targets = [
        {
            "accountId": a["accountId"],
            "name": a["name"],
            "group": a["group"],
            "proxyPort": by_aid_item[a["accountId"]]["port"] if a["accountId"] in by_aid_item else None,
        }
        for a in active_accs
    ]
    active_fs_aids = {a["accountId"] for a in active_accs if a["status"] == "online" and not a.get("typing")}
    active_probed = []
    acct_eval = None
    try:
        active_probed = botark_probe_accounts(active_probe_targets, active_fs_aids, concurrency=6, timeout=60)
        acct_eval = update_account_health_store(
            active_probed,
            active_groups=active_groups_set,
            scope="active",
            all_current_aids=set(all_accs.keys()),
            dry_run=args.dry_run,
        )
    except Exception as e:
        log_line(f"WARN active account liveness probe failed (continuing proxy patrol): {scrub(str(e))}")
    probed_by_aid = (acct_eval or {}).get("probed_by_aid") or {}

    ph = state.setdefault("port_health", {})
    for it in (active_items + primary_unassigned_items + backup_items):
        p = str(it["port"])
        tr = test_map.get(it["id"]) or {}
        prev = ph.get(p) or {"fail_streak": 0}
        ok = bool(tr.get("ok"))
        ph[p] = {
            "id": it["id"],
            "port": it["port"],
            "assigned": it.get("assignedAccountId"),
            "ok": ok,
            "latency_ms": tr.get("latencyMs"),
            "error": tr.get("error"),
            "fail_streak": 0 if ok else int(prev.get("fail_streak", 0)) + 1,
            "checked_at": iso_now(),
        }

    # Prune expired cooldowns
    now_dt = now_utc()
    state["port_cooldowns"] = {
        k: v for k, v in (state.get("port_cooldowns") or {}).items()
        if datetime.fromisoformat(v) > now_dt
    }

    # Evaluate active Muse accounts for surgical auto-rotation
    used_new_ports = set()
    rotated = []
    logged_out_alerts = []
    dead_account_alerts = []
    skipped = []
    consec_thresh = int(pol.get("consecutive_fails_to_rotate", 2))
    acc_cd_min = int(pol.get("account_cooldown_min", 30))
    port_cd_min = int(pol.get("port_cooldown_min", 180))

    for acc in active_accs:
        aid = acc["accountId"]
        st = acc["status"]
        det = acc.get("detail") or ""
        cur_it = by_aid_item.get(aid)
        cur_port = cur_it["port"] if cur_it else None
        cur_h = ph.get(str(cur_port)) if cur_port else {}
        cur_ok = bool(cur_h.get("ok", True))
        fail_streak = int(cur_h.get("fail_streak", 0))
        acc_probe = probed_by_aid.get(aid) or {}
        acc_verdict = acc_probe.get("verdict")

        reason = None
        if acc_verdict in DEAD_VERDICTS:
            dead_account_alerts.append({
                "accountId": aid, "name": acc["name"], "port": cur_port,
                "verdict": acc_verdict, "error": acc_probe.get("error"),
            })
            logged_out_alerts.append({"accountId": aid, "name": acc["name"], "port": cur_port, "detail": acc_probe.get("error") or acc_verdict})
            log_line(
                f"ALERT ACTIVE MUSE DEAD {aid} ({acc['name']}): verdict={acc_verdict} "
                f"port={cur_port} px_ok={cur_ok} err={acc_probe.get('error')}"
            )
            # Do NOT waste a backup proxy on a checkpointed/banned/expired account unless its proxy transport itself is dead
            if not cur_ok and fail_streak >= consec_thresh:
                reason = f"dead_account_with_dead_proxy(streak={fail_streak})"
        elif is_cooldown_detail(det):
            reason = "lease_isolation_cooldown"
        elif is_logged_out_detail(det):
            logged_out_alerts.append({"accountId": aid, "name": acc["name"], "port": cur_port, "detail": det})
            # Only rotate a logged-out account if its underlying proxy transport is actually dead
            if not cur_ok and fail_streak >= consec_thresh:
                reason = f"logged_out_with_dead_proxy(streak={fail_streak})"
        elif st == "offline" and not cur_ok:
            reason = f"offline_dead_proxy(streak={fail_streak})"
        elif not cur_ok and fail_streak >= consec_thresh and not acc["typing"]:
            reason = f"proxy_dead_streak({fail_streak})"

        if not reason:
            continue

        # Never disrupt an actively typing Muse unless it explicitly hit lease-isolation cooldown
        if acc["typing"] and reason != "lease_isolation_cooldown":
            skipped.append({"accountId": aid, "reason": "typing_in_progress"})
            continue
        if account_in_cooldown(state, aid, acc_cd_min):
            skipped.append({"accountId": aid, "reason": "account_rotation_cooldown"})
            continue

        cand_it, donor = pick_best_candidate_port(
            pol, state, pool_items, test_map, all_accs, active_aids,
            exclude_ports=used_new_ports | ({cur_port} if cur_port else set()),
        )
        if not cand_it:
            log_line(f"WARN no healthy candidate proxy left for {aid} ({reason})")
            skipped.append({"accountId": aid, "reason": "no_healthy_backup"})
            continue

        new_port = cand_it["port"]
        if args.dry_run:
            rotated.append({"accountId": aid, "name": acc["name"], "oldPort": cur_port, "newPort": new_port, "reason": reason, "dryRun": True})
            used_new_ports.add(new_port)
            continue

        sw = botark_swap_account_proxy(aid, new_port, cur_port, donor_aid=donor)
        used_new_ports.add(new_port)
        if sw.get("ok"):
            if cur_port:
                state["port_cooldowns"][str(cur_port)] = (now_dt + timedelta(minutes=port_cd_min)).isoformat()
            state.setdefault("account_last_rotation", {})[aid] = iso_now()
            ev = {
                "at": iso_now(), "accountId": aid, "name": acc["name"],
                "oldPort": cur_port, "newPort": new_port, "donor": donor,
                "reason": reason, "wakeStatus": sw.get("wakeStatus"),
            }
            state.setdefault("rotations", []).append(ev)
            rotated.append(ev)
            log_line(f"ROTATED {aid} ({acc['name']}): {cur_port} -> {new_port} reason={reason} wake={sw.get('wakeStatus')}")
        else:
            log_line(f"ERROR rotate failed for {aid}: {sw.get('error')}")

    # Count healthy unassigned primary hot-spares + backups remaining
    primary_unassigned_ok = sum(
        1 for it in primary_unassigned_items
        if it["port"] not in used_new_ports
        and (test_map.get(it["id"]) or {}).get("ok")
        and not port_in_cooldown(state, it["port"])
    )
    healthy_unassigned = sum(
        1 for it in backup_items
        if not it.get("assignedAccountId")
        and it["port"] not in used_new_ports
        and (test_map.get(it["id"]) or {}).get("ok")
        and not port_in_cooldown(state, it["port"])
    )
    backup_healthy_total = sum(1 for it in backup_items if (test_map.get(it["id"]) or {}).get("ok"))
    active_online = sum(1 for a in active_accs if a["status"] in ("online", "busy"))

    active_acct_alive = sum(1 for v in probed_by_aid.values() if v.get("verdict") == "alive")
    active_quota_warn = ((acct_eval or {}).get("summary") or {}).get("active_quota_warn") or []
    ip_col = detect_active_ip_collisions(active_accs, by_aid_item)
    for col in ip_col["collisions"]:
        log_line(
            f"ALERT ACTIVE IP COLLISION key={col['key']} ({col['count']} accounts): "
            f"{[(x['accountId'], x['port']) for x in col['accounts']]}"
        )
    for ev in (((acct_eval or {}).get("summary") or {}).get("newly_dead") or []):
        log_line(f"ALERT NEWLY DEAD ACCOUNT {ev['accountId']} ({ev['name']}): {ev['from']} -> {ev['to']} ({ev['error']})")
    for qw in active_quota_warn:
        if qw.get("verdict") == "quota_exhausted":
            log_line(f"WARN ACTIVE MUSE QUOTA EXHAUSTED {qw['accountId']} ({qw['name']}): {qw.get('percentUsed')}% {qw.get('quotaStatus')}")

    summary = {
        "at": iso_now(),
        "active_total": len(active_accs),
        "active_online_or_busy": active_online,
        "active_accounts_alive": active_acct_alive if probed_by_aid else None,
        "active_accounts_dead": len(dead_account_alerts),
        "active_proxies_ok": sum(1 for it in active_items if (test_map.get(it["id"]) or {}).get("ok")),
        "active_unique_ips": ip_col["unique_endpoints"],
        "active_ip_collisions": ip_col["collision_count"],
        "primary_unassigned_ok": primary_unassigned_ok,
        "backup_total": len(backup_items),
        "backup_healthy": backup_healthy_total,
        "backup_healthy_unassigned": healthy_unassigned,
        "rotated_count": len(rotated),
        "rotated": rotated,
        "dead_account_alerts": dead_account_alerts,
        "active_quota_warn": active_quota_warn,
        "logged_out_alerts": logged_out_alerts,
        "skipped": skipped,
    }
    state["last_patrol"] = summary
    if acct_eval:
        state["account_health"] = {
            "updated_at_utc": acct_eval["summary"]["updated_at_utc"],
            "last_full_check_utc": acct_eval["last_full_check_utc"],
            "last_active_check_utc": acct_eval["last_active_check_utc"],
            "totals": acct_eval["summary"]["totals"],
            "by_group": acct_eval["summary"]["by_group"],
            "active_dead": acct_eval["summary"]["active_dead"],
            "active_quota_warn": acct_eval["summary"]["active_quota_warn"],
            "alive_reserve_count": acct_eval["summary"]["alive_reserve_count"],
        }
    if not args.dry_run:
        mkeys = ("port_health", "port_cooldowns", "account_last_rotation", "rotations", "last_patrol", "account_health") if acct_eval else ("port_health", "port_cooldowns", "account_last_rotation", "rotations", "last_patrol")
        save_state(state, merge_keys=mkeys)

    log_line(
        f"PATROL OK: active={active_online}/{len(active_accs)} online "
        f"(acct_alive={active_acct_alive}/{len(active_accs)}, acct_dead={len(dead_account_alerts)}, ip_col={ip_col['collision_count']}), "
        f"active_px_ok={summary['active_proxies_ok']}/{len(active_items)}, "
        f"prim_spare_ok={primary_unassigned_ok}/{len(primary_unassigned_items)}, "
        f"backup_ok={backup_healthy_total}/{len(backup_items)} (unassigned_ok={healthy_unassigned}), "
        f"rotated={len(rotated)}, logged_out={len(logged_out_alerts)}"
    )

    # Auto-replenish backup pool if healthy unassigned backups dropped below threshold
    if not args.dry_run and healthy_unassigned < int(pol.get("min_healthy_unassigned_backups", 10)) and pol.get("feeds"):
        log_line(f"LOW BACKUP POOL ({healthy_unassigned} < {pol['min_healthy_unassigned_backups']}); triggering refresh-backup...")
        ns = argparse.Namespace(force=False, dry_run=False)
        cmd_refresh_backup(ns)


def parse_clash_feed_blocks(raw_feed: str) -> list[tuple[str, str, list[str]]]:
    """Return list of (name, type, raw_yaml_lines) from a Clash YAML feed."""
    lines = raw_feed.splitlines()
    try:
        p_start = next(i for i, l in enumerate(lines) if re.match(r"^proxies:\s*$", l))
    except StopIteration:
        return []
    p_end = len(lines)
    for i in range(p_start + 1, len(lines)):
        if re.match(r"^[a-zA-Z0-9_-]+:", lines[i]):
            p_end = i
            break

    blocks = []
    cur_name, cur_type, cur_lines = None, None, []
    for line in lines[p_start + 1 : p_end]:
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        if s.startswith("- {") and s.endswith("}"):
            if cur_name and cur_lines:
                blocks.append((cur_name, cur_type or "?", cur_lines))
                cur_name, cur_type, cur_lines = None, None, []
            mn = re.search(r"""name:\s*(?:"([^"]+)"|'([^']+)'|([^,}]+))""", s)
            mt = re.search(r"""type:\s*(?:"([^"]+)"|'([^']+)'|([^,}]+))""", s)
            if mn:
                nval = (mn.group(1) or mn.group(2) or mn.group(3) or "").strip()
                tval = (mt.group(1) or mt.group(2) or mt.group(3) or "?").strip() if mt else "?"
                blocks.append((nval, tval, [line]))
        elif s.startswith("- name:"):
            if cur_name and cur_lines:
                blocks.append((cur_name, cur_type or "?", cur_lines))
            cur_name = s.split(":", 1)[1].strip().strip('"').strip("'")
            cur_type = None
            cur_lines = [line]
        elif cur_name:
            if s.startswith("type:"):
                cur_type = s.split(":", 1)[1].strip().strip('"').strip("'")
            cur_lines.append(line)
    if cur_name and cur_lines:
        blocks.append((cur_name, cur_type or "?", cur_lines))
    return blocks


def format_proxy_block(raw_lines: list[str], new_name: str) -> list[str]:
    q_new = json.dumps(new_name, ensure_ascii=False)
    first = raw_lines[0].strip()
    if first.startswith("- {") and first.endswith("}"):
        return [re.sub(r'(name:\s*)(?:"[^"]*"|\'[^\']*\'|[^,}]+)', lambda m: m.group(1) + q_new, first, count=1)]
    indent = len(raw_lines[0]) - len(raw_lines[0].lstrip(" "))
    norm = [f"- name: {q_new}"]
    for bl in raw_lines[1:]:
        norm.append(bl[indent:] if len(bl) >= indent and bl[:indent] == " " * indent else bl)
    return norm


def probe_feed_candidates(candidates: list[dict], risky_cc: set[str]) -> list[dict]:
    """Spin up an ephemeral isolated mihomo container to live-test all feed nodes against
    https://muse.ai/ and wss://hatch.metaaivm.com/v1/noise + real exit IP/geo."""
    if not candidates:
        return []
    td = pathlib.Path(tempfile.mkdtemp(prefix="guardian_probe_"))
    os.chmod(td, 0o700)
    cname = f"mihomo-guardian-probe-{os.getpid()}"
    try:
        base_port = 29201
        proxy_yaml = ["proxies:"]
        listener_yaml = ["listeners:"]
        indexed = []
        for idx, c in enumerate(candidates):
            pname = f"cand-{idx:03d}"
            proxy_yaml.extend("  " + l for l in format_proxy_block(c["raw_lines"], pname))
            listener_yaml.extend([
                f"  - name: in-{idx:03d}",
                f"    type: http",
                f"    port: {base_port + idx}",
                f"    listen: 0.0.0.0",
                f"    proxy: {json.dumps(pname)}",
            ])
            indexed.append((idx, c))

        cfg_p = td / "probe.yaml"
        cfg_p.write_text("\n".join([
            "mode: rule", "log-level: warning", "allow-lan: true",
            "external-controller: 0.0.0.0:19992",
            "\n".join(listener_yaml),
            "\n".join(proxy_yaml),
            "rules:", "  - MATCH,DIRECT", ""
        ]), encoding="utf-8")
        os.chmod(cfg_p, 0o600)

        subprocess.run(["docker", "rm", "-f", cname], capture_output=True)
        subprocess.run(
            ["docker", "run", "-d", "--rm", "--name", cname,
             "-v", f"{cfg_p}:/root/.config/mihomo/config.yaml:ro",
             "metacubex/mihomo:latest"],
            capture_output=True, text=True, check=True, timeout=30,
        )
        time.sleep(2.5)
        cip = subprocess.check_output(
            ["docker", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}", cname],
            text=True, timeout=10,
        ).strip()

        def test_one(item):
            idx, c = item
            px = f"http://{cip}:{base_port + idx}"
            t0 = time.monotonic()
            p1 = subprocess.run([
                "curl", "-sS", "-m", "8", "-x", px,
                "-A", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                "-o", "/dev/null", "-w", "%{http_code}", "https://muse.ai/"
            ], capture_output=True, text=True)
            muse_ms = int((time.monotonic() - t0) * 1000)
            if p1.returncode != 0 or p1.stdout.strip() != "200":
                return None

            t1 = time.monotonic()
            p2 = subprocess.run([
                "curl", "-sS", "-i", "-m", "8", "-x", px, "--http1.1",
                "-H", "Connection: Upgrade", "-H", "Upgrade: websocket",
                "-H", "Sec-WebSocket-Version: 13", "-H", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
                "-H", "Origin: https://muse.ai",
                "-A", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
                "https://hatch.metaaivm.com/v1/noise"
            ], capture_output=True, text=True)
            ws_ms = int((time.monotonic() - t1) * 1000)
            if p2.returncode != 0 or ("401" not in p2.stdout and "101" not in p2.stdout):
                return None

            ip = cc = city = isp = hosting = None
            for ep in ("http://ip-api.com/json/?fields=status,countryCode,city,isp,hosting,query", "https://ipinfo.io/json"):
                p3 = subprocess.run(["curl", "-sS", "-m", "6", "-x", px, ep], capture_output=True, text=True)
                try:
                    d = json.loads(p3.stdout)
                    if d.get("query") or d.get("ip"):
                        ip = d.get("query") or d.get("ip")
                        cc = d.get("countryCode") or d.get("country")
                        city = d.get("city")
                        isp = d.get("isp") or d.get("org")
                        hosting = d.get("hosting")
                        break
                except Exception:
                    continue
            if not ip or not cc or cc in risky_cc:
                return None
            return {
                "orig_name": c["orig_name"], "type": c["type"], "raw_lines": c["raw_lines"],
                "feed_priority": c["feed_priority"], "feed_label": c["feed_label"],
                "pref_min": c.get("pref_min"), "pref_max": c.get("pref_max"),
                "only_for_preferred_ports": bool(c.get("only_for_preferred_ports", False)),
                "ip": ip, "cc": cc, "city": city, "isp": isp, "hosting": hosting,
                "muse_ms": muse_ms, "ws_ms": ws_ms,
            }

        with concurrent.futures.ThreadPoolExecutor(max_workers=20) as ex:
            passed = [r for r in ex.map(test_one, indexed) if r is not None]
        passed.sort(key=lambda r: (r["feed_priority"], 0 if r["type"] in ENC_TYPES else 1, r["ws_ms"]))
        return passed
    finally:
        subprocess.run(["docker", "rm", "-f", cname], capture_output=True)
        shutil.rmtree(td, ignore_errors=True)


def rebuild_config_with_slots(slots: dict) -> str:
    """Replace ONLY the delimited GUARDIAN BACKUP sections in config.yaml, preserving primary 20001..20079."""
    orig = CONFIG_PATH.read_text(encoding="utf-8")
    if BEGIN_PROXIES not in orig or END_PROXIES not in orig or BEGIN_LISTENERS not in orig or END_LISTENERS not in orig:
        raise RuntimeError("Missing GUARDIAN BACKUP delimiter markers in config.yaml")

    proxy_lines = [BEGIN_PROXIES]
    listener_lines = [BEGIN_LISTENERS]
    for port_str in sorted(slots.keys(), key=lambda x: int(x)):
        slot = slots[port_str]
        idx = int(port_str) - 21000
        q_name = json.dumps(slot["meta"]["name"], ensure_ascii=False)
        proxy_lines.extend(slot["yaml_lines"])
        listener_lines.extend([
            f"- name: backup-{idx:02d}",
            f"  type: http",
            f"  port: {int(port_str)}",
            f"  listen: 0.0.0.0",
            f"  proxy: {q_name}",
        ])
    proxy_lines.append(END_PROXIES)
    listener_lines.append(END_LISTENERS)

    p_pat = re.compile(re.escape(BEGIN_PROXIES) + r".*?" + re.escape(END_PROXIES), re.S)
    l_pat = re.compile(re.escape(BEGIN_LISTENERS) + r".*?" + re.escape(END_LISTENERS), re.S)
    out = p_pat.sub(lambda _: "\n".join(proxy_lines), orig, count=1)
    out = l_pat.sub(lambda _: "\n".join(listener_lines), out, count=1)
    return out


def cmd_refresh_backup(args):
    pol = load_policy()
    state = load_state()
    feeds = [f for f in (pol.get("feeds") or []) if f.get("enabled", True) and f.get("url")]
    if not feeds:
        log_line("REFRESH SKIPPED: no enabled feeds in feeds.json")
        return

    snap = botark_snapshot(pol["active_groups"])
    bmin, bmax = int(pol["backup_port_min"]), int(pol["backup_port_max"])
    backup_items = [it for it in snap["poolItems"] if bmin <= it["port"] <= bmax]
    test_map = botark_test_pool([it["id"] for it in backup_items], timeout=90)

    healthy_cnt = sum(1 for it in backup_items if (test_map.get(it["id"]) or {}).get("ok"))
    in_use_ports = {it["port"] for it in backup_items if it.get("assignedAccountId")}
    dead_unassigned_ports = sorted(
        it["port"] for it in backup_items
        if not it.get("assignedAccountId") and not (test_map.get(it["id"]) or {}).get("ok")
    )
    # Also include any missing slots in bmin..bmax
    existing_ports = {it["port"] for it in backup_items}
    missing_ports = sorted(set(range(bmin, bmax + 1)) - existing_ports)
    slots_to_replace = sorted(set(dead_unassigned_ports) | set(missing_ports))

    thresh = int(pol.get("refresh_trigger_healthy_below", 48))
    if not args.force and healthy_cnt >= thresh and len(missing_ports) < 5:
        log_line(
            f"REFRESH SHORT-CIRCUIT: {healthy_cnt}/{len(backup_items)} backup ports healthy "
            f"(>= {thresh}, missing={len(missing_ports)}), 0 restart needed."
        )
        state["last_refresh"] = {
            "at": iso_now(), "action": "short_circuit",
            "healthy": healthy_cnt, "total": len(backup_items), "replaced": 0,
        }
        save_state(state, merge_keys=("last_refresh",))
        return

    if args.force and not slots_to_replace:
        # Even with --force, NEVER replace a backup port currently assigned to an active Muse
        slots_to_replace = sorted(p for p in range(bmin, bmax + 1) if p not in in_use_ports)

    if not slots_to_replace:
        log_line("REFRESH SKIPPED: all unhealthy backup ports are currently assigned; run patrol first.")
        return

    log_line(f"REFRESH START: healthy={healthy_cnt}/{len(backup_items)}, replacing {len(slots_to_replace)} unassigned slot(s)...")

    # Fetch enabled feeds sorted by priority ascending (never log URLs!)
    feeds.sort(key=lambda x: (int(x.get("priority", 2)), x.get("label", "")))
    all_candidates = []
    for f in feeds:
        label = f.get("label", "backup")
        prio = int(f.get("priority", 2))
        pref_min = f.get("preferred_port_min")
        pref_max = f.get("preferred_port_max")
        only_pref = bool(f.get("only_for_preferred_ports", False))
        if only_pref and pref_min is not None and pref_max is not None:
            if not any(int(pref_min) <= p <= int(pref_max) for p in slots_to_replace):
                log_line(f"Skipping metered feed '{label}': all preferred ports {pref_min}..{pref_max} healthy")
                continue
        try:
            req = urllib.request.Request(f["url"], headers={"User-Agent": "clash.meta/1.19.0"})
            raw = urllib.request.urlopen(req, timeout=25).read().decode("utf-8", errors="replace")
            blks = parse_clash_feed_blocks(raw)
            ex_pat = f.get("exclude_name_regex")
            ex_re = re.compile(ex_pat, re.I) if ex_pat else None
            kept = []
            for orig_name, ptype, rlines in blks:
                if ex_re and ex_re.search(orig_name):
                    continue
                kept.append({
                    "orig_name": orig_name,
                    "type": ptype,
                    "raw_lines": rlines,
                    "feed_priority": prio,
                    "feed_label": label,
                    "pref_min": pref_min,
                    "pref_max": pref_max,
                    "only_for_preferred_ports": only_pref,
                })
            log_line(
                f"Fetched feed '{label}' (P{prio}): {len(blks)} total -> {len(kept)} after name filter"
            )
            all_candidates.extend(kept)
        except Exception as e:
            log_line(f"WARN feed '{label}' fetch failed: {scrub(str(e))}")

    risky_cc = set(pol.get("risky_countries") or [])
    passed = probe_feed_candidates(all_candidates, risky_cc)
    log_line(f"Live probe complete: {len(passed)} clean double-pass candidates found")

    if not SLOTS_PATH.is_file():
        raise RuntimeError(f"Missing {SLOTS_PATH}; initialize backup slots first")
    slots = json.loads(SLOTS_PATH.read_text(encoding="utf-8"))

    # Collect IPs & /24 subnets of KEPT (healthy or in-use) backup slots so replacements never duplicate them
    kept_ips = set()
    subnet_cnt = {}
    for p_str, sl in slots.items():
        if int(p_str) in slots_to_replace:
            continue
        ip = (sl.get("meta") or {}).get("ip")
        if ip:
            kept_ips.add(ip)
            sub24 = ".".join(ip.split(".")[:3])
            subnet_cnt[sub24] = subnet_cnt.get(sub24, 0) + 1

    max_sub = int(pol.get("max_per_24_subnet", 6))
    remaining_ports = list(slots_to_replace)
    assignments: dict[int, dict] = {}
    # Fill tier-by-tier (P1 premium first, then P2 standard), each with two-pass subnet diversity
    for prio in sorted({c["feed_priority"] for c in passed}):
        tier_cands = [c for c in passed if c["feed_priority"] == prio]
        for sub_cap in (min(2, max_sub), max_sub):
            for c in tier_cands:
                if not remaining_ports:
                    break
                ip = c["ip"]
                if ip in kept_ips:
                    continue
                sub24 = ".".join(ip.split(".")[:3])
                if subnet_cnt.get(sub24, 0) >= sub_cap:
                    continue
                pmin_pref, pmax_pref = c.get("pref_min"), c.get("pref_max")
                target_port = None
                if pmin_pref is not None and pmax_pref is not None:
                    for p in remaining_ports:
                        if int(pmin_pref) <= p <= int(pmax_pref):
                            target_port = p
                            break
                if target_port is None and not c.get("only_for_preferred_ports"):
                    target_port = remaining_ports[0]
                if target_port is None:
                    continue
                remaining_ports.remove(target_port)
                kept_ips.add(ip)
                subnet_cnt[sub24] = subnet_cnt.get(sub24, 0) + 1
                assignments[target_port] = c

    if not assignments:
        log_line("WARN no clean unique-IP replacements found; keeping existing config untouched.")
        return

    replaced_ports = []
    for port in sorted(assignments.keys()):
        cand = assignments[port]
        idx = port - 21000
        prio = int(cand["feed_priority"])
        tier = "premium" if prio == 1 else "standard"
        prefix = f"[优选备用-{idx:02d}]" if prio == 1 else f"[备用-{idx:02d}]"
        new_name = f"{prefix} {cand['orig_name']}"
        slots[str(port)] = {
            "yaml_lines": format_proxy_block(cand["raw_lines"], new_name),
            "meta": {
                "port": port, "listener": f"backup-{idx:02d}", "name": new_name,
                "priority": prio, "tier": tier, "feed": cand["feed_label"],
                "type": cand["type"], "cc": cand["cc"], "city": cand["city"],
                "ip": cand["ip"], "isp": cand["isp"], "hosting": cand["hosting"],
                "muse_ms": cand["muse_ms"], "ws_ms": cand["ws_ms"],
                "refreshed_at": iso_now(),
            },
        }
        replaced_ports.append(port)

    if args.dry_run:
        log_line(f"DRY-RUN would replace {len(replaced_ports)} slots: {replaced_ports}")
        return

    merged = rebuild_config_with_slots(slots)
    td = pathlib.Path(tempfile.mkdtemp(prefix="guardian_val_"))
    try:
        cand_cfg = td / "config.yaml"
        cand_cfg.write_text(merged, encoding="utf-8")
        os.chmod(cand_cfg, 0o600)
        val = subprocess.run(
            ["docker", "run", "--rm", "-v", f"{cand_cfg}:/etc/mihomo/config.yaml:ro",
             "metacubex/mihomo:latest", "-t", "-f", "/etc/mihomo/config.yaml"],
            capture_output=True, text=True, timeout=30,
        )
        if val.returncode != 0:
            log_line(f"ERROR mihomo -t validation failed; aborting without touching config.yaml: {val.stderr[:200]}")
            return
    finally:
        shutil.rmtree(td, ignore_errors=True)

    # Atomic backup + swap
    bak = PROXY_HUB_DIR / "config.yaml.bak-guardian-last"
    shutil.copy2(CONFIG_PATH, bak)
    os.chmod(bak, 0o600)
    CONFIG_PATH.write_text(merged, encoding="utf-8")
    os.chmod(CONFIG_PATH, 0o600)
    SLOTS_PATH.write_text(json.dumps(slots, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(SLOTS_PATH, 0o600)

    MANIFEST_PATH.write_text(json.dumps({
        "updated_at_utc": iso_now(),
        "count": len(slots),
        "nodes": [slots[k]["meta"] for k in sorted(slots.keys(), key=lambda x: int(x))],
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(MANIFEST_PATH, 0o600)

    subprocess.run(["docker", "restart", "proxy-hub"], check=True, timeout=30)
    time.sleep(2.5)

    # Ensure only newly populated backup ports exist in BotArk pool and re-test all backup ports
    import_urls = [f"http://proxy-hub:{p}" for p in sorted(set(missing_ports) & set(replaced_ports))]
    if import_urls:
        muse_rpc.import_proxy_pool("\n".join(import_urls), default_mode="http", timeout=20)

    snap2 = botark_snapshot(pol["active_groups"])
    b2 = [it for it in snap2["poolItems"] if bmin <= it["port"] <= bmax]
    t2 = botark_test_pool([it["id"] for it in b2], timeout=90)
    ok2 = sum(1 for it in b2 if (t2.get(it["id"]) or {}).get("ok"))

    # Clear cooldown on freshly replaced ports
    for p in replaced_ports:
        state.get("port_cooldowns", {}).pop(str(p), None)

    state["last_refresh"] = {
        "at": iso_now(), "action": "replaced",
        "replaced_count": len(replaced_ports), "replaced_ports": replaced_ports,
        "post_healthy": ok2, "total": len(b2),
    }
    save_state(state, merge_keys=("last_refresh", "port_cooldowns"))
    log_line(f"REFRESH DONE: replaced {len(replaced_ports)} slot(s) {replaced_ports}; post-refresh healthy={ok2}/{len(b2)}")


def cmd_rotate(args):
    pol = load_policy()
    state = load_state()
    snap = botark_snapshot(pol["active_groups"])
    all_accs = snap["allAccountsById"]
    active_aids = {a["accountId"] for a in snap["activeAccounts"]}

    # Resolve target by accountId, botId, or substring of name
    target = args.target
    aid = None
    if target in all_accs:
        aid = target
    else:
        for a in all_accs.values():
            if a["botId"] == target or target.lower() in a["name"].lower() or target.lower() in a["accountId"].lower():
                aid = a["accountId"]
                break
    if not aid:
        print(json.dumps({"ok": False, "error": f"unknown target: {target}"}))
        sys.exit(1)

    pool_items = snap["poolItems"]
    cur_it = next((it for it in pool_items if it.get("assignedAccountId") == aid), None)
    cur_port = cur_it["port"] if cur_it else None

    if args.port:
        cand_it = next((it for it in pool_items if it["port"] == args.port), None)
        if not cand_it:
            print(json.dumps({"ok": False, "error": f"port {args.port} not in BotArk pool"}))
            sys.exit(2)
        donor = cand_it.get("assignedAccountId")
        if donor in active_aids and donor != aid:
            print(json.dumps({"ok": False, "error": f"port {args.port} is assigned to active account {donor}"}))
            sys.exit(3)
    else:
        pmin, pmax = int(pol["primary_port_min"]), int(pol["primary_port_max"])
        bmin, bmax = int(pol["backup_port_min"]), int(pol["backup_port_max"])
        test_ids = [
            it["id"] for it in pool_items
            if not it.get("assignedAccountId") and (pmin <= it["port"] <= pmax or bmin <= it["port"] <= bmax)
        ]
        test_map = botark_test_pool(test_ids, timeout=120)
        cand_it, donor = pick_best_candidate_port(
            pol, state, pool_items, test_map, all_accs, active_aids,
            exclude_ports={cur_port} if cur_port else set(),
        )
        if not cand_it:
            print(json.dumps({"ok": False, "error": "no_healthy_unassigned_backup_port"}))
            sys.exit(4)

    sw = botark_swap_account_proxy(aid, cand_it["port"], cur_port, donor_aid=donor)
    if sw.get("ok"):
        if cur_port:
            state.setdefault("port_cooldowns", {})[str(cur_port)] = (now_utc() + timedelta(minutes=int(pol["port_cooldown_min"]))).isoformat()
        state.setdefault("account_last_rotation", {})[aid] = iso_now()
        ev = {"at": iso_now(), "accountId": aid, "name": all_accs[aid]["name"], "oldPort": cur_port, "newPort": cand_it["port"], "donor": donor, "reason": "manual_rotate", "wakeStatus": sw.get("wakeStatus")}
        state.setdefault("rotations", []).append(ev)
        save_state(state)
        print(json.dumps({"ok": True, **ev}, ensure_ascii=False, indent=2))
    else:
        print(json.dumps({"ok": False, "error": sw.get("error")}, ensure_ascii=False, indent=2))
        sys.exit(5)


def cmd_check_accounts(args):
    pol = load_policy()
    snap = botark_snapshot(pol["active_groups"])
    active_groups_set = set(pol["active_groups"])
    dead_groups_set = set(pol.get("dead_groups") or ["ClawHunt-Dead"])
    actual_port_by_aid = snap.get("actualPortByAid") or {}
    all_accs = snap["allAccountsById"]

    targets = []
    check_fs_aids = set()
    skipped_dead_group = 0
    for aid, acc in sorted(all_accs.items()):
        g = acc.get("group") or "(ungrouped)"
        is_act = g in active_groups_set
        is_archived_dead = g in dead_groups_set
        if is_archived_dead and not getattr(args, "include_dead", False):
            skipped_dead_group += 1
            continue
        if args.scope == "active" and not is_act:
            continue
        if args.scope == "reserve" and is_act:
            continue
        targets.append({
            "accountId": aid,
            "name": acc.get("name") or "",
            "group": g,
            "proxyPort": actual_port_by_aid.get(aid),
        })
        if is_act and acc.get("status") == "online" and not acc.get("typing"):
            check_fs_aids.add(aid)

    # Sync group/proxyPort metadata for archived dead accounts without pinging Meta
    if skipped_dead_group and not args.dry_run and ACCOUNT_HEALTH_PATH.is_file():
        lock_p = pathlib.Path("/tmp/muse-account-health.lock")
        with open(lock_p, "w") as lf:
            fcntl.flock(lf, fcntl.LOCK_EX)
            try:
                doc = load_account_health()
                accts = doc.get("accounts") or {}
                changed = False
                for aid, acc in all_accs.items():
                    if (acc.get("group") or "") in dead_groups_set and aid in accts:
                        if accts[aid].get("group") != acc["group"] or accts[aid].get("proxyPort") != actual_port_by_aid.get(aid):
                            accts[aid]["group"] = acc["group"]
                            accts[aid]["proxyPort"] = actual_port_by_aid.get(aid)
                            changed = True
                if changed:
                    tmp = ACCOUNT_HEALTH_PATH.with_suffix(".json.tmp")
                    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
                    os.chmod(tmp, 0o600)
                    tmp.replace(ACCOUNT_HEALTH_PATH)
            finally:
                fcntl.flock(lf, fcntl.LOCK_UN)

    probed = botark_probe_accounts(targets, check_fs_aids, concurrency=args.concurrency, timeout=180)
    res = update_account_health_store(
        probed,
        active_groups=active_groups_set,
        scope=args.scope,
        all_current_aids=set(all_accs.keys()),
        dry_run=args.dry_run,
    )
    summary = res["summary"]
    t = summary["totals"]

    if not args.dry_run:
        st = load_state()
        st["account_health"] = {
            "updated_at_utc": summary["updated_at_utc"],
            "last_full_check_utc": res["last_full_check_utc"],
            "last_active_check_utc": res["last_active_check_utc"],
            "totals": t,
            "by_group": summary["by_group"],
            "active_dead": summary["active_dead"],
            "active_quota_warn": summary["active_quota_warn"],
            "alive_reserve_count": summary["alive_reserve_count"],
        }
        save_state(st, merge_keys=("account_health",))

    for ev in summary["newly_dead"]:
        log_line(f"ALERT NEWLY DEAD ACCOUNT {ev['accountId']} ({ev['name']}, {ev['group']}): {ev['from']} -> {ev['to']} ({ev['error']})")
    for ev in summary["newly_recovered"]:
        log_line(f"ACCOUNT RECOVERED {ev['accountId']} ({ev['name']}, {ev['group']}): {ev['from']} -> alive")
    for ad in summary["active_dead"]:
        log_line(f"ALERT ACTIVE MUSE DEAD {ad['accountId']} ({ad['name']}): {ad['verdict']} ({ad['error']})")

    log_line(
        f"ACCOUNT CHECK ({args.scope}, probed={len(probed)}): "
        f"alive={t['alive']}/{t['total']}, dead={t['dead_total']} "
        f"(checkpoint={t['dead_checkpoint']}, expired={t['dead_session_expired']}, "
        f"signed_out={t['dead_signed_out']}, banned={t['dead_banned']}), "
        f"active_dead={len(summary['active_dead'])}, alive_reserve={summary['alive_reserve_count']}, "
        f"newly_dead={len(summary['newly_dead'])}, newly_recovered={len(summary['newly_recovered'])}"
    )

    if args.json:
        print(json.dumps({
            "summary": summary,
            "probed": list(res["probed_by_aid"].values()),
            "state_file": str(ACCOUNT_HEALTH_PATH),
        }, ensure_ascii=False, indent=2))


def cmd_status(_args):
    pol = load_policy()
    state = load_state()
    acct_doc = load_account_health()
    snap = botark_snapshot(pol["active_groups"])
    pool_items = snap["poolItems"]
    active_accs = snap["activeAccounts"]
    pmin, pmax = int(pol["primary_port_min"]), int(pol["primary_port_max"])
    bmin, bmax = int(pol["backup_port_min"]), int(pol["backup_port_max"])

    prim = [it for it in pool_items if pmin <= it["port"] <= pmax]
    back = [it for it in pool_items if bmin <= it["port"] <= bmax]
    ph = state.get("port_health") or {}
    slot_meta = load_slot_meta()
    back_prem = [it for it in back if int((slot_meta.get(str(it["port"])) or {}).get("priority", 2)) == 1]
    back_std = [it for it in back if int((slot_meta.get(str(it["port"])) or {}).get("priority", 2)) != 1]
    acct_sum = acct_doc.get("summary") or {}
    by_port_item = {it["port"]: it for it in pool_items}
    actual_port_by_aid = snap.get("actualPortByAid") or {}
    by_aid_item = {it["assignedAccountId"]: it for it in pool_items if it.get("assignedAccountId")}
    for aid, p in actual_port_by_aid.items():
        if p in by_port_item:
            by_aid_item[aid] = by_port_item[p]
    ip_col = detect_active_ip_collisions(active_accs, by_aid_item)

    out = {
        "ts_utc": iso_now(),
        "feeds_configured": [
            {
                "label": f.get("label"),
                "priority": int(f.get("priority", 2)),
                "enabled": f.get("enabled", True),
            }
            for f in (pol.get("feeds") or [])
        ],
        "pool": {
            "total": len(pool_items),
            "primary_count": len(prim),
            "primary_assigned": sum(1 for it in prim if it.get("assignedAccountId")),
            "primary_unassigned": sum(1 for it in prim if not it.get("assignedAccountId")),
            "primary_unassigned_ok": sum(1 for it in prim if not it.get("assignedAccountId") and (ph.get(str(it["port"])) or {}).get("ok")),
            "backup_count": len(back),
            "backup_premium_count": len(back_prem),
            "backup_premium_unassigned": sum(1 for it in back_prem if not it.get("assignedAccountId")),
            "backup_premium_last_known_ok": sum(1 for it in back_prem if (ph.get(str(it["port"])) or {}).get("ok")),
            "backup_standard_count": len(back_std),
            "backup_assigned": sum(1 for it in back if it.get("assignedAccountId")),
            "backup_unassigned": sum(1 for it in back if not it.get("assignedAccountId")),
            "backup_last_known_ok": sum(1 for it in back if (ph.get(str(it["port"])) or {}).get("ok")),
            "ports_in_cooldown": list((state.get("port_cooldowns") or {}).keys()),
        },
        "active_muses": {
            "total": len(active_accs),
            "online": sum(1 for a in active_accs if a["status"] == "online"),
            "busy": sum(1 for a in active_accs if a["status"] == "busy"),
            "offline": sum(1 for a in active_accs if a["status"] == "offline"),
            "unique_exit_endpoints": ip_col["unique_endpoints"],
            "ip_collisions": ip_col["collision_count"],
            "lease_cooldown": [a["accountId"] for a in active_accs if is_cooldown_detail(a.get("detail", ""))],
            "logged_out": [a["accountId"] for a in active_accs if is_logged_out_detail(a.get("detail", ""))],
        },
        "account_health": {
            "state_file": str(ACCOUNT_HEALTH_PATH),
            "last_full_check_utc": acct_doc.get("last_full_check_utc"),
            "last_active_check_utc": acct_doc.get("last_active_check_utc"),
            "totals": acct_sum.get("totals"),
            "by_group": acct_sum.get("by_group"),
            "active_dead": acct_sum.get("active_dead") or [],
            "active_quota_warn": acct_sum.get("active_quota_warn") or [],
            "alive_reserve_count": acct_sum.get("alive_reserve_count", 0),
            "alive_reserve_ids": [r["accountId"] for r in (acct_sum.get("alive_reserve") or [])],
            "recent_alerts": (acct_doc.get("alerts") or [])[-10:],
        },
        "last_patrol": state.get("last_patrol"),
        "last_refresh": state.get("last_refresh"),
        "recent_rotations": (state.get("rotations") or [])[-10:],
    }
    print(json.dumps(out, ensure_ascii=False, indent=2))


def cmd_add_feed(args):
    pol = load_policy()
    feeds = pol.setdefault("feeds", [])
    if any(f.get("url") == args.url for f in feeds):
        print(json.dumps({"ok": True, "added": False, "note": "feed already registered", "total_feeds": len(feeds)}))
        return
    entry = {
        "label": args.label,
        "url": args.url,
        "priority": int(args.priority),
        "enabled": True,
        "added_at": iso_now(),
    }
    if args.exclude_regex:
        entry["exclude_name_regex"] = args.exclude_regex
    feeds.append(entry)
    FEEDS_PATH.write_text(json.dumps(pol, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.chmod(FEEDS_PATH, 0o600)
    print(json.dumps({"ok": True, "added": True, "label": args.label, "priority": int(args.priority), "total_feeds": len(feeds)}))


def main():
    ap = argparse.ArgumentParser(description="BotArk Meta-Muse Proxy Pool Guardian")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_pat = sub.add_parser("patrol", help="Check active Muse & backup proxy health and auto-rotate unhealthy/cooldown ports")
    p_pat.add_argument("--dry-run", action="store_true")

    p_ref = sub.add_parser("refresh-backup", help="Test backup ports and replace ONLY dead/missing unassigned slots from Clash feeds")
    p_ref.add_argument("--force", action="store_true", help="Force refresh all unassigned backup slots even if >= threshold healthy")
    p_ref.add_argument("--dry-run", action="store_true")

    p_rot = sub.add_parser("rotate", help="Manually rotate one Muse account to a healthy unassigned backup port")
    p_rot.add_argument("target", help="accountId, botId, or name substring")
    p_rot.add_argument("--port", type=int, help="Optional explicit backup port to assign")

    p_chk = sub.add_parser("check-accounts", help="Live-check Muse account liveness (checkpoint/expired/signed-out/quota) without waking dormant accounts")
    p_chk.add_argument("--scope", choices=["all", "active", "reserve"], default="all")
    p_chk.add_argument("--include-dead", action="store_true", help="Also re-probe accounts archived in ClawHunt-Dead")
    p_chk.add_argument("--concurrency", type=int, default=5)
    p_chk.add_argument("--dry-run", action="store_true")
    p_chk.add_argument("--json", action="store_true")

    sub.add_parser("status", help="Show live proxy pool and active Muse health summary")

    p_add = sub.add_parser("add-feed", help="Register a Clash backup subscription URL in feeds.json (0600)")
    p_add.add_argument("url")
    p_add.add_argument("--label", default="backup-feed")
    p_add.add_argument("--priority", type=int, default=2, help="1=premium priority tier, 2=standard public pool")
    p_add.add_argument("--exclude-regex", default="", help="Optional regex to exclude node names before probing")

    args = ap.parse_args()
    if args.cmd == "patrol":
        cmd_patrol(args)
    elif args.cmd == "refresh-backup":
        cmd_refresh_backup(args)
    elif args.cmd == "rotate":
        cmd_rotate(args)
    elif args.cmd == "check-accounts":
        cmd_check_accounts(args)
    elif args.cmd == "status":
        cmd_status(args)
    elif args.cmd == "add-feed":
        cmd_add_feed(args)


if __name__ == "__main__":
    main()
