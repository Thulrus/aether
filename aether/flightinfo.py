"""Online enrichment for aircraft: airframe (type, registration, owner, photo) and scheduled route.

ADS-B itself carries no origin/destination; those come from adsbdb.com (free, no key), looked up by
ICAO hex and by callsign. Lookups run on one background thread, are rate limited, and are cached in
SQLite (airframes for 30 days, routes for 2 days, misses for a few hours), so a busy sky costs a
handful of requests per new aircraft and nothing for ones seen before.
"""

import json
import math
import queue
import threading
import time
import urllib.error
import urllib.request

API = "https://api.adsbdb.com/v0"
USER_AGENT = "AETHER-SDR/1.0 (receive-only hobby console)"
TTL_AIRCRAFT = 30 * 86400
TTL_ROUTE = 2 * 86400
TTL_MISS = 6 * 3600
TTL_ERROR = 600
MIN_INTERVAL = 0.6  # seconds between requests

SCHEMA = """
CREATE TABLE IF NOT EXISTS lookup_cache(
  key TEXT PRIMARY KEY, value TEXT, expires REAL);
"""


def _airport(a: dict | None) -> dict | None:
    if not a:
        return None
    return {"iata": a.get("iata_code"), "icao": a.get("icao_code"), "name": a.get("name"),
            "city": a.get("municipality"), "country": a.get("country_name"),
            "country_iso": a.get("country_iso_name"),
            "lat": a.get("latitude"), "lon": a.get("longitude")}


def _parse_route(r: dict) -> dict | None:
    fr = r.get("flightroute") if isinstance(r, dict) else None
    if not fr:
        return None
    al = fr.get("airline") or {}
    return {"callsign": fr.get("callsign"), "iata_flight": fr.get("callsign_iata"),
            "airline": al.get("name"), "airline_icao": al.get("icao"), "airline_iata": al.get("iata"),
            "airline_country": al.get("country"), "radio_callsign": al.get("callsign"),
            "origin": _airport(fr.get("origin")), "destination": _airport(fr.get("destination")),
            "midpoint": _airport(fr.get("midpoint"))}


def _parse_aircraft(r: dict) -> dict | None:
    a = r.get("aircraft") if isinstance(r, dict) else None
    if not a:
        return None
    return {"type": a.get("type"), "icao_type": a.get("icao_type"), "manufacturer": a.get("manufacturer"),
            "registration": a.get("registration"), "owner": a.get("registered_owner"),
            "owner_country": a.get("registered_owner_country_name"),
            "photo": a.get("url_photo"), "photo_thumb": a.get("url_photo_thumbnail")}


