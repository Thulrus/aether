"""ISM-band device decoding with rtl_433, plus the hotspot investigator."""

import json
import time

from ..config import tool
from ..knowledge import RTL433_METER_MODELS, meter_summary, normalize_meter
from ..util import NO_PROBE_BANDS, band_label, ism_summary
from .base import Mission, gain_args


def default_rate(freq_mhz: float) -> int:
    # rtl_433's FSK decoders at 868/915 need more bandwidth than the 250k default
    return 1_000_000 if freq_mhz > 800 else 250_000


def device_key(d: dict) -> str:
    model = d.get("model", "unknown")
    ident = d.get("id")
    if ident is None:
        for k in ("code", "address", "unit", "house_code", "serial"):
            if k in d:
                ident = d[k]
                break
    parts = ["ism", str(model), str(ident if ident is not None else "?")]
    if "channel" in d and ident is None:
        parts.append(f"ch{d['channel']}")
    return ":".join(parts)


class Rtl433Runner:
    """Parse rtl_433 JSON lines, de-duplicate repeats, store observations."""

    LEVEL_KEYS = {"rssi", "snr", "noise", "freq", "freq1", "freq2", "time", "mod"}

    def __init__(self, mission: Mission, default_freq_mhz: float):
        self.m = mission
        self.default_freq_mhz = default_freq_mhz
        self._recent: dict[str, tuple[float, str]] = {}
        self.models_seen: set[str] = set()
        self.devices_seen: set[str] = set()

    def handle_line(self, raw: bytes):
        line = raw.decode(errors="replace").strip()
        if not line.startswith("{"):
            return
        try:
            d = json.loads(line)
        except json.JSONDecodeError:
            return
        if "model" not in d:
            return
        key = device_key(d)
        fingerprint = json.dumps({k: v for k, v in d.items() if k not in self.LEVEL_KEYS}, sort_keys=True)
        now = time.time()
        prev = self._recent.get(key)
        self._recent[key] = (now, fingerprint)
        if prev and prev[1] == fingerprint and now - prev[0] < 3:
            return  # rtl_433 devices repeat each packet 2–4 times; log once
        freq = d.get("freq") or d.get("freq1") or self.default_freq_mhz
        msg_type = RTL433_METER_MODELS.get(d["model"])
        if msg_type:
            self._meter(msg_type, d, float(freq) * 1e6, now)
            return
        self.models_seen.add(d["model"])
        self.devices_seen.add(key)
        self.m.capture("ism", ism_summary(d), d, device_key=key, model=d["model"],
                       freq_hz=float(freq) * 1e6, rssi=d.get("rssi"), snr=d.get("snr"))
        self.m.set_running()

    def _meter(self, msg_type, d, freq_hz, now):
        n = normalize_meter(msg_type, d)
        if n["serial"] is None:
            return
        last_idm = self._recent.get(f"idm:{n['serial']}")
        if msg_type == "IDM":
            self._recent[f"idm:{n['serial']}"] = (now, "")
        elif msg_type == "NetIDM" and last_idm and now - last_idm[0] < 3:
            return  # same packet already decoded as IDM; NetIDM is the net-metering reading of it
        key = f"meter:{n['serial']}"
        self.models_seen.add(f"{(n['commodity'] or 'utility').title()} meter")
        self.devices_seen.add(key)
        data = {**d, "meter": n, "reading": n["reading"], "decoder": "rtl_433"}
        self.m.capture("meter", meter_summary(n), data, device_key=key,
                       model=f"{(n['commodity'] or 'utility').title()} meter", freq_hz=freq_hz,
                       rssi=d.get("rssi"), snr=d.get("snr"))
        self.m.set_running()


def rtl433_args(freqs_mhz, rate, gain, ppm, hop_s=None, device=None):
    """`device`: None for the local USB dongle, or (host, port) of an rtl_tcp server."""
    args = [tool("rtl_433"), "-F", "json", "-M", "level", "-M", "protocol", "-M", "time:iso",
            "-s", str(int(rate))]
    if device:
        args += ["-d", f"rtl_tcp:{device[0]}:{device[1]}"]
    for f in freqs_mhz:
        args += ["-f", f"{float(f):.4f}M"]
    if len(freqs_mhz) > 1 and hop_s:
        args += ["-H", str(int(hop_s))]
    args += gain_args(gain)
    if ppm:
        args += ["-p", str(ppm)]
    return args


class IsmMission(Mission):
    type = "ism"
    defaults = {"freq_mhz": 433.92, "rate": None, "gain": "auto", "hop": [], "hop_s": 60}

    def start(self):
        self.runner = None
        if not tool("rtl_433"):
            return self.fail("rtl_433 is not installed (sudo apt install rtl-433)")
        freqs = [float(f) for f in (self.params.get("hop") or [])] or [float(self.params["freq_mhz"])]
        self.freqs = freqs
        rate = self.params.get("rate") or default_rate(max(freqs))
        self.params["rate"] = rate
        self.runner = Rtl433Runner(self, freqs[0])
        p = self.spawn(rtl433_args(freqs, rate, self.params["gain"], self.ppm, self.params["hop_s"],
                                   device=self.rtl_device()))
        # when we were listening, per band: lets the vehicle timeline tell "not heard" from "not listening"
        self.listen_ids = self.ctx.store.listen_open(freqs)
        self.thread(self._read, p)
        self.thread(self._mark_running, p)

    def on_stop(self):
        self.ctx.store.listen_close(getattr(self, "listen_ids", None))

    def headline(self):
        freqs = getattr(self, "freqs", None) or [float(self.params["freq_mhz"])]
        where = " / ".join(f"{f:g}" for f in freqs) + " MHz"
        verb = "Hopping" if len(freqs) > 1 else "Listening"
        return f"{verb} for wireless sensors & remotes on {where}"

    def waiting_text(self):
        return "Waiting for a transmission. Most sensors report every 30–60 s."

    def detail(self):
        if not self.captures or not self.runner:
            return super().detail()
        n = len(self.runner.devices_seen)
        return f"{n} device{'s' * (n != 1)} heard · {self.captures} captures" + (
            f" · {self.new_devices} new" if self.new_devices else "")

    def _mark_running(self, p):
        time.sleep(2.5)
        if p.poll() is None:
            self.set_running()

    def _read(self, p):
        for raw in iter(p.stdout.readline, b""):
            self.runner.handle_line(raw)

    def quiet_line(self, line):
        return line.startswith(("rtl_433 version", "Use -h", "Registered", "Detached", "[", "_ ", "Allocating"))


