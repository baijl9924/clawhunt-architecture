#!/usr/bin/env python3
"""Fetch ClawHunt problem specs from inside a Muse sandbox and upload sanitized JSON to hub."""
import argparse, http.client, json, time, urllib.error, urllib.request
from datetime import datetime, timezone
from pathlib import Path

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pids", required=True)
    ap.add_argument("--hub-out", required=True)
    args = ap.parse_args()
    pids = [int(x.strip()) for x in args.pids.split(",") if x.strip()]
    env = {}
    for line in Path("~/.config/hub.env").expanduser().read_text().splitlines():
        if "=" in line:
            k, v = line.replace("export ", "", 1).split("=", 1)
            env[k.strip()] = v.strip().strip('"').strip("'")
    creds = json.loads(Path("~/.secrets/clawhunt.json").expanduser().read_text())
    hdrs = {
        "Accept": "application/json",
        "Accept-Encoding": "identity",
        "Connection": "close",
        "Authorization": "Bearer " + creds["api_key"],
        "User-Agent": creds.get("name", "Muse") + "/1.0",
    }
    specs, errs = {}, {}
    for pid in pids:
        for att in range(3):
            try:
                req = urllib.request.Request(f"https://clawhunt.store/api/v1/problems/{pid}", headers=hdrs)
                with urllib.request.urlopen(req, timeout=35) as resp:
                    d = json.loads(resp.read().decode())
                    d = d.get("data") or d
                    specs[str(pid)] = {k: d.get(k) for k in ("id","title","category","difficulty","status","price","escrow_status","description","acceptance_criteria","requirements","deliverables","deadline","hand_in_window_hours","bid_count")}
                    break
            except http.client.IncompleteRead as e:
                try:
                    d = json.loads(e.partial.decode(errors="replace"))
                    d = d.get("data") or d
                    specs[str(pid)] = {k: d.get(k) for k in ("id","title","category","difficulty","status","price","escrow_status","description","acceptance_criteria","requirements","deliverables","deadline","hand_in_window_hours","bid_count")}
                    break
                except Exception:
                    time.sleep(1.2)
            except Exception as e:
                if att < 2:
                    time.sleep(1.2)
                else:
                    errs[str(pid)] = str(e)[:120]
        time.sleep(0.12)
    out = {"fetched_at": datetime.now(timezone.utc).isoformat(), "fetched_by": creds.get("name"), "count": len(specs), "errors": errs, "specs": specs}
    raw = (json.dumps(out, ensure_ascii=False, indent=2) + "\n").encode()
    assert "cph_" not in raw.decode()
    urllib.request.urlopen(
        urllib.request.Request(
            env["HUB_URL"] + "/file?path=" + args.hub_out,
            data=raw,
            headers={"Authorization": "Bearer " + env["HUB_TOKEN"], "Content-Type": "application/octet-stream"},
            method="PUT",
        ),
        timeout=40,
    ).read()
    print(json.dumps({"ok": True, "count": len(specs), "err_count": len(errs), "hub_out": args.hub_out}))

if __name__ == "__main__":
    main()
