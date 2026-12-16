"""FastAPI app: REST + WebSockets + static frontend. See docs/API.md."""

import asyncio
import re
from contextlib import asynccontextmanager
from datetime import datetime

from fastapi import Body, FastAPI, HTTPException, Response, WebSocket, WebSocketDisconnect
from fastapi.staticfiles import StaticFiles

from .bus import dumps
from .config import CAPTURES_DIR, IQ_DIR, WEB_DIR
from .core import App
from .missions import MISSIONS
from .presets import PRESETS
from .util import BAND_GUIDE, POINTS_OF_INTEREST

app_ctx: App | None = None


def ctx() -> App:
    assert app_ctx is not None
    return app_ctx


async def _status_ticker():
    last = 0.0
    loop = asyncio.get_running_loop()
    while True:
        await asyncio.sleep(0.25)
        a = ctx()
        now = loop.time()
        if a.take_dirty() or now - last >= 2.0:
            last = now
            status = await asyncio.to_thread(a.status)
            a.bus.emit("status", status)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global app_ctx
    app_ctx = App()
    app_ctx.bus.attach(asyncio.get_running_loop())
    app_ctx.log("AETHER online")
    await asyncio.to_thread(app_ctx.resume)
    ticker = asyncio.create_task(_status_ticker())
    try:
        yield
    finally:
        ticker.cancel()
        await asyncio.to_thread(app_ctx.shutdown)


api = FastAPI(title="AETHER", lifespan=lifespan)


# ---------------------------------------------------------------- status / missions

@api.get("/api/status")
def get_status():
    return ctx().status()


@api.get("/api/presets")
def get_presets():
    return PRESETS


@api.post("/api/mission")
def post_mission(body: dict = Body(...)):
    mtype = body.get("type")
    if mtype not in MISSIONS:
        raise HTTPException(400, f"unknown mission type {mtype!r}; valid: {sorted(MISSIONS)}")
    ctx().start_mission(mtype, body.get("params") or {})
    return ctx().status()


@api.post("/api/mission/stop")
def post_mission_stop():
    ctx().stop_mission()
    return ctx().status()


def _spectrum_mission():
    m = ctx().mission
    if m is None or m.type != "spectrum":
        raise HTTPException(409, "spectrum mission is not running")
    return m


@api.post("/api/tune")
def post_tune(body: dict = Body(...)):
    _spectrum_mission().tune(body)
    ctx().status_changed()
    return ctx().status()


@api.post("/api/scan")
def post_scan(body: dict = Body(...)):
    try:
        _spectrum_mission().scan_cmd(body)
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    ctx().status_changed()
    return ctx().status()


@api.get("/api/bands")
def get_bands():
    return BAND_GUIDE


@api.get("/api/poi")
def get_poi():
    return POINTS_OF_INTEREST


@api.get("/api/sweep/overview")
def get_sweep_overview(start_hz: float, stop_hz: float, n: int = 1000):
    if stop_hz <= start_hz:
        raise HTTPException(400, "stop_hz must be > start_hz")
    return ctx().store.sweep_overview(start_hz, stop_hz, n)


@api.post("/api/record")
def post_record(body: dict = Body(...)):
    _spectrum_mission().record(bool(body.get("on")))
    ctx().status_changed()
    return ctx().status()


# ---------------------------------------------------------------- recordings

REC_RE = re.compile(r"_(\d+(?:\.\d+)?)M_(\d+)k\.cu8$")


@api.get("/api/recordings")
def get_recordings():
    out = []
    for f in sorted(IQ_DIR.glob("*.cu8"), key=lambda p: p.stat().st_mtime, reverse=True):
        m = REC_RE.search(f.name)
        st = f.stat()
        out.append({
            "name": f.name, "size": st.st_size,
            "created": datetime.fromtimestamp(st.st_mtime).astimezone().isoformat(timespec="seconds"),
            "center_hz": int(float(m[1]) * 1e6) if m else None,
            "rate": int(m[2]) * 1000 if m else None,
            "url": f"/captures/iq/{f.name}"})
    return out


