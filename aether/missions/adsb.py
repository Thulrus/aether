"""Aircraft tracking: rtl_adsb (1090 MHz demodulator) + pyModeS decoding.

With a remote radio, rtl_adsb can't read rtl_tcp, so a relay feeds rtl_tcp samples to dump1090-fa
(`--ifile -`), which prints the same raw `*...;` frames. Both are separate programs; the decoding is ours.

Position quality matters more than position count here. rtl_adsb hands over every frame it
demodulates, including ones with bit errors, so:

- DF17/18 frames must pass CRC. Single-bit errors are repaired (as dump1090/readsb do), anything
  worse is dropped before it reaches the decoder, so it can't feed garbage CPR into a position pair.
- Positions come only from pyModeS's PipeDecoder, which pairs even/odd CPR frames, needs three
  agreeing fixes before trusting a new aircraft, and rejects fixes that imply impossible motion.
- On top of that, fixes too far from the station or too far from this aircraft's last fix are dropped.

Each aircraft keeps a thinned trail server-side, so the map can draw it whenever it opens.
"""

import math
import subprocess
import threading
import time
from collections import deque

import pyModeS as pms
from pyModeS.util import crc

from ..config import tool
from ..flightinfo import route_fit
from ..knowledge import aircraft_profile
from ..rtltcp import RtlTcpClient
from ..util import now_iso
from .base import Mission, gain_args

DUMP1090_RATE = 2_400_000  # dump1090-fa demodulates only at 2.4 Msps
TRACK_TTL = 120          # drop aircraft not heard for this long
POS_STALE = 60           # a position older than this is no longer shown on the map
EVENT_EVERY = 30
MAX_RANGE_KM = 600       # well beyond 1090 MHz line of sight from the ground
LOCAL_REF_KM = 300       # station-referenced CPR decoding is unambiguous out to ~333 km
MAX_SPEED_KT = 900       # sanity limit between consecutive accepted fixes (plus slack below)
TRAIL_MIN_M = 120        # thin the trail: a new point only after this much movement…
TRAIL_MIN_S = 3          # …and at least this long after the previous point
TRAIL_MAX = 900          # points kept per aircraft (~45 min at cruise)
TRAIL_GAP_S = 90         # a longer silence than this starts a new trail segment

# Syndrome table for single-bit error correction of 112-bit frames. CRC-24 is linear, so the
# remainder of a frame with one flipped bit equals the remainder of that bit alone.
_SYNDROME = {crc(f"{1 << (111 - i):028X}"): i for i in range(5, 112)}


def _repair_df17(msg: str) -> str | None:
    """Return a CRC-valid DF17/18 frame, repairing a single flipped bit, or None."""
    r = crc(msg)
    if r == 0:
        return msg
    bit = _SYNDROME.get(r)
    if bit is None:
        return None
    fixed = f"{int(msg, 16) ^ (1 << (111 - bit)):028X}"
    return fixed if (int(fixed[:2], 16) >> 3) in (17, 18) else None


