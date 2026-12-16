#!/usr/bin/env bash
# Copy a consistent snapshot of the app host's database to the dev host, for local development.
# Reads deploy/site.env. The snapshot is made inside the container with SQLite's backup API, so it is
# consistent even while AETHER writes. It never touches data/aether.db.
#
#   deploy/pull-db.sh                  # -> data/server-snapshot/aether.db
#   AETHER_DATA_DIR=data/server-snapshot ./run.sh --port 8533    # then browse it (turn Roam off first!)
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck disable=SC1091
. deploy/site.env
out=data/server-snapshot
mkdir -p "$out"

echo "== snapshot inside the container"
ssh "$APP_SSH" "docker exec aether python -c \"
import sqlite3
src = sqlite3.connect('/data/aether.db'); dst = sqlite3.connect('/data/snapshot.db')
src.backup(dst); dst.close(); src.close()\""
src=$(ssh "$APP_SSH" "docker inspect -f '{{range .Mounts}}{{if eq .Destination \"/data\"}}{{.Source}}{{end}}{{end}}' aether")
echo "== copying from $APP_SSH:$src"
rsync -a --remove-source-files "$APP_SSH:$src/snapshot.db" "$out/aether.db"
cp -f data/rtl433_protocols.json "$out/" 2>/dev/null || true
echo "== integrity"
check=$(sqlite3 "$out/aether.db" "PRAGMA integrity_check;")
# a local run of the snapshot must not take the radio from the server: with Roam off it starts no mission by itself
sqlite3 "$out/aether.db" "INSERT OR REPLACE INTO settings VALUES('roam_running','false');"
echo "pull-db: $out/aether.db ($(du -h "$out/aether.db" | cut -f1), integrity $check, Roam turned off in the copy)"
