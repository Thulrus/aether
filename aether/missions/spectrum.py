"""Live spectrum/waterfall + audio demodulation + IQ recording, driven over rtl_tcp."""

import socket
import struct
import subprocess
import threading
import time

import numpy as np

from ..config import IQ_DIR, RECORD_LIMIT_BYTES, RTL_TCP_PORT_SPECTRUM, tool
from ..dsp import AUDIO_RATE, Demodulator, Spectrum, coerce_rate, u8_to_complex
from ..util import band_label, now_iso
from ..knowledge import identify_freq
from ..rtltcp import CMD_FREQ, CMD_GAIN, CMD_GAIN_MODE, CMD_RATE, RtlTcpClient
from .base import Mission

FPS = 20
TUNER_MIN, TUNER_MAX = 24_000_000, 1_766_000_000
SCAN_USABLE = 0.8  # fraction of the span searched per view (edges roll off)


class SpectrumMission(Mission):
    type = "spectrum"
    defaults = {"center_hz": 433_920_000, "rate": 2_400_000, "gain": "auto", "demod": "off",
                "offset_hz": 0, "bandwidth_hz": 12_500, "squelch_db": None, "volume": 1.0}
    TUNABLE = set(defaults)

    def start(self):
        self.params["rate"] = coerce_rate(self.params["rate"])
        self.params["center_hz"] = int(self.params["center_hz"])
        self.cfg_lock = threading.Lock()
        self.cfg_version = 0
        self.sock: socket.socket | None = None
        self.signal_db = None
        self.rec_file = None
        self.rec_name = None
        self.rec_bytes = 0
        self.skip_chunks = 0
        self.noise_db = None
        self.scan = {"mode": None, "state": "idle", "lo_hz": None, "hi_hz": None, "threshold_db": 12.0,
                     "dwell_s": 10.0, "hang_s": 2.0, "current_hz": None, "hit": None, "hits": [],
                     "skipped": [], "last_result": None}
        self._scan_rt = {}  # runtime-only scan state (direction, cursor, timers)
        self._scan_buckets: set[int] = set()
        self._spur_seen_center = None
        host, port, local = self.endpoint(RTL_TCP_PORT_SPECTRUM)
        if local:
            self.spawn([tool("rtl_tcp"), "-a", "127.0.0.1", "-p", port, "-f", self.params["center_hz"],
                        "-s", self.params["rate"], "-P", self.ppm, "-b", "8", "-n", "500"],
                       stdout=subprocess.DEVNULL, name="rtl_tcp")
        self.thread(self._run, host, port, local)

    def public_params(self):
        sc = dict(self.scan)
        rt = self._scan_rt
        if sc["state"] == "holding" and rt.get("hold_start"):
            sc["hold_remaining_s"] = round(max(0.0, sc["dwell_s"] - (time.time() - rt["hold_start"])), 1)
        return {**super().public_params(),
                "signal_db": None if self.signal_db is None else round(self.signal_db, 1),
                "noise_db": None if self.noise_db is None else round(self.noise_db, 1),
                "scan": sc}

    def tuned_hz(self):
        return int(self.params["center_hz"] + float(self.params["offset_hz"] or 0))

    def headline(self):
        sc = self.scan
        if sc["mode"] and sc["state"] == "searching":
            what = "Seeking" if sc["mode"] == "seek" else "Scanning"
            return (f"{what} {sc['lo_hz'] / 1e6:.1f}–{sc['hi_hz'] / 1e6:.1f} MHz for signals · "
                    f"now at {(sc['current_hz'] or self.params['center_hz']) / 1e6:.1f} MHz")
        if sc["mode"] == "scan" and sc["state"] == "holding" and sc["hit"]:
            return f"Scanner holding on {sc['hit']['freq_hz'] / 1e6:.4f} MHz"
        demod = self.params["demod"]
        how = f"listening in {demod.upper()}" if demod != "off" else "watching (audio off)"
        return f"Live Spectrum at {self.tuned_hz() / 1e6:.4f} MHz, {how}"

    def detail(self):
        parts = []
        band = band_label(self.tuned_hz())
        if band:
            parts.append(band)
        if self.signal_db is not None and self.noise_db is not None:
            parts.append(f"signal {self.signal_db - self.noise_db:+.0f} dB over noise")
        if self.scan["hits"]:
            parts.append(f"{len(self.scan['hits'])} scanner hits")
        if self.scan["last_result"] and not self.scan["mode"]:
            parts.append(self.scan["last_result"])
        return " · ".join(parts) or None

    # ------------------------------------------------------------ seek / scan

    def scan_cmd(self, body: dict):
        action = body.get("action")
        sc, rt = self.scan, self._scan_rt
        rate = self.params["rate"]
        bw = float(self.params["bandwidth_hz"] or 12_500)
        tuned = self.tuned_hz()
        if action == "stop":
            sc.update(mode=None, state="idle", last_result="Stopped")
            return
        if action == "skip":
            if sc["hit"]:
                sc["skipped"] = (sc["skipped"] + [sc["hit"]["freq_hz"]])[-200:]
                rt["cursor"] = sc["hit"]["freq_hz"] + max(bw, 25_000)
            if sc["mode"]:
                sc["state"] = "searching"
            return
        for k in ("threshold_db", "dwell_s", "hang_s"):
            if body.get(k) is not None:
                sc[k] = float(body[k])
        if action in ("seek_up", "seek_down"):
            lo = int(body.get("lo_hz") or TUNER_MIN)
            hi = int(body.get("hi_hz") or TUNER_MAX)
            direction = 1 if action == "seek_up" else -1
            mode = "seek"
        elif action == "scan":
            c = self.params["center_hz"]
            lo = int(body.get("lo_hz") or c - 10_000_000)
            hi = int(body.get("hi_hz") or c + 10_000_000)
            direction, mode = 1, "scan"
        else:
            raise ValueError(f"unknown scan action {action!r}")
        lo, hi = max(TUNER_MIN, min(lo, hi)), min(TUNER_MAX, max(lo, hi))
        if hi - lo < 50_000:
            raise ValueError("scan range is too small")
        cursor = tuned + direction * max(bw, 50_000)  # step past the signal we're sitting on
        if not (lo <= cursor <= hi):
            cursor = lo if direction > 0 else hi
        rt.clear()
        rt.update(direction=direction, cursor=cursor, traveled=0.0, span=hi - lo,
                  wrapped=False, settle=1)
        sc.update(mode=mode, state="searching", lo_hz=lo, hi_hz=hi, hit=None, last_result=None,
                  current_hz=self.params["center_hz"])
        if mode == "scan":
            sc["skipped"] = []
        self.log(f"{'seek' if mode == 'seek' else 'scan'} {lo / 1e6:.3f}–{hi / 1e6:.3f} MHz "
                 f"(threshold +{sc['threshold_db']:g} dB)")

    def _scan_tick(self, db, p):
        sc, rt = self.scan, self._scan_rt
        now = time.time()
        floor = self.noise_db
        if sc["state"] == "holding":
            above = (self.signal_db or -999) - floor
            if above >= sc["threshold_db"] - 4:
                rt["last_active"] = now
            gone = now - rt.get("last_active", now) > sc["hang_s"]
            if gone or now - rt["hold_start"] > sc["dwell_s"]:
                rt["cursor"] = sc["hit"]["freq_hz"] + max(float(p["bandwidth_hz"] or 12_500), 50_000)
                sc["state"] = "searching"
            return
        if rt.get("settle", 0) > 0:  # let the first post-retune frame pass
            rt["settle"] -= 1
            return
        rate, center = p["rate"], p["center_hz"]
        n = len(db)
        freqs = center + (np.arange(n) / n - 0.5) * rate
        v = rt.pop("verify", None)
        if v:
            def level_at(f_hz):
                k = int(round(((f_hz - center) / rate + 0.5) * n))
                return float(db[max(0, k - 3):k + 4].max()) if 3 <= k < n - 3 else -999.0
            real = level_at(v["f"]) > floor + sc["threshold_db"] - 3
            ghost = level_at(center + v["offset"]) > floor + sc["threshold_db"] - 3
            if real and not (ghost and level_at(center + v["offset"]) > level_at(v["f"]) + 3):
                self._scan_hit(v["f"], v["db"], v["above"], p)
                return
            if ghost:
                self.ctx.spurs.add_spur(v["offset"], width_bins=max(3, v["width_bins"] // 2 + 2))
                self.log(f"ignoring dongle spur at {v['offset'] / 1e3:+.0f} kHz baseband")
            # not real: keep searching from the candidate onward
            rt["cursor"] = v["f"] + rt["direction"] * 20_000
        d = rt["direction"]
        mask = (np.abs(freqs - center) <= rate * SCAN_USABLE / 2) & (freqs >= sc["lo_hz"]) & (freqs <= sc["hi_hz"])
        mask &= (freqs > rt["cursor"]) if d > 0 else (freqs < rt["cursor"])
        for f_skip in sc["skipped"]:
            mask &= np.abs(freqs - f_skip) > 15_000
        hot = mask & (db > floor + sc["threshold_db"])
        if hot.any():
            # contiguous groups of hot bins; take the group nearest the cursor in the travel direction
            idx = np.flatnonzero(hot)
            groups = np.split(idx, np.flatnonzero(np.diff(idx) > 2) + 1)
            g = groups[0] if d > 0 else groups[-1]
            i = int(g[np.argmax(db[g])])
            w = 10 ** ((db[g] - db[i]) / 10)  # power-weighted center of the signal, not its noisiest bin
            f = float(np.sum(freqs[g] * w) / np.sum(w))
            # Shift test: retune 150 kHz and look again. A real signal stays at f; a dongle spur
            # moves with the tuning (it lives at a fixed baseband offset).
            rt["verify"] = {"f": f, "offset": f - center, "db": float(db[i]), "above": float(db[i] - floor),
                            "width_bins": int(g[-1] - g[0] + 1)}
            shift = 150_000 if f - center < 0 else -150_000  # move the candidate toward the middle
            rt["settle"] = 1
            self.tune({"center_hz": int(center + shift), "offset_hz": 0})
            return
        # nothing here: move one usable span along
        step = rate * SCAN_USABLE
        edge = center + d * step / 2
        rt["traveled"] += abs(edge - rt["cursor"])
        rt["cursor"] = edge
        if (d > 0 and rt["cursor"] >= sc["hi_hz"]) or (d < 0 and rt["cursor"] <= sc["lo_hz"]):
            if sc["mode"] == "seek" and rt["wrapped"]:
                sc.update(mode=None, state="idle",
                          last_result=f"No signals above +{sc['threshold_db']:g} dB found in "
                                      f"{sc['lo_hz'] / 1e6:.1f}–{sc['hi_hz'] / 1e6:.1f} MHz")
                self.log(sc["last_result"])
                return
            rt["wrapped"] = True
            rt["cursor"] = sc["lo_hz"] if d > 0 else sc["hi_hz"]
        if sc["mode"] == "seek" and rt["traveled"] > rt["span"] + rate:
            sc.update(mode=None, state="idle",
                      last_result=f"No signals above +{sc['threshold_db']:g} dB found")
            return
        new_center = rt["cursor"] + d * step / 2
        new_center = int(min(max(new_center, TUNER_MIN + rate / 2), TUNER_MAX - rate / 2))
        sc["current_hz"] = new_center
        rt["settle"] = 1
        self.tune({"center_hz": new_center, "offset_hz": 0})

    def _scan_hit(self, f, level_db, above_db, p):
        sc, rt = self.scan, self._scan_rt
        band = band_label(f)
        ident = identify_freq(f, precise=True)
        hit = {"freq_hz": int(f), "db": round(level_db, 1), "above_db": round(above_db, 1),
               "ts": now_iso(), "band": band, "ident": ident}
        what = ident["title"] if ident else band
        sc["hit"] = hit
        sc["hits"] = ([hit] + sc["hits"])[:50]
        self.tune({"offset_hz": f - p["center_hz"]})
        if sc["mode"] == "seek":
            sc.update(mode=None, state="idle",
                      last_result=f"Found {f / 1e6:.4f} MHz +{above_db:.0f} dB" + (f" ({what})" if what else ""))
        else:
            sc["state"] = "holding"
            rt["hold_start"] = rt["last_active"] = time.time()
        bucket = int(f // 100_000 * 100_000)
        hs, _new = self.ctx.store.hotspot_hit(bucket, f, above_db)
        self.ctx.bus.emit("hotspot", hs)
        if bucket not in self._scan_buckets:
            self._scan_buckets.add(bucket)
            self.capture("scan", f"Signal {f / 1e6:.4f} MHz +{above_db:.0f} dB" + (f" · {what}" if what else ""),
                         hit, freq_hz=f)
        self.ctx.status_changed()

    def quiet_line(self, line):
        return line.startswith(("listening", "client accepted", "set ", "worker", "comm recv bye",
                                "all threads dead", "Use the device", "ll+", "ll-"))

    # ------------------------------------------------------------ control

    def _send(self, cmd, value):
        s = self.sock
        if s is None:
            return
        try:
            s.sendall(struct.pack(">BI", cmd, int(value) & 0xFFFFFFFF))
        except OSError as e:
            self.log(f"rtl_tcp command failed: {e}", "warn")

    def _apply_gain(self, gain):
        if gain in (None, "", "auto"):
            self._send(CMD_GAIN_MODE, 0)
        else:
            self._send(CMD_GAIN_MODE, 1)
            self._send(CMD_GAIN, round(float(gain) * 10))

    def tune(self, patch: dict):
        patch = {k: v for k, v in patch.items() if k in self.TUNABLE}
        with self.cfg_lock:
            if "rate" in patch:
                patch["rate"] = coerce_rate(patch["rate"])
            if "center_hz" in patch:
                patch["center_hz"] = int(patch["center_hz"])
            old = dict(self.params)
            self.params.update(patch)
            half = self.params["rate"] / 2 * 0.95
            self.params["offset_hz"] = float(max(-half, min(half, float(self.params["offset_hz"] or 0))))
            self.cfg_version += 1
        if self.params["center_hz"] != old["center_hz"]:
            self._send(CMD_FREQ, self.params["center_hz"])
            self.skip_chunks = 3
        if self.params["rate"] != old["rate"]:
            self._send(CMD_RATE, self.params["rate"])
            self.skip_chunks = 3
        if self.params["gain"] != old["gain"]:
            self._apply_gain(self.params["gain"])

    def record(self, on: bool):
        if on and self.rec_file is None:
            p = self.params
            self.rec_name = (f"{time.strftime('%Y%m%d_%H%M%S')}_{p['center_hz'] / 1e6:.3f}M_"
                             f"{p['rate'] // 1000}k.cu8")
            self.rec_bytes = 0
            self.rec_file = open(IQ_DIR / self.rec_name, "wb")
            self.log(f"recording IQ to captures/iq/{self.rec_name}")
        elif not on and self.rec_file is not None:
            f, self.rec_file = self.rec_file, None
            f.close()
            self.log(f"recording stopped: {self.rec_name} ({self.rec_bytes / 1e6:.1f} MB)")

    def recording_info(self):
        return {"active": self.rec_file is not None, "name": self.rec_name, "bytes": self.rec_bytes}

    def on_stop(self):
        self.record(False)
        if self.sock:
            try:
                self.sock.close()
            except OSError:
                pass

    # ------------------------------------------------------------ data path

    def _run(self, host, port, local):
        if local and not self.wait_for_port(port):
            return self.fail("rtl_tcp did not start listening (is the SDR plugged in and free?)")
        try:
            client = RtlTcpClient(host, port).connect()
        except OSError as e:
            return self.fail(f"could not connect to rtl_tcp: {e}")
        self.sock = client.sock
        if local:
            self._apply_gain(self.params["gain"])
        else:  # a shared rtl_tcp keeps the last client's settings; the CLI arguments above set them locally
            p = self.params
            client.setup(freq=p["center_hz"], rate=p["rate"], gain=p["gain"], ppm=self.ppm)
            self.skip_chunks = 3
        self.set_running()
        spec = Spectrum()
        demod, demod_version = None, -1
        buf = bytearray()
        last_status = 0.0
        while not self.stopping.is_set():
            rate = self.params["rate"]
            chunk_bytes = 2 * (rate // FPS)
            try:
                data = self.sock.recv(262144)
            except socket.timeout:
                continue
            except OSError:
                break
            if not data:
                break
            buf += data
            while len(buf) >= chunk_bytes:
                raw = bytes(buf[:chunk_bytes])
                del buf[:chunk_bytes]
                if self.skip_chunks > 0:  # stale samples from before a retune
                    self.skip_chunks -= 1
                    continue
                self._write_rec(raw)
                with self.cfg_lock:
                    p = dict(self.params)
                    version = self.cfg_version
                x = u8_to_complex(raw)
                db = spec(x)
                # signal level inside the demod passband (same dB scale as the plot)
                n = len(db)
                lo_hz = p["offset_hz"] - p["bandwidth_hz"] / 2
                hi_hz = p["offset_hz"] + p["bandwidth_hz"] / 2
                i0 = int(np.clip((lo_hz / rate + 0.5) * n, 0, n - 1))
                i1 = int(np.clip((hi_hz / rate + 0.5) * n, i0 + 1, n))
                self.signal_db = float(10 * np.log10(np.mean(10 ** (db[i0:i1] / 10)) + 1e-20))
                self.noise_db = float(np.median(db))
                if rate == 2_400_000 and p["center_hz"] != self._spur_seen_center:
                    self._spur_seen_center = p["center_hz"]  # first clean frame at a new tuning
                    self.ctx.spurs.observe(p["center_hz"], db)
                if self.scan["mode"]:
                    self._scan_tick(self.ctx.spurs.clean(db) if rate == 2_400_000 else db, p)
                searching = self.scan["mode"] is not None and self.scan["state"] == "searching"
                if self.ctx.bus.spectrum.has_subscribers:
                    header = struct.pack("<ddff", float(p["center_hz"]), float(rate),
                                         float(p["offset_hz"]), float(p["bandwidth_hz"]))
                    self.ctx.bus.spectrum.publish(header + db.astype("<f4").tobytes())
                if p["demod"] in ("nfm", "wfm", "am"):
                    if demod is None or version != demod_version:
                        demod = Demodulator(p["demod"], rate, p["offset_hz"], p["bandwidth_hz"])
                        demod_version = version
                    audio = demod.process(x)
                    sq = p.get("squelch_db")
                    if not searching and (sq is None or self.signal_db >= float(sq)) \
                            and self.ctx.bus.audio.has_subscribers:
                        pcm = np.clip(audio * float(p.get("volume") or 1.0) * 32767, -32768, 32767)
                        self.ctx.bus.audio.publish(pcm.astype("<i2").tobytes())
                else:
                    demod = None
            now = time.time()
            if now - last_status > 1.0:
                last_status = now
                self.ctx.status_changed()
        if not self.stopping.is_set():
            self.fail("lost connection to rtl_tcp" + ("" if local else f" on the radio host {host}"))

    def _write_rec(self, raw: bytes):
        f = self.rec_file
        if f is None:
            return
        try:
            f.write(raw)
        except (ValueError, OSError):
            return
        self.rec_bytes += len(raw)
        if self.rec_bytes >= RECORD_LIMIT_BYTES:
            self.log("recording hit the 500 MB limit", "warn")
            self.record(False)


assert AUDIO_RATE == 48_000  # contract: /ws/audio is 48 kHz int16 mono
