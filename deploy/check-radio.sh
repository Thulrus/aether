#!/usr/bin/env bash
# Check the radio host from the dev host: the agent, rtl_tcp, the dongle, power and temperature,
# and that the machine's other job (DNS) is unharmed. Reads deploy/site.env.
#
#   deploy/check-radio.sh                        # everything; exit 1 on any problem
#   deploy/check-radio.sh --since "2026-12-16 15:00"   # also count new under-voltage lines since then
#   deploy/check-radio.sh --want-dongle          # a missing dongle is a problem (after the move)
#   deploy/check-radio.sh --baseline             # before the agent is installed: don't require it
#   deploy/check-radio.sh --json                 # machine-readable
exec python3 -I - "$(dirname "$0")" "$@" <<'PY'
import argparse, json, re, shlex, statistics, subprocess, sys, time, urllib.request
from pathlib import Path

here = Path(sys.argv[1])
ap = argparse.ArgumentParser(prog="check-radio.sh")
ap.add_argument("--since", help="count kernel under-voltage lines since this time (journalctl syntax)")
ap.add_argument("--want-dongle", action="store_true")
ap.add_argument("--baseline", action="store_true")
ap.add_argument("--json", action="store_true")
a = ap.parse_args(sys.argv[2:])
env = {}
for line in (here / "site.env").read_text().splitlines():
    m = re.match(r"\s*([A-Z_]+)=(\S*)", line)
    if m:
        env[m[1]] = m[2]
R, ADDR, AGENT, USB = env["RADIO_SSH"], env["RADIO_ADDR"], env.get("RADIO_AGENT_PORT", "8434"), env.get("DONGLE_USB_ID", "0bda:2838")