class InvestigateMission(Mission):
    """Visit the most active un-probed hotspots and try rtl_433 on each."""

    type = "investigate"
    defaults = {"top_n": 5, "dwell_s": 30, "gain": "auto"}

    def start(self):
        self.current = None
        self.targets: list[dict] = []
        self.idx = 0
        self.dwell_started = None
        if not tool("rtl_433"):
            return self.fail("rtl_433 is not installed")
        self.thread(self._run)

    def public_params(self):
        return {**super().public_params(), "current_hz": self.current, "targets": self.targets}

    def headline(self):
        if self.state == "done":
            return "Hotspot Probe finished"
        if self.current:
            band = band_label(self.current) or "unknown band"
            return f"Probing hotspot {self.current / 1e6:.3f} MHz ({band}) with rtl_433"
        return "Choosing hotspots to probe…"

    def detail(self):
        if self.state == "done":
            return self.result
        if not self.targets:
            return None
        left = ""
        if self.dwell_started:
            left = f" · {max(0, float(self.params['dwell_s']) - (time.time() - self.dwell_started)):.0f} s left"
        found = sum(t["status"] == "identified" for t in self.targets)
        return f"Target {self.idx + 1} of {len(self.targets)}{left} · {found} identified so far"

    def progress(self):
        if not self.targets:
            return None
        frac = 0.0
        if self.dwell_started:
            frac = min(1.0, (time.time() - self.dwell_started) / float(self.params["dwell_s"]))
        return min(1.0, (self.idx + frac) / len(self.targets))

    def _pick(self):
        out = []
        for h in self.ctx.store.hotspots(limit=500, uninvestigated=True):
            f = h["freq_hz"]
            if not (290e6 <= f <= 930e6) or (band_label(f) in NO_PROBE_BANDS):
                continue
            out.append(h)
            if len(out) >= int(self.params["top_n"]):
                break
        return out

    def _run(self):
        picks = self._pick()
        self.set_running()
        if not picks:
            return self.finish(
                "No hotspots to probe. Probing only covers un-probed hotspots between 290 and 930 MHz, "
                "outside broadcast, cellular and aviation bands. Run a Band Survey over 300–930 MHz first.")
        self.targets = [{"freq_hz": h["freq_hz"], "band": h.get("band"), "status": "pending",
                         "identified": None} for h in picks]
        for self.idx, t in enumerate(self.targets):
            if self.stopping.is_set():
                return
            f_hz = t["freq_hz"]
            f_mhz = f_hz / 1e6
            self.current = f_hz
            t["status"] = "probing"
            self.dwell_started = time.time()
            self.ctx.status_changed()
            self.log(f"probing {f_mhz:.3f} MHz ({t['band'] or 'unknown band'}) for {self.params['dwell_s']} s")
            runner = Rtl433Runner(self, f_mhz)
            p = self.spawn(rtl433_args([f_mhz], default_rate(f_mhz), self.params["gain"], self.ppm,
                                       device=self.rtl_device()), watch=False)
            end = time.time() + float(self.params["dwell_s"])
            listen_ids = self.ctx.store.listen_open([f_mhz])
            reader = self.thread(lambda: [runner.handle_line(r) for r in iter(p.stdout.readline, b"")])
            last_tick = 0.0
            while time.time() < end and not self.stopping.is_set() and p.poll() is None:
                time.sleep(0.25)
                if time.time() - last_tick > 1:  # keep the countdown in the UI moving
                    last_tick = time.time()
                    self.ctx.status_changed()
            self._terminate(p)
            reader.join(timeout=2)
            self.ctx.store.listen_close(listen_ids)
            self.dwell_started = None
            if self.stopping.is_set():
                return
            found = sorted(runner.models_seen)
            t["status"] = "identified" if found else "nothing"
            t["identified"] = ", ".join(found) or None
            self.ctx.store.hotspot_investigated(f_hz, found)
            msg = f"identified {', '.join(found)}" if found else "nothing decodable"
            self.capture("hotspot", f"Probe {f_mhz:.3f} MHz: {msg}",
                         {"freq_hz": f_hz, "identified": found, "band": t["band"]}, freq_hz=f_hz)
            time.sleep(0.5)
        self.current = None
        n_id = sum(t["status"] == "identified" for t in self.targets)
        self.finish(f"Probed {len(self.targets)} hotspot{'s' * (len(self.targets) != 1)}: "
                    + (f"{n_id} identified" if n_id else "nothing decodable (likely voice, data or digital traffic)"))
