"""Tire-pressure sensors → vehicles, and when each vehicle was here.

Grouping: sensors of one car share a sensor model and usually come from one production batch
(near-sequential IDs), and they are heard at the same times. The user can override any grouping
("pins"), name a vehicle, mark it as theirs, or hide it.

Presence: a vehicle can only be judged absent while AETHER was listening on its band, so the
timeline is built from listening windows (the listen_log table, or for older data, windows inferred
from any decode on that band). Windows are cut into slots of at most SLOT_S; each slot is heard,
missed, or too short to tell.
"""

import statistics

from .knowledge import TPMS_MAKES, tire_psi

SLOT_S = 600            # long listening sessions are cut into 10-minute slots
MIN_MISS_S = 45         # a slot shorter than this that heard nothing proves nothing
INFER_GAP_S = 240       # decodes further apart than this belong to different listening windows
INFER_PAD_S = 20
ID_NEAR = 0x20000       # sensors of one car are usually within a few thousand of each other
ID_TIMING_MAX = 0x100000  # timing alone may join sensors this far apart, no further
MAX_TIRES = 4
WARM_C = 5.0            # tires this much warmer than the other parked cars were just driven
TEMP_C_MIN, TEMP_C_MAX = -40.0, 125.0  # every TPMS sensor's rated range; beyond it the decode is corrupt
PSI_MAX = 100.0         # no car or light-truck tire; truck/trailer sensors are allowed PSI_MAX_TRUCK
PSI_MAX_TRUCK = 175.0
HEAVY_PSI = 50.0        # above this: heavy-duty pickup, van or RV tires (60-80 psi is normal there)
# European 433 MHz decoders. In the US, 433 MHz TPMS is mostly Chrysler / Jeep / Dodge / Ram
# (Continental sensors, from about 2015) and some European imports; rtl_433 decodes them with the
# European formats, whose pressure scale may not fit.
EU_433 = {"Citroen", "Hyundai-VDO", "Renault", "Renault-0435R", "Abarth-124Spider", "BMW", "Porsche"}
PSI_APART = 30.0        # one vehicle's tires differ less than this (truck front/rear: ~20 psi at most)


def band_of(freq_hz) -> str | None:
    if not freq_hz:
        return None
    f = float(freq_hz) / 1e6
    if 313.5 <= f <= 316.5:
        return "315"
    if 432.5 <= f <= 435.5:
        return "433"
    if 867 <= f <= 869:
        return "868"
    return None


def hexid(v) -> int | None:
    try:
        return int(str(v), 16)
    except (TypeError, ValueError):
        return None


def is_junk(dev: dict) -> bool:
    """rtl_433's FSK TPMS decoders match noise now and then, mostly at 915 MHz: all-zero IDs and
    zero pressure. No US car uses 915 MHz TPMS."""
    ld = dev.get("last_data") or {}
    if not hexid(ld.get("id")):
        return True
    f = dev.get("last_freq_hz") or 0
    return f > 800e6 and band_of(f) is None


def reading(d: dict) -> dict:
    """One decode's pressure and temperature, and why it can't be believed (None if it can).
    The decoders' 8-bit checksums let roughly 1 in 256 noise bursts through; when one does, the
    values are random, so a decode with any impossible value is dropped whole."""
    psi, t = tire_psi(d), d.get("temperature_C")
    bad = None
    if t is not None and not TEMP_C_MIN <= float(t) <= TEMP_C_MAX:
        bad = f"{float(t) * 9 / 5 + 32:.0f} °F is outside any tire sensor's range"
    elif psi is not None and psi > (PSI_MAX_TRUCK if "truck" in str(d.get("model", "")).lower() else PSI_MAX):
        bad = f"{psi:.0f} psi is more than any car tire holds"
    if bad:
        return {"psi": None, "temperature_C": None, "battery_ok": None, "bad": bad}
    return {"psi": psi, "temperature_C": t, "battery_ok": d.get("battery_ok"), "bad": None}


# ------------------------------------------------------------------ listening windows

