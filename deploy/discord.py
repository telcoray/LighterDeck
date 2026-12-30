#!/usr/bin/env python3
"""Tells LighterDeck's Discord channel what a deploy brought. deploy/update.sh runs it after the sites are up again.

- A deploy: only the changes worth telling. A commit is announced when its message has a line "Discord: <text>";
  the post holds those texts and nothing else (a list when there are several). A deploy without one posts nothing.
- A deploy that brings a new release (frontend/changelog.json): the release notes instead, laid out by section.

The channel's webhook URL is read from /etc/lighterdeck/discord-webhook (DISCORD_HOOK_FILE chooses another file);
without it nothing is posted. The first run only records where the site is, so the history isn't posted.
--announce-release posts the latest release's notes now; --dry-run prints what would be posted.
"""
import argparse
import json
import os
import sys
import time
import urllib.request

UA = "LighterDeck-deploy (https://github.com/telcoray/LighterDeck)"
GREEN = 0x2BD9A4
MAX_TEXT = 1900  # a message holds 2000 characters
MAX_FIELD = 1024  # an embed field
MAX_EMBED = 5500  # an embed, all its text (6000 at most)
ANNOUNCE = "Discord:"  # the line of a commit message that announces it: "Discord: A Funding pane on the charts"


def get_json(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept": "application/vnd.github+json"})
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.load(r)


def post(hook, payload, dry):
    if dry:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return
    body = json.dumps(payload).encode()
    for _ in range(3):
        req = urllib.request.Request(hook, data=body, method="POST", headers={"User-Agent": UA, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=20):
                return
        except urllib.error.HTTPError as e:
            if e.code != 429:
                raise
            time.sleep(float(json.load(e).get("retry_after", 2)) + 0.5)  # too fast: Discord says how long to wait
    raise RuntimeError("Discord kept asking to slow down")


def pack(lines, limit, sep="\n"):
    """the lines in pieces that fit the limit, none cut in the middle (a line too long alone is shortened)"""
    out, cur = [], ""
    for line in lines:
        line = line if len(line) <= limit else line[: limit - 1] + "…"
        if cur and len(cur) + len(sep) + len(line) > limit:
            out.append(cur)
            cur = ""
        cur = cur + sep + line if cur else line
    if cur:
        out.append(cur)
    return out


def changes_messages(repo, old, new):
    data = get_json(f"https://api.github.com/repos/{repo}/compare/{old}...{new}")
    subjects = [line.strip()[len(ANNOUNCE):].strip() for c in data.get("commits", [])
                for line in c["commit"]["message"].splitlines()[1:] if line.strip().startswith(ANNOUNCE)]  # in the body, not the subject
    subjects = [s for s in subjects if s]
    if not subjects:
        return []  # nothing worth telling in this deploy
    # only the changes themselves: one as plain text, several as a list
    lines = subjects if len(subjects) == 1 else [f"• {s}" for s in subjects]
    return [{"content": p, "flags": 4} for p in pack(lines, MAX_TEXT)]  # 4: no link previews


def release_messages(repo, r):
    url = f"https://github.com/{repo}/releases/tag/v{r['v']}"
    fields = []
    for g in r.get("groups", []):
        for i, value in enumerate(pack([f"• {x}" for x in g["items"]], MAX_FIELD)):
            fields.append({"name": g["h"] if i == 0 else "​", "value": value})
    first = {"title": f"LighterDeck {r['v']}", "url": url, "color": GREEN, "description": r.get("intro", "")[:4000]}
    if r.get("tags"):
        first["description"] += "\n\n" + " · ".join(f"`{t}`" for t in r["tags"])
    embeds, cur = [], first
    size = lambda e: sum(len(e.get(k, "")) for k in ("title", "description")) + sum(len(f["name"]) + len(f["value"]) for f in e.get("fields", []))
    for f in fields:
        if len(cur.get("fields", [])) == 25 or size(cur) + len(f["name"]) + len(f["value"]) > MAX_EMBED:
            embeds.append(cur)
            cur = {"color": GREEN}
        cur.setdefault("fields", []).append(f)
    embeds.append(cur)
    embeds[-1]["footer"] = {"text": f"Released {r.get('date', '')} · lighterdeck.xyz"}
    return [{"content": "**A new LighterDeck release** 🎉", "embeds": [embeds[0]]}] + [{"embeds": [e]} for e in embeds[1:]]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default="telcoray/LighterDeck")
    ap.add_argument("--app", required=True, help="the deployed folder")
    ap.add_argument("--sha", help="the commit just deployed")
    ap.add_argument("--announce-release", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    hook_file = os.environ.get("DISCORD_HOOK_FILE", "/etc/lighterdeck/discord-webhook")
    hook = open(hook_file).read().strip() if os.path.exists(hook_file) else ""
    if not hook and not a.dry_run:
        print("Discord: no webhook, nothing posted.")
        return 0
    state_file = os.path.join(a.app, ".deploy-state.json")
    state = json.load(open(state_file)) if os.path.exists(state_file) else {}
    release = json.load(open(os.path.join(a.app, "frontend", "changelog.json"), encoding="utf-8"))["releases"]
    release = next(r for r in release if r.get("v"))  # the entry on top without a version is what came after it

    if a.announce_release:
        msgs = release_messages(a.repo, release)
    elif not a.sha:
        ap.error("--sha is needed")
    elif not state.get("sha"):
        msgs = []
        print("Discord: first deploy recorded; from the next one on, each deploy is posted.")
    elif state["sha"] == a.sha:
        msgs = []
        print("Discord: nothing new since the last deploy.")
    elif release["v"] != state.get("release"):
        msgs = release_messages(a.repo, release)
    else:
        msgs = changes_messages(a.repo, state["sha"], a.sha)

    for m in msgs:
        post(hook, m, a.dry_run)
    if msgs and not a.dry_run:
        print(f"Discord: posted ({len(msgs)} message{'s' if len(msgs) > 1 else ''}).")
    if not a.dry_run:
        if a.sha:
            state["sha"] = a.sha
        state["release"] = release["v"]
        json.dump(state, open(state_file, "w"))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # the deploy went fine: a message that didn't go out doesn't change that
        print(f"Discord: not posted ({e}).", file=sys.stderr)
        sys.exit(0)
