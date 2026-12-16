"""Band Survey: hop across a range with librtlsdr, stream the picture as it paints, find hotspots.

Each hop tunes the dongle, reads ~14 ms of samples, and takes an averaged FFT. The middle ~80% of
the 2.4 MHz span is kept, and each output bin gets the peak level inside it. Partial results go out
as `sweep_partial` messages a few times a second, so the UI can paint the pass left to right.
"""

import time

import numpy as np

from ..dsp import Spectrum
from ..rtlsdr import RtlSdr, RtlSdrError
from ..rtltcp import RadioUnavailable, RemoteRtlSdr
from ..util import band_label, now_iso
from .base import Mission

HOTSPOT_THRESHOLD_DB = 12.0  # above the local noise floor
BUCKET_HZ = 100_000
RATE = 2_400_000
USABLE = 0.85  # fraction of each hop's span that is kept (edges roll off)
SAMPLES_PER_HOP = 24576  # ~10 ms; the ~49 ms R820T retune dominates anyway
TUNER_MIN, TUNER_MAX = 24_000_000, 1_766_000_000
PARTIAL_EVERY_S = 0.2


class SweepMission(Mission):
    type = "sweep"
    defaults = {"start_mhz": 88, "stop_mhz": 1000, "bin_khz": 50, "gain": 40, "passes": 0}
    # Remote radio only: after each retune, drop samples for settle_ms while the tuner relocks, then
    # flush_kb more (rtl_tcp hands samples over in 256 KiB USB transfers that may straddle the retune).
    REMOTE_SETTLE_MS = 60
    REMOTE_FLUSH_KB = 256

    def start(self):
        p = self.params
        self.start_hz = int(max(TUNER_MIN, float(p["start_mhz"]) * 1e6))
        self.stop_hz = int(min(TUNER_MAX, float(p["stop_mhz"]) * 1e6))
        self.bin_hz = max(5_000, int(float(p.get("bin_khz") or 50) * 1e3))
        self.pass_no = 0
        self.pass_progress = 0.0
        self.current_hz = None
        self.last_pass = None  # {duration_s, hotspots_found, new_hotspots}
        self.total_new = 0
        if self.stop_hz - self.start_hz < self.bin_hz * 4:
            return self.fail("The survey range is too small; stop must be a few bins above start")
        self.nbins = int((self.stop_hz - self.start_hz) // self.bin_hz)
        self.thread(self._run)

    # ---------------------------------------------------------- activity

    def public_params(self):
        return {**super().public_params(), "pass": self.pass_no, "current_hz": self.current_hz,
                "sweeps": max(0, self.pass_no - 1) if self.state != "done" else self.pass_no}

    def headline(self):
        rng = f"{self.start_hz / 1e6:g}–{self.stop_hz / 1e6:g} MHz"
        if self.state == "done":
            return f"Band Survey of {rng} finished"
        return f"Surveying {rng} · pass {self.pass_no or 1}"

    def detail(self):
        if self.state == "done":
            return self.result
        parts = []
        if self.current_hz:
            band = band_label(self.current_hz)
            parts.append(f"at {self.current_hz / 1e6:.1f} MHz" + (f" ({band})" if band else ""))
        if self.last_pass:
            lp = self.last_pass
            parts.append(f"last pass {lp['duration_s']:.0f} s: {lp['hotspots_found']} active, "
                         f"{lp['new_hotspots']} new")
        elif self.pass_no <= 1:
            parts.append("first pass. The heatmap paints left to right")
        return " · ".join(parts) or None

    def progress(self):
        return round(self.pass_progress, 3)

    # ---------------------------------------------------------- engine

    def _hop_centers(self):
        step = RATE * USABLE
        first = self.start_hz + step / 2
        n = max(1, int(np.ceil((self.stop_hz - self.start_hz) / step)))
        return [int(min(max(first + k * step, TUNER_MIN + RATE / 2), TUNER_MAX - RATE / 2)) for k in range(n)]

    def _run(self):
        dev = self.rtl_device()
        try:
            if dev:
                sdr = RemoteRtlSdr(*dev, rate=RATE, gain=self.params.get("gain"), ppm=self.ppm,
                                   flush_bytes=int(self.params.get("flush_kb") or self.REMOTE_FLUSH_KB) * 1024,
                                   settle_s=float(self.params.get("settle_ms") or self.REMOTE_SETTLE_MS) / 1000)
            else:
                sdr = RtlSdr(rate=RATE, gain=self.params.get("gain"), ppm=self.ppm)
        except (RtlSdrError, RadioUnavailable) as e:
            return self.fail(str(e))
        # the rtl_tcp path has its own spurs (see App.spurs); the direct librtlsdr path has others
        spurs = self.ctx.spurs if dev else self.ctx.spurs_direct
        try:
            self.set_running()
            self.log(f"surveying {self.start_hz / 1e6:g}–{self.stop_hz / 1e6:g} MHz, "
                     f"{self.bin_hz / 1e3:g} kHz bins")
            spec = Spectrum(n=2048, max_segments=16)
            fft_f = (np.arange(2048) / 2048 - 0.5) * RATE
            keep = np.abs(fft_f) <= RATE * USABLE / 2
            centers = self._hop_centers()
            passes = int(self.params.get("passes") or 0)
            while not self.stopping.is_set():
                self.pass_no += 1
                t0 = time.time()
                frame = np.full(self.nbins, np.nan, dtype=np.float32)
                sent_upto = 0
                last_sent = time.time()
                for k, c in enumerate(centers):
                    if self.stopping.is_set():
                        return
                    self.current_hz = c
                    sdr.tune(c)
                    db = spec(sdr.read_iq(SAMPLES_PER_HOP))
                    spurs.observe(c, db)
                    db = spurs.clean(db)
                    f = c + fft_f[keep]
                    idx = np.floor((f - self.start_hz) / self.bin_hz).astype(int)
                    ok = (idx >= 0) & (idx < self.nbins)
                    if ok.any():
                        tmp = np.full(self.nbins, -np.inf, dtype=np.float32)
                        np.maximum.at(tmp, idx[ok], db[keep][ok])
                        hit = np.isfinite(tmp)
                        frame[hit] = np.fmax(frame[hit], tmp[hit])
                    self.pass_progress = (k + 1) / len(centers)
                    if time.time() - last_sent >= PARTIAL_EVERY_S or k == len(centers) - 1:
                        hi = int(np.flatnonzero(~np.isnan(frame)).max()) + 1 if (~np.isnan(frame)).any() else 0
                        lo = max(0, sent_upto - 2)  # resend a little overlap: hop edges get refined
                        if hi > lo:
                            self.ctx.bus.emit("sweep_partial", {
                                "pass": self.pass_no, "start_hz": self.start_hz, "stop_hz": self.stop_hz,
                                "bin_hz": self.bin_hz, "nbins": self.nbins, "i0": lo,
                                "db": [None if np.isnan(x) else round(float(x), 1) for x in frame[lo:hi]],
                                "progress": round(self.pass_progress, 3), "current_hz": c})
                            sent_upto = hi
                        last_sent = time.time()
                        self.ctx.status_changed()
                self._finish_pass(frame, time.time() - t0)
                if passes and self.pass_no >= passes:
                    total = self.ctx.store.counts()["hotspots"]
                    lp = self.last_pass
                    return self.finish(
                        f"Surveyed {self.start_hz / 1e6:g}–{self.stop_hz / 1e6:g} MHz in "
                        f"{self.pass_no} pass{'es' * (self.pass_no != 1)} ({lp['duration_s']:.0f} s each): "
                        f"{lp['hotspots_found']} active frequencies, {self.total_new} new hotspots "
                        f"({total} known in total)")
        except RadioUnavailable as e:
            self.fail(f"lost the radio host mid-survey: {e}")
        finally:
            sdr.close()

    def _finish_pass(self, frame: np.ndarray, duration_s: float):
        if not np.isfinite(frame).any():
            return
        floor_all = float(np.nanmedian(frame))
        frame = np.where(np.isfinite(frame), frame, floor_all).astype(np.float32)
        found, new = self._hotspots(frame)
        self.total_new += new
        self.last_pass = {"duration_s": duration_s, "hotspots_found": found, "new_hotspots": new}
        ts = now_iso()
        self.ctx.store.add_sweep(self.start_hz, self.stop_hz, self.bin_hz, frame, ts)
        self.ctx.bus.emit("sweep", {"ts": ts, "start_hz": self.start_hz, "stop_hz": self.stop_hz,
                                    "bin_hz": self.bin_hz, "pass": self.pass_no,
                                    "duration_s": round(duration_s, 1), "hotspots_found": found,
                                    "new_hotspots": new, "db": [round(float(x), 1) for x in frame]})
        self.log(f"pass {self.pass_no} in {duration_s:.1f} s: {found} active, {new} new hotspots")
        self.ctx.status_changed()

    def _hotspots(self, frame: np.ndarray) -> tuple[int, int]:
        # Local noise floor: running median over ~5 MHz so wide bands don't swamp quiet ones
        win = max(5, int(5e6 / self.bin_hz)) | 1
        pad = win // 2
        padded = np.pad(frame, pad, mode="edge")
        windows = np.lib.stride_tricks.sliding_window_view(padded, win)[: len(frame)]
        floor = np.median(windows[:, ::max(1, win // 51)], axis=1)
        above = frame - floor
        hot = (above > HOTSPOT_THRESHOLD_DB).astype(np.int8)
        # Each contiguous run of hot bins is one emitter; report its peak bin
        edges = np.diff(np.concatenate([[0], hot, [0]]))
        starts, ends = np.flatnonzero(edges == 1), np.flatnonzero(edges == -1)
        new_count = 0
        for s, e in zip(starts, ends):
            i = s + int(np.argmax(above[s:e]))
            f = self.start_hz + (i + 0.5) * self.bin_hz
            lo_f, hi_f = self.start_hz + s * self.bin_hz, self.start_hz + e * self.bin_hz
            pad = max(self.bin_hz, 25_000)
            b = self.ctx.store.hotspot_bucket_in(lo_f - pad, hi_f + pad) or int(f // BUCKET_HZ * BUCKET_HZ)
            hs, is_new = self.ctx.store.hotspot_hit(b, f, float(above[i]))
            self.ctx.bus.emit("hotspot", hs)
            if is_new:
                new_count += 1
                band = band_label(f) or "unallocated?"
                self.capture("hotspot", f"New emitter {f / 1e6:.3f} MHz +{above[i]:.0f} dB · {band}",
                             hs, freq_hz=f)
        return len(starts), new_count