def listen_windows(logged: list[tuple], decodes: list[tuple], since: float, now: float) -> dict[str, list]:
    """Per band, sorted [start, end] windows when rtl_433 was listening there.

    logged: (start, end, band) from listen_log. decodes: (epoch, band) of any ISM decode, used to
    infer windows before listen_log existed (or while a session was open but never closed)."""
    out: dict[str, list] = {}
    first_logged: dict[str, float] = {}
    for s, e, b in logged:
        if b and e > since:
            out.setdefault(b, []).append([max(s, since), min(e or now, now)])
            first_logged[b] = min(first_logged.get(b, s), s)
    inferred: dict[str, list] = {}
    for ep, b in sorted(decodes):
        if not b or ep >= first_logged.get(b, float("inf")):
            continue
        w = inferred.setdefault(b, [])
        if w and ep - w[-1][1] <= INFER_GAP_S:
            w[-1][1] = ep
        else:
            w.append([ep, ep])
    for b, ws in inferred.items():
        out.setdefault(b, []).extend([[max(s - INFER_PAD_S, since), e + INFER_PAD_S] for s, e in ws])
    for b, ws in out.items():
        ws.sort()
        merged: list = []
        for s, e in ws:
            if merged and s <= merged[-1][1]:
                merged[-1][1] = max(merged[-1][1], e)
            else:
                merged.append([s, e])
        out[b] = merged
    return out


