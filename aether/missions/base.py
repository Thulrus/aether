"""Mission base class: owns the radio while running, manages child processes."""

import os
import signal
import subprocess
import threading
import time
from collections import deque

from ..config import DATA_DIR
from ..rtltcp import connect_rtl_tcp  # noqa: F401  (moved; kept importable from here)
from ..util import now_iso

# stderr lines from the rtl tools that are noise, not news
NOISE = (
    "Found ", "Using device", "Detached kernel", "Reattached kernel", "Tuner gain",
    "Tuned to", "Sampling at", "Exact sample rate", "Allocating", "Bandwidth",
    "Sample rate set", "Tuner error set", "Setting gain", "Reading samples", "Output at",
    "Oversampling", "Buffer size", "Frequency correction", "Supported gain", "Realtek",
    "rtlsdr_demod_write_reg", "Disabled direct", "Bias-T", "Center frequency",
    "Registered", "Tuner", "R82XX", "Signal caught", "User cancel", "Waiting for",
    "Use \"-F log\"", "Consider using", "Disabling", "New defaults", "Trying conf",
    "[R82XX]", "0:  ", "rtl_433 version",
)

PIDFILE = DATA_DIR / "children.pids"
_pid_lock = threading.Lock()


def _track_pid(pid: int, add: bool):
    with _pid_lock:
        pids = set()
        if PIDFILE.exists():
            pids = {int(x) for x in PIDFILE.read_text().split() if x.isdigit()}
        (pids.add if add else pids.discard)(pid)
        PIDFILE.write_text("\n".join(map(str, sorted(pids))))


def reap_orphans(log=print):
    """Kill radio tools left behind by a previous AETHER that died without cleanup."""
    if not PIDFILE.exists():
        return
    radio_tools = ("rtl_tcp", "rtl_433", "rtl_fm", "rtl_power", "rtl_adsb", "rtlamr", "direwolf")
    for x in PIDFILE.read_text().split():
        try:
            with open(f"/proc/{int(x)}/cmdline", "rb") as f:
                cmd = f.read().split(b"\0")[0].decode(errors="replace")
        except (OSError, ValueError):
            continue
        if os.path.basename(cmd) in radio_tools:
            log(f"killing orphaned {os.path.basename(cmd)} (pid {x}) from a previous run")
            try:
                os.killpg(int(x), signal.SIGKILL)
            except OSError:
                pass
    PIDFILE.unlink(missing_ok=True)


