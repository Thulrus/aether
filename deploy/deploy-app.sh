#!/usr/bin/env bash
# Ship AETHER to the app host (Docker) safely. Run on the dev host, from anywhere in the repo.
# Reads deploy/site.env. On the app host, APP_DIR holds compose.yaml, .env, src/ (the code), data/, captures/.
#
#   deploy/deploy-app.sh              deploy the committed code: preflight, build (the old version keeps running),
#                                     DB snapshot, restart, health check; rolls back by itself if it isn't healthy
#   deploy/deploy-app.sh --stage      run the new code on port 8533 against a fresh COPY of the live data
#                                     (Roam off, no radio); the live server is untouched
#   deploy/deploy-app.sh --stage-stop remove the staging container and its data copy
#   deploy/deploy-app.sh --rollback [--restore-db latest|FILE]
#                                     go back to the previous image; optionally also put back a pre-deploy DB snapshot
#   deploy/deploy-app.sh --build      build only
#   --allow-dirty                     deploy uncommitted changes too (marked -dirty); otherwise refused
#
# See AGENTS.md "Deploying".
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck disable=SC1091
. deploy/site.env
A="$APP_SSH"; D="${APP_DIR:-~/aether}"; PORT="${AETHER_PORT:-8433}"; SPORT="${AETHER_STAGE_PORT:-8533}"
BASE="http://$APP_ADDR:$PORT"; SBASE="http://$APP_ADDR:$SPORT"
KEEP_SNAPSHOTS=10
mode=live allow_dirty=0 restore=""
while [ $# -gt 0 ]; do
  case "$1" in
    --stage) mode=stage ;;
    --stage-stop) mode=stage-stop ;;
    --rollback) mode=rollback ;;
    --restore-db) restore="$2"; shift ;;
    --build) mode=build ;;
    --allow-dirty) allow_dirty=1 ;;
    -h|--help) sed -n 2,17p "$0"; exit 0 ;;
    *) echo "unknown option $1 (see --help)" >&2; exit 2 ;;
  esac
  shift
done

say() { printf '== %s\n' "$*"; }
die() { printf 'deploy: FAILED: %s\n' "$*" >&2; exit 1; }
rsh() { ssh -o BatchMode=yes "$A" "$@"; }

# wait_api URL [want-commit]: until /api/status answers (and /app/DEPLOYED is that commit)
wait_api() {
  local url=$1 want=${2:-} container=${3:-aether}
  for _ in $(seq 1 45); do
    if curl -fsS -m 3 "$url/api/status" >/dev/null 2>&1; then
      [ -z "$want" ] && return 0
      [ "$(rsh docker exec "$container" cat /app/DEPLOYED 2>/dev/null | cut -d' ' -f1)" = "$want" ] && return 0
    fi
    sleep 2
  done
  return 1
}

preflight() {
  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    [ "$allow_dirty" = 1 ] || die "uncommitted changes. Commit first (or pass --allow-dirty to ship them marked -dirty)"
    dirty=-dirty
  fi
  say "preflight: compile and import"
  .venv/bin/python -m compileall -q aether >/dev/null || die "Python doesn't compile"
  local tmp; tmp=$(mktemp -d)
  AETHER_DATA_DIR="$tmp" AETHER_CAPTURES_DIR="$tmp" .venv/bin/python -c "import aether.server" \
    || { rm -rf "$tmp"; die "aether.server doesn't import"; }
  rm -rf "$tmp"
  if command -v node >/dev/null; then
    for f in $(git ls-files 'web/*.js'); do node --check "$f" 2>/dev/null || die "JavaScript syntax error in $f"; done
  fi
  commit="$(git rev-parse --short HEAD)${dirty:-}"
}

