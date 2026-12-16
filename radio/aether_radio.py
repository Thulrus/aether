#!/usr/bin/env python3
"""aether-radio: the radio-host side of AETHER. Standard library only.

It keeps `rtl_tcp` running for the dongle plugged into this machine, so AETHER on another host can
stream IQ from it over the LAN, and serves a small HTTP API for health and recovery:

  GET  /health    JSON: rtl_tcp state, client, buffer overruns, dongle on USB, power/temperature, load
  POST /reset     USB-reset the dongle and restart rtl_tcp (at most once a minute)
  POST /restart   restart rtl_tcp

Behaviour:
- no dongle on USB: rtl_tcp isn't started; the agent idles and looks again every --idle-s seconds;
- rtl_tcp exits: restarted with backoff; two quick failures in a row also trigger a USB reset;
- the libusb -9 wedge (`rtlsdr_demod_write_reg failed with -9` repeated): kill, USB reset, restart.
USB resets only ever target --usb-id (the dongle), never anything else on the bus.

Neither rtl_tcp nor this API has authentication: the systemd unit limits who may connect
(IPAddressAllow/IPAddressDeny). See radio/aether-radio.service and docs/REMOTE-RADIO.md.
"""

import argparse
import glob
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import threading
import time
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "1.1"
RESET_MIN_INTERVAL = 60  # s between USB resets, so a real fault can't loop on it
WEDGE_LINES = 3          # this many -9 register errors within WEDGE_WINDOW s = wedged
WEDGE_WINDOW = 10
QUICK_EXIT_S = 10        # rtl_tcp dying sooner than this after start counts as a failed start


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