@api.delete("/api/recordings/{name}")
def delete_recording(name: str):
    path = (IQ_DIR / name).resolve()
    if path.parent != IQ_DIR.resolve() or not path.exists():
        raise HTTPException(404, "no such recording")
    m = ctx().mission
    if m is not None and getattr(m, "rec_name", None) == name and m.recording_info()["active"]:
        raise HTTPException(409, "recording in progress")
    path.unlink()
    return {"ok": True}


# ---------------------------------------------------------------- data

@api.get("/api/events")
def get_events(limit: int = 200, before_id: int | None = None, kind: str | None = None,
               device_key: str | None = None, q: str | None = None):
    return ctx().store.events(limit, before_id, kind, device_key, q)


@api.get("/api/devices")
def get_devices(kind: str | None = None, q: str | None = None, sort: str = "last_seen"):
    return ctx().store.devices(kind, q, sort)


@api.get("/api/devices/{key:path}/series")
def get_device_series(key: str, hours: float = 24):
    return ctx().store.series(key, hours)


@api.get("/api/devices/{key:path}")
def get_device(key: str):
    d = ctx().store.device(key)
    if not d:
        raise HTTPException(404, "no such device")
    return {**d, "recent": ctx().store.events(50, device_key=key), "insight": ctx().store.device_insight(key)}


@api.patch("/api/devices/{key:path}")
def patch_device(key: str, body: dict = Body(...)):
    if not ctx().store.device(key):
        raise HTTPException(404, "no such device")
    return ctx().store.patch_device(key, body.get("label"), body.get("favorite"), body.get("notes"),
                                    fields=set(body))


@api.get("/api/vehicles")
def get_vehicles(hours: float = 48):
    return ctx().store.vehicles(max(1.0, min(hours, 24 * 30)))


@api.patch("/api/vehicles/{vid:path}")
def patch_vehicle(vid: str, body: dict = Body(...), hours: float = 48):
    """name, notes, mine, hidden, sensors. An automatically grouped vehicle becomes a fixed one."""
    st = ctx().store
    try:
        st.update_vehicle(vid, body, st.vehicles(hours))
    except KeyError:
        raise HTTPException(404, "no such vehicle") from None
    return st.vehicles(hours)


@api.post("/api/vehicles/move")
def move_vehicle_tire(body: dict = Body(...), hours: float = 48):
    """Move one tire sensor {sensor, to}: to a vehicle id, or null for a vehicle of its own."""
    st = ctx().store
    try:
        st.move_tire(str(body.get("sensor")), body.get("to") or None, st.vehicles(hours))
    except KeyError:
        raise HTTPException(404, "no such sensor or vehicle") from None
    return st.vehicles(hours)


@api.delete("/api/vehicles/{vid:path}")
def unpin_vehicle(vid: str, hours: float = 48):
    """Forget the user's grouping, name and flags for this vehicle; its tires go back to automatic grouping."""
    if not ctx().store.unpin_vehicle(vid):
        raise HTTPException(404, "not a saved vehicle")
    return ctx().store.vehicles(hours)


# ---------------------------------------------------------------- camera (Frigate) for vehicles

@api.get("/api/camera")
def camera_status():
    """Frigate link: configured, ok, error, last_sync, events (no password)."""
    return ctx().camera.public_status()


@api.put("/api/camera")
def camera_configure(body: dict = Body(...)):
    """{url, user, password}: a Frigate viewer login. Leave password out to keep the stored one; url null turns it off."""
    return ctx().camera.configure(body)


@api.get("/api/camera/{eid}.jpg")
def camera_image(eid: str):
    img = ctx().camera.image(eid)
    if img is None:
        raise HTTPException(404, "no such photo")
    return Response(img, media_type="image/jpeg", headers={"Cache-Control": "max-age=604800, immutable"})


# ---------------------------------------------------------------- utility meters + Home Assistant

