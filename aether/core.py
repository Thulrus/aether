"""Application context: mission manager, roam (autonomous) scheduler, status."""

import glob
import threading
import time

from .bus import Bus
from .flightinfo import FlightInfo
from .missions import MISSIONS
from .missions.base import reap_orphans
from .spurs import SpurMask
from .store import Store
from .util import now_iso

RTL_USB_IDS = {("0bda", "2838"), ("0bda", "2832")}


def radio_present() -> bool:
    for d in glob.glob("/sys/bus/usb/devices/*"):
        try:
            with open(f"{d}/idVendor") as v, open(f"{d}/idProduct") as p:
                if (v.read().strip(), p.read().strip()) in RTL_USB_IDS:
                    return True
        except OSError:
            continue
    return False


DEFAULT_ROAM = [
    {"type": "ism", "params": {"freq_mhz": 433.92}, "duration_s": 240, "enabled": True},
    {"type": "ism", "params": {"freq_mhz": 315.0}, "duration_s": 90, "enabled": True},
    {"type": "ism", "params": {"freq_mhz": 915.0}, "duration_s": 120, "enabled": True},
    {"type": "meters", "params": {}, "duration_s": 120, "enabled": True},
    {"type": "sweep", "params": {"start_mhz": 88, "stop_mhz": 1000, "bin_khz": 50, "passes": 3},
     "duration_s": 150, "enabled": True},
    {"type": "investigate", "params": {"top_n": 3, "dwell_s": 25}, "duration_s": 90, "enabled": True},
    {"type": "adsb", "params": {}, "duration_s": 180, "enabled": True},
    {"type": "aprs", "params": {}, "duration_s": 180, "enabled": True},
]


class App:
    def __init__(self):
        self.bus = Bus()
        self.store = Store(self.bus)
        # this dongle's fixed spurs at 2.4 Msps. The rtl_tcp path (Live Spectrum) shows spurs that the
        # direct librtlsdr path (Band Survey) does not, so each path learns its own mask.
        self.spurs = SpurMask(self.store, path="tcp")
        self.spurs_direct = SpurMask(self.store, path="direct")
        self.flightinfo = FlightInfo(self.store, enabled=lambda: self.store.settings().get("online_lookup", True))
        self.lock = threading.RLock()
        self.mission = None
        self.roam = Roam(self)
        self._dirty = threading.Event()
        self._counts = (0.0, None)
        reap_orphans(lambda m: self.log(m, "warn"))

    def resume(self):
        """Called once the server is up: re-engage Roam if it was engaged when we last stopped."""
        if self.store.get_json("roam_running"):
            self.log("ROAM was engaged before the restart, so re-engaging")
            self.roam.start()

    # ------------------------------------------------------------ logging / status

    def log(self, msg, level="info"):
        entry = {"ts": now_iso(), "level": level, "msg": msg}
        print(f"{entry['ts']} {level.upper():5} {msg}", flush=True)
        self.bus.recent_logs.append(entry)
        self.bus.emit("log", entry)

    def status_changed(self):
        self._dirty.set()

    def take_dirty(self) -> bool:
        was = self._dirty.is_set()
        self._dirty.clear()
        return was

    def counts(self):
        t, c = self._counts
        if c is None or time.time() - t > 2:
            c = self.store.counts()
            self._counts = (time.time(), c)
        return c

    def status(self) -> dict:
        self.store.flush()
        m = self.mission
        rec = {"active": False, "name": None, "bytes": 0}
        if m is not None and hasattr(m, "recording_info"):
            rec = m.recording_info()
        return {
            "radio": {"present": radio_present(), "name": "RTL2832U / R820T (NESDR SMArTee)"},
            "mission": m.info() if m else None,
            "roam": self.roam.brief(),
            "recording": rec,
            "counts": self.counts(),
            "server_time": now_iso(),
        }

    # ------------------------------------------------------------ missions

    def start_mission(self, mtype: str, params: dict | None = None, from_roam=False):
        if mtype not in MISSIONS:
            raise KeyError(mtype)
        if not from_roam and self.roam.running:
            self.roam.stop(stop_mission=False)
        with self.lock:
            self._stop_current()
            m = MISSIONS[mtype](self, params or {})
            self.mission = m
            self.log(f"mission start: {mtype} {m.params}")
            m.start()
        self.status_changed()
        return m

    def stop_mission(self):
        if self.roam.running:
            self.roam.stop(stop_mission=False)
        with self.lock:
            self._stop_current()
        self.status_changed()

    def _stop_current(self):
        m, self.mission = self.mission, None
        if m is not None:
            self.log(f"mission stop: {m.type}")
            m.stop()
            time.sleep(0.6)  # let libusb release the dongle before the next tool opens it

    def shutdown(self):
        self.shutting_down = True
        self.roam.stop()
        with self.lock:
            self._stop_current()
        self.store.close()