class Agent:
    def __init__(self, args):
        self.args = args
        self.cmd = shlex.split(args.rtl_tcp) + ["-a", args.bind, "-p", str(args.port), "-n", str(args.buffers)]
        if shutil.which("stdbuf") and not args.no_stdbuf:
            self.cmd = ["stdbuf", "-oL", "-eL"] + self.cmd  # rtl_tcp printf()s to a pipe: line-buffer it
        self.lock = threading.RLock()
        self.wake = threading.Event()
        self.proc: subprocess.Popen | None = None
        self.started_at = time.time()
        self.rtl = {"running": False, "pid": None, "state": "starting", "started": None, "restarts": 0,
                    "client": None, "client_since": None, "sessions": 0, "ll_plus": 0, "ll_depth": 0,
                    "ll_max": 0, "last_ll": None, "wedges": 0, "last_error": None, "last_exit": None}
        self.usb = {"resets": 0, "last_reset": None, "last_result": None}
        self.log_tail: deque = deque(maxlen=40)
        self._reg_errors: deque = deque()
        self._quick_fails = 0
        self._last_reset = 0.0
        self._kill_reason = None

    # ------------------------------------------------------------ logging

    def log(self, msg):
        line = f"{now_iso()} {msg}"
        print(line, flush=True)
        self.log_tail.append(line)

    # ------------------------------------------------------------ dongle

    def dongle_present(self) -> bool:
        if self.args.assume_dongle:
            return True
        vid, pid = self.args.usb_id.split(":")
        for d in glob.glob("/sys/bus/usb/devices/*"):
            try:
                with open(f"{d}/idVendor") as v, open(f"{d}/idProduct") as p:
                    if v.read().strip() == vid and p.read().strip() == pid:
                        return True
            except OSError:
                continue
        return False

    def usb_reset(self, why: str, force=False) -> str:
        with self.lock:
            if not force and time.time() - self._last_reset < RESET_MIN_INTERVAL:
                return "skipped: the last USB reset was less than a minute ago"
            self._last_reset = time.time()
        self.stop_rtl_tcp(f"USB reset ({why})")
        if self.args.assume_dongle or self.args.no_usbreset:
            result = "skipped: USB reset disabled (test mode)"
        elif not self.dongle_present():
            result = "skipped: the dongle is not on USB"
        else:
            try:
                r = subprocess.run(["usbreset", self.args.usb_id], capture_output=True, text=True, timeout=15)
                result = (r.stdout + r.stderr).strip() or f"exit {r.returncode}"
            except (OSError, subprocess.SubprocessError) as e:
                result = f"failed: {e}"
        with self.lock:
            self.usb.update(resets=self.usb["resets"] + 1, last_reset=now_iso(), last_result=result)
        self.log(f"usb reset ({why}): {result}")
        time.sleep(2)  # let it re-enumerate
        self.wake.set()
        return result

    # ------------------------------------------------------------ rtl_tcp

    def stop_rtl_tcp(self, reason: str):
        with self.lock:
            p = self.proc
            self._kill_reason = reason
        if p is None or p.poll() is not None:
            return
        self.log(f"stopping rtl_tcp: {reason}")
        try:
            os.killpg(p.pid, signal.SIGTERM)
            p.wait(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(p.pid, signal.SIGKILL)
            p.wait(timeout=5)
        except ProcessLookupError:
            pass

    def _reader(self, p: subprocess.Popen):
        for raw in iter(p.stdout.readline, b""):
            line = raw.decode(errors="replace").strip()
            if line:
                self._parse(line)

    def _parse(self, line: str):
        now = time.time()
        with self.lock:
            r = self.rtl
            if line.startswith("client accepted"):
                parts = line.split()
                # rtl_tcp prints the client's reverse-DNS name; the address comes from the socket table
                r.update(client=self.peer() or (parts[2] if len(parts) > 2 else "?"), client_since=now_iso(),
                         sessions=r["sessions"] + 1, ll_depth=0, state="streaming")
                self.log(line)
            elif line.startswith("all threads dead") or line.startswith("listening"):
                if r["client"]:
                    self.log(f"client {r['client']} gone")
                r.update(client=None, client_since=None, ll_depth=0)
                if line.startswith("listening"):
                    r["state"] = "listening"
            elif line.startswith("ll+"):
                m = re.search(r"now (\d+)", line)
                depth = int(m.group(1)) if m else 0
                r.update(ll_plus=r["ll_plus"] + 1, ll_depth=depth, ll_max=max(r["ll_max"], depth), last_ll=now_iso())
            elif line.startswith("ll-"):
                m = re.search(r"now (\d+)", line)
                r["ll_depth"] = int(m.group(1)) if m else 0
            elif "failed with -9" in line:
                self._reg_errors.append(now)
                while self._reg_errors and now - self._reg_errors[0] > WEDGE_WINDOW:
                    self._reg_errors.popleft()
                r["last_error"] = line
                if len(self._reg_errors) >= WEDGE_LINES:
                    self._reg_errors.clear()
                    r["wedges"] += 1
                    threading.Thread(target=self.usb_reset, args=("libusb -9 wedge",), daemon=True).start()
            elif any(s in line for s in ("No supported devices", "Failed to open", "usb_claim_interface",
                                         "WARNING", "error")):
                r["last_error"] = line
                self.log(f"rtl_tcp: {line}")
            elif not line.startswith(("set ", "Tuned to", "worker", "comm recv bye", "Found ", "Using device",
                                      "Detached", "Reattached", "Exact sample", "Allocating", "Use the device",
                                      "to receive samples", "Found Rafael", "Disabled direct", "Tuner",
                                      "Supported gain", "[R82XX]")):
                self.log(f"rtl_tcp: {line}")

    def peer(self) -> str | None:
        """The address of the client connected to rtl_tcp's port, from /proc/net/tcp (IPv4)."""
        want = f":{self.args.port:04X}"
        try:
            with open("/proc/net/tcp") as f:
                rows = f.read().splitlines()[1:]
        except OSError:
            return None
        for row in rows:
            cols = row.split()
            if len(cols) > 3 and cols[1].upper().endswith(want) and cols[3] == "01":  # ESTABLISHED
                h = cols[2].split(":")[0]
                return ".".join(str(int(h[i:i + 2], 16)) for i in (6, 4, 2, 0))
        return None

    def supervise(self):
        while True:
            if not self.dongle_present():
                with self.lock:
                    if self.rtl["state"] != "no dongle":
                        self.log("no dongle on USB: waiting for one")
                    self.rtl.update(state="no dongle", running=False, pid=None, client=None)
                self.wake.wait(self.args.idle_s)
                self.wake.clear()
                continue
            with self.lock:
                self._kill_reason = None
            self.log(f"starting {' '.join(self.cmd)}")
            try:
                p = subprocess.Popen(self.cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                     stdin=subprocess.DEVNULL, start_new_session=True)
            except OSError as e:
                self.log(f"cannot start rtl_tcp: {e}")
                with self.lock:
                    self.rtl.update(state=f"cannot start: {e}", running=False)
                self.wake.wait(60)
                self.wake.clear()
                continue
            t0 = time.time()
            with self.lock:
                self.proc = p
                self.rtl.update(running=True, pid=p.pid, state="starting", started=now_iso())
            reader = threading.Thread(target=self._reader, args=(p,), daemon=True)
            reader.start()
            while p.poll() is None:  # notice an unplugged dongle without waiting for rtl_tcp to notice
                time.sleep(2)
                if not self.dongle_present():
                    self.stop_rtl_tcp("the dongle left the USB bus")
            code = p.wait()
            reader.join(timeout=2)
            lived = time.time() - t0
            with self.lock:
                self.proc = None
                reason = self._kill_reason
                self.rtl.update(running=False, pid=None, client=None, client_since=None,
                                restarts=self.rtl["restarts"] + 1,
                                last_exit={"code": code, "at": now_iso(), "after_s": round(lived, 1),
                                           "reason": reason})
                self.rtl["state"] = "restarting" if reason else f"exited ({code})"
            if reason:  # we stopped it on purpose: start again right away
                self._quick_fails = 0
                continue
            self.log(f"rtl_tcp exited with {code} after {lived:.0f} s")
            self._quick_fails = self._quick_fails + 1 if lived < QUICK_EXIT_S else 0
            if self._quick_fails >= 2:
                self.usb_reset(f"rtl_tcp failed to start {self._quick_fails} times")
            delay = min(60, 2 ** min(self._quick_fails, 6)) if self._quick_fails else 2
            self.wake.wait(delay)
            self.wake.clear()

    # ------------------------------------------------------------ health

    @staticmethod
    def _read(path, default=None):
        try:
            with open(path) as f:
                return f.read().strip()
        except OSError:
            return default

    @staticmethod
    def _run(cmd, timeout=3):
        try:
            r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
            return r.stdout.strip() or r.stderr.strip()
        except (OSError, subprocess.SubprocessError):
            return None

    def health(self) -> dict:
        throttled = self._run(["vcgencmd", "get_throttled"]) if shutil.which("vcgencmd") else None
        if throttled and "=" in throttled:
            throttled = throttled.split("=", 1)[1]
        temp = self._read("/sys/class/thermal/thermal_zone0/temp")
        mem = {}
        for line in (self._read("/proc/meminfo", "") or "").splitlines():
            k, _, v = line.partition(":")
            if k in ("MemTotal", "MemAvailable"):
                mem[k] = int(v.split()[0]) // 1024
        with self.lock:
            rtl = dict(self.rtl)
            usb = dict(self.usb)
        if rtl["started"] and rtl["running"]:
            rtl["uptime_s"] = round(time.time() - time.mktime(time.strptime(rtl["started"][:19], "%Y-%m-%dT%H:%M:%S")))
        return {
            "agent": "aether-radio", "version": VERSION, "time": now_iso(),
            "agent_uptime_s": round(time.time() - self.started_at),
            "dongle": "present" if self.dongle_present() else "absent", "usb_id": self.args.usb_id,
            "rtl_tcp": rtl, "usb": usb, "listen": {"address": self.args.bind, "port": self.args.port},
            "host": {
                "throttled": throttled,
                "temp_c": round(int(temp) / 1000, 1) if temp and temp.isdigit() else None,
                "load": [float(x) for x in (self._read("/proc/loadavg", "0 0 0") or "0 0 0").split()[:3]],
                "mem_total_mb": mem.get("MemTotal"), "mem_available_mb": mem.get("MemAvailable"),
                "pihole_ftl": self._run(["systemctl", "is-active", "pihole-FTL"]) if shutil.which("systemctl") else None,
            },
            "log": list(self.log_tail)[-10:],
        }


def make_handler(agent: Agent):
    class Handler(BaseHTTPRequestHandler):
        server_version = f"aether-radio/{VERSION}"

        def _send(self, code, obj):
            body = json.dumps(obj, indent=1).encode()
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path.split("?")[0] in ("/health", "/"):
                return self._send(200, agent.health())
            self._send(404, {"error": "not found"})

        def do_POST(self):
            path = self.path.split("?")[0]
            if path == "/reset":
                result = agent.usb_reset("requested over HTTP")
                return self._send(429 if result.startswith("skipped: the last") else 200, {"result": result})
            if path == "/restart":
                agent.stop_rtl_tcp("restart requested over HTTP")
                agent.wake.set()
                return self._send(200, {"result": "restarting rtl_tcp"})
            self._send(404, {"error": "not found"})

        def log_message(self, fmt, *a):  # requests aren't news; health is polled every few seconds
            pass

    return Handler


def main():
    ap = argparse.ArgumentParser(description="AETHER radio host agent: rtl_tcp supervisor + health API")
    ap.add_argument("--bind", default="0.0.0.0", help="address rtl_tcp and the API listen on")
    ap.add_argument("--port", type=int, default=1234, help="rtl_tcp port")
    ap.add_argument("--http-port", type=int, default=8434)
    ap.add_argument("--usb-id", default="0bda:2838", help="the dongle's vendor:product (only this is ever reset)")
    ap.add_argument("--buffers", type=int, default=64,
                    help="rtl_tcp -n: queued buffers kept for a slow client (each is 256 KiB)")
    ap.add_argument("--rtl-tcp", default="rtl_tcp", help="command to run instead of rtl_tcp (tests: the fake)")
    ap.add_argument("--idle-s", type=float, default=15, help="how often to look for a dongle when there is none")
    ap.add_argument("--assume-dongle", action="store_true", help="tests: don't look at USB, pretend it's there")
    ap.add_argument("--no-usbreset", action="store_true", help="tests: never run usbreset")
    ap.add_argument("--no-stdbuf", action="store_true")
    args = ap.parse_args()
    agent = Agent(args)
    signal.signal(signal.SIGTERM, lambda *_: (agent.stop_rtl_tcp("agent stopping"), os._exit(0)))
    threading.Thread(target=agent.supervise, daemon=True, name="supervise").start()
    srv = ThreadingHTTPServer((args.bind, args.http_port), make_handler(agent))
    agent.log(f"aether-radio {VERSION}: API on {args.bind}:{args.http_port}, rtl_tcp on port {args.port}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        agent.stop_rtl_tcp("agent stopping")


if __name__ == "__main__":
    main()