ship() {
  say "copying code to $A:$D/src"
  echo "$commit $(git log -1 --format=%cI)" > DEPLOYED
  rsh "mkdir -p $D/src $D/data/backups $D/captures"
  rsync -a --delete --exclude .git --exclude data --exclude captures --exclude .venv --exclude .claude \
    --exclude deploy/site.env --exclude deploy/SITE.md --exclude '__pycache__' ./ "$A:$D/src/"
  rsync -a deploy/compose.yaml "$A:$D/compose.yaml"
  rm -f DEPLOYED
  # .env: written once, then left alone (edit it there)
  rsh "test -f $D/.env || printf 'AETHER_UID=%s\nAETHER_GID=%s\nTZ=%s\nHA_TOKEN_DIR=%s\n' \
    \"\$(id -u)\" \"\$(id -g)\" \"\$(timedatectl show -p Timezone --value)\" \"\$HOME/.config/aether\" > $D/.env; \
    mkdir -p \"\$HOME/.config/aether\" && chmod 700 \"\$HOME/.config/aether\""
}

# snapshot NAME: consistent copy of the live DB into data/backups/NAME (SQLite backup API, safe while running)
snapshot() {
  rsh "docker exec -i aether python - $1" <<'PY'
import sqlite3, sys
s = sqlite3.connect("/data/aether.db"); d = sqlite3.connect("/data/backups/" + sys.argv[1])
s.backup(d); d.close(); s.close()
PY
}

case "$mode" in
# ------------------------------------------------------------------------------------------- live
live)
  if pgrep -f "^.venv/bin/python -m aether --host 0.0.0.0$" >/dev/null; then
    die "a desktop AETHER is running on 0.0.0.0. Two servers must never record into diverging databases; stop it first"
  fi
  preflight
  prev=$(rsh "docker exec aether cat /app/DEPLOYED 2>/dev/null | cut -d' ' -f1" || true)
  say "deploying $commit (live is ${prev:-not running})"
  ship
  say "building (the live server keeps running meanwhile)"
  rsh "docker image inspect aether:local >/dev/null 2>&1 && docker tag aether:local aether:previous || true"
  rsh "cd $D && docker compose build -q" || die "the image didn't build; the live server is unchanged"
  snap=""
  if rsh "docker inspect -f '{{.State.Running}}' aether 2>/dev/null" | grep -q true; then
    snap="pre-deploy-$(date +%Y%m%d-%H%M%S)-${prev:-unknown}-to-$commit.db"
    say "database snapshot: data/backups/$snap"
    snapshot "$snap" || die "the DB snapshot failed; not deploying (the live server is unchanged)"
    rsh "cd $D/data/backups && ls -1t pre-deploy-*.db 2>/dev/null | tail -n +$((KEEP_SNAPSHOTS + 1)) | xargs -r rm --"
  fi
  rsh "docker rm -f aether-staging >/dev/null 2>&1 || true"   # staging is stale once live moves on
  say "restarting on the new image"
  rsh "cd $D && docker compose up -d --remove-orphans 2>&1 | grep -v '^ *$' | tail -2"
  started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  ok=1
  wait_api "$BASE" "$commit" || ok=0
  if [ "$ok" = 1 ]; then
    sleep 8  # let it settle: missions start, the status ticker runs
    if rsh "docker logs --since $started aether 2>&1" | grep -q "Traceback"; then
      echo "--- traceback in the new server's log:"; rsh "docker logs --since $started aether 2>&1" | grep -A12 Traceback | head -30
      ok=0
    fi
    curl -fsS -m 5 "$BASE/api/status" >/dev/null 2>&1 || ok=0
  fi
  if [ "$ok" = 0 ]; then
    echo "--- the new version isn't healthy; last log lines:"; rsh "docker logs --tail 25 aether 2>&1" || true
    if rsh "docker image inspect aether:previous >/dev/null 2>&1"; then
      say "rolling back to the previous image ($prev)"
      rsh "docker tag aether:previous aether:local && cd $D && docker compose up -d 2>&1 | tail -1"
      wait_api "$BASE" && echo "rolled back: $prev is running again." || echo "rollback didn't come up either: look at 'docker logs aether'"
    fi
    [ -n "$snap" ] && echo "If the new version changed the database, put it back with: deploy/deploy-app.sh --rollback --restore-db $snap"
    die "$commit was not deployed"
  fi
  say "checking"
  deploy/check-app.sh --minutes 15 | tail -12 || true
  echo "deploy: $commit is live at $BASE (was ${prev:-none}); snapshot: ${snap:-none}"
  ;;
