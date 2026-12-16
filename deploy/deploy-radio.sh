#!/usr/bin/env bash
# Install or update the radio agent on the radio host, then check it. Run on the dev host.
# Reads deploy/site.env. Safe to re-run: install.sh only restarts the agent when something changed.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck disable=SC1091
. deploy/site.env
since=$(date "+%Y-%m-%d %H:%M:%S")

echo "== copying radio/ to $RADIO_SSH:~/aether-radio-src/"
rsync -a --delete radio/ "$RADIO_SSH:aether-radio-src/"

echo "== installing (sudo)"
ssh "$RADIO_SSH" "sudo bash ~/aether-radio-src/install.sh --allow '$APP_ADDR $DEV_ADDR' \
  --rtl-port ${RTL_TCP_PORT:-1234} --agent-port ${RADIO_AGENT_PORT:-8434} --usb-id ${DONGLE_USB_ID:-0bda:2838}"

echo "== checking"
sleep 2
deploy/check-radio.sh --since "$since"
