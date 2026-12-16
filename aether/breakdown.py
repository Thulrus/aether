"""Where the house's energy goes: our own meters split into furnace, water heater, blower, always-on and big loads.

What the data can and can't tell (see the Utilities view):

- Gas: Home Assistant gives the furnace's heat call to the second, and the furnace burns at a steady rate, so
  gas = rate x burn time + everything else. The rate is fitted from pairs of register reads; the burners light
  about IGNITION_S after the call starts (inducer, then the igniter). What is left over (the water heater, a stove,
  pilots) shows up as non-furnace burns, even in the middle of furnace cycles, as long as it exceeds the read's
  1 ft³ resolution and the rate's uncertainty.
- Electric: 5-minute IDM intervals in 10 Wh counts, so power is known in 120 W steps per interval. The blower is
  exact (HA run time x its measured step); the always-on load is the quiet floor; big loads (>= 1 kW above it) are
  events; small appliances (a fridge's compressor, TVs, lights) are below the resolution and stay in "other".
- Names: nothing in the meter says what a load is. The user labels an event once; later events with a similar
  power, length and on/off pattern get that label suggested (nearest neighbour on log features).
"""

import math
import time
from datetime import datetime

from .utility import SLOT_S, Spans, day_starts, local_midnight, percentile

IGNITION_S = 45          # heat call -> burners lit (HVAC notes: igniter glows 15-45 s after the inducer proves)
PAIR_MIN_S, PAIR_MAX_S = 60, 1800
MATCH_MAX = 0.4          # feature distance for "looks like" a labelled example
LABEL_SLACK_S = 900      # a label follows its event if the event's start moves this little

LOAD_LABELS = ["clothes dryer", "oven", "cooktop", "dishwasher", "washer", "water heater", "space heater",
               "EV charging", "microwave", "kettle", "hair dryer", "other"]
GAS_LABELS = ["water heater", "stove / oven", "gas dryer", "fireplace", "other"]