# ------------------------------------------------------------------------------------------- stage
stage)
  preflight
  ship
  say "building the staging image (aether:staging)"
  rsh "docker build -q -t aether:staging $D/src >/dev/null" || die "the image didn't build"
  say "copying the live data into staging-data/ (Roam off, radio local = none)"
  rsh "docker rm -f aether-staging >/dev/null 2>&1; rm -rf $D/staging-data $D/staging-captures; mkdir -p $D/staging-data $D/staging-captures"
  snapshot staging.db || die "couldn't snapshot the live DB (is the live container running?)"
  rsh "mv $D/data/backups/staging.db $D/staging-data/aether.db && cp -r $D/data/camera $D/data/rtl433_protocols.json $D/staging-data/ 2>/dev/null || true"
  rsh "docker run --rm -i -v $D/staging-data:/data aether:staging python -" <<'PY'
import json, sqlite3
c = sqlite3.connect("/data/aether.db")
c.execute("INSERT OR REPLACE INTO settings VALUES('roam_running', 'false')")
c.execute("INSERT OR REPLACE INTO settings VALUES('radio', ?)", (json.dumps({"mode": "local"}),))
c.commit()
PY
  rsh "docker run -d --name aether-staging --network host -e TZ=\$(timedatectl show -p Timezone --value) \
    -v $D/staging-data:/data -v $D/staging-captures:/captures aether:staging \
    python -m aether --host 0.0.0.0 --port $SPORT >/dev/null"
  wait_api "$SBASE" "$commit" aether-staging || { rsh "docker logs --tail 30 aether-staging"; die "staging didn't come up"; }
  echo "deploy: staging $commit is up at $SBASE on a copy of the live data (Roam off, no radio)."
  echo "        The live server ($BASE) is untouched. Remove it with: deploy/deploy-app.sh --stage-stop"
  ;;
stage-stop)
  rsh "docker rm -f aether-staging >/dev/null 2>&1; rm -rf $D/staging-data $D/staging-captures"
  echo "deploy: staging removed"
  ;;
# ------------------------------------------------------------------------------------------- rollback
rollback)
  rsh "docker image inspect aether:previous >/dev/null 2>&1" || die "there is no previous image to go back to"
  cur=$(rsh "docker exec aether cat /app/DEPLOYED 2>/dev/null | cut -d' ' -f1" || true)
  rsh "docker tag aether:previous aether:local"
  if [ -n "$restore" ]; then
    if [ "$restore" = latest ]; then
      restore=$(rsh "cd $D/data/backups && ls -1t pre-deploy-*.db | head -1") || die "no pre-deploy snapshot found"
    fi
    restore=$(basename "$restore")
    rsh "test -f $D/data/backups/$restore" || die "no snapshot data/backups/$restore"
    say "stopping, keeping the current DB as data/backups/before-restore-$(date +%Y%m%d-%H%M%S).db, restoring $restore"
    rsh "cd $D && docker compose stop -t 20 >/dev/null 2>&1 && \
      mv data/aether.db data/backups/before-restore-$(date +%Y%m%d-%H%M%S).db && rm -f data/aether.db-wal data/aether.db-shm && \
      cp data/backups/$restore data/aether.db"
  fi
  rsh "cd $D && docker compose up -d 2>&1 | tail -1"
  wait_api "$BASE" || die "the previous image didn't come up; look at 'docker logs aether'"
  echo "deploy: rolled back from ${cur:-?} to $(rsh "docker exec aether cat /app/DEPLOYED" | cut -d' ' -f1)${restore:+, database restored from $restore}"
  echo "        Events collected after that snapshot are only in data/backups/before-restore-*.db"
  ;;
build)
  preflight
  ship
  rsh "cd $D && docker compose build -q"
  echo "deploy: built $commit (not started)"
  ;;
esac