def _km(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371.0 * math.asin(min(1.0, math.sqrt(h)))


class AdsbMission(Mission):
    type = "adsb"
    defaults = {"gain": 49.6}

    def start(self):
        dev = self.rtl_device()
        if dev and not tool("dump1090"):
            return self.fail("ADS-B with a remote radio needs dump1090-fa (it is in the Docker image); "
                             "rtl_adsb can't read rtl_tcp")
        if not dev and not tool("rtl_adsb"):
            return self.fail("rtl_adsb not found (part of rtl-sdr)")
        self.aircraft: dict[str, dict] = {}
        self.lock = threading.Lock()
        s = self.ctx.store.settings()
        self.ref = (s["lat"], s["lon"]) if s.get("lat") is not None and s.get("lon") is not None else None
        self.decoder = pms.PipeDecoder(surface_ref=self.ref) if self.ref else pms.PipeDecoder()
        self.msg_count = 0
        self.stats = {"frames": 0, "repaired": 0, "bad_crc": 0, "pos_ok": 0, "pos_rejected": 0}
        if dev:  # rtl_tcp -> relay -> dump1090-fa (IQ on stdin, raw *...; frames on stdout, like rtl_adsb)
            p = self.spawn([tool("dump1090"), "--device-type", "ifile", "--ifile", "-", "--iformat", "UC8",
                            "--raw"], stdin=subprocess.PIPE, name="dump1090")
            self.thread(self._relay, dev, p)
        else:
            args = [tool("rtl_adsb"), *gain_args(self.params.get("gain"))]
            if self.ppm:
                args += ["-p", self.ppm]
            p = self.spawn(args)
        self.thread(self._read, p)
        self.thread(self._publisher)
        self.thread(self._mark_running, p)

    def _relay(self, dev, p):
        client = RtlTcpClient(*dev).connect()
        try:
            client.setup(freq=1_090_000_000, rate=DUMP1090_RATE, gain=self.params.get("gain"), ppm=self.ppm)
            client.drain(0.1)  # samples from the previous client's tuning
            while not self.stopping.is_set():
                try:
                    data = client.recv(262144)
                except TimeoutError:
                    continue
                if not data:
                    return self.fail(f"lost connection to rtl_tcp on the radio host {dev[0]}")
                try:
                    p.stdin.write(data)
                except (BrokenPipeError, ValueError):
                    return  # dump1090 exited; its watcher reports it
        finally:
            client.close()
            try:
                p.stdin.close()
            except OSError:
                pass

    def _mark_running(self, p):
        time.sleep(2)
        if p.poll() is None:
            self.set_running()
            self.log("listening on 1090 MHz — aircraft appear on MAP as they are heard")

    def headline(self):
        return "Tracking aircraft transponders on 1090 MHz"

    def waiting_text(self):
        n = getattr(self, "msg_count", 0)
        return (f"{n} messages so far, no aircraft yet. Planes need line of sight; "
                "an antenna tuned for 1090 MHz helps a lot.")

    def detail(self):
        if not getattr(self, "aircraft", None):
            return self.waiting_text()
        tracked = self.tracked()
        with_pos = sum(a["lat"] is not None for a in tracked)
        return (f"{len(tracked)} aircraft in range ({with_pos} with position) · "
                f"{len(self.aircraft)} seen this run · {self.msg_count} messages")

    def public_params(self):
        return {**self.params, "messages": getattr(self, "msg_count", 0)}

    # ---------------------------------------------------------- public views

    def tracked(self, trails=False) -> list[dict]:
        """Live aircraft. Light enough to stream every second; `trails` adds the flight path."""
        now = time.time()
        cutoff = now - TRACK_TTL
        with self.lock:
            out = [self._public(a, now, trails) for a in self.aircraft.values() if a["_epoch"] >= cutoff]
        fi = getattr(self.ctx, "flightinfo", None)
        if fi:
            for a in out:
                info, route = fi.aircraft(a["icao"]), fi.route(a["callsign"])
                if info:
                    a["reg"] = info.get("registration")
                    a["actype"] = info.get("icao_type")
                if route:
                    o, d = route.get("origin") or {}, route.get("destination") or {}
                    a["orig"] = o.get("iata") or o.get("icao")
                    a["dest"] = d.get("iata") or d.get("icao")
                    fit = route_fit(route, a["lat"], a["lon"])
                    a["route_ok"] = None if fit is None else fit["plausible"]
        return out

    def aircraft_detail(self, icao: str) -> dict | None:
        """Everything known about one aircraft: live state, trail, airframe and route."""
        now = time.time()
        with self.lock:
            a = self.aircraft.get(icao.upper())
            if a is None:
                return None
            out = self._public(a, now, trails=True)
        fi = getattr(self.ctx, "flightinfo", None)
        out["info"] = fi.aircraft(icao) if fi else None
        out["route"] = fi.route(out["callsign"]) if fi else None
        out["route_fit"] = route_fit(out["route"], out["lat"], out["lon"])
        out["profile"] = aircraft_profile(out["icao"], out["callsign"])
        if self.ref and out["lat"] is not None:
            out["range_km"] = round(_km(self.ref[0], self.ref[1], out["lat"], out["lon"]), 1)
        return out

    @staticmethod
    def _public(a, now, trails=False):
        d = {k: v for k, v in a.items() if not k.startswith("_")}
        d["pos_age"] = round(now - a["_pos_epoch"], 1) if a["_pos_epoch"] else None
        d["seen_age"] = round(now - a["_epoch"], 1)
        if d["pos_age"] is not None and d["pos_age"] > POS_STALE:
            d["lat"] = d["lon"] = None
        if trails:
            d["trail"] = list(a["_trail"])
        return d

    # ---------------------------------------------------------- decoding

    def _read(self, p):
        for raw in iter(p.stdout.readline, b""):
            line = raw.decode(errors="replace").strip().strip("*;").upper()
            if len(line) not in (14, 28):
                continue
            try:
                self._handle(line)
            except Exception as e:  # noqa: BLE001 — one odd frame must never stop the reader
                self.log(f"frame {line}: {e!r}", "warn")

    def _handle(self, msg):
        now = time.time()
        self.stats["frames"] += 1
        df = int(msg[:2], 16) >> 3
        if df in (17, 18):
            if len(msg) != 28:
                return
            fixed = _repair_df17(msg)
            if fixed is None:
                self.stats["bad_crc"] += 1
                return
            if fixed != msg:
                self.stats["repaired"] += 1
                msg = fixed
        elif df not in (0, 4, 5, 11, 16, 20, 21):
            return
        snap = None
        with self.lock:
            # Frames without a plain-text address derive it from the CRC, so any bit error yields
            # a random address. Only feed them for aircraft already established by DF17/18.
            if df not in (17, 18):
                icao_guess = self._derived_icao(msg, df)
                if icao_guess not in self.aircraft:
                    return
            try:
                d = dict(self.decoder.decode(msg, timestamp=now))
            except Exception:  # noqa: BLE001 — malformed frames are expected over the air
                return
            icao = d.get("icao")
            if not icao or "error" in d or d.get("crc_valid") is False:
                return
            a = self.aircraft.get(icao)
            if a is None:
                if df not in (17, 18):
                    return
                a = self.aircraft[icao] = {
                    "icao": icao, "callsign": None, "lat": None, "lon": None, "altitude_ft": None,
                    "speed_kt": None, "heading": None, "vrate_fpm": None, "squawk": None,
                    "category": None, "on_ground": False,
                    "last_seen": now_iso(), "messages": 0, "rssi": None,
                    "_epoch": now, "_pos_epoch": 0.0, "_last_event": 0.0, "_new": True,
                    "_trail": deque(maxlen=TRAIL_MAX), "_rejects": []}
            self.msg_count += 1
            a["messages"] += 1
            a["_epoch"] = now
            a["last_seen"] = now_iso()
            if d.get("callsign"):
                a["callsign"] = d["callsign"].strip("_ ").strip() or a["callsign"]
            wv = d.get("wake_vortex")
            if wv and not wv.startswith("No ") and "Reserved" not in wv:
                a["category"] = wv
            if d.get("altitude") is not None and d.get("bds") != "0,6":
                a["altitude_ft"] = d["altitude"]
            if d.get("groundspeed") is not None:
                a["speed_kt"] = round(d["groundspeed"])
            if d.get("track") is not None:
                a["heading"] = round(d["track"], 1)
            if d.get("vertical_rate") is not None:
                a["vrate_fpm"] = d["vertical_rate"]
            if d.get("squawk") is not None:
                a["squawk"] = d["squawk"]
            if d.get("bds") == "0,6":
                a["on_ground"] = True
            elif d.get("bds") == "0,5":
                a["on_ground"] = False
            lat, lon = d.get("latitude"), d.get("longitude")
            if lat is None and self.ref and d.get("bds") == "0,5" and d.get("cpr_lat") is not None \
                    and self._needs_bootstrap(a, now):
                # The decoder holds a new aircraft until it has three agreeing even/odd pairs, which
                # a weak, distant plane may never deliver. This frame passed CRC, and decoding it
                # against the station is unambiguous within ~330 km, so show it provisionally;
                # _accept_position still applies the range and motion checks.
                lat, lon = self._local_fix(msg)
            if lat is not None and lon is not None:
                self._accept_position(a, lat, lon, now)
            emit = a["_new"] or now - a["_last_event"] >= EVENT_EVERY
            if emit:
                a["_last_event"], a["_new"] = now, False
                snap = self._public(a, now)
        if snap is not None:
            self._capture(icao, snap)

    @staticmethod
    def _derived_icao(msg, df):
        if df == 11:
            return msg[2:8]
        return f"{crc(msg):06X}"

    def _needs_bootstrap(self, a, now):
        return a["_pos_epoch"] == 0.0 or now - a["_pos_epoch"] > 30

    def _local_fix(self, msg):
        try:
            r = dict(pms.decode(msg, reference=self.ref))
        except Exception:  # noqa: BLE001
            return None, None
        lat, lon = r.get("latitude"), r.get("longitude")
        if lat is None or _km(self.ref[0], self.ref[1], lat, lon) > LOCAL_REF_KM:
            return None, None
        return lat, lon

    def _accept_position(self, a, lat, lon, now):
        if self.ref and _km(self.ref[0], self.ref[1], lat, lon) > MAX_RANGE_KM:
            self.stats["pos_rejected"] += 1
            return
        if a["lat"] is not None and a["_pos_epoch"]:
            dt = now - a["_pos_epoch"]
            jump = _km(a["lat"], a["lon"], lat, lon)
            # allowed: plausible speed for the gap, plus a small fixed margin for CPR rounding
            if dt < 120 and jump > MAX_SPEED_KT * 1.852 / 3600 * dt + 1.5:
                self.stats["pos_rejected"] += 1
                # If the *rejected* fixes agree with each other, the anchor was the bad one: move on.
                rej = a["_rejects"]
                rej.append((lat, lon, now))
                del rej[:-3]
                if len(rej) < 3 or not all(
                        _km(p[0], p[1], q[0], q[1]) <= MAX_SPEED_KT * 1.852 / 3600 * (q[2] - p[2]) + 1.5
                        for p, q in zip(rej, rej[1:])):
                    return
                a["_trail"].clear()
        a["_rejects"] = []
        self.stats["pos_ok"] += 1
        a["lat"], a["lon"] = round(lat, 5), round(lon, 5)
        a["_pos_epoch"] = now
        tr = a["_trail"]
        pt = [a["lat"], a["lon"], a["altitude_ft"], round(now, 1)]
        if not tr:
            tr.append(pt)
            return
        last = tr[-1]
        if now - last[3] > TRAIL_GAP_S:
            tr.append(pt)  # the client starts a new segment on a long gap
        elif now - last[3] >= TRAIL_MIN_S and _km(last[0], last[1], lat, lon) * 1000 >= TRAIL_MIN_M:
            tr.append(pt)

    def _capture(self, icao, snap):
        prof = aircraft_profile(icao, snap["callsign"])
        parts = [snap["callsign"] or prof["n_number"] or icao]
        fi = getattr(self.ctx, "flightinfo", None)
        route = fi.route(snap["callsign"]) if fi else None
        fit = route_fit(route, snap["lat"], snap["lon"])
        if fit is not None and not fit["plausible"]:
            route = None  # the published route for this callsign doesn't match where the plane is
        if prof["operator"] and not prof["operator"].startswith("Private"):
            parts.append(prof["operator"])
        elif prof["n_number"] and snap["callsign"] != prof["n_number"]:
            parts.append(prof["n_number"])
        if route and route.get("origin") and route.get("destination"):
            o, d = route["origin"], route["destination"]
            parts.append(f"{o.get('iata') or o.get('icao')}→{d.get('iata') or d.get('icao')}")
        if snap["altitude_ft"] is not None:
            parts.append(f"{snap['altitude_ft']:,} ft")
        if snap["speed_kt"] is not None:
            parts.append(f"{snap['speed_kt']} kt")
        if snap["heading"] is not None:
            parts.append(f"hdg {snap['heading']:.0f}°")
        data = {k: v for k, v in snap.items() if k not in ("pos_age", "seen_age")}
        if route:
            data["route"] = {k: route.get(k) for k in ("airline", "origin", "destination")}
        self.capture("adsb", " · ".join(parts), data, device_key=f"adsb:{icao}",
                     model="Aircraft (Mode S)", freq_hz=1_090_000_000)

    def _publisher(self):
        while not self.stopping.wait(1.0):
            self.ctx.bus.emit("aircraft", self.tracked())
