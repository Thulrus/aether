"""Frigate car detections matched to tire-pressure sensors: which car on camera carries which sensors.

A car's sensors start or stop being heard when it drives into or out of radio range, and if that
happens in front of a camera, Frigate sees a moving car within seconds (measured: the car reaches
the camera 0-10 s after the first decode). One such coincidence proves little, because cars pass
all the time, so each vehicle gets:

- passes: moments its sensors appeared or went quiet while AETHER was already listening on the band
  (a burst that starts when a listening window opens is the radio switching on, not the car arriving);
- hits: passes with a moving car on camera at that moment;
- the odds of that many hits by coincidence, from how much of the listening time is covered by
  camera detections (a binomial tail);
- the photos of the cars on camera at those hits, for the user to compare. (Frigate's appearance
  search was tried for linking photos of one car and doesn't: it put a silver Kia nearest a silver
  Elantra and a white minivan, and missed two near-identical daytime shots of one car.)

The user confirms or rejects a photo; both are kept in the vehicle's pin.

Frigate is read with a viewer login. Detections are copied into the cam_events table, so matches
outlive Frigate's retention, and the photos shown are cached under data/camera/.
"""

import bisect
import http.cookiejar
import json
import math
import re
import ssl
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from .config import DATA_DIR
from . import vehicles as veh

SCHEMA = """
CREATE TABLE IF NOT EXISTS cam_events(
  id TEXT PRIMARY KEY, camera TEXT, start REAL, end REAL, zones TEXT, score REAL);
CREATE INDEX IF NOT EXISTS cam_events_start ON cam_events(start);
"""

IMG_DIR = DATA_DIR / "camera"
EVENT_ID = re.compile(r"^\d+\.\d+-[a-z0-9]+$")

SYNC_S = 60              # poll Frigate this often
HISTORY_S = 35 * 86400   # how far back the first sync and the matching reach
MOVING_MAX_S = 120       # a detection longer than this is a parked car, not one driving past
BEFORE_S, AFTER_S = 15, 5  # decode at t matches a detection with start-15 <= t <= end+5
PASS_GAP_S = 300         # silence that separates two stays in radio range
DRIVE_BY_S = 180         # a stay this short is one pass, not an arrival plus a departure
LISTEN_PAD_S = 90        # a pass counts only if AETHER listened this long on the far side of it
MAX_CANDIDATES = 24     # newest candidate photos per vehicle


def _binom_tail(k: int, n: int, p: float) -> float:
    """P(X >= k) for X ~ Binomial(n, p)."""
    if k <= 0:
        return 1.0
    p = min(max(p, 1e-6), 1 - 1e-6)
    return min(1.0, sum(math.comb(n, i) * p ** i * (1 - p) ** (n - i) for i in range(k, n + 1)))


def _covered(t: float, windows: list, starts: list, need_before: float, need_after: float) -> bool:
    """Was AETHER listening throughout [t - need_before, t + need_after]?"""
    i = bisect.bisect_right(starts, t) - 1
    return i >= 0 and windows[i][0] <= t - need_before and windows[i][1] >= t + need_after


