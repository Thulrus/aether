"""Where the radio is: a dongle on this machine, or rtl_tcp on a radio host on the LAN.

Setting `radio` = {mode: "local" | "remote", host, port, agent_port}. In remote mode the radio host runs
rtl_tcp (`port`, IQ samples) and the aether-radio agent (`agent_port`, HTTP health and USB reset; see
radio/aether_radio.py). Every mission asks `endpoint()` how to reach the samples, so the choice lives here.

Health is polled in the background and cached: the status feed renders every ~2 s and must never wait
on the network.
"""

import glob
import json
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request

DEFAULTS = {"mode": "local", "host": None, "port": 1234, "agent_port": 8434}
POLL_S = 5.0
USB_IDS = {("0bda", "2838"), ("0bda", "2832")}
DONGLE_NAME = "RTL2832U / R820T (NESDR SMArTee)"


def local_usb_id() -> str | None:
    for d in glob.glob("/sys/bus/usb/devices/*"):
        try:
            with open(f"{d}/idVendor") as v, open(f"{d}/idProduct") as p:
                vp = (v.read().strip(), p.read().strip())
        except OSError:
            continue
        if vp in USB_IDS:
            return ":".join(vp)
    return None


class RadioError(RuntimeError):
    pass


class Radio:
    def __init__(self, store, log):
        self.store = store
        self.log = log
        self._health: dict | None = None
        self._health_at = 0.0
        self._last_reset = 0.0
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._was_ok = None
        threading.Thread(target=self._poller, daemon=True, name="radio-health").start()

    # ------------------------------------------------------------ settings

    def settings(self) -> dict:
        return {**DEFAULTS, **(self.store.get_json("radio") or {})}

    def put_settings(self, patch: dict) -> dict:
        cur = self.settings()
        for k in DEFAULTS:
            if k in patch:
                cur[k] = patch[k]
        if cur["mode"] not in ("local", "remote"):
            raise ValueError("mode must be 'local' or 'remote'")
        if cur["mode"] == "remote" and not cur["host"]:
            raise ValueError("remote mode needs a host")
        for k in ("port", "agent_port"):
            if cur[k] is not None:
                cur[k] = int(cur[k])
                if not 0 < cur[k] < 65536:
                    raise ValueError(f"{k} out of range")
        cur["host"] = str(cur["host"]).strip() if cur["host"] else None
        self.store.put_json("radio", cur)
        with self._lock:
            self._health = None
        self._wake.set()
        self.log(f"radio set to {self.describe(cur)}")
        return cur

    @property
    def remote(self) -> bool:
        return self.settings()["mode"] == "remote"

    @staticmethod
    def describe(s: dict) -> str:
        return f"remote ({s['host']}:{s['port']})" if s["mode"] == "remote" else "local (USB)"

    def endpoint(self, local_port: int) -> tuple[str, int, bool]:
        """(host, port, spawn_local): where rtl_tcp is, and whether the mission must start it itself."""
        s = self.settings()
        if s["mode"] == "remote":
            return s["host"], int(s["port"]), False
        return "127.0.0.1", local_port, True

    # ------------------------------------------------------------ health

    def _agent(self, path: str, method="GET", timeout=3.0) -> dict:
        s = self.settings()
        if not s.get("agent_port"):
            raise RadioError("no agent port configured")
        url = f"http://{s['host']}:{s['agent_port']}{path}"
        req = urllib.request.Request(url, method=method, data=b"" if method == "POST" else None)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            raise RadioError(f"radio agent answered {e.code} for {path}") from e
        except (OSError, ValueError) as e:
            reason = getattr(e, "reason", None) or e
            raise RadioError(f"radio host {s['host']} not answering ({reason})") from e

    def _probe(self) -> dict:
        s = self.settings()
        now = time.time()
        if s["mode"] == "local":
            vid = local_usb_id()
            return {"mode": "local", "ok": vid is not None, "reachable": True, "present": vid is not None,
                    "usb_id": vid, "error": None if vid else "no RTL-SDR on USB", "checked": now}
        out = {"mode": "remote", "host": s["host"], "port": s["port"], "checked": now}
        if not s.get("agent_port"):
            return {**out, "ok": True, "reachable": None, "present": None, "error": None, "agent": None}
        try:
            h = self._agent("/health")
        except RadioError as e:
            return {**out, "ok": False, "reachable": False, "present": None, "error": str(e), "agent": None}
        present = h.get("dongle") == "present"
        rtl = h.get("rtl_tcp") or {}
        err = None
        if not present:
            err = "no dongle on the radio host"
        elif not rtl.get("running"):
            err = "rtl_tcp is not running on the radio host" + (f" ({rtl['state']})" if rtl.get("state") else "")
        return {**out, "ok": err is None, "reachable": True, "present": present, "error": err, "agent": h}

    def health(self, max_age=POLL_S * 2) -> dict:
        with self._lock:
            h, at = self._health, self._health_at
        if h is not None and time.time() - at <= max_age:
            return h
        return self.refresh()

    def refresh(self) -> dict:
        h = self._probe()
        with self._lock:
            self._health, self._health_at = h, time.time()
        if h["mode"] == "remote" and h["ok"] != self._was_ok:
            if self._was_ok is not None or not h["ok"]:
                self.log(f"radio host: {'OK' if h['ok'] else h['error']}", "info" if h["ok"] else "warn")
            self._was_ok = h["ok"]
        return h

    def _poller(self):
        while True:
            try:
                self.refresh()
            except Exception as e:  # noqa: BLE001 — never let the poller die
                self.log(f"radio health check failed: {e!r}", "warn")
            self._wake.wait(POLL_S)
            self._wake.clear()

    def status(self) -> dict:
        """The `radio` block of /api/status. Cheap: only cached values."""
        with self._lock:
            h = self._health
        s = self.settings()
        if s["mode"] == "local":
            vid = local_usb_id()
            return {"present": vid is not None, "name": DONGLE_NAME, "mode": "local", "reachable": True,
                    "error": None}
        if h is None or h.get("mode") != "remote":
            return {"present": False, "name": DONGLE_NAME, "mode": "remote", "host": s["host"],
                    "reachable": None, "error": "checking…"}
        a = h.get("agent") or {}
        return {"present": bool(h.get("present")), "name": DONGLE_NAME, "mode": "remote", "host": s["host"],
                "reachable": h.get("reachable"), "error": h.get("error"),
                "client": (a.get("rtl_tcp") or {}).get("client")}

    def check(self) -> None:
        """Before a mission starts: raise RadioError with a plain message if the radio can't be used."""
        if not self.remote:
            return
        h = self.refresh()
        if not h["ok"]:
            raise RadioError(h["error"])

    # ------------------------------------------------------------ recovery

    def usb_reset(self) -> str | None:
        """Re-plug the dongle in software, at most once a minute. Returns what happened, or None."""
        if time.time() - self._last_reset < 60:
            return None
        if self.remote:
            self._last_reset = time.time()
            try:
                r = self._agent("/reset", method="POST", timeout=20)
            except RadioError as e:
                return f"radio agent reset failed: {e}"
            time.sleep(1.0)
            self._wake.set()
            return f"radio agent reset: {r.get('result') or r}"
        vid = local_usb_id()
        if not vid or not shutil.which("usbreset"):
            return None
        self._last_reset = time.time()
        r = subprocess.run(["usbreset", vid], capture_output=True, text=True, timeout=10)
        time.sleep(1.5)  # let it re-enumerate
        return f"usbreset: {(r.stdout + r.stderr).strip() or r.returncode}"
