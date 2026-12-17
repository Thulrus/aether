"""Application context: mission manager, roam (autonomous) scheduler, status."""

import json
import threading
import time

from .bus import Bus
from .camera import Camera
from .flightinfo import FlightInfo
from .homeassistant import HomeAssistant
from .missions import MISSIONS
from .missions.base import reap_orphans
from .radio import Radio, RadioError
from .spurs import SpurMask
from .store import Store
from .utility import Utility
from .util import clock_hm, now_iso

# A dongle can wedge so every tool that opens it fails on its first register write (libusb -9), and it
# stays that way until it is re-plugged (seen 2026-12-16 after back-to-back restarts). rtlamr shows it
# as a read timeout from rtl_tcp. A USB reset clears it.
WEDGE_SIGNS = ("rtlsdr_demod_write_reg failed with -9", "i/o timeout")

# Roam waits this long before retrying a step after repeated failures (radio host away, dongle unplugged).
BACKOFF_S = (10, 20, 40, 80, 160, 300)


def mission_wedged(m) -> bool:
    return m.state == "error" and any(s in (m.error or "") for s in WEDGE_SIGNS)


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

# Focus: Roam narrowed to one subject until further notice (or for a while, then back to the full playlist).
# A one-step focus keeps its mission running without the restart gap a playlist step normally has.
FOCUSES = [
    {"id": "cars", "name": "Cars", "icon": "🚗", "results": "#devices?kind=vehicles",
     "blurb": "Tire-pressure sensors and key fobs on 315 MHz, without a break, so the vehicle timeline "
              "sees a car leave or arrive within a minute or two.",
     "steps": [{"type": "ism", "params": {"freq_mhz": 315.0}, "duration_s": 600}]},
    {"id": "weather", "name": "Weather", "icon": "🌡", "results": "#devices?kind=ism",
     "blurb": "Home weather stations and thermometers on 433.92 MHz, every reading they send.",
     "steps": [{"type": "ism", "params": {"freq_mhz": 433.92}, "duration_s": 600}]},
    {"id": "meters", "name": "Utility meters", "icon": "ϟ", "results": "#devices?kind=meter",
     "blurb": "Electric, gas and water meter readings on 915 MHz, continuously.",
     # rtl_433, not rtlamr: at 915 MHz it hears ~90 meters (SCM, SCM+, IDM and Neptune R900) where
     # rtlamr at 912.6 MHz heard 12. 2.4 Msps catches ~30% more meters than 1 Msps (A/B, 2026-12-16).
     "steps": [{"type": "ism", "params": {"freq_mhz": 915.0, "rate": 2_400_000}, "duration_s": 600}]},
    {"id": "aircraft", "name": "Aircraft", "icon": "✈", "results": "#map",
     "blurb": "ADS-B on 1090 MHz: every plane in range, with smooth tracks on the map.",
     "steps": [{"type": "adsb", "params": {}, "duration_s": 600}]},
    {"id": "aprs", "name": "Ham / APRS", "icon": "📡", "results": "#map",
     "blurb": "APRS packet beacons on 144.39 MHz: ham stations, weather posts and trackers.",
     "steps": [{"type": "aprs", "params": {}, "duration_s": 600}]},
]
FOCUS_BY_ID = {f["id"]: f for f in FOCUSES}