class Camera:
    def __init__(self, store):
        self.store = store
        self.lock = threading.Lock()
        self.status = {"configured": False, "ok": None, "error": None, "last_sync": None, "events": 0}
        self._opener = None
        self._data = None  # the inputs to matching, rebuilt by the worker
        with store.lock:
            store.db.executescript(SCHEMA)
            store.db.commit()
        IMG_DIR.mkdir(parents=True, exist_ok=True)
        self._wake = threading.Event()
        threading.Thread(target=self._worker, name="camera", daemon=True).start()

    # ------------------------------------------------------------ config

    def config(self) -> dict | None:
        c = self.store.get_json("frigate")
        return c if c and c.get("url") and c.get("user") and c.get("password") else None

    def public_status(self) -> dict:
        c = self.store.get_json("frigate") or {}
        return {**self.status, "configured": bool(self.config()), "url": c.get("url"), "user": c.get("user")}

    def configure(self, body: dict) -> dict:
        """{url, user, password}; a missing password keeps the stored one. {url: null} turns it off."""
        old = self.store.get_json("frigate") or {}
        if body.get("url") is None and "url" in body:
            self.store.put_json("frigate", None)
        else:
            new = {"url": str(body.get("url") or old.get("url") or "").rstrip("/"),
                   "user": str(body.get("user") or old.get("user") or ""),
                   "password": str(body.get("password") or old.get("password") or "")}
            self.store.put_json("frigate", new)
        with self.lock:
            self._opener = None
        self._wake.set()
        return self.public_status()

    # ------------------------------------------------------------ Frigate API

    def _login(self, c: dict):
        ctx = ssl.create_default_context()
        ctx.check_hostname = False  # Frigate on the LAN: its certificate is for the public name
        ctx.verify_mode = ssl.CERT_NONE
        jar = http.cookiejar.CookieJar()
        op = urllib.request.build_opener(urllib.request.HTTPSHandler(context=ctx),
                                         urllib.request.HTTPCookieProcessor(jar))
        req = urllib.request.Request(c["url"] + "/api/login", method="POST",
                                     data=json.dumps({"user": c["user"], "password": c["password"]}).encode(),
                                     headers={"Content-Type": "application/json"})
        op.open(req, timeout=15).read()
        return op

    def _get(self, path: str, params: dict | None = None, raw=False):
        c = self.config()
        if not c:
            raise RuntimeError("Frigate is not set up")
        url = c["url"] + "/api" + path + ("?" + urllib.parse.urlencode(params) if params else "")
        for attempt in (0, 1):
            with self.lock:
                if self._opener is None:
                    self._opener = self._login(c)
                op = self._opener
            try:
                with op.open(url, timeout=30) as r:
                    body = r.read()
                return body if raw else json.loads(body)
            except urllib.error.HTTPError as e:
                if e.code in (401, 403) and attempt == 0:  # the session expired: log in again
                    with self.lock:
                        self._opener = None
                    continue
                raise

    # ------------------------------------------------------------ worker

    def _worker(self):
        time.sleep(5)
        while True:
            if self.config():
                try:
                    self._sync()
                    self._rebuild()
                    self.status.update(ok=True, error=None, last_sync=time.time())
                except Exception as e:  # noqa: BLE001 - Frigate down, bad login: report and retry
                    self.status.update(ok=False, error=f"{type(e).__name__}: {e}"[:200])
            self._wake.wait(SYNC_S)
            self._wake.clear()

    def _sync(self):
        """Copy new and updated car detections. The first run pages back through HISTORY_S."""
        db = self.store.db
        with self.store.lock:
            newest = db.execute("SELECT MAX(start) FROM cam_events").fetchone()[0]
        after = (newest - 900) if newest else time.time() - HISTORY_S
        before = None
        while True:
            params = {"labels": "car", "after": f"{after:.0f}", "limit": 500, "include_thumbnails": 0}
            if before:
                params["before"] = f"{before:.3f}"
            evs = self._get("/events", params)
            rows = [(e["id"], e["camera"], e["start_time"], e.get("end_time"), json.dumps(e.get("zones") or []),
                     (e.get("data") or {}).get("top_score") or e.get("top_score"))
                    for e in evs if not e.get("false_positive")]
            with self.store.lock:
                db.executemany("INSERT OR REPLACE INTO cam_events VALUES(?,?,?,?,?,?)", rows)
                db.commit()
            if len(evs) < 500:
                break
            before = min(e["start_time"] for e in evs)
        with self.store.lock:
            self.status["events"] = db.execute("SELECT COUNT(*) FROM cam_events").fetchone()[0]

    def _rebuild(self):
        """Load what matching needs: decode times per sensor, listening windows, moving detections."""
        now = time.time()
        since = now - HISTORY_S
        st = self.store
        devs = [d for d in st.devices(kind="ism") if (d.get("profile") or {}).get("category") == "tpms"]
        keys = [d["key"] for d in devs]
        epochs: dict[str, list] = {}
        band: dict[str, str] = {}
        with st.lock:
            if keys:
                for r in st.db.execute(
                        f"SELECT device_key, epoch, freq_hz, data FROM events WHERE epoch>=? AND device_key IN "
                        f"({','.join('?' * len(keys))}) ORDER BY epoch", [since, *keys]):
                    if veh.reading(json.loads(r["data"] or "{}"))["bad"]:
                        continue
                    epochs.setdefault(r["device_key"], []).append(r["epoch"])
                    if r["device_key"] not in band and veh.band_of(r["freq_hz"]):
                        band[r["device_key"]] = veh.band_of(r["freq_hz"])
            logged = [(r[0], r[1] if r[1] is not None else now, r[2])
                      for r in st.db.execute("SELECT start_epoch, end_epoch, band FROM listen_log "
                                             "WHERE COALESCE(end_epoch, start_epoch)>=? OR end_epoch IS NULL", (since,))]
            decodes = [(r[0], veh.band_of(r[1])) for r in st.db.execute(
                "SELECT epoch, freq_hz FROM events WHERE kind='ism' AND epoch>=? AND "
                "((freq_hz BETWEEN 313500000 AND 316500000) OR (freq_hz BETWEEN 432500000 AND 435500000))", (since,))]
            cam = [dict(r) for r in st.db.execute(
                "SELECT id, camera, start, end, zones, score FROM cam_events WHERE start>=? AND end IS NOT NULL "
                "AND end - start < ? ORDER BY start", (since, MOVING_MAX_S))]
        windows = veh.listen_windows(logged, decodes, since, now)
        # chance level: the share of listening time (per band) that falls in some detection's match window
        chance = {}
        for b, ws in windows.items():
            listen = sum(e - s for s, e in ws)
            spans = []
            for c in cam:
                lo, hi = c["start"] - BEFORE_S, c["end"] + AFTER_S
                if spans and lo <= spans[-1][1]:
                    spans[-1][1] = max(spans[-1][1], hi)
                else:
                    spans.append([lo, hi])
            cov = 0.0
            j = 0
            for s, e in ws:
                while j < len(spans) and spans[j][1] < s:
                    j += 1
                k = j
                while k < len(spans) and spans[k][0] < e:
                    cov += max(0.0, min(e, spans[k][1]) - max(s, spans[k][0]))
                    k += 1
            chance[b] = cov / listen if listen else None
        cam_first = cam[0]["start"] if cam else None
        self._data = {"epochs": epochs, "band": band, "windows": windows,
                      "wstarts": {b: [w[0] for w in ws] for b, ws in windows.items()},
                      "cam": cam, "cam_starts": [c["start"] for c in cam], "chance": chance,
                      "cam_first": cam_first, "cam_last": self._last_sync_start(), "built": now}

    def _last_sync_start(self):
        with self.store.lock:
            return self.store.db.execute("SELECT MAX(start) FROM cam_events").fetchone()[0]

    # ------------------------------------------------------------ matching

    def attach(self, vehicles: list[dict], pins: list[dict]):
        """Add a 'camera' block to each vehicle (None while Frigate isn't set up or synced)."""
        D = self._data
        if not D or not self.config():
            for v in vehicles:
                v["camera"] = None
            return
        pin_by_id = {p["id"]: p for p in pins}
        for v in vehicles:
            v["camera"] = self._match(v, pin_by_id.get(v["vehicle_id"]) or {}, D)
        owners: dict[str, int] = {}
        for v in vehicles:
            for c in (v["camera"] or {}).get("candidates", []):
                owners[c["id"]] = owners.get(c["id"], 0) + 1
        for v in vehicles:
            cm = v["camera"]
            if not cm or not cm["candidates"]:
                continue
            for c in cm["candidates"]:
                # other sensor groups heard at that same moment: the photo can't tell them apart
                c["shared"] = owners[c["id"]] - 1
            # the clearest photo that belongs to this car alone comes first
            cm["candidates"].sort(key=lambda c: (c["shared"] > 0, -(c["score"] or 0), c["gap"]))
            if not cm.get("photo"):
                cm["best"] = cm["candidates"][0]
                cm["level"] = self._level(cm, cm["best"])

    @staticmethod
    def _level(cm: dict, best: dict) -> str:
        if cm["hits"] >= 3 and cm["chance"] < 1e-4 and not best.get("shared"):
            return "strong"
        if cm["hits"] >= 2 and cm["chance"] < 0.01:
            return "likely"
        return "possible" if cm["hits"] else "none"

    def _match(self, v: dict, pin: dict, D: dict) -> dict | None:
        keys = [t["key"] for t in v["tires"]]
        b = v.get("band") or next((D["band"][k] for k in keys if k in D["band"]), None)
        ws, wst = D["windows"].get(b), D["wstarts"].get(b)
        if not ws or D["cam_first"] is None:
            return None
        ep = sorted(t for k in keys for t in D["epochs"].get(k, []))
        if not ep:
            return None
        # stays in radio range: runs of decodes without a long silence
        stays, s0 = [], 0
        for i in range(1, len(ep) + 1):
            if i == len(ep) or ep[i] - ep[i - 1] > PASS_GAP_S:
                stays.append(ep[s0:i])
                s0 = i
        # passes: a short stay is one drive-by (every decode of it may meet the camera); a long one
        # gives an arrival (its first decode) and a departure (its last), each only if AETHER was
        # listening on the far side, so the radio switching on or off isn't mistaken for the car.
        passes = []
        for st in stays:
            a_ok = _covered(st[0], ws, wst, LISTEN_PAD_S, 0)
            l_ok = _covered(st[-1], ws, wst, 0, LISTEN_PAD_S)
            if st[-1] - st[0] <= DRIVE_BY_S:
                if a_ok or l_ok:
                    passes.append(("drove by", st))
            else:
                if a_ok:
                    passes.append(("arrived", st[:1]))
                if l_ok:
                    passes.append(("left", st[-1:]))
        cam, cs = D["cam"], D["cam_starts"]
        last_cam = D["cam_last"] or 0
        passes = [p for p in passes if D["cam_first"] <= p[1][0] <= last_cam]
        rejected = set(pin.get("photo_rejects") or [])
        cands, hits, used = [], 0, set()
        for pi, (kind, times) in enumerate(passes):
            hit = False
            for c in cam[bisect.bisect_left(cs, times[0] - MOVING_MAX_S - AFTER_S):
                         bisect.bisect_right(cs, times[-1] + BEFORE_S)]:
                if c["id"] in used:  # one detection is evidence for one pass only
                    continue
                t = min(times, key=lambda x: abs((c["start"] + c["end"]) / 2 - x))
                if c["start"] - BEFORE_S <= t <= c["end"] + AFTER_S:
                    used.add(c["id"])
                    if c["id"] not in rejected:  # a pass whose cars were all rejected is no evidence
                        hit = True
                        cands.append({"id": c["id"], "camera": c["camera"], "time": c["start"], "pass": pi,
                                      "kind": kind, "score": c["score"], "gap": round(abs((c["start"] + c["end"]) / 2 - t), 1),
                                      "zones": json.loads(c["zones"] or "[]")})
            hits += hit
        p0 = D["chance"].get(b) or 0.01
        chance = _binom_tail(hits, len(passes), p0)
        cands.sort(key=lambda c: -c["time"])
        out = {"passes": len(passes), "hits": hits, "chance": chance, "p0": round(p0, 4),
               "candidates": cands[:MAX_CANDIDATES], "best": None, "level": "possible" if hits else "none",
               "photo": pin.get("photo"), "rejected": len(rejected)}
        if out["photo"]:
            out["level"] = "confirmed"
            out["best"] = out["photo"]
        return out

    # ------------------------------------------------------------ photos

    def image(self, eid: str) -> bytes | None:
        """A cropped snapshot of detection `eid`, cached on disk for good."""
        if not EVENT_ID.match(eid):
            return None
        f = IMG_DIR / f"{eid}.jpg"
        if f.exists():
            return f.read_bytes()
        try:
            body = self._get(f"/events/{eid}/snapshot.jpg", {"crop": 1, "h": 220, "quality": 80}, raw=True)
        except Exception:  # noqa: BLE001 - gone from Frigate, or Frigate unreachable
            return None
        f.write_bytes(body)
        return body