class Breakdown:
    def __init__(self, utility):
        self.u = utility
        self._model = None   # (computed_at, serial, model)

    # ------------------------------------------------------------ labels

    def labels(self) -> list[dict]:
        return list(self.u.cfg().get("labels") or [])

    def set_label(self, body: dict) -> dict:
        """{kind: electric|gas, start, label|null, features?}: name an event (or forget its name)."""
        kind, start = body.get("kind"), float(body.get("start") or 0)
        if kind not in ("electric", "gas") or not start:
            raise ValueError("kind must be electric or gas, with the event's start")
        c = self.u.cfg()
        labels = [x for x in (c.get("labels") or [])
                  if not (x["kind"] == kind and abs(x["start"] - start) <= LABEL_SLACK_S)]
        if body.get("label"):
            labels.append({"kind": kind, "start": start, "label": str(body["label"])[:40],
                           "f": body.get("features") or {}})
        c["labels"] = sorted(labels, key=lambda x: x["start"])
        self.u._put_cfg(c)
        return {"labels": c["labels"]}

    @staticmethod
    def features(e: dict) -> dict:
        if e["kind"] == "electric":
            return {"kw": e["rate"], "peak": e.get("peak_kw") or e["rate"], "min": e["minutes"],
                    "frag": e.get("fragments", 1)}
        return {"ft3": e["amount"], "min": e["minutes"]}

    @staticmethod
    def distance(a: dict, b: dict) -> float:
        keys = [k for k in a if k in b and k != "frag"]
        if not keys:
            return 9.0
        d = sum(math.log(max(a[k], 1e-3) / max(b[k], 1e-3)) ** 2 for k in keys) / len(keys)
        if "frag" in a and "frag" in b:
            d += 0.05 * (min(a["frag"], 6) - min(b["frag"], 6)) ** 2 / 4
        return math.sqrt(d)

    def annotate(self, events: list[dict]) -> list[dict]:
        """Attach each event's label, or the nearest labelled example it looks like."""
        labels = self.labels()
        for e in events:
            if e["kind"] not in ("electric", "gas"):
                continue
            e["features"] = f = self.features(e)
            own = next((x for x in labels if x["kind"] == e["kind"] and abs(x["start"] - e["start"]) <= LABEL_SLACK_S), None)
            if own:
                e["label"] = own["label"]
                continue
            best = None
            for x in labels:
                if x["kind"] != e["kind"] or not x.get("f"):
                    continue
                d = self.distance(f, x["f"])
                if d <= MATCH_MAX and (best is None or d < best[0]):
                    best = (d, x)
            if best:
                e["suggest"] = {"label": best[1]["label"], "like": best[1]["start"], "distance": round(best[0], 2)}
        return events

    # ------------------------------------------------------------ gas: furnace model

    def _heat(self, start, end):
        return self.u.ha.intervals("heat", start, end) if self.u.ha.config() else []

    def furnace_model(self, serial) -> dict | None:
        """Furnace burn rate (ft³/h while lit) and the background rate, from 14 days of reads and heat calls.

        Fit gas = rate x burn + base x time over read pairs, then drop pairs with big positive residuals (a water
        heater burn) and refit, so the bursts don't inflate the furnace's rate."""
        if self._model and self._model[1] == serial and time.time() - self._model[0] < 600:
            return self._model[2]
        end = time.time()
        start = end - 14 * 86400
        heat = self._heat(start, end)
        if len(heat) < 5:
            return None
        burn = Spans([(a + IGNITION_S, b) for a, b in heat if b - a > IGNITION_S])
        reads = [r for r in self.u._load_reads(serial, start, end) if start <= r[0] <= end]
        pairs = []
        for (t0, r0), (t1, r1) in zip(reads, reads[1:]):
            if PAIR_MIN_S <= t1 - t0 <= PAIR_MAX_S and r1 >= r0:
                pairs.append((burn.on(t0, t1) / 3600, (t1 - t0) / 3600, r1 - r0))
        if len(pairs) < 20 or sum(p[0] for p in pairs) < 0.5:
            return None
        scale, _ = self.u.unit(serial)
        keep = pairs
        model = None
        for _ in range(3):
            model = self._fit(keep)
            if model is None:
                return None
            rate, base = model
            keep = [p for p in pairs if p[2] - (rate * p[0] + base * p[1]) <= 2 + 0.1 * p[2]]
        rate, base = model
        n_burn = sum(p[0] for p in pairs)
        out = {"rate_ft3h": round(rate * scale, 1), "base_ft3h": round(base * scale, 2), "pairs": len(pairs),
               "burn_hours": round(n_burn, 1), "ignition_s": IGNITION_S, "scale": scale}
        self._model = (time.time(), serial, out)
        return out

    @staticmethod
    def _fit(pairs):
        """Least squares y = R x1 + B x2 with B >= 0 (no intercept)."""
        s11 = sum(p[0] * p[0] for p in pairs)
        s22 = sum(p[1] * p[1] for p in pairs)
        s12 = sum(p[0] * p[1] for p in pairs)
        s1y = sum(p[0] * p[2] for p in pairs)
        s2y = sum(p[1] * p[2] for p in pairs)
        det = s11 * s22 - s12 * s12
        if s11 <= 0:
            return None
        if det > 1e-12:
            r = (s1y * s22 - s2y * s12) / det
            b = (s11 * s2y - s12 * s1y) / det
            if b >= 0 and r > 0:
                return r, b
        return (s1y / s11, 0.0) if s1y > 0 else None

    def gas_events(self, serial, start, end) -> list[dict]:
        """Gas the furnace doesn't explain: water-heater burns, a stove, a fireplace."""
        model = self.furnace_model(serial)
        if not model:
            return []
        scale = model["scale"]
        rate, base = model["rate_ft3h"] / scale, model["base_ft3h"] / scale
        burn = Spans([(a + IGNITION_S, b) for a, b in self._heat(start - 3600, end) if b - a > IGNITION_S])
        reads = self.u._load_reads(serial, start, end)
        flagged = []
        for (t0, r0), (t1, r1) in zip(reads, reads[1:]):
            if t1 < start or t0 > end or not PAIR_MIN_S <= t1 - t0 <= PAIR_MAX_S:
                continue
            bh, dh = burn.on(t0, t1) / 3600, (t1 - t0) / 3600
            resid = (r1 - r0) - rate * bh - base * dh
            sigma = 1.0 + 0.06 * rate * bh   # 1 count of resolution + the furnace rate's uncertainty
            if resid >= max(2.0, 2 * sigma) and resid / dh >= 10:
                flagged.append((t0, t1, resid, bh > 0))
        events = []
        for t0, t1, resid, during in flagged:
            if events and t0 - events[-1]["end"] <= 300:
                e = events[-1]
                e["end"], e["units"], e["during"] = t1, e["units"] + resid, e["during"] or during
            else:
                events.append({"start": t0, "end": t1, "units": resid, "during": during})
        water = (self.u.mine().get("water") or {}).get("serial")
        out = []
        for e in events:
            ft3 = e["units"] * scale
            minutes = (e["end"] - e["start"]) / 60
            ev = {"kind": "gas", "start": e["start"], "end": e["end"], "amount": round(ft3, 1), "unit": "ft³",
                  "minutes": round(minutes, 1), "rate": round(ft3 / max(minutes / 60, 1e-6), 1),
                  "rate_unit": "ft³/h", "during_furnace": e["during"]}
            guess = "non-furnace gas: water heater, stove or fireplace"
            if water:
                drawn = self.u.total(water, e["start"] - 1800, e["end"])
                if drawn is not None:
                    ev["water_before_gal"] = round(drawn, 1)
                    guess = (f"water heater, after {drawn:.0f} gal of water use" if drawn >= 2 else
                             "water heater standby reheat, stove or fireplace")
            ev["guess"] = guess
            out.append(ev)
        return self.annotate(out)

    def gas_split(self, serial, a, b) -> dict | None:
        """Furnace vs other gas between the first and last read inside [a, b] (exact across reception gaps)."""
        model = self.furnace_model(serial)
        reads = [r for r in self.u._load_reads(serial, a, b) if a <= r[0] <= b]
        if not model or len(reads) < 2 or reads[-1][0] - reads[0][0] < 3600:
            return None
        (t0, r0), (t1, r1) = reads[0], reads[-1]
        total = (r1 - r0) * model["scale"]
        burn_h = sum(max(0, min(y, t1) - max(x + IGNITION_S, t0)) for x, y in self._heat(t0 - 3600, t1)) / 3600
        furnace = model["rate_ft3h"] * burn_h
        return {"total": round(total, 1), "furnace": round(min(furnace, total), 1),
                "other": round(max(0.0, total - furnace), 1), "burn_hours": round(burn_h, 2),
                "hours": round((t1 - t0) / 3600, 1), "whole": t0 - a <= 1800 and b - t1 <= 1800}

    # ------------------------------------------------------------ electric

    def blower_w(self, serial) -> float:
        ident = self.u.identify()
        sc = next((x for x in (ident.get("by") or {}).get("electric", []) if x["serial"] == serial), {})
        return sc.get("blower_w") or 0.0

    def electric_split(self, serial, a, b) -> dict | None:
        """kWh over the 5-minute intervals heard in [a, b]: always-on, blower, each labelled load, other."""
        m = self.u._meta.get(serial) or {}
        if m.get("phase") is None:
            return None
        slots = self.u._load_slots(serial, a, b)
        if len(slots) < 12:
            return None
        scale, _ = self.u.unit(serial)
        ratio = self.u.slot_ratio(serial)
        blower = Spans(self.u.ha.intervals("heat", a, b) + self.u.ha.intervals("fan", a, b)) \
            if self.u.ha.config() else Spans([])
        bw = self.blower_w(serial) / 1000
        kw = {s: u * ratio * scale * 12 for s, u in slots.items()}
        blow = {s: bw * blower.on(s, s + SLOT_S) / SLOT_S for s in slots}
        floor = percentile([kw[s] - blow[s] for s in slots], 0.1) or 0.0
        total = sum(kw.values()) / 12
        parts = {"always on": floor * len(slots) / 12, "furnace blower": sum(blow.values()) / 12}
        events = self.annotate(self.u._electric_loads(serial, a, b))
        for e in events:
            name = e.get("label") or (e["suggest"]["label"] + "?" if e.get("suggest") else "unlabelled big loads")
            parts[name] = parts.get(name, 0.0) + e["amount"]
        parts["small loads & other"] = max(0.0, total - sum(parts.values()))
        hours = len(slots) * SLOT_S / 3600
        return {"total": round(total, 2), "hours": round(hours, 1), "always_on_kw": round(floor, 3),
                "parts": [{"name": k, "kwh": round(v, 2), "share": round(v / total, 3) if total else 0}
                          for k, v in sorted(parts.items(), key=lambda kv: -kv[1])]}

    # ------------------------------------------------------------ the whole picture

    def summary(self, days=7.0) -> dict:
        now = time.time()
        start = now - days * 86400
        mine = self.u.mine()
        out = {"days": days, "start": start, "end": now}
        if "electric" in mine:
            out["electric"] = self.electric_split(mine["electric"]["serial"], start, now)
        if "gas" in mine:
            s = mine["gas"]["serial"]
            model = self.furnace_model(s)
            split = self.gas_split(s, start, now)
            evs = self.gas_events(s, start, now)
            out["gas"] = {"model": model, "split": split, "events": len(evs),
                          "event_ft3": round(sum(e["amount"] for e in evs), 1)}
        days_rows = []
        for d in reversed(day_starts(now - (min(days, 14) + 1) * 86400, local_midnight(now) + 1)):
            row = {"day": datetime.fromtimestamp(d).strftime("%Y-%m-%d"), "start": d}
            if "gas" in mine:
                row["gas"] = self.gas_split(mine["gas"]["serial"], d, d + 86400)
            if "electric" in mine:
                es = self.electric_split(mine["electric"]["serial"], d, d + 86400)
                row["electric"] = es and {"hours": es["hours"], "blower": next(
                    (p["kwh"] for p in es["parts"] if p["name"] == "furnace blower"), None)}
            days_rows.append(row)
        out["daily"] = days_rows
        out["labels"] = {"electric": LOAD_LABELS, "gas": GAS_LABELS,
                         "examples": [{"kind": x["kind"], "label": x["label"], "start": x["start"]} for x in self.labels()]}
        return out