class App:
    def __init__(self):
        self.bus = Bus()
        self.store = Store(self.bus)
        # this dongle's fixed spurs at 2.4 Msps. The rtl_tcp path (Live Spectrum) shows spurs that the
        # direct librtlsdr path (Band Survey) does not, so each path learns its own mask.
        self.spurs = SpurMask(self.store, path="tcp")
        self.spurs_direct = SpurMask(self.store, path="direct")
        self.flightinfo = FlightInfo(self.store, enabled=lambda: self.store.settings().get("online_lookup", True))
        self.camera = self.store.camera = Camera(self.store)
        self.ha = HomeAssistant(self.store)
        self.utility = self.store.utility = Utility(self.store, self.ha)
        self.lock = threading.RLock()
        self.mission = None
        self.roam = Roam(self)
        self._dirty = threading.Event()
        self._counts = (0.0, None)
        self.radio = Radio(self.store, self.log)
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
            "radio": self.radio.status(),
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
            try:
                self.radio.check()
            except RadioError as e:
                m.radio_down = True
                m.fail(f"{e}. The mission will not start until the radio host answers.")
            else:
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
            if mission_wedged(m):
                self._usb_reset()

    def _usb_reset(self):
        """Re-plug the dongle in software (locally, or via the radio agent); at most once a minute."""
        msg = self.radio.usb_reset()
        if msg:
            self.log(f"the radio stopped responding (libusb -9), so its USB connection was reset. {msg}", "warn")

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
        self._step_sig: tuple = (None, None)
        self.failures = 0  # consecutive steps that ended in an error
        self.radio_down = False  # the last failure was the radio host not answering
        # {"id", "until": epoch or None, "started_at"}; kept in settings so a restart resumes it
        self.focus: dict | None = None
        saved = app.store.get_json("roam_focus")
        if saved and saved.get("id") in FOCUS_BY_ID and (not saved.get("until") or saved["until"] > time.time()):
            self.focus = saved

    def focus_info(self):
        if not self.focus:
            return None
        f = FOCUS_BY_ID[self.focus["id"]]
        return {**{k: f[k] for k in ("id", "name", "icon", "results", "blurb")}, "steps": f["steps"],
                "until": self.focus.get("until"), "started_at": self.focus.get("started_at")}

    def active_steps(self) -> list:
        return FOCUS_BY_ID[self.focus["id"]]["steps"] if self.focus else self.steps

    def brief(self):
        return {"running": self.running, "step_index": self.step_index,
                "step_started_at": self.step_started_at, "step_ends_at": self.step_ends_at,
                "cycle": self.cycle, "focus": self.focus_info() if self.running else None}

    def config(self):
        return {"steps": self.steps, "results": self.results, "next_index": self._next_index(),
                "focuses": [{k: f[k] for k in ("id", "name", "icon", "results", "blurb", "steps")} for f in FOCUSES],
                **self.brief()}

    def _next_index(self):
        steps = self.active_steps()
        enabled = [i for i, s in enumerate(steps) if s.get("enabled", True)]
        if not self.running or not enabled:
            return None
        later = [i for i in enabled if self.step_index is not None and i > self.step_index]
        return later[0] if later else enabled[0]

    @staticmethod
    def _sig(step) -> str:
        return json.dumps([step["type"], step.get("params") or {}], sort_keys=True)

    def _reuse(self, step):
        """The running mission, if Roam started it for an identical step and it is still healthy."""
        sig, m = self._step_sig
        cur = self.app.mission
        if cur is not None and cur is m and sig == self._sig(step) and cur.state in ("running", "starting"):
            return cur
        return None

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

    def start(self, focus: str | None = None, minutes: float | None = None):
        """Engage Roam: the full playlist, or with `focus` one subject (for `minutes`, else until stopped).
        Switching between the playlist and a focus keeps the current mission if the next step wants it too.
        With no arguments while not running, a focus saved before a restart is resumed."""
        if focus is not None and focus not in FOCUS_BY_ID:
            raise KeyError(focus)
        resuming = focus is None and minutes is None and not self.running and self.focus is not None
        if not resuming:
            if self.running and focus is None and self.focus is None:
                return
            self.focus = {"id": focus, "until": time.time() + minutes * 60 if minutes else None,
                          "started_at": now_iso()} if focus else None
        if self.running:
            self._halt()
        self.app.store.put_json("roam_focus", self.focus)
        self._stop.clear()
        self.running = True
        self.cycle = 0
        self._thread = threading.Thread(target=self._run, daemon=True, name="roam")
        self._thread.start()
        self.app.store.put_json("roam_running", True)
        if self.focus:
            f = FOCUS_BY_ID[self.focus["id"]]
            until = self.focus.get("until")
            self.app.log(f"ROAM: focus on {f['name']} " + (
                f"until {clock_hm(*time.localtime(until)[3:5], self.app.store.settings()['hour12'])}, then the full playlist" if until
                else "until further notice"))
        else:
            self.app.log("ROAM: autonomous mode engaged")
        self._emit()

    def _halt(self):
        self._stop.set()
        if self._thread and self._thread is not threading.current_thread():
            self._thread.join(timeout=15)
        self.running = False
        self.step_index = self.step_started_at = self.step_ends_at = None

    def stop(self, stop_mission=True):
        if not self.running:
            return
        self._halt()
        if not getattr(self.app, "shutting_down", False):  # a server restart keeps roam (and its focus) engaged
            self.app.store.put_json("roam_running", False)
            self.focus = None
            self.app.store.put_json("roam_focus", None)
        self.app.log("ROAM: autonomous mode disengaged")
        if stop_mission:
            with self.app.lock:
                self.app._stop_current()
        self._emit()

    def _focus_expired(self) -> bool:
        until = (self.focus or {}).get("until")
        if until and time.time() >= until:
            self.app.log(f"ROAM: focus on {FOCUS_BY_ID[self.focus['id']]['name']} ended, back to the full playlist")
            self.focus = None
            self.app.store.put_json("roam_focus", None)
            self._emit()
            return True
        return False

    def _run(self):
        while not self._stop.is_set():
            steps = self.active_steps()
            focused = self.focus is not None
            enabled = [i for i, s in enumerate(steps) if s.get("enabled", True)]
            if not enabled:
                self.app.log("ROAM: no enabled steps", "warn")
                break
            for i in enabled:
                if self._stop.is_set():
                    return
                if i >= len(steps) or focused != (self.focus is not None):
                    break
                step = steps[i]
                self.step_index = i
                self.step_started_at = now_iso()
                end = time.time() + step["duration_s"]
                self.step_ends_at = time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime(end))
                self.step_ends_at = self.step_ends_at[:-2] + ":" + self.step_ends_at[-2:]
                m = self._reuse(step)
                if m is None and self.failures >= 2:
                    wait = BACKOFF_S[min(self.failures - 2, len(BACKOFF_S) - 1)]
                    self.app.log(f"ROAM: {self.failures} steps failed in a row, so waiting {wait} s before the next",
                                 "warn")
                    until = time.time() + wait
                    while time.time() < until:  # the radio host coming back ends the wait early
                        if self.radio_down and self.app.radio.health(max_age=0).get("ok"):
                            self.app.log("ROAM: the radio host is back")
                            break
                        if self._stop.wait(min(5.0, max(0.0, until - time.time()))):
                            return
                if m is None:
                    self.app.log(f"ROAM: step {i + 1}/{len(steps)} {step['type']} for {step['duration_s']} s")
                    try:
                        m = self.app.start_mission(step["type"], step.get("params"), from_roam=True)
                    except Exception as e:  # noqa: BLE001
                        self.app.log(f"ROAM: step failed to start: {e!r}", "error")
                    self._step_sig = (self._sig(step), m)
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
                    if focused and self._focus_expired():
                        break
                if m is not None and m.state in ("running", "done"):
                    self.failures, self.radio_down = 0, False
                elif m is None or m.state == "error":
                    self.failures += 1
                    self.radio_down = bool(getattr(m, "radio_down", False))
                if not focused and i < len(self.results):
                    self.results[i] = {
                        "captures": m.captures if m else 0, "new_devices": m.new_devices if m else 0,
                        "started_at": self.step_started_at, "ended_at": now_iso(),
                        "state": m.state if m else "error", "result": m.result if m else None,
                        "error": m.error if m else "failed to start"}
            self.cycle += 1
            self._emit()
        self.running = False
        self.step_index = None
