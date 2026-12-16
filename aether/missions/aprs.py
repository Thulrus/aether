"""APRS (144.39 MHz, 1200 baud AFSK) via rtl_fm | direwolf."""

import re
import subprocess
import threading
import time

import numpy as np

from ..config import DATA_DIR, tool
from ..dsp import Decimator, u8_to_complex
from ..knowledge import aprs_details, aprs_summary
from ..rtltcp import RtlTcpClient
from ..util import now_iso
from .base import Mission, gain_args

# Remote radio: rtl_fm can't read rtl_tcp, so this relay does its job: IQ at 240 ksps, tuned 60 kHz above
# the channel (away from the dongle's DC spike), shifted down, FM-demodulated and sent to direwolf at 24 kHz.
RELAY_RATE = 240_000
RELAY_OFFSET = 60_000
RELAY_AUDIO = 24_000

PACKET_RE = re.compile(r"^\[[\d.]+[^\]]*\]\s+(\S+?)>([^:]+):(.*)$")
POS_RE = re.compile(r"^([NS]) (\d{1,2}) (\d+\.\d+), ([EW]) (\d{1,3}) (\d+\.\d+)(.*)$")
UNCOMPRESSED_RE = re.compile(r"(\d{2})(\d{2}\.\d{2})([NS])(.)(\d{3})(\d{2}\.\d{2})([EW])(.)")

DIREWOLF_CONF = DATA_DIR / "direwolf.conf"  # direwolf runs in DATA_DIR and reads it by name: it truncates long -c paths


def parse_uncompressed(payload: str):
    m = UNCOMPRESSED_RE.search(payload)
    if not m:
        return None
    lat = (int(m[1]) + float(m[2]) / 60) * (1 if m[3] == "N" else -1)
    lon = (int(m[5]) + float(m[6]) / 60) * (1 if m[7] == "E" else -1)
    return lat, lon, m[4] + m[8], payload[m.end():].strip()


