#!/usr/bin/env bash
# Check AETHER on the app host from the dev host: the container, the API, what it's doing, whether meter
# data is arriving, Home Assistant and Frigate, and the radio as AETHER sees it. Reads deploy/site.env
# (OUR_METERS there: serials of this house's meters, checked for "heard in the last N minutes").
#
#   deploy/check-app.sh [--minutes 10] [--json]
exec python3 -I - "$(dirname "$0")" "$@" <<'PY'
import argparse, json, re, subprocess, sys, time, urllib.parse, urllib.request
from datetime import datetime
from pathlib import Path

here = Path(sys.argv[1])
ap = argparse.ArgumentParser(prog="check-app.sh")
ap.add_argument("--minutes", type=float, default=10, help="window for 'recent' meter data")
ap.add_argument("--json", action="store_true")
a = ap.parse_args(sys.argv[2:])
env = {}
for line in (here / "site.env").read_text().splitlines():
    m = re.match(r'\s*([A-Z_]+)="?([^"#]*?)"?\s*(#.*)?$', line)
    if m:
        env[m[1]] = m[2].strip()
base = f"http://{env['APP_ADDR']}:{env.get('AETHER_PORT', '8433')}"
checks, info = [], {}

def check(name, ok, detail, level="fail"):
    checks.append({"check": name, "ok": bool(ok), "level": "ok" if ok else level, "detail": detail})

def get(path, timeout=10):
    with urllib.request.urlopen(base + path, timeout=timeout) as r:
        return json.load(r)

def age_min(ts):
    return (time.time() - datetime.fromisoformat(ts).timestamp()) / 60 if ts else None

# container
r = subprocess.run(["ssh", "-o", "BatchMode=yes", env["APP_SSH"],
                    "docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}} "
                    "{{.State.StartedAt}} {{.RestartCount}}' aether 2>&1; docker exec aether cat /app/DEPLOYED 2>/dev/null"],
                   capture_output=True, text=True, timeout=30)
lines = r.stdout.strip().splitlines()
st = (lines[0] if lines else "").split()
check("container", st[:2] == ["running", "healthy"], f"{' '.join(st[:2]) or 'not found'}"
      + (f", started {st[2][:19]}Z, restarts {st[3]}" if len(st) >= 4 else ""))
info["deployed"] = lines[1] if len(lines) > 1 else None

try:
    s = get("/api/status")
except Exception as e:  # noqa: BLE001
    check("API", False, f"{base}/api/status: {e}")
    s = None
if s:
    info["status"] = s
    check("API", True, f"{base} answers; {s['counts']['events']} events, {s['counts']['devices']} devices, "
          f"{s['counts']['events_last_hour']} events in the last hour")
    m, roam = s.get("mission"), s["roam"]
    focus = (roam.get("focus") or {}).get("name")
    check("mission", m and m["state"] in ("running", "starting"),
          (f"{m['type']} {m['state']}" + (f": {m['error']}" if m.get("error") else "") + f" · {m['activity']['headline']}")
          if m else "none running", "warn")
    check("roam", roam["running"], ("focus on " + focus if focus else "full playlist") if roam["running"] else "off", "warn")
    try:
        rh = get("/api/radio/health")
    except Exception as e:  # noqa: BLE001
        rh = {"ok": False, "error": str(e)}
    ag = rh.get("agent") or {}
    rt = ag.get("rtl_tcp") or {}
    check("radio", rh.get("ok"), f"{rh.get('mode')} {rh.get('host') or ''}: " + (
        f"dongle {ag.get('dongle')}, rtl_tcp {rt.get('state')}, client {rt.get('client')}, ll+ {rt.get('ll_plus')}, "
        f"restarts {rt.get('restarts')}" if ag else (rh.get("error") or "ok")))
    ev = get(f"/api/events?kind=meter&limit=2000")
    recent = [e for e in ev if (age_min(e["ts"]) or 1e9) <= a.minutes]
    serials = {e["device_key"] for e in recent}
    check("meter data", len(recent) > 0, f"{len(recent)} meter decodes from {len(serials)} meters in the last "
          f"{a.minutes:g} min; newest {age_min(ev[0]['ts']):.1f} min ago" if ev else "no meter events at all")
    for serial in env.get("OUR_METERS", "").split():
        try:
            d = get("/api/devices/" + urllib.parse.quote(f"meter:{serial}", safe=""))
            ago = age_min(d.get("last_seen"))
            check(f"our meter …{serial[-3:]}", ago is not None and ago <= a.minutes,
                  f"{d.get('model')}, last heard {ago:.1f} min ago" if ago is not None else "never heard", "warn")
        except Exception as e:  # noqa: BLE001
            check(f"our meter …{serial[-3:]}", False, f"lookup failed: {e}", "warn")
    try:
        ha = get("/api/homeassistant")
        check("Home Assistant", ha.get("configured") and ha.get("ok"),
              f"configured {ha.get('configured')}, ok {ha.get('ok')}, token file {ha.get('token_file')} "
              f"(present: {ha.get('has_token')}), last sync {ha.get('last_sync')}" + (f", error: {ha['error']}" if ha.get("error") else ""),
              "warn")
    except Exception as e:  # noqa: BLE001
        check("Home Assistant", False, str(e), "warn")
    try:
        cam = get("/api/camera")
        check("Frigate", cam.get("configured") and cam.get("ok"),
              f"configured {cam.get('configured')}, ok {cam.get('ok')}, last sync {cam.get('last_sync')}, "
              f"{cam.get('events')} events" + (f", error: {cam['error']}" if cam.get("error") else ""), "warn")
    except Exception as e:  # noqa: BLE001
        check("Frigate", False, str(e), "warn")

bad = [c for c in checks if c["level"] == "fail"]
warn = [c for c in checks if c["level"] == "warn"]
verdict = ("FAIL: " + "; ".join(c["check"] for c in bad)) if bad else \
          ("OK with warnings: " + "; ".join(c["check"] for c in warn)) if warn else "OK"
if a.json:
    print(json.dumps({"verdict": verdict, "ok": not bad, "checks": checks, "deployed": info.get("deployed")}, indent=1))
else:
    print(f"   deployed: {info.get('deployed') or '?'}")
    for c in checks:
        print(f" {dict(ok='✓', info='·', warn='!', fail='✗')[c['level']]} {c['check']:<18} {c['detail']}")
    print(f"app host: {verdict}")
sys.exit(1 if bad else 0)
PY
