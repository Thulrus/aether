"""Home Assistant, read-only: the house's furnace calls and outdoor temperature, as ground truth for meters.

The furnace's heat call is the cleanest signal there is for telling which gas and electric meters belong
to this house: the gas meter turns while it is on and the electric meter shows the blower. HA's history
is copied into the ha_states table, so matches and trends outlive HA's recorder retention (10 days).

Setting `homeassistant`: {url, token_file | token, entities: {heat, fan, outdoor}}. A token_file is read
at each call, so the token stays in one place (and rotates there). Nothing is ever written to HA.
"""

import json
import os
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone

SCHEMA = """
CREATE TABLE IF NOT EXISTS ha_states(
  entity_id TEXT, epoch REAL, state TEXT, PRIMARY KEY(entity_id, epoch));
"""

SYNC_S = 300
FIRST_SYNC_S = 10 * 86400   # HA's default recorder keeps 10 days
ROLES = ("heat", "fan", "outdoor")


def _iso(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).isoformat()


def _epoch(iso: str) -> float:
    return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp()


class HomeAssistant:
    def __init__(self, store):
        self.store = store
        self.status = {"ok": None, "error": None, "last_sync": None}
        with store.lock:
            store.db.executescript(SCHEMA)
            store.db.commit()
        self._wake = threading.Event()
        threading.Thread(target=self._worker, name="homeassistant", daemon=True).start()

    # ------------------------------------------------------------ config

    def config(self) -> dict | None:
        c = self.store.get_json("homeassistant")
        return c if c and c.get("url") and (c.get("token") or c.get("token_file")) else None

    def _token(self, c: dict) -> str:
        if c.get("token"):
            return c["token"]
        with open(os.path.expanduser(c["token_file"])) as f:
            return f.read().strip()

    def entities(self) -> dict:
        return (self.config() or {}).get("entities") or {}

    def public_status(self) -> dict:
        c = self.store.get_json("homeassistant") or {}
        with self.store.lock:
            counts = dict(self.store.db.execute(
                "SELECT entity_id, COUNT(*) FROM ha_states GROUP BY entity_id").fetchall())
        return {**self.status, "configured": bool(self.config()), "url": c.get("url"),
                "token_file": c.get("token_file"), "has_token": bool(c.get("token")),
                "entities": c.get("entities") or {}, "states": counts}

    def configure(self, body: dict) -> dict:
        """{url, token?, token_file?, entities?}: missing fields keep their stored values; {url: null} turns it off."""
        old = self.store.get_json("homeassistant") or {}
        if "url" in body and body["url"] is None:
            self.store.put_json("homeassistant", None)
        else:
            new = {**old, **{k: body[k] for k in ("url", "token", "token_file") if body.get(k)}}
            new["url"] = str(new.get("url") or "").rstrip("/")
            if body.get("token"):
                new.pop("token_file", None)
            elif body.get("token_file"):
                new.pop("token", None)
            ents = {**(old.get("entities") or {}), **(body.get("entities") or {})}
            new["entities"] = {k: v for k, v in ents.items() if k in ROLES and v}
            self.store.put_json("homeassistant", new)
        self._wake.set()
        return self.public_status()

    # ------------------------------------------------------------ HA REST

    def _get(self, path: str, params: dict | None = None):
        c = self.config()
        if not c:
            raise RuntimeError("Home Assistant is not set up")
        url = c["url"] + path + ("?" + urllib.parse.urlencode(params) if params else "")
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {self._token(c)}"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read())

    def discover(self) -> dict:
        """Best guesses for each role from HA's entity list: a heat-call binary sensor, a fan one, an outdoor temperature."""
        found = {}
        for e in self._get("/api/states"):
            i, a = e["entity_id"], e.get("attributes") or {}
            name = (a.get("friendly_name") or "").lower()
            if i.startswith("binary_sensor.") and "heat_call" in i:
                found.setdefault("heat", i)
            elif i.startswith("binary_sensor.") and "fan_only" in i:
                found.setdefault("fan", i)
            elif a.get("device_class") == "temperature" and i.startswith("sensor.") and \
                    any(w in name or w in i for w in ("outdoor", "outside", "porch", "exterior")) and \
                    "device_temperature" not in i:
                found.setdefault("outdoor", i)
        return found

    # ------------------------------------------------------------ sync

    def _worker(self):
        time.sleep(3)
        while True:
            if self.config():
                try:
                    self._sync()
                    self.status.update(ok=True, error=None, last_sync=time.time())
                except Exception as e:  # noqa: BLE001 - HA down or token revoked: report and retry
                    self.status.update(ok=False, error=f"{type(e).__name__}: {e}"[:200])
            self._wake.wait(SYNC_S)
            self._wake.clear()

    def sync_now(self):
        self._wake.set()

    def _sync(self):
        c = self.config()
        ents = dict(c.get("entities") or {})
        if not all(r in ents for r in ROLES):
            guessed = {k: v for k, v in self.discover().items() if k not in ents}
            if guessed:
                ents.update(guessed)
                self.store.put_json("homeassistant", {**c, "entities": ents})
        ids = [ents[r] for r in ROLES if ents.get(r)]
        if not ids:
            return
        db, now = self.store.db, time.time()
        with self.store.lock:
            newest = db.execute(
                f"SELECT MIN(m) FROM (SELECT MAX(epoch) m FROM ha_states WHERE entity_id IN "
                f"({','.join('?' * len(ids))}) GROUP BY entity_id HAVING COUNT(*) > 0)", ids).fetchone()[0]
            have = db.execute(f"SELECT COUNT(DISTINCT entity_id) FROM ha_states WHERE entity_id IN "
                              f"({','.join('?' * len(ids))})", ids).fetchone()[0]
        start = (newest - 600) if newest and have == len(ids) else now - FIRST_SYNC_S
        hist = self._get(f"/api/history/period/{_iso(start)}",
                         {"end_time": _iso(now), "filter_entity_id": ",".join(ids),
                          "minimal_response": "", "no_attributes": "", "significant_changes_only": "0"})
        rows = []
        for series in hist:
            eid = series[0]["entity_id"] if series else None
            for s in series:
                if s.get("state") in (None, "unknown", "unavailable"):
                    continue
                rows.append((eid, round(_epoch(s["last_changed"]), 3), s["state"]))
        with self.store.lock:
            db.executemany("INSERT OR IGNORE INTO ha_states VALUES(?,?,?)", rows)
            db.commit()

    # ------------------------------------------------------------ reads

    def intervals(self, role: str, start: float, end: float) -> list[tuple[float, float]]:
        """[(on, off)] spans of a binary role ('heat', 'fan') overlapping [start, end], clipped to it."""
        eid = self.entities().get(role)
        if not eid:
            return []
        with self.store.lock:
            prev = self.store.db.execute(
                "SELECT state FROM ha_states WHERE entity_id=? AND epoch<=? ORDER BY epoch DESC LIMIT 1",
                (eid, start)).fetchone()
            rows = self.store.db.execute(
                "SELECT epoch, state FROM ha_states WHERE entity_id=? AND epoch>? AND epoch<? ORDER BY epoch",
                (eid, start, end)).fetchall()
        out, on_since = [], (start if prev and prev[0] == "on" else None)
        for ep, st in rows:
            if st == "on" and on_since is None:
                on_since = ep
            elif st != "on" and on_since is not None:
                out.append((on_since, ep))
                on_since = None
        if on_since is not None:
            out.append((on_since, min(end, time.time())))
        return out

    def numeric(self, role: str, start: float, end: float) -> list[tuple[float, float]]:
        eid = self.entities().get(role)
        if not eid:
            return []
        with self.store.lock:
            rows = self.store.db.execute(
                "SELECT epoch, state FROM ha_states WHERE entity_id=? AND epoch>=? AND epoch<? ORDER BY epoch",
                (eid, start, end)).fetchall()
        out = []
        for ep, st in rows:
            try:
                out.append((ep, float(st)))
            except ValueError:
                continue
        return out

    def known_span(self) -> tuple[float, float] | None:
        """The time range the heat history covers (matching must not count 'no data' as 'furnace off')."""
        eid = self.entities().get("heat")
        if not eid:
            return None
        with self.store.lock:
            r = self.store.db.execute("SELECT MIN(epoch), MAX(epoch) FROM ha_states WHERE entity_id=?",
                                      (eid,)).fetchone()
        if not r or r[0] is None:
            return None
        return r[0], max(r[1], self.status["last_sync"] or r[1])