class Mission:
    type = "base"
    defaults: dict = {}

    def __init__(self, ctx, params: dict | None):
        self.ctx = ctx
        self.params = {**self.defaults, **(params or {})}
        self.started_at = now_iso()
        self.state = "starting"
        self.error: str | None = None
        self.stopping = threading.Event()
        self.procs: list[subprocess.Popen] = []
        self.threads: list[threading.Thread] = []
        self.stderr_tail: deque = deque(maxlen=12)
        self.result: str | None = None
        self.captures = 0
        self.new_devices = 0
        self.last_capture: dict | None = None

    # ---------------------------------------------------------- lifecycle

    def start(self):
        """Launch processes/threads. Must return quickly."""
        raise NotImplementedError

    def stop(self):
        self.stopping.set()
        self.on_stop()
        for p in reversed(self.procs):  # consumers first, then the radio-owning producer
            self._terminate(p)
        for t in self.threads:
            if t is not threading.current_thread():
                t.join(timeout=4)

    def on_stop(self):
        pass

    def info(self) -> dict:
        try:
            activity = {"headline": self.headline(), "detail": self.detail(), "progress": self.progress()}
        except Exception as e:  # noqa: BLE001 — never let a status render kill the status feed
            activity = {"headline": self.type, "detail": f"(status error: {e!r})", "progress": None}
        if self.state == "done":
            activity["progress"] = 1.0
        activity.update(captures=self.captures, new_devices=self.new_devices,
                        last_capture=self.last_capture)
        return {"type": self.type, "params": self.public_params(), "started_at": self.started_at,
                "state": self.state, "error": self.error, "result": self.result, "activity": activity}

    def public_params(self) -> dict:
        return {k: v for k, v in self.params.items() if k != "then"} | (
            {"then": self.params["then"]} if self.params.get("then") else {})

    # ---------------------------------------------------------- activity (override per mission)

    def headline(self) -> str:
        return self.type

    def waiting_text(self) -> str:
        return "Waiting for the first transmission…"

    def detail(self) -> str | None:
        if self.state == "done":
            return self.result
        if not self.captures:
            return self.waiting_text()
        parts = [f"{self.captures} capture{'s' * (self.captures != 1)}"]
        if self.new_devices:
            parts.append(f"{self.new_devices} new device{'s' * (self.new_devices != 1)}")
        return " · ".join(parts)

    def progress(self) -> float | None:
        return None

    def capture(self, kind, summary, data, **kw) -> bool:
        """Store an observation and count it toward this run. Returns True if the device is new."""
        _event, is_new = self.ctx.store.record(kind, summary, data, **kw)
        self.captures += 1
        self.new_devices += int(is_new)
        self.last_capture = {"ts": now_iso(), "summary": summary, "device_key": kw.get("device_key")}
        self.ctx.status_changed()
        return is_new

    def finish(self, result: str):
        """The mission completed on its own: release the radio, report, maybe chain the next one."""
        if self.stopping.is_set():
            return
        self.result = result
        self.state = "done"
        self.log(f"done: {result}")
        for p in reversed(self.procs):
            self._terminate(p)
        self.ctx.status_changed()
        nxt = self.params.get("then")
        if isinstance(nxt, dict) and nxt.get("type"):
            def chain():
                time.sleep(0.5)
                if self.ctx.mission is self:  # nobody started something else meanwhile
                    self.ctx.start_mission(nxt["type"], nxt.get("params") or {}, from_roam=True)
            threading.Thread(target=chain, daemon=True, name="then-chain").start()

    # ---------------------------------------------------------- helpers

    def log(self, msg, level="info"):
        self.ctx.log(f"[{self.type}] {msg}", level)

    def set_running(self):
        if self.state != "running":
            self.state = "running"
            self.ctx.status_changed()

    def fail(self, msg):
        if self.stopping.is_set() or self.state == "done":
            return
        self.state, self.error = "error", msg
        self.log(msg, "error")
        self.ctx.status_changed()

    def endpoint(self, local_port: int) -> tuple[str, int, bool]:
        """(host, port, spawn_local) of the rtl_tcp to read: see aether/radio.py."""
        return self.ctx.radio.endpoint(local_port)

    def rtl_device(self):
        """(host, port) of the radio host's rtl_tcp in remote mode; None for the local dongle."""
        host, port, local = self.endpoint(0)
        return None if local else (host, port)

    @property
    def remote(self) -> bool:
        return self.ctx.radio.remote

    @property
    def ppm(self) -> int:
        return int(self.ctx.store.settings().get("ppm") or 0)

    def spawn(self, args, stdin=None, stdout=subprocess.PIPE, name=None, watch=True,
              text=True, cwd=None) -> subprocess.Popen:
        name = name or os.path.basename(args[0])
        self.log(f"exec {' '.join(str(a) for a in args)}")
        p = subprocess.Popen(
            [str(a) for a in args], stdin=stdin, stdout=stdout, stderr=subprocess.PIPE,
            start_new_session=True, text=False, bufsize=0, cwd=cwd)
        self.procs.append(p)
        _track_pid(p.pid, True)
        self.thread(self._pump_stderr, p, name)
        if watch:
            self.thread(self._watch, p, name)
        return p

    def thread(self, fn, *args) -> threading.Thread:
        t = threading.Thread(target=self._guard, args=(fn, *args), daemon=True,
                             name=f"{self.type}-{getattr(fn, '__name__', 'fn')}")
        self.threads.append(t)
        t.start()
        return t

    def _guard(self, fn, *args):
        try:
            fn(*args)
        except Exception as e:  # noqa: BLE001 — surface any worker crash in the UI
            if not self.stopping.is_set():
                import traceback
                traceback.print_exc()
                self.fail(f"{getattr(fn, '__name__', 'worker')} crashed: {e!r}")

    def _pump_stderr(self, p, name):
        for raw in iter(p.stderr.readline, b""):
            line = raw.decode(errors="replace").strip()
            if not line:
                continue
            self.stderr_tail.append(line)
            if "usb_claim_interface" in line or "Failed to open" in line or "No supported devices" in line:
                self.fail(f"{name}: cannot open the SDR ({line}). Is another program using it?")
            elif not line.startswith(NOISE) and not self.quiet_line(line):
                self.log(f"{name}: {line}")

    def quiet_line(self, line: str) -> bool:
        return False

    def _watch(self, p, name):
        code = p.wait()
        if not self.stopping.is_set() and self.state != "done":
            tail = " | ".join(list(self.stderr_tail)[-3:])
            self.fail(f"{name} exited unexpectedly (code {code}). {tail}")

    @staticmethod
    def _terminate(p: subprocess.Popen):
        Mission._kill(p)
        _track_pid(p.pid, False)

    @staticmethod
    def _kill(p: subprocess.Popen):
        if p.poll() is not None:
            return
        try:
            os.killpg(p.pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            p.wait(timeout=3)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            p.wait(timeout=2)

    def wait_for_port(self, port, timeout=8.0) -> bool:
        """Wait until something LISTENs on 127.0.0.1:port.

        Checked passively via /proc/net/tcp so we never steal rtl_tcp's single client slot.
        """
        needle = f":{port:04X} "
        deadline = time.time() + timeout
        while time.time() < deadline and not self.stopping.is_set():
            try:
                with open("/proc/net/tcp") as f:
                    for line in f.read().upper().splitlines()[1:]:
                        cols = line.split()
                        if len(cols) > 3 and cols[1].endswith(needle.strip()) and cols[3] == "0A":
                            return True
            except OSError:
                pass
            if any(p.poll() is not None for p in self.procs):
                return False
            time.sleep(0.1)
        return False


def gain_args(gain, flag="-g"):
    if gain in (None, "", "auto"):
        return []
    return [flag, str(gain)]