def _km(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * 6371.0 * math.asin(min(1.0, math.sqrt(h)))


def _bearing(lat1, lon1, lat2, lon2):
    p1, p2, dl = math.radians(lat1), math.radians(lat2), math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return math.atan2(y, x)


def route_fit(route: dict | None, lat, lon) -> dict | None:
    """How well a live position fits a scheduled route: progress along it and how far off it the plane is.

    Routes are looked up by callsign and some callsigns are reused for different legs, so a plane far
    off the great circle between its airports is flagged rather than trusted.
    """
    if not route or lat is None or lon is None:
        return None
    o, d = route.get("origin"), route.get("destination")
    if not o or not d or None in (o.get("lat"), o.get("lon"), d.get("lat"), d.get("lon")):
        return None
    total = _km(o["lat"], o["lon"], d["lat"], d["lon"])
    from_o = _km(o["lat"], o["lon"], lat, lon)
    to_d = _km(lat, lon, d["lat"], d["lon"])
    if total < 1:
        return None
    # cross-track distance from the great circle origin -> destination
    d13 = from_o / 6371.0
    xt = abs(math.asin(max(-1.0, min(1.0, math.sin(d13) * math.sin(
        _bearing(o["lat"], o["lon"], lat, lon) - _bearing(o["lat"], o["lon"], d["lat"], d["lon"])))))) * 6371.0
    near_airport = min(from_o, to_d) < 150
    plausible = near_airport or xt < max(250.0, 0.25 * total) and from_o + to_d < total * 1.5 + 200
    return {"total_km": round(total), "flown_km": round(from_o), "remaining_km": round(to_d),
            "progress": round(max(0.0, min(1.0, from_o / (from_o + to_d))), 3),
            "off_route_km": round(xt), "plausible": bool(plausible)}


class FlightInfo:
    """Cached, rate-limited background lookups. `get()` never blocks on the network."""

    def __init__(self, store, enabled=lambda: True):
        self.store = store
        self.enabled = enabled
        self.mem: dict[str, tuple[float, object]] = {}
        self.pending: set[str] = set()
        self.q: queue.Queue[str] = queue.Queue()
        self.lock = threading.Lock()
        with store.lock:
            store.db.executescript(SCHEMA)
            store.db.execute("DELETE FROM lookup_cache WHERE expires < ?", (time.time(),))
            store.db.commit()
        self.stats = {"requests": 0, "errors": 0}
        threading.Thread(target=self._worker, name="flightinfo", daemon=True).start()

    # ---------------------------------------------------------- cache

    def _cached(self, key):
        now = time.time()
        with self.lock:
            hit = self.mem.get(key)
        if hit and hit[0] > now:
            return True, hit[1]
        with self.store.lock:
            r = self.store.db.execute("SELECT value, expires FROM lookup_cache WHERE key=?", (key,)).fetchone()
        if r and r[1] > now:
            val = json.loads(r[0])
            with self.lock:
                self.mem[key] = (r[1], val)
            return True, val
        return False, None

    def _put(self, key, value, ttl):
        exp = time.time() + ttl
        with self.lock:
            self.mem[key] = (exp, value)
        if ttl >= TTL_MISS:  # transient errors stay in memory only
            with self.store.lock:
                self.store.db.execute("INSERT OR REPLACE INTO lookup_cache VALUES(?,?,?)",
                                      (key, json.dumps(value), exp))
                self.store._commit()

    def _want(self, key):
        found, val = self._cached(key)
        if found:
            return val
        if self.enabled():
            with self.lock:
                if key not in self.pending:
                    self.pending.add(key)
                    self.q.put(key)
        return None

    # ---------------------------------------------------------- public

    def aircraft(self, icao: str) -> dict | None:
        return self._want(f"ac:{icao.upper()}") if icao else None

    def route(self, callsign: str | None) -> dict | None:
        cs = (callsign or "").strip().upper()
        # tail-number callsigns (N123AB, C-GABC…) are private flights with no published route
        if len(cs) < 4 or not cs[:3].isalpha() or not any(ch.isdigit() for ch in cs[3:]):
            return None
        return self._want(f"rt:{cs}")

    def peek(self, key):
        return self._cached(key)[1]

    # ---------------------------------------------------------- worker

    def _worker(self):
        last = 0.0
        while True:
            key = self.q.get()
            try:
                wait = MIN_INTERVAL - (time.monotonic() - last)
                if wait > 0:
                    time.sleep(wait)
                last = time.monotonic()
                self._fetch(key)
            except Exception:  # noqa: BLE001 — enrichment is best-effort
                self._put(key, None, TTL_ERROR)
            finally:
                with self.lock:
                    self.pending.discard(key)

    def _fetch(self, key):
        kind, ident = key.split(":", 1)
        url = f"{API}/aircraft/{ident}" if kind == "ac" else f"{API}/callsign/{ident}"
        self.stats["requests"] += 1
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=8) as resp:
                body = json.loads(resp.read().decode("utf-8", "replace"))
        except urllib.error.HTTPError as e:
            if e.code == 404:  # adsbdb answers unknown hex/callsign with 404
                self._put(key, None, TTL_MISS)
                return
            self.stats["errors"] += 1
            self._put(key, None, TTL_ERROR)
            return
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            self.stats["errors"] += 1
            self._put(key, None, TTL_ERROR)
            return
        r = body.get("response") if isinstance(body, dict) else None
        val = _parse_aircraft(r) if kind == "ac" else _parse_route(r)
        self._put(key, val, (TTL_AIRCRAFT if kind == "ac" else TTL_ROUTE) if val else TTL_MISS)
