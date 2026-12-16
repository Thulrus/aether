#!/usr/bin/env bash
# Install or update the AETHER radio agent on the radio host. Run there with sudo; safe to re-run.
#
#   sudo ./install.sh --allow "APP_ADDR DEV_ADDR" [--rtl-port 1234] [--agent-port 8434] [--usb-id 0bda:2838]
#
# It installs the rtl-sdr package, makes sure the kernel's DVB driver can't grab the dongle, creates the
# system user aether-radio, installs the agent to /opt/aether-radio and the systemd unit, and starts it.
# It changes nothing else: no network, firewall or other services. deploy/deploy-radio.sh runs it.
set -euo pipefail

ALLOW="" RTL_PORT=1234 AGENT_PORT=8434 USB_ID=0bda:2838
while [ $# -gt 0 ]; do
  case "$1" in
    --allow) ALLOW="$2"; shift 2 ;;
    --rtl-port) RTL_PORT="$2"; shift 2 ;;
    --agent-port) AGENT_PORT="$2"; shift 2 ;;
    --usb-id) USB_ID="$2"; shift 2 ;;
    *) echo "unknown option $1" >&2; exit 2 ;;
  esac
done
[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
[ -n "$ALLOW" ] || { echo "--allow is required (the addresses that may connect)" >&2; exit 2; }
[[ "$USB_ID" =~ ^[0-9a-f]{4}:[0-9a-f]{4}$ ]] || { echo "bad --usb-id" >&2; exit 2; }
HERE="$(cd "$(dirname "$0")" && pwd)"
changed=0

# 1. rtl-sdr (rtl_tcp, the udev rule that gives plugdev the dongle) and usbreset
if ! dpkg-query -W -f='${Status}' rtl-sdr 2>/dev/null | grep -q "install ok installed"; then
  echo "installing rtl-sdr"
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends -o DPkg::Lock::Timeout=300 rtl-sdr
fi
command -v usbreset >/dev/null || { echo "usbreset missing (package usbutils)" >&2; exit 1; }
echo "rtl-sdr: $(dpkg-query -W -f='${Version}' rtl-sdr)"

# 2. the DVB-T kernel driver must not claim the dongle
if grep -rqs "^blacklist dvb_usb_rtl28xxu" /etc/modprobe.d /lib/modprobe.d /usr/lib/modprobe.d; then
  echo "DVB driver blacklist: present ($(grep -rls '^blacklist dvb_usb_rtl28xxu' /etc/modprobe.d /lib/modprobe.d /usr/lib/modprobe.d | head -1))"
else
  echo "DVB driver blacklist: adding /etc/modprobe.d/rtl-sdr-blacklist.conf"
  printf 'blacklist dvb_usb_rtl28xxu\nblacklist rtl2832\nblacklist rtl2830\nblacklist rtl2832_sdr\n' \
    > /etc/modprobe.d/rtl-sdr-blacklist.conf
fi

# 3. user
if ! id aether-radio >/dev/null 2>&1; then
  echo "creating system user aether-radio"
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin aether-radio
fi
usermod -aG plugdev,video aether-radio

# 4. agent
if ! cmp -s "$HERE/aether_radio.py" /opt/aether-radio/aether_radio.py; then
  install -D -m 0755 -o root -g root "$HERE/aether_radio.py" /opt/aether-radio/aether_radio.py
  echo "installed /opt/aether-radio/aether_radio.py"
  changed=1
fi

# 5. unit
unit=$(sed -e "s|@ALLOW@|$ALLOW|" -e "s|@RTL_PORT@|$RTL_PORT|" -e "s|@AGENT_PORT@|$AGENT_PORT|" \
           -e "s|@USB_ID@|$USB_ID|" "$HERE/aether-radio.service")
if [ "$unit" != "$(cat /etc/systemd/system/aether-radio.service 2>/dev/null)" ]; then
  printf '%s\n' "$unit" > /etc/systemd/system/aether-radio.service
  echo "installed /etc/systemd/system/aether-radio.service"
  systemctl daemon-reload
  changed=1
fi
systemctl enable --quiet aether-radio
if [ "$changed" = 1 ]; then systemctl restart aether-radio; else systemctl start aether-radio; fi

# 6. it answers
for _ in $(seq 1 20); do
  if curl -fsS -m 2 "http://127.0.0.1:$AGENT_PORT/health" >/dev/null 2>&1; then break; fi
  sleep 0.5
done
curl -fsS -m 2 "http://127.0.0.1:$AGENT_PORT/health" | python3 -c '
import json, sys
h = json.load(sys.stdin)
print(f"agent {h[\"version\"]} up: dongle {h[\"dongle\"]}, rtl_tcp {h[\"rtl_tcp\"][\"state\"]}")'
echo "install: done ($([ "$changed" = 1 ] && echo updated || echo unchanged))"
