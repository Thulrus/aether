#!/usr/bin/env bash
# Ship the code to the app host and (re)start AETHER there in Docker. Run on the dev host.
# Reads deploy/site.env. On the app host: APP_DIR/{compose.yaml,.env,src/,data/,captures/,secrets/}.
#
#   deploy/deploy-app.sh            # build and start (refused while the dev host's AETHER is running)
#   deploy/deploy-app.sh --trial    # same image on APP_DIR/trial-data (a scratch DB): test without recording
#   deploy/deploy-app.sh --build    # build only; don't start or restart anything
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck disable=SC1091
. deploy/site.env
mode=live
case "${1:-}" in
  --trial) mode=trial ;;
  --build) mode=build ;;
  "") ;;
  *) echo "usage: $0 [--trial|--build]" >&2; exit 2 ;;
esac
A="$APP_SSH"; D="${APP_DIR:-~/aether}"; PORT="${AETHER_PORT:-8433}"

if [ "$mode" = live ] && pgrep -f "^.venv/bin/python -m aether --host 0.0.0.0$" >/dev/null; then
  echo "The dev host's AETHER is still running. Two servers must never record into diverging databases:"
  echo "stop it first (see docs/REMOTE-RADIO.md, Phase B), or use --trial." >&2
  exit 1
fi
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "warning: the working tree has uncommitted changes; they are deployed too (marked -dirty)"
  dirty=-dirty
fi
commit="$(git rev-parse --short HEAD)${dirty:-} $(git log -1 --format=%cI)"
echo "$commit" > DEPLOYED

echo "== copying code to $A:$D/src"
ssh "$A" "mkdir -p $D/src $D/data $D/captures $D/trial-data $D/secrets"
rsync -a --delete --exclude .git --exclude data --exclude captures --exclude .venv --exclude .claude \
  --exclude deploy/site.env --exclude deploy/SITE.md --exclude '__pycache__' ./ "$A:$D/src/"
rsync -a deploy/compose.yaml "$A:$D/compose.yaml"
rm -f DEPLOYED
# .env: written once, then left alone (edit it there)
ssh "$A" "test -f $D/.env || printf 'AETHER_UID=%s\nAETHER_GID=%s\nTZ=%s\nHA_TOKEN_DIR=%s\n' \
  \"\$(id -u)\" \"\$(id -g)\" \"\$(timedatectl show -p Timezone --value)\" \"\$HOME/.config/aether\" > $D/.env; \
  mkdir -p \"\$HOME/.config/aether\" && chmod 700 \"\$HOME/.config/aether\""

echo "== building the image"
ssh "$A" "cd $D && docker compose build -q"
if [ "$mode" = build ]; then echo "deploy: built $commit (not started)"; exit 0; fi

data=./data; [ "$mode" = trial ] && data=./trial-data
echo "== starting ($mode, data: $data)"
ssh "$A" "cd $D && sed -i 's|^ *- \./[a-z-]*data:/data|      - $data:/data|' compose.yaml && docker compose up -d"

echo "== waiting for the API"
for _ in $(seq 1 60); do
  if curl -fsS -m 3 "http://$APP_ADDR:$PORT/api/status" >/dev/null 2>&1; then
    echo "deploy: AETHER $mode is up at http://$APP_ADDR:$PORT, running $(ssh "$A" docker exec aether cat /app/DEPLOYED)"
    exit 0
  fi
  sleep 2
done
echo "deploy: FAILED, no answer from http://$APP_ADDR:$PORT/api/status after 2 min" >&2
ssh "$A" "docker logs --tail 30 aether" >&2
exit 1
