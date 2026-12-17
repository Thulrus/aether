"""SQLite persistence: events, devices, hotspots, sweeps, settings, bookmarks."""

import json
import sqlite3
import threading
import time

import numpy as np

from .bus import Bus, dumps
from .config import DB_PATH
from .knowledge import (aprs_details, aprs_summary, identify_freq, RTL433_METER_MODELS, classify, describe_fields, meter_summary,
                        normalize_meter, proximity)
from .util import band_label, epoch_to_iso, now_iso
from . import vehicles as veh

SCHEMA = """
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, epoch REAL, kind TEXT, device_key TEXT,
  model TEXT, freq_hz INTEGER, rssi REAL, snr REAL, summary TEXT, data TEXT);
CREATE INDEX IF NOT EXISTS ev_epoch ON events(epoch);
CREATE INDEX IF NOT EXISTS ev_dev ON events(device_key, epoch);
CREATE INDEX IF NOT EXISTS ev_kind ON events(kind, id);
CREATE TABLE IF NOT EXISTS devices(
  key TEXT PRIMARY KEY, kind TEXT, model TEXT, label TEXT, first_seen TEXT, last_seen TEXT,
  last_epoch REAL, count INTEGER, last_freq_hz INTEGER, last_rssi REAL, summary TEXT,
  last_data TEXT, favorite INTEGER DEFAULT 0, notes TEXT);
CREATE TABLE IF NOT EXISTS hotspots(
  bucket_hz INTEGER PRIMARY KEY, freq_hz INTEGER, max_db REAL, sum_db REAL, hits INTEGER,
  first_seen TEXT, last_seen TEXT, investigated INTEGER DEFAULT 0, identified TEXT);
CREATE TABLE IF NOT EXISTS sweeps(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT, start_hz INTEGER, stop_hz INTEGER,
  bin_hz INTEGER, db BLOB);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS bookmarks(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, freq_hz INTEGER, demod TEXT,
  bandwidth_hz INTEGER, notes TEXT);
CREATE TABLE IF NOT EXISTS listen_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT, start_epoch REAL, end_epoch REAL, freq_hz INTEGER, band TEXT);
CREATE INDEX IF NOT EXISTS listen_end ON listen_log(end_epoch);
CREATE TABLE IF NOT EXISTS aprs(
  callsign TEXT PRIMARY KEY, lat REAL, lon REAL, symbol TEXT, comment TEXT,
  last_seen TEXT, path TEXT, raw TEXT);
"""

DEFAULT_SETTINGS = {"lat": None, "lon": None, "station_name": "AETHER-1", "ppm": 0, "online_lookup": True,
                    "hour12": False}
DEFAULT_BOOKMARKS = [
    ("NOAA Weather 162.550", 162_550_000, "nfm", 12500, "NOAA weather radio channel 7"),
    ("NOAA Weather 162.400", 162_400_000, "nfm", 12500, "NOAA weather radio channel 2"),
    ("APRS 144.390", 144_390_000, "nfm", 12500, "Ham packet beacons (sounds like modem chirps)"),
    ("2m calling 146.520", 146_520_000, "nfm", 12500, "Amateur simplex calling frequency"),
    ("GMRS/FRS ch 1", 462_562_500, "nfm", 12500, "Walkie-talkies"),
    ("Airband guard 121.5", 121_500_000, "am", 10000, "Aviation emergency frequency"),
]

MAX_SWEEP_ROWS = 1200