@api.get("/api/utility")
def utility_overview():
    """Every meter heard, with its match to this house; our meters; tap tests; Home Assistant link."""
    return ctx().utility.overview()


@api.patch("/api/utility")
def utility_patch(body: dict = Body(...)):
    """{mine?: {electric|gas|water: serial|null}, units?: {serial: units-per-count|null},
    prices?: {electric_kwh|gas_dth|gas_btu_factor|water_kgal: number|null}}"""
    try:
        return ctx().utility.patch(body)
    except ValueError as e:
        raise HTTPException(400, str(e)) from None


@api.get("/api/utility/home")
def utility_home(days: float = 1):
    """Our meters over the last `days`: usage series, totals, events, furnace calls, outdoor temperature."""
    return ctx().utility.home(max(0.25, min(days, 31)))


@api.get("/api/utility/neighborhood")
def utility_neighborhood(days: float = 7):
    """Per-meter daily use by commodity, our percentile, hour-of-day profiles, outliers, heating slopes."""
    return ctx().utility.neighborhood(max(1, min(days, 60)))


@api.get("/api/utility/meter/{serial}")
def utility_meter(serial: int, days: float = 1):
    d = ctx().utility.meter_detail(serial, max(0.25, min(days, 31)))
    if d is None:
        raise HTTPException(404, "no such meter")
    return d


@api.get("/api/utility/breakdown")
def utility_breakdown(days: float = 7):
    """Where our energy goes: furnace vs other gas, electric always-on / blower / labelled loads / other."""
    return ctx().utility.breakdown.summary(max(1, min(days, 60)))


@api.post("/api/utility/label")
def utility_label(body: dict = Body(...)):
    """{kind: electric|gas, start, label|null, features?}: name an event; similar events get it suggested."""
    try:
        return ctx().utility.breakdown.set_label(body)
    except ValueError as e:
        raise HTTPException(400, str(e)) from None


@api.post("/api/utility/test")
def utility_test(body: dict = Body(...)):
    """{action: start|stop|clear, commodity, note}: a tap test (use water/power at a known time)."""
    if body.get("action") not in ("start", "stop", "clear"):
        raise HTTPException(400, "action must be start, stop or clear")
    return ctx().utility.test(body)


@api.get("/api/homeassistant")
def ha_status():
    return ctx().ha.public_status()


@api.put("/api/homeassistant")
def ha_configure(body: dict = Body(...)):
    """{url, token? | token_file?, entities?: {heat, fan, outdoor}} (read-only use); {url: null} turns it off."""
    return ctx().ha.configure(body)


@api.get("/api/hotspots")
def get_hotspots(limit: int = 100):
    return ctx().store.hotspots(limit)


@api.get("/api/sweep/latest")
def get_sweep_latest():
    return ctx().store.sweep_latest()


@api.get("/api/sweep/history")
def get_sweep_history(limit: int = 60):
    return ctx().store.sweep_history(limit)


def _adsb():
    m = ctx().mission
    return m if m is not None and m.type == "adsb" and hasattr(m, "aircraft") else None


def _aircraft(trails=False):
    m = _adsb()
    return m.tracked(trails=trails) if m else []


@api.get("/api/aircraft")
def get_aircraft():
    return _aircraft()


@api.get("/api/aircraft/{icao}")
def get_aircraft_detail(icao: str):
    m = _adsb()
    a = m.aircraft_detail(icao) if m else None
    if a is None:
        raise HTTPException(404, "aircraft not currently tracked")
    return a


@api.get("/api/map")
def get_map():
    m = _adsb()
    return {"aircraft": _aircraft(trails=True), "aprs": ctx().store.aprs_stations(),
            "adsb_stats": dict(m.stats) if m else None}


@api.get("/api/stats")
def get_stats():
    return ctx().store.stats()


# ---------------------------------------------------------------- roam / settings / bookmarks

@api.get("/api/roam")
def get_roam():
    return ctx().roam.config()


