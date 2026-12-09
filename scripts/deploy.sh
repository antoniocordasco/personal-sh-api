#!/usr/bin/env bash
# Deploys the last commit to the home server and (re)starts it with Docker Compose.
# Usage: ./scripts/deploy.sh antonio@192.168.1.x
# Only committed code is sent — uncommitted changes are NOT deployed.
set -euo pipefail

SERVER="${1:-${SERVER:-}}"
if [[ -z "$SERVER" ]]; then
  echo "Usage: $0 user@server-ip   (or set SERVER=...)" >&2
  exit 1
fi
DIR="personal-sh-api"

cd "$(git rev-parse --show-toplevel)"
if [[ -n "$(git status --porcelain)" ]]; then
  echo "⚠️  You have uncommitted changes — they will NOT be deployed."
fi

echo "→ Sending $(git rev-parse --short HEAD) to $SERVER:~/$DIR"
# replace everything except the server's .env, so deleted files don't linger
ssh "$SERVER" "mkdir -p ~/$DIR && find ~/$DIR -mindepth 1 -maxdepth 1 ! -name .env -exec rm -rf {} +"
git archive --format=tar HEAD | ssh "$SERVER" "tar -x -C ~/$DIR"

echo "→ Building and starting containers"
ssh "$SERVER" "cd ~/$DIR && docker compose up -d --build && docker compose ps"

echo "→ Installing the daily suggestions cron job"
# Runs the suggestions job at 00:01 UK time. The server's clock is UTC, so cron fires at 23:01 and
# 00:01 UTC and the check lets through only the one that is 00:xx in the UK (00:01 UTC in winter,
# 23:01 UTC in summer). Replaces any older version of the line, so deploying again doesn't add more.
ssh "$SERVER" 'bash -s' <<'REMOTE'
set -euo pipefail
MARKER="# personal-sh-api daily suggestions"
LINE='1 0,23 * * * [ "$(TZ=Europe/London date +\%H)" = 00 ] && cd ~/personal-sh-api && docker compose exec -T api npm run --silent suggestions:now >> ~/personal-sh-api-suggestions.log 2>&1'
{ crontab -l 2>/dev/null | grep -vF "$MARKER" || true; echo "$LINE $MARKER"; } | crontab -
crontab -l | grep -F "$MARKER"
REMOTE
