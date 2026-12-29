#!/usr/bin/env python3
"""Operator-assisted single-account GitHub CLI Device OAuth coordinator.

Isolation & anti-ban guarantees:
- ZERO passwords or TOTP secrets are sent to Muse sandboxes or read by this script.
- ZERO automated host-IP logins to github.com (eliminates same-IP batch GitHub login risk).
- Operates strictly on ONE Muse account at a time (`--slug <single_slug>`).

Workflow:
  1. `--mode start --slug <slug>`: cleans any legacy `gh_device_reauth.py`/`github_cred.json` in the
     sandbox, starts official `gh auth login --web` inside that Muse's own sandbox, and prints the
     one-time 8-char device code (`XXXX-YYYY`) for the operator to approve in an isolated browser
     profile at https://github.com/login/device.
  2. `--mode verify --slug <slug>`: confirms `gh auth setup-git` and `gh api user --jq .login`
     inside that Muse's sandbox match the expected GitHub account (never prints tokens).
  3. `--mode cleanup --slug <slug>`: removes any legacy credential/reauth files inside the sandbox.
"""
import argparse
import json
import pathlib
import re
import subprocess
import sys

SCRIPT_DIR = pathlib.Path(__file__).resolve().parent
DEFAULT_ROSTER = SCRIPT_DIR.parent / "data" / "wave2" / "roster_19.json"


def send_and_read(target: str, text: str, new_session: bool = False, timeout_ms: int = 75000) -> str:
    cmd = ["muse-ctl", "send", target, text, "--wait", "--timeout-ms", str(timeout_ms)]
    if new_session:
        cmd.append("--new-session")
    subprocess.run(cmd, text=True, capture_output=True, timeout=(timeout_ms // 1000) + 25)
    mp = subprocess.run(["muse-ctl", "messages", target, "--limit", "4"], text=True, capture_output=True, timeout=20)
    try:
        md = json.loads(mp.stdout)
        bot_msgs = [m.get("text") or "" for m in md.get("messages", []) if m.get("role") == "bot"]
        return "\n".join(bot_msgs[-2:])
    except Exception:
        return ""


def start_device_flow(slug: str, bot_id: str, gh_user: str) -> dict:
    start_msg = "\n".join([
        f"安全合规提醒（{slug}）：绝不传递任何密码或 2FA 密钥。请清理旧脚本并在你的沙盒内运行 GitHub 官方 CLI `gh auth login --web`，只回复一次性 8 位设备码（`XXXX-YYYY`），同时保持 `gh` 在后台等待人工在独立隔离浏览器完成批准：",
        "```bash",
        "rm -f /tmp/gh_dev.log ~/scripts/gh_device_reauth.py ~/.secrets/github_cred.json",
        "nohup bash -c '(sleep 2; printf \"\\n\"; sleep 240) | BROWSER=true GH_PROMPT_DISABLED=0 script -q -c \"gh auth login --hostname github.com --git-protocol https --scopes repo --web\" /tmp/gh_dev.log' >/dev/null 2>&1 &",
        "sleep 6 && cat /tmp/gh_dev.log",
        "```",
        "请只回复打印出来的 8 位一次性设备码（例如 `ABCD-1234`），末行附 [STATUS:IDLE]。",
    ])
    reply = send_and_read(bot_id, start_msg, new_session=True, timeout_ms=80000)
    codes = re.findall(r"\b[A-F0-9]{4}-[A-F0-9]{4}\b", reply)
    if not codes:
        return {"ok": False, "slug": slug, "github_user": gh_user, "stage": "get_code", "reply": reply[:260]}
    code = codes[-1]
    return {
        "ok": True,
        "slug": slug,
        "github_user": gh_user,
        "stage": "awaiting_operator_approval",
        "verification_uri": "https://github.com/login/device",
        "user_code": code,
        "next_step": (
            f"Open https://github.com/login/device in an isolated browser profile signed into '{gh_user}', "
            f"enter code {code}, then run: python3 scripts/gh_device_bridge.py --slug {slug} --mode verify"
        ),
    }


def verify_device_login(slug: str, bot_id: str, gh_user: str) -> dict:
    verify_msg = (
        f"请验证 `{gh_user}` 的 `gh` 登录状态：运行 `gh auth setup-git && gh api user --jq .login`（严禁打印 token），"
        '仅回复一行 JSON：{"gh_logged_in":true/false,"gh_user":"<login>"}，末行 [STATUS:IDLE]。'
    )
    vreply = send_and_read(bot_id, verify_msg, new_session=False, timeout_ms=60000)
    ok = gh_user.lower() in vreply.lower() and "true" in vreply.lower()
    return {
        "ok": ok,
        "slug": slug,
        "github_user": gh_user,
        "stage": "verified" if ok else "verify_failed",
        "verifyReply": vreply[:240],
    }


def cleanup_legacy_reauth(slug: str, bot_id: str, gh_user: str) -> dict:
    msg = (
        "请立即清理旧版遗留文件（如存在）：`rm -f /tmp/gh_dev.log ~/scripts/gh_device_reauth.py ~/.secrets/github_cred.json && echo CLEANED`，"
        "回复 CLEANED，末行 [STATUS:IDLE]。"
    )
    reply = send_and_read(bot_id, msg, new_session=False, timeout_ms=45000)
    return {
        "ok": "cleaned" in reply.lower(),
        "slug": slug,
        "github_user": gh_user,
        "stage": "cleanup",
        "reply": reply[:200],
    }


def main():
    ap = argparse.ArgumentParser(
        description="Operator-assisted single-account GitHub CLI Device OAuth coordinator (no host-IP batch login)"
    )
    ap.add_argument("--slug", required=True, help="Single Muse slug (batch multi-account host login is intentionally disabled)")
    ap.add_argument("--mode", choices=["start", "verify", "cleanup"], default="start")
    ap.add_argument("--roster", default=str(DEFAULT_ROSTER))
    args = ap.parse_args()

    if "," in args.slug:
        print(json.dumps({
            "ok": False,
            "error": "batch_login_disabled",
            "detail": "Same-IP batch GitHub login is prohibited; invoke with a single --slug and approve in an isolated browser profile.",
        }, ensure_ascii=False, indent=2))
        sys.exit(2)

    roster = json.loads(pathlib.Path(args.roster).read_text(encoding="utf-8")).get("assignments", {})
    info = roster.get(args.slug)
    if not info:
        print(json.dumps({"ok": False, "slug": args.slug, "error": "not_in_roster"}, ensure_ascii=False, indent=2))
        sys.exit(1)

    gh_user = info.get("github_user") or ""
    bot_id = info.get("bot_id") or info.get("accountId") or ""
    if not bot_id:
        print(json.dumps({"ok": False, "slug": args.slug, "error": "missing_bot_id"}, ensure_ascii=False, indent=2))
        sys.exit(1)

    if args.mode == "start":
        res = start_device_flow(args.slug, bot_id, gh_user)
    elif args.mode == "verify":
        res = verify_device_login(args.slug, bot_id, gh_user)
    else:
        res = cleanup_legacy_reauth(args.slug, bot_id, gh_user)

    print(json.dumps(res, ensure_ascii=False, indent=2))
    sys.exit(0 if res.get("ok") else 1)


if __name__ == "__main__":
    main()