checks, info = [], {"time": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
def check(name, ok, detail, level="fail"):
    checks.append({"check": name, "ok": bool(ok), "level": "ok" if ok else level, "detail": detail})

# 1. the agent, over the LAN (the same path AETHER uses)
health = None
try:
    with urllib.request.urlopen(f"http://{ADDR}:{AGENT}/health", timeout=5) as r:
        health = json.load(r)
except Exception as e:  # noqa: BLE001
    check("agent answers", a.baseline, f"no answer from {ADDR}:{AGENT} ({e})" + (" (expected before install)" if a.baseline else ""),
          "info" if a.baseline else "fail")
if health:
    info["agent"] = health
    rt = health["rtl_tcp"]
    check("agent answers", True, f"aether-radio {health['version']}, up {health['agent_uptime_s']} s")
    present = health["dongle"] == "present"
    check("dongle (agent)", present or not a.want_dongle, f"dongle {health['dongle']} ({health['usb_id']})",
          "fail" if a.want_dongle else "info")
    if present:
        check("rtl_tcp running", rt["running"], f"state {rt['state']}, pid {rt['pid']}, restarts {rt['restarts']}, "
              f"client {rt['client'] or 'none'}, sessions {rt['sessions']}")
    else:
        check("rtl_tcp idle without a dongle", not rt["running"], f"state {rt['state']}, restarts {rt['restarts']}")
    check("buffer overruns (ll+)", rt["ll_plus"] == 0, f"ll+ {rt['ll_plus']} times, deepest queue {rt['ll_max']}, "
          f"last {rt['last_ll'] or 'never'}", "warn")
    check("wedges / USB resets", rt["wedges"] == 0 and health["usb"]["resets"] == 0,
          f"wedges {rt['wedges']}, USB resets {health['usb']['resets']} (last: {health['usb']['last_result'] or 'none'})", "warn")

# 2. on the host itself
script = f"""
echo "unit=$(systemctl is-active aether-radio 2>/dev/null)"
echo "unit_enabled=$(systemctl is-enabled aether-radio 2>/dev/null)"
systemctl show aether-radio -p MemoryCurrent -p CPUUsageNSec -p NRestarts -p ActiveEnterTimestamp 2>/dev/null | sed 's/^/unit_/'
echo "lsusb=$(lsusb -d {USB} 2>/dev/null | head -1)"
echo "throttled=$(vcgencmd get_throttled 2>/dev/null | cut -d= -f2)"
echo "temp=$(cat /sys/class/thermal/thermal_zone0/temp)"
echo "boot=$(uptime -s)"
echo "load=$(cut -d' ' -f1-3 /proc/loadavg)"
echo "mem_avail_mb=$(awk '/MemAvailable/{{print int($2/1024)}}' /proc/meminfo)"
echo "uv_boot=$(sudo -n journalctl -k -b --no-pager -q 2>/dev/null | grep -c 'Undervoltage detected')"
{"echo uv_since=$(sudo -n journalctl -k --since " + shlex.quote(a.since) + " --no-pager -q 2>/dev/null | grep -c 'Undervoltage detected')" if a.since else ""}
echo "ftl=$(systemctl is-active pihole-FTL)"
echo "listen=$(ss -Hltn 2>/dev/null | awk '{{print $4}}' | grep -E ':(1234|{AGENT})$' | tr '\\n' ' ')"
"""
try:
    out = subprocess.run(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", R, "bash -s"], input=script,
                         capture_output=True, text=True, timeout=40).stdout
except subprocess.TimeoutExpired:
    out = ""
host = dict(l.split("=", 1) for l in out.splitlines() if "=" in l)
info["host"] = host
if not host:
    check("ssh", False, f"no answer over ssh from {R}")
else:
    unit = host.get("unit")
    check("unit active", unit == "active" or a.baseline, f"aether-radio is {unit or 'not installed'}" +
          (f", enabled: {host.get('unit_enabled')}" if unit == "active" else ""), "info" if a.baseline else "fail")
    if unit == "active":
        mem = host.get("unit_MemoryCurrent", "")
        cpu = host.get("unit_CPUUsageNSec", "")
        parts = [f"memory {int(mem) / 2**20:.1f} MiB" if mem.isdigit() else "memory ?",
                 f"CPU {int(cpu) / 1e9:.1f} s total" if cpu.isdigit() else "CPU ?",
                 f"systemd restarts {host.get('unit_NRestarts', '?')}",
                 f"active since {host.get('unit_ActiveEnterTimestamp', '?')}"]
        check("unit footprint", True, ", ".join(parts), "info")
    check("dongle on USB", bool(host.get("lsusb")) or not a.want_dongle, host.get("lsusb") or f"{USB} not on USB",
          "fail" if a.want_dongle else "info")
    thr = host.get("throttled", "")
    try:
        t = int(thr, 16)
        now_bits, sticky = t & 0xF, t >> 16
        check("throttling now", now_bits == 0, f"get_throttled={thr}: " + ("under-voltage NOW " if t & 1 else "") +
              ("throttled NOW " if t & 4 else "") + ("ok now" if now_bits == 0 else ""))
        check("throttling since boot", sticky == 0, f"sticky bits 0x{sticky:x} (0x5 = under-voltage and throttling "
              f"have happened since boot {host.get('boot')})", "warn")
    except ValueError:
        check("throttling", False, f"get_throttled unreadable ({thr!r})", "warn")
    check("under-voltage since boot", True, f"{host.get('uv_boot', '?')} 'Undervoltage detected' kernel lines since "
          f"{host.get('boot')}", "info")
    if a.since:
        n = int(host.get("uv_since") or 0)
        check("new under-voltage", n == 0, f"{n} since {a.since}")
    temp = host.get("temp", "")
    if temp.isdigit():
        c = int(temp) / 1000
        check("temperature", c < 75, f"{c:.1f} °C", "warn")
    check("load / memory", float((host.get("load") or "0").split()[0]) < 3 and int(host.get("mem_avail_mb") or 0) > 150,
          f"load {host.get('load')}, {host.get('mem_avail_mb')} MB available", "warn")
    check("pihole-FTL", host.get("ftl") == "active", f"pihole-FTL is {host.get('ftl')}")
    if unit == "active":
        check("listening", "1234" in host.get("listen", "") or not (health and health["dongle"] == "present"),
              f"sockets: {host.get('listen') or 'none'}", "warn")

# 3. DNS still answers, from here, and how fast
times, ans = [], None
for name in ["example.com"] * 5:  # repeated, so it measures a cached answer: comparable from run to run
    r = subprocess.run(["dig", f"@{ADDR}", name, "+time=2", "+tries=1"], capture_output=True, text=True)
    m = re.search(r"Query time: (\d+) msec", r.stdout)
    if "status: NOERROR" in r.stdout and m:
        times.append(int(m[1]))
        ans = ans or name
info["dns_ms"] = times
check("DNS answers", len(times) == 5, f"{len(times)}/5 queries answered, query time "
      f"{statistics.median(times) if times else '-'} ms (median; {times})")

bad = [c for c in checks if c["level"] == "fail"]
warn = [c for c in checks if c["level"] == "warn"]
verdict = ("FAIL: " + "; ".join(c["check"] for c in bad)) if bad else \
          ("OK with warnings: " + "; ".join(c["check"] for c in warn)) if warn else "OK"
if a.json:
    print(json.dumps({"verdict": verdict, "ok": not bad, "checks": checks, **info}, indent=1))
else:
    for c in checks:
        mark = {"ok": "✓", "info": "·", "warn": "!", "fail": "✗"}[c["level"]]
        print(f" {mark} {c['check']:<28} {c['detail']}")
    print(f"radio host: {verdict}")
sys.exit(1 if bad else 0)
PY