class Store:
    def __init__(self, bus: Bus, path=DB_PATH):
        self.bus = bus
        self.lock = threading.RLock()
        self.camera = None  # set by core: Frigate photos for vehicles
        self.utility = None  # set by core: meter usage tables, fed from record()
        self.db = sqlite3.connect(str(path), check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(SCHEMA)
        if not self.db.execute("SELECT 1 FROM bookmarks LIMIT 1").fetchone() and \
                not self.db.execute("SELECT 1 FROM settings WHERE key='_seeded'").fetchone():
            self.db.executemany(
                "INSERT INTO bookmarks(name,freq_hz,demod,bandwidth_hz,notes) VALUES(?,?,?,?,?)",
                DEFAULT_BOOKMARKS)
            self.db.execute("INSERT INTO settings VALUES('_seeded','1')")
        self.db.commit()
        self._last_commit = time.time()
        self._migrate_meters()
        self._migrate_meter_sanity()
        self._migrate_aprs_summaries()
        self._close_stale_listens()

    # ------------------------------------------------------------ migrations

    def _migrate_meters(self):
        """v2: one device per physical meter (key meter:<serial>), whichever decoder/message heard it."""
        if self.get_json("_migrated_meters_v2"):
            return
        rows = self.db.execute(
            "SELECT id, epoch, kind, model, device_key, data FROM events WHERE kind='meter' OR "
            f"(kind='ism' AND model IN ({','.join('?' * len(RTL433_METER_MODELS))})) ORDER BY epoch",
            list(RTL433_METER_MODELS)).fetchall()
        old_keys, new_keys, last_idm = set(), set(), {}
        for r in rows:
            d = json.loads(r["data"] or "{}")
            if r["kind"] == "meter" and "Message" in d:
                t, m, decoder = d.get("Type"), d["Message"], "rtlamr"
            else:
                t, m, decoder = RTL433_METER_MODELS.get(r["model"]), d, "rtl_433"
            if not t:
                continue
            n = normalize_meter(t, m)
            old_keys.add(r["device_key"])
            if n["serial"] is None:
                continue
            if t == "IDM":
                last_idm[n["serial"]] = r["epoch"]
            elif t == "NetIDM" and r["epoch"] - last_idm.get(n["serial"], -99) < 3:
                self.db.execute("DELETE FROM events WHERE id=?", (r["id"],))
                continue
            key = f"meter:{n['serial']}"
            new_keys.add(key)
            data = {**d, "meter": n, "reading": n["reading"], "decoder": decoder}
            self.db.execute(
                "UPDATE events SET kind='meter', device_key=?, model=?, summary=?, data=? WHERE id=?",
                (key, f"{(n['commodity'] or 'utility').title()} meter", meter_summary(n), dumps(data), r["id"]))
        # carry user annotations, then rebuild the affected device rows from their events
        notes = {}
        for k in old_keys | new_keys:
            o = self.db.execute("SELECT label, favorite, notes FROM devices WHERE key=?", (k,)).fetchone()
            if o and (o["label"] or o["favorite"] or o["notes"]):
                notes.setdefault(k, dict(o))
        for k in old_keys | new_keys:
            self.db.execute("DELETE FROM devices WHERE key=?", (k,))
        for k in new_keys:
            self.rebuild_device(k)
        for k, o in notes.items():
            if k in new_keys:
                self.db.execute("UPDATE devices SET label=?, favorite=?, notes=? WHERE key=?",
                                (o["label"], o["favorite"], o["notes"], k))
        self.db.execute("INSERT OR REPLACE INTO settings VALUES('_migrated_meters_v2', 'true')")
        self.db.commit()

    def _migrate_meter_sanity(self):
        """v3: re-normalize meter events whose reading is implausible (misread NetIDM-style packets)."""
        if self.get_json("_migrated_meters_v3"):
            return
        touched = set()
        for r in self.db.execute("SELECT id, device_key, data FROM events WHERE kind='meter'").fetchall():
            d = json.loads(r["data"] or "{}")
            n = d.get("meter") or {}
            if not isinstance(n.get("reading"), (int, float)) or n["reading"] <= 99_999_999:
                continue
            src = d["Message"] if "Message" in d else d
            n = normalize_meter(n.get("msg_type") or "IDM", src)
            d.update(meter=n, reading=n["reading"])
            self.db.execute("UPDATE events SET summary=?, data=? WHERE id=?", (meter_summary(n), dumps(d), r["id"]))
            touched.add(r["device_key"])
        for k in touched:
            o = self.db.execute("SELECT label, favorite, notes FROM devices WHERE key=?", (k,)).fetchone()
            self.rebuild_device(k)
            if o:
                self.db.execute("UPDATE devices SET label=?, favorite=?, notes=? WHERE key=?",
                                (o["label"], o["favorite"], o["notes"], k))
        self.db.execute("INSERT OR REPLACE INTO settings VALUES('_migrated_meters_v3', 'true')")
        self.db.commit()

    def _migrate_aprs_summaries(self):
        if self.get_json("_migrated_aprs_v2"):
            return
        for r in self.db.execute("SELECT id, data FROM events WHERE kind='aprs'").fetchall():
            d = json.loads(r["data"] or "{}")
            if d.get("callsign"):
                self.db.execute("UPDATE events SET summary=? WHERE id=?",
                                (aprs_summary(d["callsign"], aprs_details(d)), r["id"]))
        self.db.execute("UPDATE devices SET summary=(SELECT summary FROM events e WHERE e.device_key=devices.key "
                        "ORDER BY epoch DESC LIMIT 1) WHERE kind='aprs'")
        self.db.execute("INSERT OR REPLACE INTO settings VALUES('_migrated_aprs_v2', 'true')")
        self.db.commit()

    def rebuild_device(self, key):
        agg = self.db.execute(
            "SELECT COUNT(*) n, MIN(epoch) e0, MAX(epoch) e1 FROM events WHERE device_key=?", (key,)).fetchone()
        if not agg["n"]:
            return
        first = self.db.execute("SELECT ts FROM events WHERE device_key=? ORDER BY epoch LIMIT 1", (key,)).fetchone()
        last = self.db.execute("SELECT * FROM events WHERE device_key=? ORDER BY epoch DESC LIMIT 1", (key,)).fetchone()
        self.db.execute(
            "INSERT OR REPLACE INTO devices(key,kind,model,first_seen,last_seen,last_epoch,count,last_freq_hz,"
            "last_rssi,summary,last_data,favorite) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)",
            (key, last["kind"], last["model"], first["ts"], last["ts"], agg["e1"], agg["n"], last["freq_hz"],
             last["rssi"], last["summary"], last["data"]))

    # ------------------------------------------------------------ vehicles (TPMS)

    def listen_open(self, freqs_mhz) -> list[int]:
        """rtl_433 started listening on these frequencies; returns listen_log ids to close later."""
        ids, t = [], time.time()
        with self.lock:
            for f in freqs_mhz:
                b = veh.band_of(float(f) * 1e6)
                if b:
                    cur = self.db.execute("INSERT INTO listen_log(start_epoch,end_epoch,freq_hz,band) VALUES(?,?,?,?)",
                                          (t, None, int(float(f) * 1e6), b))
                    ids.append(cur.lastrowid)
            self._commit(force=True)
        return ids

    def listen_close(self, ids):
        if not ids:
            return
        with self.lock:
            self.db.executemany("UPDATE listen_log SET end_epoch=? WHERE id=?", [(time.time(), i) for i in ids])
            self._commit(force=True)

    def _close_stale_listens(self):
        """A session left open by a crash ended, at the latest, at its last decode on that band."""
        with self.lock:
            for r in self.db.execute("SELECT id, start_epoch, band FROM listen_log WHERE end_epoch IS NULL").fetchall():
                last = self.db.execute("SELECT MAX(epoch) FROM events WHERE kind='ism' AND epoch>=?",
                                       (r["start_epoch"],)).fetchone()[0]
                self.db.execute("UPDATE listen_log SET end_epoch=? WHERE id=?", (last or r["start_epoch"], r["id"]))
            self.db.commit()

    def vehicle_pins(self) -> list[dict]:
        return self.get_json("vehicle_pins") or []

    def vehicles(self, hours: float = 48):
        """Tire sensors grouped into vehicles, each with a presence timeline over the last `hours`."""
        now = time.time()
        since = now - hours * 3600
        devs = [d for d in self.devices(kind="ism") if (d.get("profile") or {}).get("category") == "tpms"]
        events: dict[str, list] = {}
        readings: dict[str, dict] = {}
        with self.lock:
            if devs:
                keys = [d["key"] for d in devs]
                for r in self.db.execute(
                        f"SELECT device_key, epoch, freq_hz, data FROM events WHERE epoch>=? AND device_key IN "
                        f"({','.join('?' * len(keys))}) ORDER BY epoch", [since, *keys]):
                    d = json.loads(r["data"] or "{}")
                    rd = veh.reading(d)
                    acc = readings.setdefault(r["device_key"], {"good": None, "bad_n": 0, "bad_why": None})
                    if rd["bad"]:  # a corrupt decode: neither its values nor its timing count
                        acc["bad_n"] += 1
                        acc["bad_why"] = rd["bad"]
                        continue
                    acc["good"] = rd
                    events.setdefault(r["device_key"], []).append(
                        (r["epoch"], veh.band_of(r["freq_hz"]), rd["temperature_C"], bool(d.get("moving"))))
            logged = [(r[0], r[1] if r[1] is not None else now, r[2])
                      for r in self.db.execute("SELECT start_epoch, end_epoch, band FROM listen_log "
                                               "WHERE COALESCE(end_epoch, start_epoch)>=? OR end_epoch IS NULL", (since,))]
            decodes = [(r[0], veh.band_of(r[1])) for r in self.db.execute(
                "SELECT epoch, freq_hz FROM events WHERE kind='ism' AND epoch>=? AND "
                "((freq_hz BETWEEN 313500000 AND 316500000) OR (freq_hz BETWEEN 432500000 AND 435500000))", (since,))]
        windows = veh.listen_windows(logged, decodes, since, now)
        pins = self.vehicle_pins()
        out = veh.build(devs, events, windows, pins, since, now, readings)
        if self.camera:
            self.camera.attach(out, pins)
        return out

    def _save_pins(self, pins):
        pins = [p for p in pins if p.get("sensors")]
        self.put_json("vehicle_pins", pins)
        return pins

    @staticmethod
    def _ensure_pin(pins: list, vid: str, current: list[dict]) -> dict:
        """The pin for vehicle `vid`; an auto-grouped vehicle is pinned with its current sensors."""
        pin = next((p for p in pins if p["id"] == vid), None)
        if pin is None:
            v = next((v for v in current if v["vehicle_id"] == vid), None)
            if v is None:
                raise KeyError(vid)
            pin = {"id": f"v{int(time.time() * 1000):x}{len(pins)}", "model": v["model"],
                   "sensors": [t["key"] for t in v["tires"]]}
            pins.append(pin)
        return pin

    def update_vehicle(self, vid: str, body: dict, current: list[dict]) -> str:
        """Name / mark mine / hide / set the sensors of a vehicle. An auto-grouped vehicle becomes pinned."""
        pins = self.vehicle_pins()
        pin = self._ensure_pin(pins, vid, current)
        for f in ("name", "notes"):
            if f in body:
                pin[f] = str(body[f]).strip() or None if body[f] is not None else None
        for f in ("mine", "hidden"):
            if f in body:
                pin[f] = bool(body[f])
        if "dash_psi" in body:  # what the car's own display says: scale this car's readings to match
            raw = [t["psi_raw"] for v in current if v["vehicle_id"] == vid for t in v["tires"] if t.get("psi_raw")]
            dash = body["dash_psi"]
            if dash in (None, "", 0) or not raw:
                pin.pop("psi_scale", None)
            else:
                pin["psi_scale"] = round(float(dash) / (sum(raw) / len(raw)), 4)
        if "photo" in body:  # the user confirms which camera photo shows this car (None: undo)
            ph = body["photo"]
            if not ph:
                pin.pop("photo", None)
            else:
                c = next((c for v in current if v["vehicle_id"] == vid
                          for c in ((v.get("camera") or {}).get("candidates") or []) if c["id"] == ph), None)
                if c is None:
                    raise KeyError(ph)
                pin["photo"] = {"id": c["id"], "camera": c["camera"], "time": c["time"], "confirmed": time.time()}
        if body.get("photo_reject"):  # "that's not this car": never suggest that photo again
            ph = str(body["photo_reject"])
            pin["photo_rejects"] = list(dict.fromkeys([*(pin.get("photo_rejects") or []), ph]))
            if (pin.get("photo") or {}).get("id") == ph:
                pin.pop("photo")
        if "sensors" in body:
            want = [str(k) for k in body["sensors"]]
            for p in pins:  # a sensor belongs to one vehicle only
                p["sensors"] = [k for k in p["sensors"] if k not in want]
            pin["sensors"] = want
        self._save_pins(pins)
        return pin["id"]

    def move_tire(self, sensor: str, to: str | None, current: list[dict]) -> str:
        """Move one sensor into vehicle `to` (None: a vehicle of its own). Both vehicles become pinned,
        so the automatic grouping can't undo the move."""
        src = next((v for v in current if any(t["key"] == sensor for t in v["tires"])), None)
        if src is None:
            raise KeyError(sensor)
        pins = self.vehicle_pins()
        self._ensure_pin(pins, src["vehicle_id"], current)
        if to:
            dst = self._ensure_pin(pins, to, current)
        else:
            dst = {"id": f"v{int(time.time() * 1000):x}{len(pins)}", "model": src["model"], "sensors": []}
            pins.append(dst)
        for p in pins:
            p["sensors"] = [k for k in p["sensors"] if k != sensor]
        dst["sensors"].append(sensor)
        self._save_pins(pins)
        return dst["id"]

    def unpin_vehicle(self, vid: str) -> bool:
        pins = self.vehicle_pins()
        keep = [p for p in pins if p["id"] != vid]
        self._save_pins(keep)
        return len(keep) != len(pins)

    def _commit(self, force=False):
        # Batch commits: at most every 0.5 s under load.
        if force or time.time() - self._last_commit > 0.5:
            self.db.commit()
            self._last_commit = time.time()

    def flush(self):
        """Commit any batched writes (called every couple of seconds by the status ticker)."""
        with self.lock:
            if self.db.in_transaction:
                self.db.commit()
                self._last_commit = time.time()

    # ------------------------------------------------------------ events/devices

    @staticmethod
    def _event_row(r) -> dict:
        return {
            "id": r["id"], "ts": r["ts"], "kind": r["kind"], "device_key": r["device_key"],
            "model": r["model"], "freq_hz": r["freq_hz"], "rssi": r["rssi"], "snr": r["snr"],
            "summary": r["summary"], "data": json.loads(r["data"] or "{}"),
        }

    @staticmethod
    def _device_row(r) -> dict:
        return {
            "key": r["key"], "kind": r["kind"], "model": r["model"], "label": r["label"],
            "first_seen": r["first_seen"], "last_seen": r["last_seen"], "count": r["count"],
            "last_freq_hz": r["last_freq_hz"], "last_rssi": r["last_rssi"], "summary": r["summary"],
            "last_data": json.loads(r["last_data"] or "{}"), "favorite": bool(r["favorite"]),
            "notes": r["notes"],
        } | {"profile": None}

    @staticmethod
    def _with_profile(d: dict) -> dict:
        try:
            d["profile"] = classify(d["kind"], d["model"], d["last_data"])
        except Exception as e:  # noqa: BLE001 — knowledge is best-effort, never break the API
            d["profile"] = {"category": "other", "category_label": "Device", "icon": "◈",
                            "title": d["model"] or d["key"], "description": f"(classifier error {e!r})"}
        return d

    def record(self, kind, summary, data, device_key=None, model=None, freq_hz=None,
               rssi=None, snr=None, log_event=True) -> tuple[dict | None, bool]:
        """Store an observation. Updates the device; optionally logs an event.

        Returns (event or None, is_new_device).
        """
        ts, epoch = now_iso(), time.time()
        freq_hz = int(freq_hz) if freq_hz else None
        data_json = dumps(data)
        event = None
        with self.lock:
            if log_event:
                cur = self.db.execute(
                    "INSERT INTO events(ts,epoch,kind,device_key,model,freq_hz,rssi,snr,summary,data)"
                    " VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (ts, epoch, kind, device_key, model, freq_hz, rssi, snr, summary, data_json))
                event = {"id": cur.lastrowid, "ts": ts, "kind": kind, "device_key": device_key,
                         "model": model, "freq_hz": freq_hz, "rssi": rssi, "snr": snr,
                         "summary": summary, "data": data}
            if kind == "meter" and self.utility is not None:
                try:
                    self.utility.ingest(epoch, data, rssi, commit=False)
                except Exception as e:  # noqa: BLE001 - analysis tables must never cost us the raw event
                    print(f"utility ingest failed: {e!r}", flush=True)
            device = None
            if device_key:
                self.db.execute(
                    """INSERT INTO devices(key,kind,model,first_seen,last_seen,last_epoch,count,
                         last_freq_hz,last_rssi,summary,last_data)
                       VALUES(?,?,?,?,?,?,1,?,?,?,?)
                       ON CONFLICT(key) DO UPDATE SET last_seen=excluded.last_seen,
                         last_epoch=excluded.last_epoch, count=count+1,
                         last_freq_hz=COALESCE(excluded.last_freq_hz,last_freq_hz),
                         last_rssi=COALESCE(excluded.last_rssi,last_rssi),
                         summary=excluded.summary, last_data=excluded.last_data""",
                    (device_key, kind, model, ts, ts, epoch, freq_hz, rssi, summary, data_json))
                row = self.db.execute("SELECT * FROM devices WHERE key=?", (device_key,)).fetchone()
                device = self._with_profile(self._device_row(row))
                device["is_new"] = row["count"] == 1
            self._commit()
        if event:
            self.bus.emit("event", event)
        if device:
            self.bus.emit("device", device)
        return event, bool(device and device["is_new"])

    def events(self, limit=200, before_id=None, kind=None, device_key=None, q=None):
        sql, args = "SELECT * FROM events WHERE 1=1", []
        if before_id:
            sql += " AND id<?"; args.append(int(before_id))
        if kind:
            sql += " AND kind=?"; args.append(kind)
        if device_key:
            sql += " AND device_key=?"; args.append(device_key)
        if q:
            sql += " AND (summary LIKE ? OR model LIKE ? OR device_key LIKE ? OR data LIKE ?)"
            args += [f"%{q}%"] * 4
        sql += " ORDER BY id DESC LIMIT ?"; args.append(min(int(limit), 2000))
        with self.lock:
            return [self._event_row(r) for r in self.db.execute(sql, args)]

    def devices(self, kind=None, q=None, sort="last_seen"):
        order = {"last_seen": "last_epoch DESC", "count": "count DESC",
                 "first_seen": "first_seen DESC"}.get(sort, "last_epoch DESC")
        sql, args = "SELECT * FROM devices WHERE 1=1", []
        if kind:
            sql += " AND kind=?"; args.append(kind)
        if q:
            sql += " AND (key LIKE ? OR model LIKE ? OR label LIKE ? OR summary LIKE ? OR notes LIKE ?)"
            args += [f"%{q}%"] * 5
        sql += f" ORDER BY favorite DESC, {order} LIMIT 2000"
        with self.lock:
            rows = [self._device_row(r) for r in self.db.execute(sql, args)]
        return [self._with_profile(d) for d in rows]

    def device(self, key):
        with self.lock:
            r = self.db.execute("SELECT * FROM devices WHERE key=?", (key,)).fetchone()
        return self._with_profile(self._device_row(r)) if r else None

    def device_insight(self, key) -> dict:
        """Deeper look for the detail drawer: field glossary, reporting rhythm, proximity, signal trend."""
        d = self.device(key)
        if not d:
            return {}
        with self.lock:
            rows = self.db.execute(
                "SELECT epoch, snr, rssi FROM events WHERE device_key=? ORDER BY epoch DESC LIMIT 200",
                (key,)).fetchall()
        epochs = sorted(r["epoch"] for r in rows)
        gaps = np.diff(epochs) if len(epochs) > 1 else np.array([])
        gaps = gaps[gaps > 2]  # ignore repeats within a burst
        snrs = [r["snr"] for r in rows if r["snr"] is not None]
        interval = float(np.median(gaps)) if len(gaps) else None
        rhythm = None
        if interval:
            reg = float(np.median(np.abs(gaps - interval))) if len(gaps) > 2 else None
            rhythm = {"median_s": round(interval, 1), "samples": int(len(gaps)),
                      "regular": bool(reg is not None and reg < max(3.0, 0.15 * interval))}
        snr_med = float(np.median(snrs)) if snrs else None
        extra = self._meter_insight(d) if d["kind"] == "meter" else {}
        return {**extra, "fields": describe_fields(d["last_data"]), "rhythm": rhythm,
                "proximity": proximity(snr_med, d["kind"]),
                "snr_median": None if snr_med is None else round(snr_med, 1)}

    def _meter_insight(self, d) -> dict:
        """Usage over the time we've heard it, and meters with neighbouring serials (installed together)."""
        out = {}
        with self.lock:
            rows = self.db.execute("SELECT epoch, data FROM events WHERE device_key=? ORDER BY epoch",
                                   (d["key"],)).fetchall()
            pts = []
            for r in rows:
                v = (json.loads(r["data"] or "{}").get("meter") or {}).get("reading")
                if isinstance(v, (int, float)):
                    pts.append((r["epoch"], v))
            if len(pts) >= 2 and pts[-1][0] - pts[0][0] > 600:
                hours = (pts[-1][0] - pts[0][0]) / 3600
                delta = pts[-1][1] - pts[0][1]
                out["usage"] = {"delta": delta, "hours": round(hours, 2), "per_hour": round(delta / hours, 2),
                                "readings": len(pts)}
            try:
                serial = int(d["key"].split(":", 1)[1])
            except (ValueError, IndexError):
                return out
            near = []
            for r in self.db.execute("SELECT key, model FROM devices WHERE kind='meter' AND key!=?", (d["key"],)):
                try:
                    o = int(r["key"].split(":", 1)[1])
                except (ValueError, IndexError):
                    continue
                if abs(o - serial) <= 8:
                    near.append({"key": r["key"], "model": r["model"], "serial": o})
            if near:
                out["neighbours"] = sorted(near, key=lambda x: x["serial"])
        return out

    def patch_device(self, key, label=None, favorite=None, notes=None, fields=()):
        with self.lock:
            if "label" in fields:
                self.db.execute("UPDATE devices SET label=? WHERE key=?", (label or None, key))
            if "favorite" in fields:
                self.db.execute("UPDATE devices SET favorite=? WHERE key=?", (int(bool(favorite)), key))
            if "notes" in fields:
                self.db.execute("UPDATE devices SET notes=? WHERE key=?", (notes or None, key))
            self._commit(force=True)
        dev = self.device(key)
        if dev:
            self.bus.emit("device", dev)
        return dev

    SERIES_SKIP = {"id", "channel", "protocol", "subtype", "message_type", "sequence_num",
                   "battery_ok", "mic", "noise", "freq1", "freq2", "len", "Offset", "Length",
                   "ID", "EndpointID", "ERTSerialNumber", "Type", "ProtocolID", "EndpointType",
                   "ChecksumVal", "PacketCRC", "messages", "rssi", "snr", "freq", "PacketTypeID",
                   "PacketLength", "ConsumptionIntervalCount", "ModuleProgrammingState", "TransmitTimeOffset",
                   "MeterIdCRC", "SerialNumberCRC", "ERTType", "LastConsumptionCount", "Consumption", "Tamper",
                   "ApplicationVersion", "AsynchronousCounters", "FrameSync", "ert_type", "serial"}

    def series(self, key, hours=24):
        since = time.time() - float(hours) * 3600
        fields: dict[str, list] = {}
        with self.lock:
            rows = self.db.execute(
                "SELECT ts, rssi, snr, data FROM events WHERE device_key=? AND epoch>=? ORDER BY epoch",
                (key, since)).fetchall()
        for r in rows:
            data = json.loads(r["data"] or "{}")
            flat = dict(data)
            if isinstance(data.get("Message"), dict):  # rtlamr nests the payload
                flat.update(data["Message"])
            for k, v in flat.items():
                if k in self.SERIES_SKIP or isinstance(v, bool) or not isinstance(v, (int, float)):
                    continue
                fields.setdefault(k, []).append([r["ts"], v])
            for k in ("rssi", "snr"):
                if r[k] is not None:
                    fields.setdefault(k, []).append([r["ts"], r[k]])
        return {"fields": fields}

    def counts(self):
        with self.lock:
            ev = self.db.execute("SELECT COUNT(*) FROM events").fetchone()[0]
            dv = self.db.execute("SELECT COUNT(*) FROM devices").fetchone()[0]
            hr = self.db.execute("SELECT COUNT(*) FROM events WHERE epoch>=?",
                                 (time.time() - 3600,)).fetchone()[0]
            hs = self.db.execute("SELECT COUNT(*) FROM hotspots").fetchone()[0]
        return {"events": ev, "devices": dv, "events_last_hour": hr, "hotspots": hs}

    def stats(self):
        now = time.time()
        start = int(now // 3600 * 3600) - 23 * 3600
        with self.lock:
            by_kind = dict(self.db.execute("SELECT kind, COUNT(*) FROM events GROUP BY kind").fetchall())
            dev_kind = dict(self.db.execute("SELECT kind, COUNT(*) FROM devices GROUP BY kind").fetchall())
            per_hour = dict(self.db.execute(
                "SELECT CAST(epoch/3600 AS INTEGER)*3600 h, COUNT(*) FROM events WHERE epoch>=? GROUP BY h",
                (start,)).fetchall())
            top = self.db.execute(
                "SELECT model, COUNT(*) n FROM events WHERE model IS NOT NULL GROUP BY model ORDER BY n DESC LIMIT 10"
            ).fetchall()
        hours = [[epoch_to_iso(h), per_hour.get(h, 0)] for h in range(start, start + 24 * 3600, 3600)]
        return {"events_by_kind": by_kind, "events_per_hour": hours, "devices_by_kind": dev_kind,
                "top_models": [[r[0], r[1]] for r in top], "census": self.census()}

    def census(self) -> list[dict]:
        """Plain-language inventory of what's around: [{icon, text, href}] (most interesting first)."""
        devs = self.devices()
        cats: dict[str, list] = {}
        for d in devs:
            cats.setdefault(d["profile"]["category"], []).append(d)
        out = []
        meters = cats.get("utility_meter", [])
        if meters:
            by = {}
            for d in meters:
                by[d["profile"].get("commodity") or "unknown"] = by.get(d["profile"].get("commodity") or "unknown", 0) + 1
            parts = ", ".join(f"{n} {k}" for k, n in sorted(by.items(), key=lambda x: -x[1]))
            out.append({"icon": "ϟ", "href": "#devices?kind=meter",
                        "text": f"{len(meters)} utility meters ({parts}) reporting their readings"})
        veh = self.vehicles()
        if veh:
            veh = [v for v in veh if not v["hidden"]]
            parked = sum(1 for v in veh if v["role"] == "resident")
            low = sum(1 for v in veh if v["low_tire"])
            t = f"{len(veh)} cars identified by their tire sensors"
            if parked:
                t += f", {parked} parked here regularly"
            if low:
                t += f", {low} with a low tire"
            out.append({"icon": "🚗", "href": "#devices?kind=vehicles", "text": t})
        wx = cats.get("weather_station", []) + cats.get("thermometer", [])
        if wx:
            out.append({"icon": "🌡", "href": "#devices?kind=ism",
                        "text": f"{len(wx)} home weather sensors ({', '.join(sorted({d['profile']['title'] for d in wx}))})"})
        ac = cats.get("aircraft", [])
        if ac:
            ops = {d["profile"].get("operator") for d in ac if d["profile"].get("operator")}
            out.append({"icon": "✈", "href": "#devices?kind=adsb",
                        "text": f"{len(ac)} aircraft" + (f" incl. {', '.join(sorted(ops)[:4])}" if ops else "")})
        ham = [d for k, v in cats.items() if k.startswith("aprs") for d in v]
        if ham:
            infra = len(cats.get("aprs_infra", []))
            out.append({"icon": "📡", "href": "#devices?kind=aprs",
                        "text": f"{len(ham)} ham radio stations" + (f", {infra} of them relays or internet gateways" if infra else "")})
        rest = [d for k, v in cats.items() if k not in ("utility_meter", "tpms", "weather_station", "thermometer",
                                                         "aircraft") and not k.startswith("aprs") for d in v]
        if rest:
            out.append({"icon": "◈", "href": "#devices",
                        "text": f"{len(rest)} other devices: " + ", ".join(sorted({d['profile']['category_label'] for d in rest}))})
        return out

    # ------------------------------------------------------------ hotspots

    @staticmethod
    def _hotspot_row(r) -> dict:
        return {
            "freq_hz": r["freq_hz"], "max_db": round(r["max_db"], 1),
            "avg_db": round(r["sum_db"] / max(r["hits"], 1), 1), "hits": r["hits"],
            "first_seen": r["first_seen"], "last_seen": r["last_seen"],
            "investigated": bool(r["investigated"]), "identified": r["identified"],
            "band": band_label(r["freq_hz"]),
            "ident": identify_freq(r["freq_hz"]),
        }

    def hotspot_hit(self, bucket_hz, freq_hz, above_db) -> tuple[dict, bool]:
        ts = now_iso()
        with self.lock:
            existing = self.db.execute("SELECT * FROM hotspots WHERE bucket_hz=?", (bucket_hz,)).fetchone()
            if existing:
                new_peak = above_db > existing["max_db"]
                self.db.execute(
                    "UPDATE hotspots SET hits=hits+1, sum_db=sum_db+?, last_seen=?,"
                    " max_db=MAX(max_db,?), freq_hz=CASE WHEN ? THEN ? ELSE freq_hz END WHERE bucket_hz=?",
                    (above_db, ts, above_db, int(new_peak), int(freq_hz), bucket_hz))
            else:
                self.db.execute(
                    "INSERT INTO hotspots(bucket_hz,freq_hz,max_db,sum_db,hits,first_seen,last_seen)"
                    " VALUES(?,?,?,?,1,?,?)", (bucket_hz, int(freq_hz), above_db, above_db, ts, ts))
            self._commit()
            r = self.db.execute("SELECT * FROM hotspots WHERE bucket_hz=?", (bucket_hz,)).fetchone()
        return self._hotspot_row(r), existing is None

    def hotspot_bucket_in(self, lo_hz, hi_hz) -> int | None:
        """Existing hotspot inside [lo, hi] (most hits first), so a wide emitter keeps one identity."""
        with self.lock:
            r = self.db.execute(
                "SELECT bucket_hz FROM hotspots WHERE freq_hz BETWEEN ? AND ? ORDER BY hits DESC LIMIT 1",
                (int(lo_hz), int(hi_hz))).fetchone()
        return r[0] if r else None

    def hotspots(self, limit=100, uninvestigated=False):
        sql = "SELECT * FROM hotspots"
        if uninvestigated:
            sql += " WHERE investigated=0"
        sql += " ORDER BY hits DESC, max_db DESC LIMIT ?"
        with self.lock:
            return [self._hotspot_row(r) for r in self.db.execute(sql, (int(limit),))]

    def hotspot_investigated(self, freq_hz, identified: list[str]):
        with self.lock:
            self.db.execute(
                "UPDATE hotspots SET investigated=1, identified=? WHERE freq_hz=?",
                (", ".join(identified) if identified else None, int(freq_hz)))
            self._commit(force=True)
            r = self.db.execute("SELECT * FROM hotspots WHERE freq_hz=?", (int(freq_hz),)).fetchone()
        if r:
            self.bus.emit("hotspot", self._hotspot_row(r))

    # ------------------------------------------------------------ sweeps

    def add_sweep(self, start_hz, stop_hz, bin_hz, db: np.ndarray, ts):
        with self.lock:
            self.db.execute("INSERT INTO sweeps(ts,start_hz,stop_hz,bin_hz,db) VALUES(?,?,?,?,?)",
                            (ts, int(start_hz), int(stop_hz), int(bin_hz),
                             db.astype(np.float32).tobytes()))
            self.db.execute("DELETE FROM sweeps WHERE id <= (SELECT MAX(id) FROM sweeps) - ?",
                            (MAX_SWEEP_ROWS,))
            self._commit(force=True)

    def sweep_latest(self):
        with self.lock:
            r = self.db.execute("SELECT * FROM sweeps ORDER BY id DESC LIMIT 1").fetchone()
        if not r:
            return None
        return {"ts": r["ts"], "start_hz": r["start_hz"], "stop_hz": r["stop_hz"], "bin_hz": r["bin_hz"],
                "db": [round(float(x), 1) for x in np.frombuffer(r["db"], dtype=np.float32)]}

    def sweep_history(self, limit=60):
        latest = self.sweep_latest()
        if not latest:
            return {"start_hz": 0, "stop_hz": 0, "bin_hz": 0, "rows": []}
        with self.lock:
            rows = self.db.execute(
                "SELECT ts, db FROM sweeps WHERE start_hz=? AND stop_hz=? AND bin_hz=?"
                " ORDER BY id DESC LIMIT ?",
                (latest["start_hz"], latest["stop_hz"], latest["bin_hz"], int(limit))).fetchall()
        out = [{"ts": r["ts"], "db": [round(float(x), 1) for x in np.frombuffer(r["db"], dtype=np.float32)]}
               for r in reversed(rows)]
        return {"start_hz": latest["start_hz"], "stop_hz": latest["stop_hz"],
                "bin_hz": latest["bin_hz"], "rows": out}

    def sweep_overview(self, start_hz, stop_hz, n=1000):
        """Merge recent sweeps (any grid, newest wins) into n bins over [start_hz, stop_hz)."""
        n = max(10, min(int(n), 5000))
        start_hz, stop_hz = float(start_hz), float(stop_hz)
        out = np.full(n, np.nan, dtype=np.float32)
        oldest_ts = None
        with self.lock:
            rows = self.db.execute(
                "SELECT ts, start_hz, stop_hz, bin_hz, db FROM sweeps WHERE stop_hz>? AND start_hz<?"
                " ORDER BY id DESC LIMIT 300", (start_hz, stop_hz)).fetchall()
        seen_grids = set()
        width = (stop_hz - start_hz) / n
        for r in rows:
            grid = (r["start_hz"], r["stop_hz"], r["bin_hz"])
            if grid in seen_grids:
                continue
            seen_grids.add(grid)
            db = np.frombuffer(r["db"], dtype=np.float32)
            f = r["start_hz"] + (np.arange(len(db)) + 0.5) * r["bin_hz"]
            idx = np.floor((f - start_hz) / width).astype(int)
            ok = (idx >= 0) & (idx < n)
            if not ok.any():
                continue
            tmp = np.full(n, -np.inf, dtype=np.float32)
            np.maximum.at(tmp, idx[ok], db[ok])
            tmp[np.isinf(tmp)] = np.nan
            fill = np.isnan(out) & ~np.isnan(tmp)
            if fill.any():
                out[fill] = tmp[fill]
                oldest_ts = r["ts"]
            if not np.isnan(out).any():
                break
        return {"start_hz": int(start_hz), "stop_hz": int(stop_hz), "n": n, "ts": oldest_ts,
                "db": [None if np.isnan(x) else round(float(x), 1) for x in out]}

    # ------------------------------------------------------------ settings / bookmarks / aprs

    def settings(self) -> dict:
        with self.lock:
            rows = dict(self.db.execute("SELECT key, value FROM settings").fetchall())
        out = dict(DEFAULT_SETTINGS)
        for k in DEFAULT_SETTINGS:
            if k in rows:
                out[k] = json.loads(rows[k])
        return out

    def put_settings(self, patch: dict) -> dict:
        with self.lock:
            for k, v in patch.items():
                if k in DEFAULT_SETTINGS:
                    self.db.execute("INSERT OR REPLACE INTO settings VALUES(?,?)", (k, json.dumps(v)))
            self._commit(force=True)
        return self.settings()

    def get_json(self, key, default=None):
        with self.lock:
            r = self.db.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return json.loads(r[0]) if r else default

    def put_json(self, key, value):
        with self.lock:
            self.db.execute("INSERT OR REPLACE INTO settings VALUES(?,?)", (key, json.dumps(value)))
            self._commit(force=True)

    def bookmarks(self):
        with self.lock:
            return [dict(r) for r in self.db.execute("SELECT * FROM bookmarks ORDER BY freq_hz")]

    def add_bookmark(self, b: dict):
        with self.lock:
            cur = self.db.execute(
                "INSERT INTO bookmarks(name,freq_hz,demod,bandwidth_hz,notes) VALUES(?,?,?,?,?)",
                (b.get("name") or "Untitled", int(b["freq_hz"]), b.get("demod") or "nfm",
                 int(b.get("bandwidth_hz") or 12500), b.get("notes")))
            self._commit(force=True)
            return dict(self.db.execute("SELECT * FROM bookmarks WHERE id=?", (cur.lastrowid,)).fetchone())

    def delete_bookmark(self, bid):
        with self.lock:
            self.db.execute("DELETE FROM bookmarks WHERE id=?", (int(bid),))
            self._commit(force=True)

    def upsert_aprs(self, st: dict):
        with self.lock:
            self.db.execute(
                "INSERT OR REPLACE INTO aprs(callsign,lat,lon,symbol,comment,last_seen,path,raw)"
                " VALUES(:callsign,:lat,:lon,:symbol,:comment,:last_seen,:path,:raw)", st)
            self._commit()

    def aprs_stations(self, hours=24):
        with self.lock:
            rows = self.db.execute("SELECT * FROM aprs ORDER BY last_seen DESC LIMIT 500").fetchall()
        return [dict(r) for r in rows]

    def close(self):
        with self.lock:
            self.db.commit()
            self.db.close()
