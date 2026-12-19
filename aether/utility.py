"""Utility meters: usage over time, which meters are this house's, what the usage means, and the neighbourhood.

Two compact tables are kept from the meter decodes (live, plus a one-off backfill from events):

- meter_reads: register readings, one row per change, the last unchanged reading before each change (so a
  draw's start is known to the minute), and a heartbeat every HEARTBEAT_S while nothing changes.
- meter_slots: 5-minute consumption from IDM packets. An IDM packet carries the 47 latest complete intervals
  (newest first) and TransmitTimeOffset, the time into the current interval in 1/16 s. So interval k spans
  [anchor - 300(k+1), anchor - 300k] with anchor = t - offset/16: every interval lands on its true clock time.
  Each meter keeps its own interval phase (drift measured at ~1 s/day).

Units (checked against the neighbourhood's medians, Dec 2026): ERT electric registers count 10 Wh
(median 24 kWh/day), ERT gas counts ft³ (median 580 ft³/day ≈ 5.8 therms in a cold-climate December), Neptune R900
water counts 0.1 gal (median 163 gal/day). Per-meter overrides live in setting `utility.units`.

Which meters are ours: Home Assistant's furnace heat call (homeassistant.py) against each meter's usage. Our
gas meter turns only while the furnace burns (plus the water heater and stove), and our electric meter shows
the blower. Water has no direct HA signal: it is matched against our gas meter's non-furnace burns (a gas
water heater fires after hot water is drawn) and by a tap test (run water at a known time).
"""

import bisect
import json
import math
import statistics
import threading
import time
from datetime import datetime, timedelta

from .util import clock_hm

SCHEMA = """
CREATE TABLE IF NOT EXISTS meter_meta(
  serial INTEGER PRIMARY KEY, commodity TEXT, ert_type TEXT, types TEXT, phase REAL,
  first REAL, last REAL, heard INTEGER DEFAULT 0, rssi_sum REAL DEFAULT 0, rssi_n INTEGER DEFAULT 0,
  rssi_max REAL, flags TEXT);
CREATE TABLE IF NOT EXISTS meter_reads(
  serial INTEGER, epoch REAL, reading INTEGER, PRIMARY KEY(serial, epoch)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meter_slots(
  serial INTEGER, slot INTEGER, units INTEGER, PRIMARY KEY(serial, slot)) WITHOUT ROWID;
"""

SLOT_S = 300
HEARTBEAT_S = 600
MAX_INTERP_S = 3 * 3600        # spread usage linearly across a gap between reads at most this long
PRECISE_GAP_S = 1800           # a gap this short places usage well enough to count as covered
UNITS = {"electric": (0.01, "kWh"), "gas": (1.0, "ft³"), "water": (0.1, "gal")}
R900_FLAGS = ("leak", "leaknow", "backflow", "nouse")
BTU_PER_FT3 = 1037
# The user's rates, from their bills (set in the UI; stored in the DB, never in code)
PRICE_KEYS = ("electric_kwh", "gas_dth", "gas_btu_factor", "water_kgal")
CACHE_S = 120


# ---------------------------------------------------------------- small numeric helpers

def pearson(xs, ys) -> float | None:
    n = len(xs)
    if n < 3:
        return None
    mx, my = sum(xs) / n, sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    syy = sum((y - my) ** 2 for y in ys)
    if sxx <= 0 or syy <= 0:
        return None
    return sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / math.sqrt(sxx * syy)


def linfit(xs, ys) -> tuple[float, float] | None:
    """Least squares y = a + b x -> (a, b)."""
    n = len(xs)
    if n < 3:
        return None
    mx, my = sum(xs) / n, sum(ys) / n
    sxx = sum((x - mx) ** 2 for x in xs)
    if sxx <= 0:
        return None
    b = sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sxx
    return my - b * mx, b


def percentile(vals, q):
    v = sorted(vals)
    if not v:
        return None
    k = (len(v) - 1) * q
    f = math.floor(k)
    return v[f] + (v[min(f + 1, len(v) - 1)] - v[f]) * (k - f)


def robust_z(x, vals):
    med = statistics.median(vals)
    mad = statistics.median([abs(v - med) for v in vals]) * 1.4826
    return None if mad <= 0 else (x - med) / mad


def local_midnight(epoch: float) -> float:
    d = datetime.fromtimestamp(epoch)
    return d.replace(hour=0, minute=0, second=0, microsecond=0).timestamp()


def day_starts(start: float, end: float) -> list[float]:
    """Local midnights m with start <= m and m + 1 day <= end (DST-safe)."""
    out = []
    d = datetime.fromtimestamp(local_midnight(start))
    if d.timestamp() < start:
        d += timedelta(days=1)
    while (d + timedelta(days=1)).timestamp() <= end:
        out.append(d.timestamp())
        d = (d + timedelta(days=1, hours=2)).replace(hour=0)
    return out


class Spans:
    """Union of [on, off) intervals, with fast 'how long was it on between a and b'."""

    def __init__(self, intervals):
        merged = []
        for a, b in sorted(intervals):
            if b <= a:
                continue
            if merged and a <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], b)
            else:
                merged.append([a, b])
        self.iv = merged
        self.starts = [a for a, _ in merged]
        self.cum = [0.0]
        for a, b in merged:
            self.cum.append(self.cum[-1] + b - a)

    def _F(self, t):
        i = bisect.bisect_right(self.starts, t) - 1
        if i < 0:
            return 0.0
        a, b = self.iv[i]
        return self.cum[i] + min(t, b) - a

    def on(self, a, b) -> float:
        return max(0.0, self._F(b) - self._F(a))

    def __len__(self):
        return len(self.iv)


class Curve:
    """A meter's register over time, linear between reads that are close enough together."""

    def __init__(self, reads):
        self.t = [r[0] for r in reads]
        self.v = [r[1] for r in reads]

    def __bool__(self):
        return len(self.t) >= 2

    def at(self, t):
        i = bisect.bisect_right(self.t, t)
        if i == 0 or i > len(self.t) or (i == len(self.t) and t > self.t[-1]):
            return None
        if i == len(self.t):  # t == last read
            return self.v[-1]
        t0, t1 = self.t[i - 1], self.t[i]
        if t1 - t0 > MAX_INTERP_S:
            return None
        return self.v[i - 1] + (self.v[i] - self.v[i - 1]) * (t - t0) / (t1 - t0) if t1 > t0 else self.v[i]

    def delta(self, a, b):
        va, vb = self.at(a), self.at(b)
        return None if va is None or vb is None else vb - va

    def precise(self, a, b) -> float:
        """Fraction of [a, b] that lies in gaps between reads of at most PRECISE_GAP_S."""
        if b <= a or not self:
            return 0.0
        covered = 0.0
        i = max(0, bisect.bisect_right(self.t, a) - 1)
        while i < len(self.t) - 1 and self.t[i] < b:
            t0, t1 = self.t[i], self.t[i + 1]
            if t1 - t0 <= PRECISE_GAP_S:
                covered += max(0.0, min(b, t1) - max(a, t0))
            i += 1
        return covered / (b - a)


# ---------------------------------------------------------------- the engine