def slots_for(windows: list) -> list[list]:
    out = []
    for s, e in windows:
        n = max(1, int(-(-(e - s) // SLOT_S)))
        step = (e - s) / n
        out.extend([s + i * step, s + (i + 1) * step] for i in range(n))
    return out


def _slot_index(slots: list, ep: float) -> int | None:
    lo, hi = 0, len(slots)
    while lo < hi:
        mid = (lo + hi) // 2
        if slots[mid][1] < ep:
            lo = mid + 1
        else:
            hi = mid
    if lo < len(slots) and slots[lo][0] - 1 <= ep <= slots[lo][1] + 1:
        return lo
    return None


# ------------------------------------------------------------------ grouping

def _overlap(a: set, b: set) -> float:
    """Of the slots in which the less-heard sensor was heard, the share where the other was too.
    A tire that is often blocked by the car's body still scores high against its siblings."""
    if not a or not b:
        return 0.0
    return len(a & b) / min(len(a), len(b))


def _conflict(a: set, b: set) -> bool:
    return len(a) >= 5 and len(b) >= 5 and _overlap(a, b) < 0.3


def make_hint(model: str, band: str | None) -> str:
    if band == "433" and model in EU_433:
        return f"Chrysler / Jeep / Dodge / Ram or a European import (decoded as {model})"
    return TPMS_MAKES.get(model, model)


def _psi_clash(a, b) -> bool:
    """Pressures too far apart to be one vehicle. Below 10 psi a tire is flat and proves nothing."""
    return a is not None and b is not None and min(a, b) >= 10 and abs(a - b) > PSI_APART


def _root(parent: dict, k: str) -> str:
    while parent[k] != k:
        parent[k] = parent[parent[k]]
        k = parent[k]
    return k


def auto_group(sensors: list[dict], heard: dict[str, set],
               psi: dict[str, float | None] | None = None) -> list[tuple[list[dict], str]]:
    """Cluster same-model sensors. Returns (sensors, how) where how is 'id', 'timing' or 'single'.
    psi: key → current pressure; sensors whose pressures clash are never put together."""
    psi = psi or {}
    by_model: dict[str, list] = {}
    for d in sensors:
        by_model.setdefault(d["model"], []).append(d)
    groups = []
    for devs in by_model.values():
        ids = {d["key"]: hexid(d["last_data"].get("id")) or 0 for d in devs}
        pairs = []
        for i, a in enumerate(devs):
            for b in devs[i + 1:]:
                ha, hb = heard.get(a["key"], set()), heard.get(b["key"], set())
                if _conflict(ha, hb) or _psi_clash(psi.get(a["key"]), psi.get(b["key"])):
                    continue
                gap = abs(ids[a["key"]] - ids[b["key"]])
                ov = _overlap(ha, hb)
                if gap <= ID_NEAR:
                    pairs.append((2 + ov - gap / ID_NEAR, a["key"], b["key"], "id"))
                elif gap <= ID_TIMING_MAX and ov >= 0.85 and min(len(ha), len(hb)) >= 4:
                    pairs.append((ov, a["key"], b["key"], "timing"))
        parent = {d["key"]: d["key"] for d in devs}
        how = {d["key"]: "single" for d in devs}
        members = {d["key"]: [d["key"]] for d in devs}
        for _score, ka, kb, why in sorted(pairs, reverse=True):
            ra, rb = _root(parent, ka), _root(parent, kb)
            if ra == rb or len(members[ra]) + len(members[rb]) > MAX_TIRES:
                continue
            if any(_conflict(heard.get(x, set()), heard.get(y, set())) or _psi_clash(psi.get(x), psi.get(y))
                   for x in members[ra] for y in members[rb]):
                continue
            parent[rb] = ra
            members[ra] += members.pop(rb)
            how[ra] = "timing" if "timing" in (why, how[ra], how[rb]) else "id"
        byk = {d["key"]: d for d in devs}
        for r, ks in members.items():
            groups.append(([byk[k] for k in ks], how[r]))
    return groups


# ------------------------------------------------------------------ the vehicle record

def _good_reading(d: dict, rd: dict | None) -> dict | None:
    """The newest believable reading: from this time range if there is one, else the last decode."""
    if rd and rd.get("good"):
        return rd["good"]
    last = reading(d.get("last_data") or {})
    return None if last["bad"] else last


def _tire(d: dict, evs: list, rd: dict | None) -> dict:
    ld = d["last_data"]
    r = _good_reading(d, rd) or {"psi": None, "temperature_C": None, "battery_ok": None}
    psi = r["psi"]
    return {"key": d["key"], "id": ld.get("id"), "psi": psi, "psi_raw": psi, "temperature_C": r["temperature_C"],
            "battery_ok": r["battery_ok"], "last_seen": d["last_seen"], "first_seen": d["first_seen"],
            "count": d["count"], "rssi": d.get("last_rssi"), "label": d.get("label"),
            "low": psi is not None and 5 < psi < 25, "heavy": psi is not None and psi > HEAVY_PSI,
            "heard_in_range": len(evs), "bad_reads": (rd or {}).get("bad_n", 0),
            "bad_why": (rd or {}).get("bad_why")}


def build(sensors: list[dict], events: dict[str, list], windows: dict[str, list], pins: list[dict],
          since: float, now: float, readings: dict[str, dict] | None = None) -> list[dict]:
    """sensors: TPMS device dicts. events: key → [(epoch, band, temp_C, moving)] since `since`, only
    believable decodes. readings: key → {good: newest believable reading, bad_n, bad_why} for decodes
    in range. windows: band → [[start, end]]. pins: user-defined vehicles."""
    readings = readings or {}
    # a sensor that never sent one believable decode is noise that passed a checksum, not a car
    sensors = [d for d in sensors if not is_junk(d) and _good_reading(d, readings.get(d["key"]))]
    byk = {d["key"]: d for d in sensors}
    band = {}
    for d in sensors:
        bands = [e[1] for e in events.get(d["key"], []) if e[1]]
        band[d["key"]] = max(set(bands), key=bands.count) if bands else band_of(d.get("last_freq_hz"))
    slots = {b: slots_for(ws) for b, ws in windows.items()}

    # which slots each sensor was heard in (per band, by slot index)
    heard: dict[str, set] = {}
    for k, evs in events.items():
        sl = slots.get(band.get(k)) or []
        heard[k] = {i for ep, *_ in evs if (i := _slot_index(sl, ep)) is not None}

    groups: list[tuple[list, str, dict | None]] = []
    pinned = set()
    for p in pins:
        ds = [byk[k] for k in p.get("sensors", []) if k in byk]
        pinned.update(p.get("sensors", []))
        groups.append((ds, "you", p))
    rest = [d for d in sensors if d["key"] not in pinned]
    psi = {d["key"]: (_good_reading(d, readings.get(d["key"])) or {}).get("psi") for d in sensors}
    groups += [(ds, how, None) for ds, how in auto_group(rest, heard, psi)]

    # ambient: median temperature per slot across all sensors, to spot one car's warm tires
    temps_by_slot: dict[tuple, list] = {}
    for k, evs in events.items():
        sl = slots.get(band.get(k)) or []
        for ep, _b, t, _m in evs:
            if t is not None and (i := _slot_index(sl, ep)) is not None:
                temps_by_slot.setdefault((band[k], i), []).append((k, t))

    vehicles = [_vehicle(ds, how, pin, events, band, slots, heard, temps_by_slot, since, now, readings)
                for ds, how, pin in groups]
    vehicles = [v for v in vehicles if v]

    # a vehicle short of tires: same-model single sensors heard at the same times might be the rest
    singles = [v for v in vehicles if v["tires_heard"] == 1 and not v["name"] and not v["mine"]]
    for v in vehicles:
        if v["tires_heard"] >= MAX_TIRES or not v["tires"]:
            continue
        mine = set().union(*(heard.get(t["key"], set()) for t in v["tires"]))
        cands = []
        for s in singles:
            if s is v or s["model"] != v["model"] or s["band"] != v["band"]:
                continue
            if any(_psi_clash(s["tires"][0]["psi_raw"], t["psi_raw"]) for t in v["tires"]):
                continue
            k = s["tires"][0]["key"]
            ov = _overlap(mine, heard.get(k, set()))
            if ov >= 0.6 and len(heard.get(k, ())) >= 2:
                cands.append({"key": k, "id": s["tires"][0]["id"], "vehicle_id": s["vehicle_id"],
                              "together": round(ov, 2)})
        v["candidates"] = sorted(cands, key=lambda c: -c["together"])[:3]

    vehicles.sort(key=lambda v: (not v["mine"], v["hidden"], -(v["last_epoch"] or 0)))
    return vehicles


def _vehicle(ds, how, pin, events, band, slots, heard, temps_by_slot, since, now, readings):
    if not ds and not pin:
        return None
    model = ds[0]["model"] if ds else (pin or {}).get("model", "?")
    b = band.get(ds[0]["key"]) if ds else None
    sl = slots.get(b) or []
    keys = [d["key"] for d in ds]
    tires = sorted((_tire(d, events.get(d["key"], []), readings.get(d["key"])) for d in ds),
                   key=lambda t: str(t["id"]))
    # the user's dashboard reading fixes a decoder whose pressure scale doesn't fit this car
    scale = (pin or {}).get("psi_scale")
    if scale:
        for t in tires:
            if t["psi_raw"] is not None:
                t["psi"] = round(t["psi_raw"] * scale, 1)
                t["low"], t["heavy"] = 5 < t["psi"] < 25, t["psi"] > HEAVY_PSI
    # every tire equally low (not flat) is far likelier a scale mismatch than four low tires
    ps = [t["psi"] for t in tires if t["psi"] is not None]
    doubt = not scale and len(ps) >= 2 and all(8 <= p <= 22 for p in ps) and max(ps) - min(ps) <= 4

    # per-slot presence for the whole vehicle
    n_in = {}
    temps: dict[int, list] = {}
    moving = set()
    for k in keys:
        for ep, _b, t, mv in events.get(k, []):
            i = _slot_index(sl, ep)
            if i is None:
                continue
            n_in[i] = n_in.get(i, 0) + 1
            if t is not None:
                temps.setdefault(i, []).append(t)
            if mv:
                moving.add(i)
    timeline = []
    for i, (s, e) in enumerate(sl):
        n = n_in.get(i, 0)
        if not n and e - s < MIN_MISS_S:
            state = "unknown"
        else:
            state = "here" if n else "away"
        warm = False
        if n and temps.get(i):
            others = [t for k, t in temps_by_slot.get((b, i), []) if k not in keys]
            if len(others) >= 2:
                warm = statistics.mean(temps[i]) - statistics.median(others) >= WARM_C
        timeline.append({"s": round(s), "e": round(e), "state": state, "n": n,
                         "warm": warm, "moving": i in moving})

    # arrivals and departures: a run of 'away' slots between 'here' slots (unknown slots are skipped)
    # An absence of one short window can be chance (a blocked transmission), so it is marked unsure.
    known = [t for t in timeline if t["state"] != "unknown"]
    changes: list[dict] = []
    visits = 0
    prev = None
    last_here_end = last_away_end = away_s = away_n = 0
    for t in known:
        if t["state"] == "here" and prev != "here":
            visits += 1
            if prev == "away":
                sure = away_n >= 2 or away_s >= 120
                if changes and changes[-1]["type"] == "left":
                    changes[-1]["sure"] = sure
                changes.append({"type": "arrived", "after": last_away_end, "before": t["s"],
                                "warm": t["warm"] or t["moving"], "sure": sure})
        if t["state"] == "away":
            if prev == "here":
                away_s = away_n = 0
                changes.append({"type": "left", "after": last_here_end, "before": t["s"], "sure": True})
            last_away_end = t["e"]
            away_s += t["e"] - t["s"]
            away_n += 1
        else:
            last_here_end = t["e"]
        prev = t["state"]
    n_here = sum(t["state"] == "here" for t in known)
    first_here = next((i for i, t in enumerate(known) if t["state"] == "here"), None)
    # presence since we first heard it in range (a car that arrived yesterday isn't "rarely here")
    span = known[first_here:] if first_here is not None else []
    presence = (sum(t["state"] == "here" for t in span) / len(span)) if span else 0.0
    now_state = known[-1]["state"] if known else None

    total_heard = sum(d["count"] for d in ds)
    distinct_slots = len(set().union(*(heard.get(k, set()) for k in keys))) if keys else 0
    if not any(events.get(k) for k in keys):
        role, verdict = "old", "Not heard in this time range"
    elif n_here <= 1 and total_heard <= 6 * max(1, len(ds)) and distinct_slots <= 1:
        role, verdict = "passing", "Heard once: probably passing traffic"
    elif presence >= 0.7 and len(span) >= 6 and not [c for c in changes if c["type"] == "left" and c["sure"]]:
        role, verdict = "resident", "Here every time AETHER listened: parked at or next to your place"
    elif presence >= 0.5 and len(span) >= 6 and now_state == "away" and changes and changes[-1]["type"] == "left":
        role, verdict = "resident", "Was parked here for a while, then left"
    elif presence >= 0.5 and len(span) >= 6:
        role, verdict = "resident", "Usually here, sometimes away: parked nearby and driven"
    elif visits >= 2:
        role, verdict = "regular", f"Comes and goes: {visits} separate visits"
    else:
        role, verdict = "visitor", "Heard during one stretch only"

    last_epoch = max((ep for k in keys for ep, *_ in events.get(k, [])), default=None)
    pin = pin or {}
    vid = pin.get("id") or (f"auto:{model}:{min(str(t['id']) for t in tires)}" if tires else None)
    if vid is None:
        return None
    return {
        "vehicle_id": vid, "pinned": bool(pin), "name": pin.get("name"), "mine": bool(pin.get("mine")),
        "hidden": bool(pin.get("hidden")), "notes": pin.get("notes"),
        "model": model, "make_hint": make_hint(model, b), "band": b, "grouped_by": how,
        "psi_scale": scale, "psi_doubt": doubt,
        "tires": tires, "tires_heard": len(tires),
        "first_seen": min((d["first_seen"] for d in ds), default=None),
        "last_seen": max((d["last_seen"] for d in ds), default=None), "last_epoch": last_epoch,
        "low_tire": any(t["low"] for t in tires), "heavy": any(t["heavy"] for t in tires),
        "role": role, "verdict": verdict, "visits": visits, "presence": round(presence, 2),
        "now": now_state, "changes": changes[-12:], "timeline": timeline,
        "range": {"since": round(since), "until": round(now)}, "candidates": [],
        "sightings": visits,  # older name, kept for API compatibility
    }
