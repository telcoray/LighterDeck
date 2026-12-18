#!/usr/bin/env bash
# Updates LighterDeck on its server to what is on GitHub's main branch: the code and, when it changed, the Go order
# engine GitHub built for it (.github/workflows/engine.yml). Run it as root, on the server:
#
#   sudo bash /opt/lighterdeck-public/deploy/update.sh
#
# Nothing on the server is touched until everything is downloaded and the new engine has started once, without keys.
# Then deploy/discord.py posts what changed to Discord, if /etc/lighterdeck/discord-webhook holds a webhook URL.
# APP and SERVICES choose another folder or other services.
set -euo pipefail

REPO="${REPO:-telcoray/LighterDeck}"
APP="${APP:-/opt/lighterdeck-public}"
SERVICES="${SERVICES:-lighterdeck-public lighterdeck-robinhood}"
RUN_AS="${RUN_AS:-lighterdeck}"
WAIT="${WAIT:-15}" # seconds between two looks for the engine

# one fingerprint for the engine's source, the same here and where GitHub builds it
engine_hash() {
  (cd "$1" && find . -path ./bin -prune -o -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1)
}

fetch() { # branch or commit, folder
  mkdir -p "$2"
  curl -fsSL "https://codeload.github.com/$REPO/tar.gz/$1" | tar -xzm --strip-components=1 --no-same-owner -C "$2" # -m: files dated now, not at the commit
}

new_engine() { # the fingerprint wanted: downloads that build, tries it, puts it in place
  local want="$1" i out data
  for i in $(seq 1 40); do # GitHub takes a couple of minutes to build it after a push
    rm -rf "$TMP/engine"
    if fetch refs/heads/engine-bin "$TMP/engine" 2>/dev/null && [ "$(cat "$TMP/engine/engine.sha")" = "$want" ]; then break; fi
    if [ "$i" = 40 ]; then
      echo "GitHub hasn't built the engine for this version: see https://github.com/$REPO/actions. Nothing was changed." >&2
      exit 1
    fi
    [ "$i" = 1 ] && echo "Waiting for GitHub to build the new engine..."
    sleep "$WAIT"
  done
  mkdir -p "$APP/engine/bin"
  install -m 755 "$TMP/engine/ldengine" "$APP/engine/bin/ldengine.new"
  data=$(runuser -u "$RUN_AS" -- mktemp -d)
  out=$(runuser -u "$RUN_AS" -- env ENGINE_TOKEN="try-$RANDOM-$RANDOM-$RANDOM-try" DATA_DIR="$data" \
    timeout 12 "$APP/engine/bin/ldengine.new" 2>&1 || true)
  rm -rf "$data"
  if ! grep -q '^LISTEN ' <<<"$out"; then
    rm -f "$APP/engine/bin/ldengine.new"
    printf 'The new engine does not start. Nothing was changed.\n%s\n' "$out" >&2
    exit 1
  fi
}

main() {
  if [ "${1:-}" = --engine-hash ]; then engine_hash "$2"; return; fi
  TMP=$(mktemp -d)
  trap 'rm -rf "$TMP"' EXIT
  local want have=none s port up failed=0 sha

  echo "Downloading LighterDeck..."
  # main's latest commit, by its id: what is installed and what Discord is told are the same
  # GitHub keeps this answer up to a minute: a deploy right after a push installed the commit before it. A query
  # it ignores gets a fresh answer; the id goes on screen, to compare with the push.
  sha=$(curl -fsSL -H "Accept: application/vnd.github.sha" -H "Cache-Control: no-cache" "https://api.github.com/repos/$REPO/commits/main?t=$(date +%s)")
  echo "Commit ${sha:0:7}"
  fetch "$sha" "$TMP/src"
  want=$(bash "$TMP/src/deploy/update.sh" --engine-hash "$TMP/src/engine")
  if [ -f "$APP/engine/bin/ldengine" ] && [ -f "$APP/engine/bin/engine.sha" ]; then have=$(cat "$APP/engine/bin/engine.sha"); fi
  if [ "$want" != "$have" ]; then new_engine "$want"; else echo "The engine hasn't changed."; fi

  "$APP/.venv/bin/pip" install -q -r "$TMP/src/backend/requirements.txt"
  tar -C "$TMP/src" -cf - . | tar -C "$APP" --no-same-owner -xmf -
  if [ "$want" != "$have" ]; then
    mv -f "$APP/engine/bin/ldengine.new" "$APP/engine/bin/ldengine"
    echo "$want" > "$APP/engine/bin/engine.sha"
    echo "New engine in place."
  fi

  # a unit file or drop-in changed on disk (by hand, or a link into this folder) is read again, without systemd's warning
  systemctl daemon-reload
  # shellcheck disable=SC2086
  systemctl restart $SERVICES
  for s in $SERVICES; do
    port=$(sed -n 's/^PORT=//p' "/etc/$s/lighterdeck.env" 2>/dev/null | tail -1 || true)
    up=
    for _ in $(seq 1 45); do
      if up=$(curl -fsS -m 3 "http://127.0.0.1:${port:-8200}/api/latency" 2>/dev/null); then break; fi
      up=
      sleep 1
    done
    if [ -n "$up" ]; then
      echo "$s: up, $(grep -o '"engine":"[a-z]*"' <<<"$up" | cut -d'"' -f4) engine"
    else
      echo "$s: NOT answering. Its log: journalctl -u $s -n 40" >&2
      failed=1
    fi
  done
  if [ "$failed" = 0 ]; then python3 "$APP/deploy/discord.py" --repo "$REPO" --app "$APP" --sha "$sha" || true; fi
  return $failed
}

main "$@"
exit
