"""frontend/changelog.json: the entry of what came after the latest release, then the releases, in the shape the page and
deploy/discord.py read."""
import json
import re
from pathlib import Path

root = Path(__file__).resolve().parents[2]
rels = json.loads((root / "frontend" / "changelog.json").read_text(encoding="utf-8"))["releases"]


def check(name, ok, got=""):
    print(("PASS " if ok else "FAIL ") + name, "" if ok else got)


out = [r for r in rels if r.get("v")]
check("at most one entry without a version, on top", all(r.get("v") for r in rels[1:]))
num = [tuple(map(int, r["v"].split("."))) for r in out]
check("releases newest first", num == sorted(set(num), reverse=True), num)
bad = [r["v"] for r in out if not (re.fullmatch(r"\d{4}-\d\d-\d\d", r.get("date", "")) and r.get("intro") and r.get("tags"))]
check("every release has date, intro and tags", not bad, bad)
bad = [r.get("v") for r in rels if not r["groups"] or not all(g["h"] and g["items"] for g in r["groups"])]
check("every entry has its groups, none empty", not bad, bad)
