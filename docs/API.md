# AETHER — backend API contract

Backend: FastAPI (Python package `aether/`), serves the frontend from `web/` at `/`
(`web/index.html` at `/`, every other file under `web/` at the same path, e.g. `/js/app.js`).
Default bind `127.0.0.1:8433`. All JSON. Times are ISO-8601 strings in local time with offset
(e.g. `2026-12-12T21:54:32-07:00`). Frequencies in **Hz** (integers) unless the key ends in `_mhz`.

There is ONE radio. Exactly one *mission* runs at a time. Starting a mission stops the current one.
Roam mode drives missions automatically; a manual mission start while roaming stops roaming.

## Mission types and params

| type        | params (all optional, defaults shown) |
|-------------|----------------------------------------|
| `spectrum`  | `{center_hz: 433920000, rate: 2400000, gain: "auto" \| number(dB), demod: "off"\|"nfm"\|"wfm"\|"am", offset_hz: 0, bandwidth_hz: 12500, squelch_db: null \| number, volume: 1.0}` |
| `ism`       | `{freq_mhz: 433.92, rate: 250000, gain: "auto" \| number, hop: [] (list of freq_mhz; if >1 entry rtl_433 hops), hop_s: 60}` |
| `meters`    | `{msgtype: "all", centerfreq_hz: 912600000}` |
| `adsb`      | `{}` |
| `aprs`      | `{freq_hz: 144390000, gain: 40}` |
| `sweep`     | `{start_mhz: 88, stop_mhz: 1000, bin_khz: 100, interval_s: 5}` |
| `investigate` | `{top_n: 5, dwell_s: 30}` — runs rtl_433 on each of the top un-investigated hotspots in turn |

## REST