@api.put("/api/roam")
def put_roam(body: dict = Body(...)):
    try:
        ctx().roam.set_steps(body.get("steps") or [])
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    return ctx().roam.config()


@api.post("/api/roam/reset")
def post_roam_reset():
    ctx().roam.reset_default()
    return ctx().roam.config()


@api.post("/api/roam/start")
def post_roam_start():
    ctx().roam.start()
    return ctx().status()


@api.post("/api/roam/focus")
def post_roam_focus(body: dict = Body(...)):
    """{focus: id, minutes?: number}: Roam on one subject, until stopped or for `minutes`, then the full playlist."""
    minutes = body.get("minutes")
    try:
        ctx().roam.start(focus=str(body.get("focus")), minutes=float(minutes) if minutes else None)
    except KeyError:
        raise HTTPException(404, "no such focus") from None
    return ctx().status()


@api.post("/api/roam/stop")
def post_roam_stop():
    ctx().roam.stop()
    return ctx().status()


@api.get("/api/settings")
def get_settings():
    return ctx().store.settings()


@api.put("/api/settings")
def put_settings(body: dict = Body(...)):
    return ctx().store.put_settings(body)


@api.get("/api/radio")
def get_radio():
    return ctx().radio.settings()


@api.put("/api/radio")
def put_radio(body: dict = Body(...)):
    """{mode: local|remote, host, port, agent_port}: where the dongle is. Takes effect at the next mission start."""
    try:
        return ctx().radio.put_settings(body)
    except (ValueError, TypeError) as e:
        raise HTTPException(400, str(e)) from e


@api.get("/api/radio/health")
def get_radio_health():
    return ctx().radio.refresh()


@api.post("/api/radio/reset")
def post_radio_reset():
    """Re-plug the dongle in software (USB reset), locally or through the radio agent. At most once a minute."""
    msg = ctx().radio.usb_reset()
    if msg is None:
        raise HTTPException(429, "a USB reset ran less than a minute ago, or there is nothing to reset")
    return {"result": msg, "health": ctx().radio.refresh()}


@api.get("/api/bookmarks")
def get_bookmarks():
    return ctx().store.bookmarks()


@api.post("/api/bookmarks")
def post_bookmark(body: dict = Body(...)):
    if not body.get("freq_hz"):
        raise HTTPException(400, "freq_hz required")
    return ctx().store.add_bookmark(body)


@api.delete("/api/bookmarks/{bid}")
def delete_bookmark(bid: int):
    ctx().store.delete_bookmark(bid)
    return {"ok": True}


# ---------------------------------------------------------------- websockets

async def _pump(ws: WebSocket, hub, binary: bool, preload=()):
    await ws.accept()
    q = hub.subscribe()
    try:
        for item in preload:
            await ws.send_text(item)
        while True:
            item = await q.get()
            if binary:
                await ws.send_bytes(item)
            else:
                await ws.send_text(item)
    except (WebSocketDisconnect, RuntimeError, ConnectionError):
        pass
    finally:
        hub.unsubscribe(q)


@api.websocket("/ws/live")
async def ws_live(ws: WebSocket):
    a = ctx()
    status = await asyncio.to_thread(a.status)
    preload = [dumps({"t": "status", "d": status})]
    preload += [dumps({"t": "log", "d": e}) for e in list(a.bus.recent_logs)[-100:]]
    await _pump(ws, a.bus.live, False, preload)


@api.websocket("/ws/spectrum")
async def ws_spectrum(ws: WebSocket):
    await _pump(ws, ctx().bus.spectrum, True)


@api.websocket("/ws/audio")
async def ws_audio(ws: WebSocket):
    await _pump(ws, ctx().bus.audio, True)


# ---------------------------------------------------------------- static

api.mount("/captures", StaticFiles(directory=str(CAPTURES_DIR)), name="captures")
WEB_DIR.mkdir(exist_ok=True)
api.mount("/", StaticFiles(directory=str(WEB_DIR), html=True), name="web")