class AprsMission(Mission):
    type = "aprs"
    defaults = {"freq_hz": 144_390_000, "gain": 40}

    def start(self):
        if not tool("direwolf"):
            return self.fail("direwolf not installed")
        DIREWOLF_CONF.write_text("ADEVICE stdin null\nACHANNELS 1\nCHANNEL 0\nMODEM 1200\n")
        self.pending = None
        self.plock = threading.Lock()
        dev = self.rtl_device()
        if dev:
            dw = self.spawn([tool("direwolf"), "-c", DIREWOLF_CONF.name, "-r", RELAY_AUDIO, "-n", "1", "-b", "16",
                             "-t", "0", "-q", "h", "-"], stdin=subprocess.PIPE, name="direwolf", cwd=DATA_DIR)
            self.thread(self._relay, dev, dw)
        else:
            fm = self.spawn([tool("rtl_fm"), "-f", int(self.params["freq_hz"]), "-M", "fm", "-s", "22050",
                             "-E", "dc", *gain_args(self.params["gain"]), "-p", self.ppm, "-"], name="rtl_fm")
            dw = self.spawn([tool("direwolf"), "-c", DIREWOLF_CONF.name, "-r", "22050", "-n", "1", "-b", "16",
                             "-t", "0", "-q", "h", "-"], stdin=fm.stdout, name="direwolf", cwd=DATA_DIR)
            fm.stdout.close()  # direwolf owns the pipe now
        self.thread(self._read, dw)
        self.thread(self._flusher)
        self.thread(self._mark_running, dw)

    def _relay(self, dev, dw):
        client = RtlTcpClient(*dev).connect()
        try:
            client.setup(freq=int(self.params["freq_hz"]) + RELAY_OFFSET, rate=RELAY_RATE,
                         gain=self.params["gain"], ppm=self.ppm)
            demod = FmRelay(RELAY_RATE, -RELAY_OFFSET, RELAY_AUDIO)
            client.drain(0.1)  # samples from the previous client's tuning
            pending = b""
            while not self.stopping.is_set():
                try:
                    data = client.recv(65536)
                except TimeoutError:
                    continue
                if not data:
                    return self.fail(f"lost connection to rtl_tcp on the radio host {dev[0]}")
                data = pending + data
                usable = len(data) - len(data) % (2 * demod.block)
                pending = data[usable:]
                if usable:
                    try:
                        dw.stdin.write(demod(u8_to_complex(data[:usable])))
                    except (BrokenPipeError, ValueError):
                        return  # direwolf exited; its watcher reports it
        finally:
            client.close()
            try:
                dw.stdin.close()
            except OSError:
                pass

    def _mark_running(self, p):
        time.sleep(3)
        if p.poll() is None:
            self.set_running()
            self.log("listening for APRS packets on 144.390 MHz")

    def headline(self):
        return f"Listening for ham radio beacons (APRS) on {self.params['freq_hz'] / 1e6:.3f} MHz"

    def waiting_text(self):
        return "Waiting for beacons. Stations transmit every 1–30 minutes; busy areas hear one every few seconds."

    def quiet_line(self, line):
        return True  # direwolf/rtl_fm chatter goes to the log only through _read

    def _read(self, p):
        for raw in iter(p.stdout.readline, b""):
            line = raw.decode(errors="replace").rstrip()
            m = PACKET_RE.match(line)
            if m:
                self._flush()
                src, path, payload = m.groups()
                with self.plock:
                    self.pending = {"callsign": src, "path": path, "payload": payload, "raw": line,
                                    "desc": None, "pos": None, "t": time.time()}
                continue
            with self.plock:
                pend = self.pending
            if not pend:
                continue
            pm = POS_RE.match(line)
            if pm:
                lat = (int(pm[2]) + float(pm[3]) / 60) * (1 if pm[1] == "N" else -1)
                lon = (int(pm[5]) + float(pm[6]) / 60) * (1 if pm[4] == "E" else -1)
                pend["pos"] = (lat, lon, pm[7].strip(" ,"))
                self._flush()
            elif pend["desc"] is None and line and not line.startswith(("Digipeater", "audio level")):
                pend["desc"] = line.strip()

    def _flusher(self):
        while not self.stopping.wait(1.0):
            with self.plock:
                stale = self.pending and time.time() - self.pending["t"] > 1.5
            if stale:
                self._flush()

    def _flush(self):
        with self.plock:
            p, self.pending = self.pending, None
        if not p:
            return
        symbol, comment = "", p["payload"]
        pos = p["pos"]
        unc = parse_uncompressed(p["payload"])
        if unc:
            symbol, comment = unc[2], unc[3]
            if not pos:
                pos = (unc[0], unc[1], "")
        data = {"callsign": p["callsign"], "path": p["path"], "payload": p["payload"],
                "description": p["desc"], "raw": p["raw"]}
        summary = aprs_summary(p["callsign"], aprs_details(data))
        if pos:
            data["lat"], data["lon"] = round(pos[0], 5), round(pos[1], 5)
            self.ctx.store.upsert_aprs({
                "callsign": p["callsign"], "lat": data["lat"], "lon": data["lon"], "symbol": symbol,
                "comment": comment[:200], "last_seen": now_iso(), "path": p["path"], "raw": p["raw"]})
        self.capture("aprs", summary, data, device_key=f"aprs:{p['callsign']}",
                              model="APRS station", freq_hz=self.params["freq_hz"])


class FmRelay:
    """Narrow FM: complex IQ at `rate` with the channel at `offset_hz` -> int16 LE audio at `audio_rate`."""

    def __init__(self, rate, offset_hz, audio_rate):
        self.rate, self.offset = rate, offset_hz
        self.d1 = 5 if rate % (5 * audio_rate * 2) == 0 else 1
        self.if_rate = rate // self.d1
        self.stage1 = Decimator(9_000, rate, self.d1, taps_per_phase=16)
        self.d2 = self.if_rate // audio_rate
        self.stage2 = Decimator(5_000, self.if_rate, self.d2, taps_per_phase=16, dtype=np.float32)
        self.block = self.d1 * self.d2  # input samples per output sample
        self.phase = 0.0
        self.prev = np.complex64(1)
        # full deviation (5 kHz) -> about half scale
        self.scale = 0.5 / (2 * np.pi * 5_000 / self.if_rate) * 32767
        self.dc = 0.0

    def __call__(self, x: np.ndarray) -> bytes:
        n = len(x)
        w = -2 * np.pi * self.offset / self.rate
        x = x * np.exp(1j * (self.phase + w * np.arange(n))).astype(np.complex64)
        self.phase = (self.phase + w * n) % (2 * np.pi)
        y = self.stage1(x)
        z = np.concatenate([[self.prev], y])
        self.prev = y[-1]
        dem = np.angle(z[1:] * np.conj(z[:-1])).astype(np.float32)
        a = self.stage2(dem)
        self.dc = 0.99 * self.dc + 0.01 * float(np.mean(a))  # a ppm error shows up as DC
        return np.clip((a - self.dc) * self.scale, -32768, 32767).astype("<i2").tobytes()
