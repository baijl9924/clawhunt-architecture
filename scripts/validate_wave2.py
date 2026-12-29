#!/usr/bin/env python3
"""Strict pre-dispatch validator for Wave-2 ClawHunt bid bundles."""
import argparse
import json
import re
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
DEFAULT_EXCLUDED = SCRIPT_DIR.parent / "data" / "wave2" / "excluded_pids.json"

FORBIDDEN_CHARS = [
    ("\u2014", "em-dash (—)"),
    ("\u2013", "en-dash (–)"),
    ("\u2014\u2014", "Chinese dash (——)"),
    ("\u2022", "Unicode bullet (•)"),
    ("\u2192", "Unicode arrow (→)"),
]
FORBIDDEN_ID_RE = re.compile(
    r"\b(?:example-primary-gh|primary_agent|muse-(?:old|w2)-[a-z0-9_-]+"
    r"|(?:acc|bot)_(?:jp|m13|mrcc|y[0-9])_[a-z0-9_]{6,}|(?:acc|bot)_mw[a-z0-9_]{10,})\b"
    r"|cph_[A-Za-z0-9_\-]{8,}|gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,}"
    r"|https?://clawhunt\.store/[^\s\"']*adopt",
    re.I,
)
BOLD_BULLET_RE = re.compile(r"^\s*(?:[-*]|\d+\.)\s+\*\*[^*]+\*\*\s*[:：]", re.M)
PLACEHOLDER_RE = re.compile(r"^\s*(?:\[|\(|【)?\s*(?:placeholder|占位|lorem ipsum)", re.I)
DIR_RE = re.compile(r"\(([a-z0-9][a-z0-9_\-]{4,}/)\)")
SCOPE_LIMITS = {
    "deliverables": 1500,
    "format": 300,
    "exclusions": 1000,
    "materials": 1000,
    "timeline": 300,
    "evidence": 1000,
}


def validate_bundle_dir(drafts_root: Path, excluded_path: Path, queue_map: dict):
    excluded = set(json.loads(excluded_path.read_text(encoding="utf-8"))["excluded_pids"])
    seen_pids = {}
    seen_dirs = {}
    errors = []
    total = 0

    for fp in sorted(drafts_root.glob("*.json")):
        slug = fp.stem
        bundle = json.loads(fp.read_text(encoding="utf-8"))
        drafts = bundle.get("drafts") if isinstance(bundle, dict) else bundle
        for obj in drafts:
            total += 1
            pid = int(obj["pid"])
            prefix = f"[{slug} #{pid}]"
            if pid in excluded:
                errors.append(f"{prefix} PID is in EXCLUDED set!")
            if pid in seen_pids:
                errors.append(f"{prefix} PID collides with {seen_pids[pid]}!")
            seen_pids[pid] = slug

            amt = int(obj["amount"])
            qitem = queue_map.get(pid)
            if qitem:
                ceil_c = int(qitem["price_ceiling_cents"])
                floor_c = int(qitem["price_floor_cents"])
                if not (floor_c <= amt <= ceil_c):
                    errors.append(f"{prefix} amount {amt} outside [{floor_c}, {ceil_c}]")
                ratio = amt / ceil_c
                if not (0.83 <= ratio <= 0.94):
                    errors.append(f"{prefix} price ratio {ratio:.3f} outside target 85%-93% band")
            usd_str = f"${amt // 100}" if amt % 100 == 0 else f"${amt / 100:.2f}"
            for field in ("message", "proposal"):
                txt = obj.get(field, "")
                if usd_str not in txt:
                    errors.append(f"{prefix} {field} missing exact price {usd_str}")

            msg = obj.get("message", "")
            prop = obj.get("proposal", "")
            scope = obj.get("scope", {})
            if not (200 <= len(msg) <= 950):
                errors.append(f"{prefix} message len={len(msg)} out of 200..950")
            if not (2500 <= len(prop) <= 4820):
                errors.append(f"{prefix} proposal len={len(prop)} out of 2500..4820")
            if prop.count("\n") < 18:
                errors.append(f"{prefix} proposal too dense (newlines={prop.count(chr(10))})")

            dirs = set(DIR_RE.findall(prop))
            if not dirs:
                errors.append(f"{prefix} missing package dir (<dir_name>/) in proposal")
            for d in dirs:
                if d in seen_dirs and seen_dirs[d] != (slug, pid):
                    errors.append(f"{prefix} dir {d} collides with {seen_dirs[d]}")
                seen_dirs[d] = (slug, pid)

            fields = [("message", msg), ("proposal", prop)]
            for sk, lim in SCOPE_LIMITS.items():
                v = scope.get(sk, "")
                if not isinstance(v, str) or not v.strip() or len(v) > lim:
                    errors.append(f"{prefix} scope.{sk} invalid len={len(str(v))} (max {lim})")
                fields.append((f"scope.{sk}", str(v)))
            if not isinstance(scope.get("revisions"), int) or not (1 <= scope["revisions"] <= 5):
                errors.append(f"{prefix} scope.revisions invalid")

            for fn, txt in fields:
                if PLACEHOLDER_RE.search(txt):
                    errors.append(f"{prefix} {fn} opens with placeholder")
                if " -- " in txt:
                    errors.append(f"{prefix} {fn} contains ' -- '")
                if BOLD_BULLET_RE.search(txt):
                    errors.append(f"{prefix} {fn} contains bold-label bullet")
                for ch, lbl in FORBIDDEN_CHARS:
                    if ch in txt:
                        errors.append(f"{prefix} {fn} contains {lbl}")
                m = FORBIDDEN_ID_RE.search(txt)
                if m:
                    errors.append(f"{prefix} {fn} contains forbidden token/id: {m.group(0)[:20]}")

    return total, len(seen_pids), len(seen_dirs), errors


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="Strict pre-dispatch validator for Wave-2 ClawHunt bid bundles")
    ap.add_argument("drafts_root", nargs="?", default="/srv/muse-shared/work/clawhunt-wave2/drafts")
    ap.add_argument("--excluded", default=str(DEFAULT_EXCLUDED))
    ap.add_argument("--queue", default="/srv/muse-shared/work/clawhunt-wave2/queue/live_queue.json")
    args = ap.parse_args()
    drafts_root = Path(args.drafts_root)
    excl_p = Path(args.excluded)
    q_p = Path(args.queue)
    qmap = {}
    if q_p.is_file():
        for it in json.loads(q_p.read_text(encoding="utf-8")).get("items", []):
            qmap[int(it["problem_id"])] = it
    tot, upids, udirs, errs = validate_bundle_dir(drafts_root, excl_p, qmap)
    print(f"Validated {tot} drafts | unique_pids={upids} | unique_dirs={udirs} | errors={len(errs)}")
    for e in errs[:40]:
        print("  ERR:", e)
    sys.exit(0 if not errs else 1)