class Utility:
    def __init__(self, store, ha):
        self.store, self.ha = store, ha
        self.lock = threading.RLock()
        self._meta: dict[int, dict] = {}
        self._last: dict[int, dict] = {}
        self._cache: dict = {}
        self._ratio: dict[int, tuple[float, float]] = {}
        from .breakdown import Breakdown  # noqa: PLC0415 - breakdown builds on this module
        self.breakdown = Breakdown(self)
        with store.lock:
            store.db.executescript(SCHEMA)
            for r in store.db.execute("SELECT * FROM meter_meta"):
                m = dict(r)
                m["types"] = set(json.loads(m["types"] or "[]"))
                m["flags"] = json.loads(m["flags"] or "null")
                self._meta[m["serial"]] = m
            store.db.commit()
        self._backfill()

    # ------------------------------------------------------------ settings

    def cfg(self) -> dict:
        return self.store.get_json("utility") or {}

    def _put_cfg(self, c):
        self.store.put_json("utility", c)
        self._cache.clear()

    def unit(self, serial) -> tuple[float, str]:
        m = self._meta.get(int(serial)) or {}
        scale, name = UNITS.get(m.get("commodity") or "", (1.0, "units"))
        o = (self.cfg().get("units") or {}).get(str(serial))
        return (float(o), name) if o else (scale, name)

    def patch(self, body: dict) -> dict:
        c = self.cfg()
        if isinstance(body.get("mine"), dict):
            mine = dict(c.get("mine") or {})
            for k, v in body["mine"].items():
                if k in UNITS:
                    if v in (None, ""):
                        mine.pop(k, None)
                    else:
                        mine[k] = int(v)
            c["mine"] = mine
        if isinstance(body.get("units"), dict):
            units = dict(c.get("units") or {})
            for k, v in body["units"].items():
                if v in (None, ""):
                    units.pop(str(k), None)
                else:
                    units[str(int(k))] = float(v)
            c["units"] = units
        if isinstance(body.get("prices"), dict):
            prices = dict(c.get("prices") or {})
            for k, v in body["prices"].items():
                if k not in PRICE_KEYS:
                    raise ValueError(f"unknown price {k!r}")
                if v in (None, ""):
                    prices.pop(k, None)
                else:
                    v = float(v)
                    if not 0 < v < 1000:
                        raise ValueError(f"{k} out of range")
                    prices[k] = v
            c["prices"] = prices
        self._put_cfg(c)
        return self.overview()

    def prices(self) -> dict:
        """The user's rates (from their bills), plus the cost per meter unit they imply.

        Rates are marginal: what one more kWh / ft³ / gallon costs, before fixed monthly
        charges and taxes. Gas is billed per dekatherm; a meter's ft³ becomes Dth through the
        bill's heat-content ("BTU") factor, in Dth per Mcf, which is lower at altitude.
        """
        p = dict(self.cfg().get("prices") or {})
        factor = p.get("gas_btu_factor")
        out = {"rates": p, "gas_btu_factor": factor or BTU_PER_FT3 / 1000, "gas_factor_assumed": not factor,
               "per_unit": {}}
        if p.get("electric_kwh"):
            out["per_unit"]["electric"] = p["electric_kwh"]
        if p.get("gas_dth"):
            out["per_unit"]["gas"] = p["gas_dth"] * out["gas_btu_factor"] / 1000  # $ per ft³
        if p.get("water_kgal"):
            out["per_unit"]["water"] = p["water_kgal"] / 1000                       # $ per gallon
        return out

    # ------------------------------------------------------------ ingest

    def _backfill(self):
        if self.store.get_json("_utility_v1"):
            return
        with self.store.lock:
            rows = self.store.db.execute(
                "SELECT epoch, rssi, data FROM events WHERE kind='meter' ORDER BY epoch").fetchall()
            for r in rows:
                self.ingest(r["epoch"], json.loads(r["data"] or "{}"), r["rssi"], commit=False)
            self.store.db.execute("INSERT OR REPLACE INTO settings VALUES('_utility_v1', 'true')")
            self.store.db.commit()

    def ingest(self, epoch: float, data: dict, rssi=None, commit=True):
        """One meter decode (event data with data['meter'] normalized). Called by Store.record under its lock."""
        n = data.get("meter") or {}
        if n.get("serial") is None or n.get("suspect"):
            return
        serial, mt = int(n["serial"]), n.get("msg_type")
        db = self.store.db
        with self.lock:
            m = self._meta.get(serial)
            if m is None:
                m = self._meta[serial] = {"serial": serial, "commodity": None, "ert_type": None, "types": set(),
                                          "phase": None, "first": epoch, "last": epoch, "heard": 0,
                                          "rssi_sum": 0.0, "rssi_n": 0, "rssi_max": None, "flags": None}
            m["commodity"] = n.get("commodity") or m["commodity"]
            m["ert_type"] = str(n.get("ert_type")) if n.get("ert_type") is not None else m["ert_type"]
            if mt:
                m["types"].add(mt)
            m["first"], m["last"] = min(m["first"], epoch), max(m["last"], epoch)
            m["heard"] += 1
            if isinstance(rssi, (int, float)):
                m["rssi_sum"] += rssi
                m["rssi_n"] += 1
                m["rssi_max"] = rssi if m["rssi_max"] is None else max(m["rssi_max"], rssi)
            if mt == "R900":
                m["flags"] = {k: data.get(k) for k in R900_FLAGS if data.get(k) is not None}
            reading = n.get("reading")
            # an IDM's register lags the SCM sent with it by a unit or two; use it only for IDM-only meters
            if isinstance(reading, (int, float)) and not (mt == "IDM" and m["types"] & {"SCM", "SCM+"}):
                self._read(serial, epoch, int(reading))
            if mt == "IDM" and n.get("intervals"):
                self._slots(m, epoch, data, n["intervals"])
            db.execute(
                "INSERT OR REPLACE INTO meter_meta VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (serial, m["commodity"], m["ert_type"], json.dumps(sorted(m["types"])), m["phase"], m["first"],
                 m["last"], m["heard"], m["rssi_sum"], m["rssi_n"], m["rssi_max"], json.dumps(m["flags"])))
        if commit:
            self.store._commit()

    def _read(self, serial, epoch, reading):
        db = self.store.db
        st = self._last.get(serial)
        if st is None:
            r = db.execute("SELECT epoch, reading FROM meter_reads WHERE serial=? ORDER BY epoch DESC LIMIT 1",
                           (serial,)).fetchone()
            st = self._last[serial] = {"stored": tuple(r) if r else None, "pending": None, "below": 0}
        if st["stored"] is None or epoch <= st["stored"][0]:
            if st["stored"] is None:
                db.execute("INSERT OR IGNORE INTO meter_reads VALUES(?,?,?)", (serial, epoch, reading))
                st["stored"] = (epoch, reading)
            return
        sep, sr = st["stored"]
        if reading < sr:
            if sr - reading <= max(5, sr * 0.001):
                return  # a lagging copy of the register
            st["below"] += 1
            if st["below"] >= 3:  # the stored value was the bad one: drop it and what followed
                db.execute("DELETE FROM meter_reads WHERE serial=? AND reading>?", (serial, reading))
                db.execute("INSERT OR IGNORE INTO meter_reads VALUES(?,?,?)", (serial, epoch, reading))
                st.update(stored=(epoch, reading), pending=None, below=0)
            return
        st["below"] = 0
        if reading == sr:
            if epoch - sep >= HEARTBEAT_S:
                db.execute("INSERT OR IGNORE INTO meter_reads VALUES(?,?,?)", (serial, epoch, reading))
                st.update(stored=(epoch, reading), pending=None)
            else:
                st["pending"] = (epoch, reading)
            return
        if st["pending"]:
            db.execute("INSERT OR IGNORE INTO meter_reads VALUES(?,?,?)", (serial, *st["pending"]))
        db.execute("INSERT OR IGNORE INTO meter_reads VALUES(?,?,?)", (serial, epoch, reading))
        st.update(stored=(epoch, reading), pending=None)

    def _slots(self, m, epoch, data, intervals):
        msg = data.get("Message") if isinstance(data.get("Message"), dict) else data
        off = msg.get("TransmitTimeOffset")
        if not isinstance(off, (int, float)) or not 0 <= off < 16 * SLOT_S:
            return
        anchor = epoch - off / 16.0
        ph = m["phase"]
        if ph is None or abs((anchor - ph + SLOT_S / 2) % SLOT_S - SLOT_S / 2) > 20:
            ph = m["phase"] = anchor % SLOT_S  # first packet, or the meter's clock was reset
        rows = []
        for k, u in enumerate(intervals):
            if isinstance(u, int) and 0 <= u < 10000:
                start = anchor - SLOT_S * (k + 1)
                rows.append((m["serial"], round((start - ph) / SLOT_S), u))
        self.store.db.executemany("INSERT OR REPLACE INTO meter_slots VALUES(?,?,?)", rows)

    # ------------------------------------------------------------ loading

    def _load_reads(self, serial, start, end) -> list[tuple[float, int]]:
        with self.store.lock:
            pre = self.store.db.execute(
                "SELECT epoch, reading FROM meter_reads WHERE serial=? AND epoch<? ORDER BY epoch DESC LIMIT 1",
                (serial, start)).fetchone()
            rows = self.store.db.execute(
                "SELECT epoch, reading FROM meter_reads WHERE serial=? AND epoch>=? AND epoch<=? ORDER BY epoch",
                (serial, start, end)).fetchall()
            post = self.store.db.execute(
                "SELECT epoch, reading FROM meter_reads WHERE serial=? AND epoch>? ORDER BY epoch LIMIT 1",
                (serial, end)).fetchone()
            st = self._last.get(serial)
            fresh = st and st["pending"]  # the newest unchanged reading: stored only every HEARTBEAT_S
        out = ([tuple(pre)] if pre else []) + [tuple(r) for r in rows] + ([tuple(post)] if post else [])
        if fresh and (not out or fresh[0] > out[-1][0]) and (post is None or fresh[0] <= end):
            out.append(tuple(fresh))
        return out

    def _load_slots(self, serial, start, end) -> dict[float, int]:
        """{slot start epoch: units} for slots starting in [start, end)."""
        ph = (self._meta.get(serial) or {}).get("phase")
        if ph is None:
            return {}
        lo, hi = math.floor((start - ph) / SLOT_S), math.ceil((end - ph) / SLOT_S)
        with self.store.lock:
            rows = self.store.db.execute(
                "SELECT slot, units FROM meter_slots WHERE serial=? AND slot>=? AND slot<? ORDER BY slot",
                (serial, lo, hi)).fetchall()
        return {ph + s * SLOT_S: u for s, u in rows}

    def slot_ratio(self, serial) -> float:
        """Register units per IDM interval unit, from spans where both are known (1.0 for most meters)."""
        hit = self._ratio.get(serial)
        if hit and time.time() - hit[1] < 3600:
            return hit[0]
        m = self._meta.get(serial) or {}
        ratio = 1.0
        if m.get("phase") is not None:
            end = m["last"]
            start = max(m["first"], end - 7 * 86400)
            reads, slots = self._load_reads(serial, start, end), self._load_slots(serial, start, end)
            ests = []
            i = 0
            while i < len(reads) - 1:
                j = i + 1
                while j < len(reads) and reads[j][0] - reads[i][0] < 7200:
                    j += 1
                if j >= len(reads):
                    break
                (t0, r0), (t1, r1) = reads[i], reads[j]
                need = [s for s in slots if t0 <= s and s + SLOT_S <= t1]
                want = int((t1 - t0) // SLOT_S) - 1
                if want > 0 and len(need) >= want:
                    total = sum(slots[s] for s in need)
                    if total > 0 and r1 > r0:
                        ests.append((r1 - r0) / total)
                i = j
            if len(ests) >= 2:
                med = statistics.median(ests)
                ratio = 1.0 if 0.8 <= med <= 1.25 else 10 ** round(math.log10(med)) if med > 0 else 1.0
        self._ratio[serial] = (ratio, time.time())
        return ratio

    # ------------------------------------------------------------ usage series

    def series(self, serial, start, end, bucket) -> list[dict]:
        """[{t, v (natural units), cov}] per bucket; v None where unknown."""
        serial = int(serial)
        m = self._meta.get(serial) or {}
        scale, _ = self.unit(serial)
        reads = Curve(self._load_reads(serial, start, end))
        now = time.time()
        slots = self._load_slots(serial, start, end) if m.get("phase") is not None else {}
        ratio = self.slot_ratio(serial) if slots else 1.0
        out = []
        t = start
        while t < end:
            b = min(end, t + bucket)
            v, cov = None, 0.0
            if slots:
                inb = [x for x in self._slot_range(t, b, m["phase"]) if x in slots]
                cov = len(inb) / max(1, round((b - t) / SLOT_S))
                if cov >= 0.999:
                    v = sum(slots[x] for x in inb) * ratio * scale
            if v is None and reads:
                d = reads.delta(t, b)  # exact for a total, though it smears usage inside long gaps
                if d is not None:
                    v, cov = d * scale, max(cov, reads.precise(t, b))
                elif t < reads.t[-1] < b and now - reads.t[-1] <= PRECISE_GAP_S:
                    # A span that reaches the present ("today so far"): count up to the latest reading.
                    d = reads.delta(t, reads.t[-1])
                    if d is not None:
                        so_far = min(b, now) - t
                        v = d * scale
                        cov = max(cov, reads.precise(t, reads.t[-1]) * (reads.t[-1] - t) / so_far)
            if v is None and slots and cov >= 0.5:
                v = sum(slots[x] for x in self._slot_range(t, b, m["phase"]) if x in slots) * ratio * scale / cov
            out.append({"t": t, "v": None if v is None else round(v, 4), "cov": round(cov, 2)})
            t = b
        return out

    @staticmethod
    def _slot_range(a, b, ph):
        """Slot start times in [a, b): a slot belongs to the bucket its start falls in."""
        s = ph + math.ceil((a - ph) / SLOT_S - 1e-9) * SLOT_S
        while s < b - 1e-6:
            yield s
            s += SLOT_S

    def total(self, serial, a, b) -> float | None:
        """Usage in natural units over [a, b], or None if it can't be told."""
        s = self.series(serial, a, b, b - a)
        return s[0]["v"] if s else None

    def avg_per_day(self, serial, start, end) -> float | None:
        """Average daily use from the first and last reading in [start, end], if they are >= 12 h apart.

        Works across reception gaps that make whole-day totals impossible."""
        reads = [r for r in self._load_reads(serial, start, end) if start <= r[0] <= end]
        if len(reads) < 2 or reads[-1][0] - reads[0][0] < 12 * 3600:
            return None
        scale, _ = self.unit(serial)
        return (reads[-1][1] - reads[0][1]) * scale / (reads[-1][0] - reads[0][0]) * 86400

    # ------------------------------------------------------------ which meters are ours

    def _ha_spans(self, start, end):
        heat = Spans(self.ha.intervals("heat", start, end))
        blower = Spans(self.ha.intervals("heat", start, end) + self.ha.intervals("fan", start, end))
        return heat, blower

    def identify(self) -> dict:
        hit = self._cache.get("identify")
        if hit and time.time() - hit[0] < CACHE_S:
            return hit[1]
        res = self._identify()
        self._cache["identify"] = (time.time(), res)
        return res

    def _identify(self) -> dict:
        span = self.ha.known_span() if self.ha.config() else None
        if not span:
            return {"available": False, "reason": "Home Assistant is not linked, or has no furnace history yet."}
        start, end = max(span[0], time.time() - 14 * 86400), min(span[1], time.time())
        heat, blower = self._ha_spans(start, end)
        if len(heat) < 3:
            return {"available": False, "reason": "Not enough furnace cycles in Home Assistant's history yet."}
        scores = {}
        for serial, m in list(self._meta.items()):
            if m["commodity"] not in ("electric", "gas") or m["last"] < start or m["first"] > end:
                continue
            sc = self._score(serial, m, start, end, heat, blower)
            if sc:
                scores[serial] = sc
        out = {"available": True, "start": start, "end": end, "cycles": len(heat), "by": {}}
        for com in ("electric", "gas"):
            ranked = sorted(((s, v) for s, v in scores.items() if self._meta[s]["commodity"] == com),
                            key=lambda kv: (kv[1]["metric"] != "t", -kv[1]["score"]))
            out["by"][com] = [{"serial": s, **v} for s, v in ranked]
        out["by"]["water"] = self._water_scores(out["by"].get("gas") or [], start, end)
        for com, lst in out["by"].items():
            out.setdefault("best", {})[com] = self._verdict(lst)
        return out

    @staticmethod
    def _verdict(lst):
        """high: clearly ahead of every other meter on the same metric; possible: ahead but not by much."""
        if not lst:
            return None
        top = lst[0]
        rivals = [x["score"] for x in lst[1:] if x["metric"] == top["metric"]]
        second = max(rivals) if rivals else 0.0
        if top["metric"] == "t":   # t-statistic of the blower step
            strong = top["score"] >= 6 and top["score"] >= 2 * max(second, 1)
            maybe = top["score"] >= 3 and top["score"] >= 1.3 * max(second, 1)
        else:                      # correlation
            strong = top["score"] >= 0.5 and top["score"] - second >= 0.2
            maybe = top["score"] >= 0.3 and top["score"] - second >= 0.1
        return {"serial": top["serial"], "score": top["score"], "metric": top["metric"],
                "second": round(second, 3), "confidence": "high" if strong else "possible" if maybe else "unclear"}

    def _score(self, serial, m, start, end, heat, blower):
        scale, _ = self.unit(serial)
        if m["commodity"] == "electric" and m.get("phase") is not None:
            sc = self._blower_steps(serial, m, start, end, blower)
            if sc:
                return sc
        reads = self._load_reads(serial, start, end)
        reads = [r for r in reads if start <= r[0] <= end]
        xs, ys = [], []
        i = 0
        while i < len(reads) - 1:
            j = i + 1
            while j < len(reads) and reads[j][0] - reads[i][0] < 600:
                j += 1
            if j >= len(reads):
                break
            (t0, r0), (t1, r1) = reads[i], reads[j]
            if t1 - t0 <= 7200:
                src = heat if m["commodity"] == "gas" else blower
                xs.append(src.on(t0, t1) / (t1 - t0))
                ys.append((r1 - r0) / (t1 - t0) * 3600)
            i = j
        if len(xs) < 12:
            return None
        r, fit = pearson(xs, ys), linfit(xs, ys)
        if r is None or not fit:
            return None
        sc = {"score": round(r, 3), "r": round(r, 3), "n": len(xs), "metric": "r",
              "basis": "reading changes vs furnace"}
        if m["commodity"] == "gas":
            sc["furnace_ft3h"] = round(fit[1] * scale, 1)
            sc["furnace_btuh"] = round(fit[1] * scale * BTU_PER_FT3, -2)
            sc["base_ft3h"] = round(fit[0] * scale, 2)
        else:
            sc["blower_w"] = round(fit[1] * scale * 1000)
        return sc

    def _blower_steps(self, serial, m, start, end, blower):
        """Does this meter step up while our furnace blower runs, against the slots just before and after?

        A plain correlation over all slots drowns in daytime appliance loads; this paired comparison
        cancels them, and a neighbour's meter averages to ~0 over many cycles. score = t-statistic.
        """
        slots = self._load_slots(serial, start, end)
        if len(slots) < 48:
            return None
        ph, diffs = m["phase"], []
        for a, b in blower.iv:
            if b - a < 240:
                continue
            on = [s for s in self._slot_range(a - SLOT_S, b + SLOT_S, ph)
                  if blower.on(s, s + SLOT_S) >= 0.6 * SLOT_S]
            if not on:
                continue
            before = [on[0] - k * SLOT_S for k in (2, 1)]
            after = [on[-1] + k * SLOT_S for k in (1, 2)]
            off = [s for s in before + after if blower.on(s, s + SLOT_S) == 0]
            if any(s not in slots for s in on) or len(off) < 2 or any(s not in slots for s in off):
                continue
            diffs.append(statistics.mean(slots[s] for s in on) - statistics.mean(slots[s] for s in off))
        if len(diffs) < 8:
            return None
        mean, sd = statistics.mean(diffs), statistics.stdev(diffs)
        t = mean / (sd / math.sqrt(len(diffs))) if sd > 0 else 0.0
        scale, _ = self.unit(serial)
        return {"score": round(t, 2), "n": len(diffs), "metric": "t",
                "basis": "steps up when our furnace blower starts (paired, per cycle)",
                "blower_w": round(mean * self.slot_ratio(serial) * scale * 12 * 1000)}

    def _water_scores(self, gas_ranked, start, end):
        """Water meters vs our gas meter's non-furnace burns (a gas water heater fires after a hot draw)."""
        gas = (self.cfg().get("mine") or {}).get("gas") or (gas_ranked[0]["serial"] if gas_ranked and
                                                              gas_ranked[0]["score"] >= 0.5 else None)
        if not gas:
            return []
        bucket = 900
        start = max(start, time.time() - 7 * 86400)
        heat, _ = self._ha_spans(start, end)
        g = self.series(gas, start, end, bucket)
        sc = next((x for x in gas_ranked if x["serial"] == gas), None)
        burn = (sc or {}).get("furnace_ft3h") or 0
        resid = [None if b["v"] is None or b["cov"] < 0.6 else
                 b["v"] - burn * heat.on(b["t"], b["t"] + bucket) / 3600 for b in g]
        out = []
        for serial, m in list(self._meta.items()):
            if m["commodity"] != "water" or m["last"] < start or m["first"] > end:
                continue
            w = self.series(serial, start, end, bucket)
            best = None
            for lag in (0, 1, 2):
                xs, ys = [], []
                for i in range(len(w) - lag):
                    a, b = w[i], resid[i + lag]
                    if a["v"] is not None and a["cov"] >= 0.6 and b is not None:
                        xs.append(a["v"])
                        ys.append(b)
                r = pearson(xs, ys) if len(xs) >= 24 else None
                if r is not None and (best is None or r > best["score"]):
                    best = {"score": round(r, 3), "r": round(r, 3), "metric": "r", "n": len(xs),
                            "lag_min": lag * bucket // 60,
                            "basis": "water use vs our gas meter's non-furnace burns"}
            if best:
                out.append({"serial": serial, **best})
        return sorted(out, key=lambda x: -x["score"])

    def mine(self) -> dict:
        """{commodity: {serial, confirmed}} from the user's picks, else confident matches."""
        picks = self.cfg().get("mine") or {}
        out = {c: {"serial": int(s), "confirmed": True} for c, s in picks.items()}
        ident = self.identify()
        for c, v in (ident.get("best") or {}).items():
            if c not in out and v and v["confidence"] == "high":
                out[c] = {"serial": v["serial"], "confirmed": False}
        return out

    # ------------------------------------------------------------ tap tests

    def test(self, body: dict) -> dict:
        c = self.cfg()
        tests = list(c.get("tests") or [])
        if body.get("action") == "start":
            tests = [t for t in tests if t.get("end")] [-9:]
            tests.append({"id": int(time.time()), "commodity": body.get("commodity") or "water",
                          "start": time.time(), "end": None, "note": str(body.get("note") or "")[:120]})
        elif body.get("action") == "stop":
            for t in tests:
                if not t.get("end"):
                    t["end"] = time.time()
        elif body.get("action") == "clear":
            tests = []
        c["tests"] = tests
        self._put_cfg(c)
        return {"tests": self.test_results()}

    def test_results(self) -> list[dict]:
        out = []
        for t in reversed(self.cfg().get("tests") or []):
            r = dict(t)
            end = t.get("end") or time.time()
            com = t["commodity"]
            settle = 360 if com == "electric" else 120  # IDM intervals close every 5 min
            a, b = t["start"], end + settle
            ranked = []
            for serial, m in list(self._meta.items()):
                if m["commodity"] != com or m["last"] < a - 3600:
                    continue
                used = self.series(serial, a, b, b - a)[0]
                before = self.series(serial, a - 7200, a, 7200)[0]
                if used["v"] is None:
                    continue
                base = (before["v"] or 0) / 7200 * (b - a) if before["v"] is not None else 0
                ranked.append({"serial": serial, "used": round(used["v"], 3), "expected": round(base, 3),
                               "excess": round(used["v"] - base, 3), "cov": used["cov"]})
            ranked.sort(key=lambda x: -x["excess"])
            r["ranked"] = ranked[:8]
            r["pending"] = time.time() < b
            if ranked and ranked[0]["excess"] > 0 and not r["pending"]:
                second = ranked[1]["excess"] if len(ranked) > 1 else 0
                r["winner"] = ranked[0]["serial"] if ranked[0]["excess"] >= 3 * max(second, 1e-9) else None
            out.append(r)
        return out

    # ------------------------------------------------------------ interpretation (our own meters only)

    def events(self, com, serial, start, end) -> list[dict]:
        if com == "water":
            return self._water_draws(serial, start, end)
        if com == "electric":
            return self.breakdown.annotate(self._electric_loads(serial, start, end))
        if com == "gas":
            return self._furnace_cycles(serial, start, end) + self.breakdown.gas_events(serial, start, end)
        return []

    def _water_draws(self, serial, start, end):
        scale, _ = self.unit(serial)
        reads = [r for r in self._load_reads(serial, start, end)]
        draws, cur = [], None
        for (t0, r0), (t1, r1) in zip(reads, reads[1:]):
            if t1 < start or t0 > end:
                continue
            if r1 > r0:
                if cur and t0 - cur["end"] <= 90:
                    cur["end"], cur["units"] = t1, cur["units"] + r1 - r0
                    cur["busy"] += t1 - t0
                else:
                    cur = {"start": t0, "end": t1, "units": r1 - r0, "busy": t1 - t0}
                    draws.append(cur)
            elif cur and t1 - cur["end"] > 90:
                cur = None
        out = []
        for d in draws:
            gal = d["units"] * scale
            minutes = max(d["busy"], 60) / 60
            gpm = gal / minutes
            out.append({"kind": "water", "start": d["start"], "end": d["end"], "amount": round(gal, 1),
                        "unit": "gal", "minutes": round(minutes, 1), "rate": round(gpm, 2), "rate_unit": "gpm",
                        "guess": self._guess_water(gal, minutes, gpm)})
        return out

    @staticmethod
    def _guess_water(gal, minutes, gpm):
        if gal < 0.6:
            return "tap or a quick rinse"
        if gal <= 4 and minutes <= 4:
            return "toilet flush or a sink"
        if minutes >= 45 and gpm >= 3:
            return "irrigation or a hose"
        if 8 <= gal <= 40 and 4 <= minutes <= 25 and 1.2 <= gpm <= 3:
            return "shower"
        if gal > 25 and gpm >= 3.5:
            return "bath or a big fill"
        if 3 <= gal <= 25:
            return "washer, dishwasher or several fixtures"
        return "water use"

    def _electric_loads(self, serial, start, end):
        m = self._meta.get(serial) or {}
        if m.get("phase") is None:
            return []
        scale, _ = self.unit(serial)
        ratio = self.slot_ratio(serial)
        slots = self._load_slots(serial, start, end)
        if len(slots) < 12:
            return []
        _, blower = self._ha_spans(start, end)
        ident = self.identify()
        sc = next((x for x in (ident.get("by") or {}).get("electric", []) if x["serial"] == serial), {})
        blower_w = sc.get("blower_w") or 0
        kw = {s: u * ratio * scale * 12 - blower_w / 1000 * blower.on(s, s + SLOT_S) / SLOT_S for s, u in slots.items()}
        base = percentile(list(kw.values()), 0.2) or 0
        out, cur = [], None
        for s in sorted(kw):
            extra = kw[s] - base
            if extra >= 1.0 and (cur is None or s - cur["last"] <= SLOT_S):
                if cur is None:
                    cur = {"start": s, "last": s, "kw": [], "peak": 0}
                    out.append(cur)
                cur["last"] = s
                cur["kw"].append(extra)
                cur["peak"] = max(cur["peak"], extra)
            else:
                cur = None
        # a cycling load (a dryer's element, an oven holding temperature) dips between bursts: one event
        merged = []
        for e in out:
            if merged and e["start"] - (merged[-1]["last"] + SLOT_S) <= 2 * SLOT_S:
                m_ = merged[-1]
                m_["last"], m_["kw"], m_["peak"] = e["last"], m_["kw"] + e["kw"], max(m_["peak"], e["peak"])
                m_["frags"] += 1
            else:
                merged.append({**e, "frags": 1})
        res = []
        for e in merged:
            if len(e["kw"]) < 2:
                continue
            minutes = (e["last"] + SLOT_S - e["start"]) / 60
            avg = sum(e["kw"]) / len(e["kw"])
            res.append({"kind": "electric", "start": e["start"], "end": e["last"] + SLOT_S,
                        "amount": round(sum(e["kw"]) / 12, 2), "unit": "kWh", "minutes": round(minutes),
                        "on_minutes": len(e["kw"]) * 5, "fragments": e["frags"],
                        "rate": round(avg, 2), "rate_unit": "kW extra", "peak_kw": round(e["peak"], 2),
                        "guess": self._guess_load(avg, e["peak"], minutes)})
        return res

    @staticmethod
    def _guess_load(avg, peak, minutes):
        if avg >= 5.5 and minutes >= 90:
            return "EV charging?"
        if 3.5 <= avg <= 6 and 20 <= minutes <= 90:
            return "clothes dryer?"
        if avg >= 2.5 and minutes <= 20:
            return "oven, cooktop or a water-heater element?"
        if 1 <= avg < 3.5 and minutes <= 90:
            return "oven, space heater or dishwasher?"
        return "large load"

    def _furnace_cycles(self, serial, start, end):
        heat, _ = self._ha_spans(start, end)
        if not len(heat):
            return []
        from .breakdown import IGNITION_S  # noqa: PLC0415
        model = self.breakdown.furnace_model(serial)
        burn = model["rate_ft3h"] if model else None
        out = []
        for a, b in heat.iv:
            minutes = (b - a) / 60
            ft3 = burn * max(0, b - a - IGNITION_S) / 3600 if burn else None
            out.append({"kind": "furnace", "start": a, "end": b, "minutes": round(minutes, 1),
                        "amount": None if ft3 is None else round(ft3, 1), "unit": "ft³",
                        "guess": "furnace cycle" + (" (long: recovery or a cold spell)" if minutes > 30 else "")})
        return out

    # ------------------------------------------------------------ our house

    def home(self, days=1.0) -> dict:
        key = ("home", days)
        hit = self._cache.get(key)
        if hit and time.time() - hit[0] < 30:
            return hit[1]
        now = time.time()
        bucket = 300 if days <= 1 else 900 if days <= 3 else 3600
        start = math.floor((now - days * 86400) / bucket) * bucket  # on the clock grid
        mine = self.mine()
        out = {"start": start, "end": now, "bucket": bucket, "mine": mine, "meters": {}}
        midnight = local_midnight(now)
        for com, v in mine.items():
            s = v["serial"]
            scale, unit = self.unit(s)
            ser = self.series(s, start, now, bucket)
            today = self.series(s, midnight, now, now - midnight)[0]
            yday = self.series(s, midnight - 86400, midnight, 86400)[0]
            dailies = [x for x in (self.total(s, d, d + 86400) for d in day_starts(now - 8 * 86400, midnight))
                       if x is not None]
            last_hour = self.series(s, now - 3600 - 300, now - 300, 3600)[0]
            m = self._meta.get(s) or {}
            out["meters"][com] = {
                "serial": s, "confirmed": v["confirmed"], "unit": unit, "scale": scale, "series": ser,
                "today": today, "yesterday": yday,
                "avg_day": statistics.mean(dailies) if dailies else self.avg_per_day(s, now - 7 * 86400, now),
                "avg_estimated": not dailies, "days_counted": len(dailies), "last_hour": last_hour["v"], "last_heard": m.get("last"),
                "flags": m.get("flags"), "events": self.events(com, s, start, now)}
            if com == "water":
                out["meters"][com]["leak_check"] = self._leak_check(s, now)
        out["heat"] = self.ha.intervals("heat", start, now) if self.ha.config() else []
        out["outdoor"] = self.ha.numeric("outdoor", start, now) if self.ha.config() else []
        out["daily"] = self.daily_table(mine, min(days, 14) if days > 1 else 7)
        self._cache[key] = (time.time(), out)
        return out

    def _leak_check(self, serial, now):
        """Water that never stops for a whole day means a leak (a running toilet, a dripping fixture)."""
        hours = self.series(serial, now - 86400, now, 3600)
        known = [h for h in hours if h["v"] is not None and h["cov"] >= 0.6]
        if len(known) < 12:
            return {"verdict": "unknown", "hours": len(known)}
        quiet = sum(1 for h in known if h["v"] <= 0)
        return {"verdict": "ok" if quiet else "continuous flow", "quiet_hours": quiet, "hours": len(known),
                "min_hour": min(h["v"] for h in known)}

    def daily_table(self, mine, days):
        now = time.time()
        rows = []
        for d in reversed(day_starts(now - (days + 1) * 86400, local_midnight(now) + 1)):
            row = {"day": datetime.fromtimestamp(d).strftime("%Y-%m-%d"), "start": d}
            for com, v in mine.items():
                row[com] = self.total(v["serial"], d, d + 86400)
            if "gas" in mine:
                gs = self.breakdown.gas_split(mine["gas"]["serial"], d, d + 86400)
                if gs and gs["total"] > 0:
                    row["gas_furnace"], row["gas_other"] = gs["furnace"], gs["other"]
                    if not gs["whole"]:
                        row["gas_partial_h"] = gs["hours"]  # only part of the day was heard
            if self.ha.config():
                heat = Spans(self.ha.intervals("heat", d, d + 86400))
                row["furnace_h"] = round(sum(b - a for a, b in heat.iv) / 3600, 2) if len(heat) else 0
                row["cycles"] = len(heat)
                temps = self.ha.numeric("outdoor", d, d + 86400)
                if len(temps) >= 12:
                    avg = sum(t for _, t in temps) / len(temps)
                    row["outdoor_f"] = round(avg, 1)
                    row["hdd"] = round(max(0.0, 65 - avg), 1)
            rows.append(row)
        return rows[:math.ceil(days)]  # days is a float from the API

    # ------------------------------------------------------------ overview + neighbourhood

    def overview(self) -> dict:
        now = time.time()
        mine = self.mine()
        mine_serials = {v["serial"]: c for c, v in mine.items()}
        ident = self.identify()
        rank = {}
        for com, lst in (ident.get("by") or {}).items():
            for x in lst:
                rank[x["serial"]] = x
        meters = []
        for s, m in sorted(self._meta.items(), key=lambda kv: -kv[1]["heard"]):
            scale, unit = self.unit(s)
            meters.append({
                "serial": s, "commodity": m["commodity"], "types": sorted(m["types"]), "heard": m["heard"],
                "first": m["first"], "last": m["last"], "unit": unit, "scale": scale,
                "rssi": round(m["rssi_sum"] / m["rssi_n"], 1) if m["rssi_n"] else None,
                "rssi_max": m["rssi_max"], "flags": m["flags"], "intervals": m.get("phase") is not None,
                "match": rank.get(s), "mine": mine_serials.get(s)})
        return {"meters": meters, "mine": mine, "identify": ident, "tests": self.test_results(),
                "homeassistant": self.ha.public_status(), "prices": self.prices(), "now": now}

    def neighborhood(self, days=7.0) -> dict:
        key = ("hood", days)
        hit = self._cache.get(key)
        if hit and time.time() - hit[0] < 300:
            return hit[1]
        res = self._neighborhood(days)
        self._cache[key] = (time.time(), res)
        return res

    def _neighborhood(self, days):
        now = time.time()
        start = now - days * 86400
        mine = {v["serial"]: c for c, v in self.mine().items()}
        days_list = day_starts(start, local_midnight(now) + 1)
        per = {}
        for s, m in list(self._meta.items()):
            com = m["commodity"]
            if com not in UNITS or m["last"] < start:
                continue
            dailies = {}
            for d in days_list:
                v = self.total(s, d, d + 86400)
                if v is not None and v >= 0:
                    dailies[d] = v
            span_total = None if dailies else self.avg_per_day(s, max(start, m["first"]), min(now, m["last"]))
            per_day = statistics.mean(dailies.values()) if dailies else span_total
            if per_day is None:
                continue
            row = {"serial": s, "commodity": com, "per_day": round(per_day, 2), "days": len(dailies),
                   "estimated": not dailies, "mine": s in mine, "flags": m["flags"],
                   "daily": {datetime.fromtimestamp(d).strftime("%Y-%m-%d"): round(v, 2) for d, v in dailies.items()}}
            if com == "electric" and m.get("phase") is not None:
                prof = self._hour_profile_electric(s, start, now)
                if prof:
                    row.update(prof)
            hp = row.get("hour_kw") or self._hour_profile(s, start, now, min_hours=12)  # use per hour (kWh/h = kW)
            if hp:
                row["hour"] = hp
            if com == "water":
                lc = self._leak_check(s, now)
                if lc["verdict"] != "unknown":
                    row["leak_check"] = lc
            per.setdefault(com, []).append(row)
        out = {"days": days, "start": start, "end": now, "by": {}}
        for com, rows in per.items():
            vals = [r["per_day"] for r in rows]
            for r in rows:
                z = robust_z(r["per_day"], vals) if len(vals) >= 5 else None
                r["z"] = None if z is None else round(z, 2)
                r["pct"] = round(100 * sum(v < r["per_day"] for v in vals) / max(1, len(vals) - 1), 0)
            stats = {"n": len(vals), "median": statistics.median(vals), "p25": percentile(vals, 0.25),
                     "p75": percentile(vals, 0.75), "unit": UNITS[com][1]}
            profs = [r["hour_kw"] for r in rows if r.get("hour_kw")]
            if profs:
                stats["hour_kw_median"] = [round(statistics.median(p[h] for p in profs if p[h] is not None), 3)
                                           if any(p[h] is not None for p in profs) else None for h in range(24)]
                bases = [r["base_kw"] for r in rows if r.get("base_kw") is not None]
                stats["base_kw_median"] = round(statistics.median(bases), 3) if bases else None
            hours = [r["hour"] for r in rows if r.get("hour")]
            if len(hours) >= 3:
                stats["hour_median"] = [round(statistics.median(vs), 3) if len(vs := [p[h] for p in hours if p[h] is not None]) >= 3 else None
                                        for h in range(24)]
            dates = sorted({d for r in rows for d in r["daily"]})
            stats["daily_median"] = {d: round(statistics.median(vs), 2) for d in dates
                                     if len(vs := [r["daily"][d] for r in rows if d in r["daily"]]) >= 3}
            out["by"][com] = {"stats": stats, "meters": sorted(rows, key=lambda r: r["per_day"]),
                              "outliers": self._outliers(com, rows)}
        out["heating"] = self._heating_slopes(per.get("gas") or [], days_list)
        return out

    def _hour_profile_electric(self, serial, start, end):
        scale, _ = self.unit(serial)
        ratio = self.slot_ratio(serial)
        slots = self._load_slots(serial, start, end)
        if len(slots) < 72:
            return None
        by_h = [[] for _ in range(24)]
        kws = []
        for s, u in slots.items():
            kw = u * ratio * scale * 12
            kws.append(kw)
            by_h[datetime.fromtimestamp(s).hour].append(kw)
        return {"hour_kw": [round(statistics.mean(h), 3) if h else None for h in by_h],
                "base_kw": round(percentile(kws, 0.05), 3), "peak_kw": round(max(kws), 2),
                "slots": len(slots)}

    def _hour_profile(self, serial, start, end, min_hours=24):
        """Average use per clock hour of the day, from hourly buckets heard precisely (None where unheard)."""
        t0 = math.ceil(start / 3600) * 3600
        by_h = [[] for _ in range(24)]
        n = 0
        for b in self.series(serial, t0, math.floor(end / 3600) * 3600, 3600):
            if b["v"] is not None and b["cov"] >= 0.6 and b["v"] >= 0:
                by_h[datetime.fromtimestamp(b["t"]).hour].append(b["v"])
                n += 1
        if n < min_hours:
            return None
        return [round(statistics.mean(h), 3) if h else None for h in by_h]

    def _outliers(self, com, rows):
        unit = UNITS[com][1]
        out = []
        for r in rows:
            why = []
            if r.get("z") is not None and abs(r["z"]) >= 3:
                why.append(f"{'far above' if r['z'] > 0 else 'far below'} the neighbourhood "
                           f"({r['per_day']:,.0f} {unit}/day)")
            if r["per_day"] <= 0.02 * (statistics.median([x["per_day"] for x in rows]) or 1):
                why.append("almost no use")
            lc = r.get("leak_check")
            if lc and lc["verdict"] == "continuous flow":
                why.append(f"water never stopped for 24 h (lowest hour {lc['min_hour']:.1f} gal): a leak or a running toilet?")
            fl = r.get("flags") or {}
            if fl.get("leaknow"):
                why.append("the meter itself reports a leak right now")
            if fl.get("backflow"):
                why.append("the meter recorded backflow")
            if len(r["daily"]) >= 4:
                vals = list(r["daily"].values())
                med = statistics.median(vals[:-1])
                last_day, last = list(r["daily"].items())[-1]
                if med > 0 and (last >= 2.5 * med or last <= 0.3 * med):
                    why.append(f"{last_day}: {last:,.0f} {unit}, against its usual {med:,.0f}")
            if com == "electric" and r.get("base_kw") is not None and r["base_kw"] >= 1.5:
                why.append(f"high always-on load ({r['base_kw']:.1f} kW even at its quietest)")
            if why:
                out.append({"serial": r["serial"], "mine": r["mine"], "why": why})
        return out

    def _heating_slopes(self, gas_rows, days_list):
        """Gas per heating degree-day for each gas meter: how much a house burns per degree of cold."""
        if not self.ha.config() or not gas_rows:
            return None
        hdd = {}
        for d in days_list:
            temps = self.ha.numeric("outdoor", d, d + 86400)
            if len(temps) >= 12:
                hdd[datetime.fromtimestamp(d).strftime("%Y-%m-%d")] = max(0.0, 65 - sum(t for _, t in temps) / len(temps))
        if len(hdd) < 4 or max(hdd.values()) - min(hdd.values()) < 4:
            return {"ready": False, "days": len(hdd),
                    "reason": "Needs at least 4 whole days with outdoor temperatures that differ by 4 °F or more."}
        out = []
        for r in gas_rows:
            pairs = [(hdd[d], v) for d, v in r["daily"].items() if d in hdd]
            fit = linfit([p[0] for p in pairs], [p[1] for p in pairs]) if len(pairs) >= 4 else None
            if fit:
                out.append({"serial": r["serial"], "mine": r["mine"], "ft3_per_hdd": round(fit[1], 1),
                            "base_ft3_day": round(fit[0], 1), "days": len(pairs)})
        if not out:
            return {"ready": False, "days": len(hdd),
                    "reason": "Needs at least 4 whole days of gas readings; the Utility meters focus collects them."}
        return {"ready": True, "days": len(hdd), "meters": sorted(out, key=lambda x: x["ft3_per_hdd"])}

    def meter_detail(self, serial, days=1.0) -> dict:
        serial = int(serial)
        m = self._meta.get(serial)
        if not m:
            return None
        now = time.time()
        bucket = 300 if days <= 1 else 900 if days <= 3 else 3600
        start = math.floor((now - days * 86400) / bucket) * bucket
        scale, unit = self.unit(serial)
        com = m["commodity"]
        series = self.series(serial, start, now, bucket)
        known = [b for b in series if b["v"] is not None]
        with self.store.lock:
            last = self.store.db.execute(
                "SELECT epoch, reading FROM meter_reads WHERE serial=? ORDER BY epoch DESC LIMIT 1", (serial,)).fetchone()
        span_h = max(1e-9, (m["last"] - m["first"]) / 3600)
        out = {"serial": serial, "commodity": com, "unit": unit, "scale": scale, "bucket": bucket,
               "series": series, "start": start, "end": now,
               "types": sorted(m["types"]), "heard": m["heard"], "flags": m["flags"],
               "intervals": m.get("phase") is not None, "slot_ratio": self.slot_ratio(serial),
               "first": m["first"], "last": m["last"], "per_hour": round(m["heard"] / span_h, 1) if span_h >= 1 else None,
               "rssi": round(m["rssi_sum"] / m["rssi_n"], 1) if m["rssi_n"] else None, "rssi_max": m["rssi_max"],
               "register": None if not last else {"t": last[0], "value": round(last[1] * scale, 2)},
               "coverage": round(sum(b["cov"] for b in series) / len(series), 2) if series else 0,
               "window_total": round(sum(b["v"] for b in known), 2) if known else None}
        mine = self.mine()
        out["mine"] = next((c for c, v in mine.items() if v["serial"] == serial), None)
        if com in mine and mine[com]["serial"] != serial:   # ours, on the same axis, to compare with
            out["ours"] = {"serial": mine[com]["serial"], "series": self.series(mine[com]["serial"], start, now, bucket)}
        out["outdoor"] = self.ha.numeric("outdoor", start, now) if self.ha.config() else []
        # daily totals over the last two weeks
        midnight = local_midnight(now)
        out["daily"] = [{"day": datetime.fromtimestamp(d).strftime("%Y-%m-%d"), "start": d, "v": self.total(serial, d, d + 86400)}
                        for d in day_starts(max(now - 15 * 86400, local_midnight(m["first"])), midnight)]
        # its habits: use by hour of day, and what that says
        wk = now - 7 * 86400
        hour = self._hour_profile(serial, wk, now, min_hours=12)
        out["hour"] = hour
        out["traits"] = self._traits(com, serial, hour, wk, now)
        # where it sits in the neighbourhood (last 7 days)
        nb = self.neighborhood(7)
        g = (nb.get("by") or {}).get(com)
        if g:
            rows = g["meters"]
            row = next((r for r in rows if r["serial"] == serial), None)
            st = g["stats"]
            out["hood"] = {
                "n": st["n"], "median": st["median"], "p25": st["p25"], "p75": st["p75"],
                "hour_median": st.get("hour_median"), "daily_median": st.get("daily_median") or {},
                "per_day": row and row["per_day"], "estimated": row and row["estimated"],
                "pct": row and row["pct"], "z": row and row["z"],
                "rank": (sorted((r["per_day"] for r in rows), reverse=True).index(row["per_day"]) + 1) if row else None,
                "why": next((o["why"] for o in g["outliers"] if o["serial"] == serial), []),
                "base_kw": row and row.get("base_kw"), "base_kw_median": st.get("base_kw_median"),
                "peak_kw": row and row.get("peak_kw"), "leak_check": row and row.get("leak_check"),
                "meters": [{"serial": r["serial"], "per_day": r["per_day"], "mine": r["mine"], "estimated": r["estimated"]}
                           for r in rows]}
            if out.get("ours"):
                orow = next((r for r in rows if r["serial"] == out["ours"]["serial"]), None) or {}
                out["ours"]["daily"], out["ours"]["hour"] = orow.get("daily") or {}, orow.get("hour")
            heat = nb.get("heating") or {}
            if com == "gas" and heat.get("ready"):
                hm = heat["meters"]
                hr = next((x for x in hm if x["serial"] == serial), None)
                if hr:
                    out["hood"]["heating"] = {**hr, "rank": hm.index(hr) + 1, "n": len(hm),
                                              "median": statistics.median(x["ft3_per_hdd"] for x in hm)}
        return out

    def _traits(self, com, serial, hour, start, end) -> list[dict]:
        """A few plain facts about a meter's habits, from its last week: no guesses about what was used."""
        out = []
        hours = [b for b in self.series(serial, math.ceil(start / 3600) * 3600, math.floor(end / 3600) * 3600, 3600)
                 if b["v"] is not None and b["cov"] >= 0.6]
        if len(hours) < 12:
            return out
        vals = [max(0.0, b["v"]) for b in hours]
        total = sum(vals)
        _, unit = UNITS.get(com, (1, "units"))
        rate_unit = "kW" if com == "electric" else unit + "/h"
        idle = sum(1 for v in vals if v <= 0)
        out.append({"k": "idle hours", "v": f"{100 * idle / len(vals):.0f}%",
                    "help": f"Share of the {len(vals)} hours heard in the last week with no use at all"})
        peak = max(hours, key=lambda b: b["v"])
        out.append({"k": "biggest hour", "v": f"{peak['v']:,.1f} {rate_unit}", "t": peak["t"],
                    "help": "The hour with the most use in the last week"})
        if hour and any(v for v in hour if v):
            h12 = self.store.settings()["hour12"]
            busiest = max(range(24), key=lambda h: hour[h] or 0)
            out.append({"k": "busiest time of day", "v": f"{clock_hm(busiest, 0, h12)}–{clock_hm((busiest + 1) % 24, 0, h12)}",
                        "help": "The hour of the day with the highest average use"})
            known = [hour[h] for h in range(24) if hour[h] is not None]
            night = [hour[h] for h in range(0, 5) if hour[h] is not None]
            if total > 0 and len(known) >= 20 and night:
                share = statistics.mean(night) * 5 / max(1e-9, statistics.mean(known) * 24)
                out.append({"k": "overnight share", "v": f"{100 * share:.0f}%",
                            "help": "Share of a typical day's use between midnight and 5 AM (21% if use were flat)"})
        if com == "electric" and total > 0:
            avg = total / len(vals)
            out.append({"k": "average power", "v": f"{avg:.2f} kW"})
            if peak["v"] > 0:
                out.append({"k": "load factor", "v": f"{100 * avg / peak['v']:.0f}%",
                            "help": "Average ÷ biggest hour: high means steady use, low means peaky"})
        if com == "water":
            lc = self._leak_check(serial, end)
            if lc["verdict"] != "unknown":
                out.append({"k": "leak check (24 h)", "v": "no leak" if lc["verdict"] == "ok" else "never stopped",
                            "warn": lc["verdict"] != "ok",
                            "help": f"{lc['quiet_hours']} of {lc['hours']} hours had no flow" if lc["verdict"] == "ok"
                            else f"Water ran in all {lc['hours']} hours heard (lowest {lc['min_hour']:.1f} gal)"})
        return out