class Roam:
    """Autonomous mode: cycle through a playlist of missions forever."""

    def __init__(self, app: App):
        self.app = app
        self.steps = app.store.get_json("roam_steps") or [dict(s) for s in DEFAULT_ROAM]
        self.running = False
        self.step_index = None
        self.step_started_at = None
        self.step_ends_at = None
        self.cycle = 0
        self.results: list = [None] * len(self.steps)  # last-run outcome per step
        self._stop = threading.Event()
        self._thread = None

    def brief(self):
        return {"running": self.running, "step_index": self.step_index,
                "step_started_at": self.step_started_at, "step_ends_at": self.step_ends_at,
                "cycle": self.cycle}

    def config(self):
        return {"steps": self.steps, "results": self.results, "next_index": self._next_index(),
                **self.brief()}

    def _next_index(self):
        enabled = [i for i, s in enumerate(self.steps) if s.get("enabled", True)]
        if not self.running or not enabled:
            return None
        later = [i for i in enabled if self.step_index is not None and i > self.step_index]
        return later[0] if later else enabled[0]

    def set_steps(self, steps: list):
        clean = []
        for s in steps:
            if s.get("type") not in MISSIONS:
                raise ValueError(f"unknown mission type {s.get('type')!r}")
            clean.append({"type": s["type"], "params": dict(s.get("params") or {}),
                          "duration_s": max(10, int(s.get("duration_s") or 60)),
                          "enabled": bool(s.get("enabled", True))})
        if len(clean) != len(self.steps):
            self.results = [None] * len(clean)
        self.steps = clean
        self.app.store.put_json("roam_steps", clean)
        self._emit()

    def reset_default(self):
        self.set_steps([dict(s) for s in DEFAULT_ROAM])

    def _emit(self):
        self.app.bus.emit("roam", self.config())
        self.app.status_changed()

    def start(self):
        if self.running:
            return
        self._stop.clear()
        self.running = True
        self.cycle = 0
        self._thread = threading.Thread(target=self._run, daemon=True, name="roam")
        self._thread.start()
        self.app.store.put_json("roam_running", True)
        self.app.log("ROAM: autonomous mode engaged")
        self._emit()

    def stop(self, stop_mission=True):
        if not self.running:
            return
        self._stop.set()
        if self._thread and self._thread is not threading.current_thread():
            self._thread.join(timeout=15)
        self.running = False
        self.step_index = self.step_started_at = self.step_ends_at = None
        if not getattr(self.app, "shutting_down", False):  # a server restart keeps roam engaged
            self.app.store.put_json("roam_running", False)
        self.app.log("ROAM: autonomous mode disengaged")
        if stop_mission:
            with self.app.lock:
                self.app._stop_current()
        self._emit()

    def _run(self):
        while not self._stop.is_set():
            enabled = [i for i, s in enumerate(self.steps) if s.get("enabled", True)]
            if not enabled:
                self.app.log("ROAM: no enabled steps", "warn")
                break
            for i in enabled:
                if self._stop.is_set():
                    return
                if i >= len(self.steps):
                    break
                step = self.steps[i]
                self.step_index = i
                self.step_started_at = now_iso()
                end = time.time() + step["duration_s"]
                self.step_ends_at = time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(end))
                self.step_ends_at = self.step_ends_at[:-2] + ":" + self.step_ends_at[-2:]
                self.app.log(f"ROAM: step {i + 1}/{len(self.steps)} {step['type']} for {step['duration_s']} s")
                m = None
                try:
                    m = self.app.start_mission(step["type"], step.get("params"), from_roam=True)
                except Exception as e:  # noqa: BLE001
                    self.app.log(f"ROAM: step failed to start: {e!r}", "error")
                self._emit()
                error_since = None
                while time.time() < end and not self._stop.wait(0.5):
                    if m is None or self.app.mission is not m:
                        break  # someone replaced the mission
                    if m.state == "done":
                        self.app.log(f"ROAM: step {i + 1} finished early: {m.result}")
                        break
                    if m.state == "error":
                        error_since = error_since or time.time()
                        if time.time() - error_since > 5:
                            break
                if i < len(self.results):
                    self.results[i] = {
                        "captures": m.captures if m else 0, "new_devices": m.new_devices if m else 0,
                        "started_at": self.step_started_at, "ended_at": now_iso(),
                        "state": m.state if m else "error", "result": m.result if m else None,
                        "error": m.error if m else "failed to start"}
            self.cycle += 1
            self._emit()
        self.running = False
        self.step_index = None