- `GET /api/status` → `Status` (below)
- `GET /api/presets` → `[{name, group, type, params}]` — canned missions/frequencies (e.g. "Weather sensors 433.92", "NOAA Weather 162.55 (spectrum nfm)", "FM broadcast", "Airband 118-137 AM", "2m APRS", "Smart meters", "Aircraft ADS-B", "Full sweep 24-1700")
- `POST /api/mission` body `{type, params}` → `Status`. 400 on unknown type.
- `POST /api/mission/stop` → `Status`
- `POST /api/tune` body: any subset of spectrum params (`center_hz, gain, demod, offset_hz, bandwidth_hz, squelch_db, volume, rate`) → `Status`. Only valid while the spectrum mission runs (409 otherwise). Retunes live, no restart.
- `POST /api/record` body `{on: bool}` → `Status`. Spectrum mission only: records raw IQ (`.cu8`, unsigned 8-bit interleaved, rtl_433 `-r` compatible) to `captures/iq/`. Auto-stops at 500 MB.
- `GET /api/recordings` → `[{name, size, created, center_hz, rate, url}]`; `url` = `/captures/iq/<name>` (served statically, downloadable). `DELETE /api/recordings/{name}`.
- `GET /api/events?limit=200&before_id=&kind=&device_key=&q=` → `[Event]` newest first.
- `GET /api/devices?kind=&q=&sort=last_seen|count|first_seen` → `[Device]`
- `GET /api/devices/{key}` → `Device` + `{"recent": [Event] (50 newest)}` (key is URL-encoded)
- `GET /api/devices/{key}/series?hours=24` → `{"fields": {"temperature_C": [[ts, value], ...], "humidity": [...], "rssi": [...]}}` — every numeric field seen in that device's data.
- `PATCH /api/devices/{key}` body `{label?: string, favorite?: bool, notes?: string}` → `Device`
- `GET /api/vehicles?hours=48` → `[Vehicle]`: tire sensors grouped into cars (yours first, then hidden last, newest first).
  `Vehicle` = `{vehicle_id, pinned, name, mine, hidden, notes, model, make_hint, band: "315"|"433", grouped_by: "id"|"timing"|"single"|"you",
  tires: [{key, id, psi, temperature_C, battery_ok, last_seen, count, low}], tires_heard, first_seen, last_seen, low_tire,
  role: "resident"|"regular"|"visitor"|"passing"|"old", verdict, visits, presence (0–1), now: "here"|"away"|null,
  timeline: [{s, e, state: "here"|"away"|"unknown", n, warm, moving}] (epoch seconds; gaps = not listening on that band),
  changes: [{type: "left"|"arrived", after, before, warm?, sure}], candidates: [{key, id, vehicle_id, together}], range: {since, until},
  camera: CameraMatch | null}`.
  `CameraMatch` (null while Frigate isn't set up) = `{passes, hits, chance, p0, level: "none"|"possible"|"likely"|"strong"|"confirmed",
  best: Candidate | null, photo: {id, camera, time, confirmed} | null, rejected: n, candidates: [Candidate]}`, where
  `Candidate` = `{id (Frigate event id), camera, time, kind: "arrived"|"left"|"drove by", pass, gap (s), score, zones, shared}`.
  A pass is a moment the car's sensors appeared or went quiet while AETHER was listening on both sides of it; a hit is a pass with a
  moving car on camera (detection start−15 s … end+5 s); `chance` = P(this many hits by coincidence), from `p0`, the share of listening
  time covered by detections. Matching always uses the last 35 days, whatever `hours` is. `shared`: other vehicles that claim the same photo.
  `auto:…` ids are recomputed on every call; editing a vehicle pins it under a stable `v…` id.
- `PATCH /api/vehicles/{id}?hours=` body `{name?, notes?, mine?, hidden?, sensors?: [device key], dash_psi?, photo?: event id | null,
  photo_reject?: event id}` → `[Vehicle]`. `photo` confirms a camera candidate as this car (null undoes); `photo_reject` never suggests it again.
- `GET /api/camera` → `{configured, ok, error, last_sync, events, url, user}` (never the password)
- `PUT /api/camera` body `{url, user, password?}` → same: a Frigate viewer login; password left out keeps the stored one; `{url: null}` turns it off
- `GET /api/camera/{event id}.jpg`: cropped snapshot of a Frigate detection, cached in `data/camera/` for good
- `GET /api/utility` → `{meters: [Meter], mine: {electric|gas|water: {serial, confirmed}}, identify, tests: [TapTest], homeassistant, now}`.
  `Meter` = `{serial, commodity, types, heard, first, last, unit, scale (units per count), rssi, rssi_max, flags (R900 leak/leaknow/backflow/nouse),
  intervals (sends IDM 5-min data), match, mine}`. `identify` = `{available, reason?, start, end, cycles, by: {commodity: [Score]}, best: {commodity: Verdict}}`;
  a `Score` is `{serial, score, metric: "t"|"r", n, basis, …}`: electric meters with interval data use the paired step at our blower's starts
  (`t`, plus `blower_w`), gas and the rest correlate reading changes with the furnace call (`r`, plus `furnace_ft3h`, `furnace_btuh`),
  water correlates with our gas meter's non-furnace burns. `Verdict` = `{serial, score, metric, second, confidence: high|possible|unclear}`;
  an unconfirmed `high` verdict counts as ours until the user picks.
- `PATCH /api/utility` body `{mine?: {commodity: serial|null}, units?: {serial: units-per-count|null}, prices?: {electric_kwh|gas_dth|gas_btu_factor|water_kgal: number|null}}` → same as GET
  (400 on an unknown price key or a value out of range). GET also returns `prices` = `{rates, gas_btu_factor, gas_factor_assumed, per_unit: {electric: $/kWh, gas: $/ft³, water: $/gal}}`:
  the user's marginal rates from their bills (gas is billed per dekatherm; ft³ → Dth uses the bill's heat-content factor in Dth/Mcf,
  1.037 when not set). Rates live in the database, never in code. The UI multiplies usage by `per_unit`; fixed charges and taxes are not included.
- `GET /api/utility/home?days=1` → `{start, end, bucket (s), mine, meters: {commodity: {serial, confirmed, unit, scale, series: [{t, v, cov}],
  today: {v, cov}, yesterday: {v, cov}, avg_day, avg_estimated, last_hour, last_heard, flags, events: [Event], leak_check?}},
  heat: [[on, off]], outdoor: [[t, °F]], daily: [{day, start, electric, gas, water, furnace_h, cycles, outdoor_f, hdd}]}`.
  `v` is in natural units (kWh, ft³, gal) per bucket, null where unknown; `cov` is the share of the bucket heard precisely.
  `Event` = `{kind: electric|water|furnace, start, end, minutes, amount, unit, rate?, rate_unit?, guess}`.
- `GET /api/utility/neighborhood?days=7` → `{by: {commodity: {stats: {n, median, p25, p75, unit, hour_kw_median?, base_kw_median?, hour_median?, daily_median},
  meters: [{serial, per_day, days, estimated, mine, z, pct, daily: {date: v}, hour?, hour_kw?, base_kw?, leak_check?}], outliers: [{serial, mine, why: [str]}]}},
  heating: {ready, reason?, meters: [{serial, mine, ft3_per_hdd, base_ft3_day, days}]}}`.
  `hour` = 24 averages of use per clock hour (kWh/h = kW, ft³/h, gal/h; null where unheard); `hour_median` = their median per hour (≥ 3 meters);
  `daily_median` = `{date: median of the meters' whole-day totals}` (≥ 3 meters).
- `GET /api/utility/meter/{serial}?days=1` (any meter heard; 404 if not) → `{serial, commodity, unit, scale, bucket, start, end, series, types, heard, flags,
  intervals, slot_ratio, first, last, per_hour, rssi, rssi_max, register: {t, value} | null, coverage, window_total, mine: commodity | null,
  ours?: {serial, series, daily, hour}, outdoor: [[t, °F]], daily: [{day, start, v}], hour, traits: [{k, v, help?, t?, warn?}], hood?}`.
  `ours` is this house's meter of the same commodity (absent when this one is ours); `register` the meter's odometer in natural units;
  `coverage` the mean share of the window heard precisely; `daily` whole-day totals for up to 14 days; `hour` its 7-day hour profile;
  `traits` plain facts about its last week (idle hours, biggest hour, busiest time, overnight share, load factor, leak check), no guesses.
  `hood` (last 7 days) = `{n, median, p25, p75, hour_median, daily_median, per_day, estimated, pct, z, rank (1 = biggest), why: [str],
  base_kw, base_kw_median, peak_kw, leak_check, heating?: {ft3_per_hdd, base_ft3_day, days, rank, n, median}, meters: [{serial, per_day, mine, estimated}]}`.
- `POST /api/utility/test` body `{action: start|stop|clear, commodity?, note?}` → `{tests: [TapTest]}`;
  `TapTest` = `{id, commodity, start, end, ranked: [{serial, used, expected, excess, cov}], pending, winner?}`
- `GET /api/utility/breakdown?days=7` → `{days, start, end, electric: {total, hours, always_on_kw, parts: [{name, kwh, share}]}, gas: {model, split, events, event_ft3},
  daily, labels}`. `model` = `{rate_ft3h, base_ft3h, pairs, burn_hours, ignition_s}`: the furnace's burn rate fitted from our gas meter's
  readings against the HA heat call (base ≥ 0, burns start `ignition_s` after the call). `split` = `{total, furnace, other, burn_hours, hours, whole}`
  over the first and last reads in the window. `events` are burns the furnace doesn't explain (kind `gas`, rate in ft³/h).
  Electric `Event`s in `/home` carry `features`, and either `label` (named by the user) or `suggest: {label, like, distance}` (nearest named look-alike).
- `POST /api/utility/label` body `{kind, start, label | null, features}` → `{labels}`: name an event (or forget the name with `null`);
  400 on a bad body. Names are stored in the `utility.labels` setting and nothing else is changed.
- `GET /api/homeassistant` → `{configured, ok, error, last_sync, url, token_file, has_token, entities: {heat, fan, outdoor}, states: {entity: rows}}`
- `PUT /api/homeassistant` body `{url, token? | token_file?, entities?}` → same. Read-only use; entities are discovered when left out;
  history is copied into `ha_states` every 5 min (first sync: 10 days). `{url: null}` turns it off.
- `POST /api/vehicles/move?hours=` body `{sensor: device key, to: vehicle id | null}` → `[Vehicle]` (null: a car of its own)
- `DELETE /api/vehicles/{id}?hours=` → `[Vehicle]`: forget a pinned vehicle's name/flags/grouping
- `GET /api/hotspots?limit=100` → `[Hotspot]` strongest/most active first
- `GET /api/sweep/latest` → `SweepFrame | null`
- `GET /api/sweep/history?limit=60` → `{start_hz, stop_hz, bin_hz, rows: [{ts, db: [float...]}]}` (oldest first; same bin grid; empty rows list if none)
- `GET /api/aircraft` → `[Aircraft]` currently tracked (seen in last 120 s)
- `GET /api/aircraft/{icao}` → `AircraftDetail` (404 when not currently tracked)
- `GET /api/map` → `{aircraft: [Aircraft & {trail}], aprs: [AprsStation], adsb_stats|null}` (aircraft include ones without a position yet)
- `GET /api/roam` → `RoamConfig`; `PUT /api/roam` body `RoamConfig` (minus runtime fields) → `RoamConfig`
- `POST /api/roam/start` → `Status` (the full playlist; also leaves a focus); `POST /api/roam/stop` → `Status` (also ends a focus)
- `POST /api/roam/focus` body `{focus: "cars"|"weather"|"meters"|"aircraft"|"aprs", minutes?: number|null}` → `Status`:
  Roam on one subject until stopped, or for `minutes` and then the full playlist. Survives a restart. `RoamConfig.focuses` lists them.
- `GET /api/settings` → `{lat: number|null, lon: number|null, station_name: string, ppm: int, online_lookup: bool, hour12: bool}` (`hour12`: show times as 3:04 PM instead of 15:04); `PUT /api/settings` (any subset) → settings
- `GET /api/radio` → `{mode: "local"|"remote", host, port, agent_port}`; `PUT /api/radio` (any subset) → same, 400 on a bad value.
  Where the dongle is: `local` = USB on this machine (missions spawn rtl_tcp/rtl_433/… here), `remote` = rtl_tcp on a radio host
  (`host:port`) with the aether-radio agent on `agent_port` (null: no agent, health unknown). Takes effect at the next mission start.
- `GET /api/radio/health` → `{mode, ok, reachable, present, error, checked, host?, port?, agent?}`: checked now. `agent` is the radio
  agent's own `/health` (rtl_tcp state, client, `ll_plus` buffer overruns, restarts, wedges, USB resets, host power/temperature/load).
  While it isn't `ok`, missions fail at once with `error` ("radio host … not answering", "no dongle on the radio host").
- `POST /api/radio/reset` → `{result, health}`: USB-reset the dongle (locally with `usbreset`, or through the agent). At most once a
  minute: 429 otherwise.
- `GET /api/bookmarks` → `[{id, name, freq_hz, demod, bandwidth_hz, notes}]`; `POST /api/bookmarks` (no id) → bookmark; `DELETE /api/bookmarks/{id}`
- `GET /api/stats` → `{events_by_kind: {ism: n, ...}, events_per_hour: [[hour_iso, n], ... last 24], devices_by_kind: {...}, top_models: [[model, n], ...]}`

## Objects

```
Status = {
  radio: {present: bool, name: string, mode: "local"|"remote", reachable: bool|null, error: string|null,
          host?: string, client?: string|null},  // dongle detected (remote: as the radio agent last reported)
  mission: null | {type, params, started_at, state: "starting"|"running"|"error", error: string|null},
  roam: {running: bool, step_index: int|null, step_started_at, step_ends_at, cycle: int,
         focus: null | {id, name, icon, blurb, results, steps, until: epoch|null, started_at}},
  recording: {active: bool, name: string|null, bytes: int},
  counts: {events: int, devices: int, events_last_hour: int, hotspots: int},
  server_time
}
Event = {id: int, ts, kind: "ism"|"meter"|"adsb"|"aprs"|"hotspot"|"system",
         device_key: string|null, model: string|null, freq_hz: int|null,
         rssi: number|null, snr: number|null, summary: string, data: object}
Device = {key: string ("ism:Acurite-Tower:7839"), kind, model, label: string|null,
          first_seen, last_seen, count: int, last_freq_hz, last_rssi, summary: string,
          last_data: object, favorite: bool, notes: string|null}
Hotspot = {freq_hz, max_db, avg_db (above floor), hits: int, first_seen, last_seen,
           investigated: bool, identified: string|null (model names decoded there)}
SweepFrame = {ts, start_hz, stop_hz, bin_hz, db: [float...]}
Aircraft = {icao, callsign|null, lat|null, lon|null, altitude_ft|null, speed_kt|null,
            heading|null, vrate_fpm|null, squawk|null, category|null (wake class, e.g. "Heavy"),
            on_ground: bool, last_seen, messages: int, rssi|null,
            pos_age: s|null (lat/lon are null once > 60 s old), seen_age: s,
            reg|null, actype|null (ICAO type, e.g. "A321"), orig|null, dest|null (IATA/ICAO codes),
            route_ok|null (false: position is far off that route, so it is probably stale)}
            # reg/actype/orig/dest come from the adsbdb.com cache (setting online_lookup) and fill in
            # a few seconds after an aircraft first appears; ADS-B itself carries no route.
trail = [[lat, lon, altitude_ft|null, epoch]]  — thinned (≥120 m, ≥3 s apart); a gap > 90 s means a break
AircraftDetail = Aircraft & {trail, profile, range_km|null,
            info: {type, icao_type, manufacturer, registration, owner, owner_country, photo, photo_thumb}|null,
            route: {callsign, iata_flight, airline, origin: Airport, destination: Airport, …}|null,
            route_fit: {total_km, flown_km, remaining_km, progress: 0-1, off_route_km, plausible: bool}|null}
Airport = {iata, icao, name, city, country, country_iso, lat, lon}
AprsStation = {callsign, lat, lon, symbol: string, comment: string, last_seen, path: string, raw: string}
RoamConfig = {steps: [{type, params, duration_s, enabled: bool}], running: bool, step_index: int|null, cycle: int}
```

`summary` is a human one-liner like `"-4.8°C 84% RH · battery ok"`.

## WebSockets

### `/ws/live` (JSON text frames, server → client)
- `{"t":"status","d":Status}` — on connect and whenever it changes (≥ every 2 s)
- `{"t":"event","d":Event}` — every new event (adsb events are throttled: one per aircraft per 30 s)
- `{"t":"device","d":Device}` — a device was created/updated
- `{"t":"log","d":{"ts","level":"info"|"warn"|"error","msg"}}` — backend/mission log lines
- `{"t":"aircraft","d":[Aircraft]}` — whole tracked list, ≤ 1 Hz while adsb runs
- `{"t":"sweep","d":SweepFrame}` — each completed sweep
- `{"t":"hotspot","d":Hotspot}` — new or updated hotspot
- `{"t":"roam","d":RoamConfig}` — roam progress

### `/ws/spectrum` (binary, server → client), only produces data during the spectrum mission
Each frame (~20 fps): little-endian
`float64 center_hz | float64 rate | float32 offset_hz | float32 bandwidth_hz | float32 x N (power dB, FFT bins, lowest freq first; N = 2048)`
Header is 24 bytes, then N float32.

### `/ws/audio` (binary, server → client)
Raw PCM **int16 little-endian mono, 48000 Hz**, chunks of ~50 ms, only while spectrum demod ≠ off and squelch open.
Client should keep a small jitter buffer (~150–250 ms) and schedule AudioBuffers with an AudioContext.
