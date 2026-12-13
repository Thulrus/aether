# AETHER API v2: additions to docs/API.md (UX pass)

Everything in docs/API.md still holds, except where this file changes it.

## 1. Mission activity (all missions)

`Status.mission` gains:

```
activity: {
  headline: string,          // plain language, e.g. "Listening for wireless sensors on 433.92 MHz"
  detail: string|null,       // e.g. "3 devices heard · last: Acurite-Tower 12 s ago"
  progress: number|null,     // 0..1 for finite work (sweep pass, probe run); null = open-ended
  captures: int,             // observations stored during this run
  new_devices: int,          // devices seen for the first time ever during this run
  last_capture: {ts, summary, device_key}|null
}
result: string|null          // set when state becomes "done"
```

`mission.state` can now be `"done"`: the mission finished on its own. The radio is idle, and the
mission object stays in Status until the next one starts. `investigate` always ends `done`.
`sweep` ends `done` when `passes > 0`.

Any mission's params may include `then: {type, params}`. When the mission reaches `done`, that
mission starts automatically. For example, "survey 140–170 MHz, then return to spectrum at X".

## 2. Devices

The `{"t":"device"}` WS message's Device has `is_new: true` only on the message for the
device's first observation ever. Otherwise it's false.

## 3. Roam

`RoamConfig` gains:
- `results`: aligned with `steps`. Each entry is `null` or
  `{captures, new_devices, started_at, ended_at, state, result, error}` from the last run of that step.
- `next_index`: int|null
- Roam moves to the next step early when the mission reaches `done`, or 5 s after `error`.

## 4. Sweep (new engine: direct librtlsdr hopping; streams progress)

Params: `{start_mhz: 88, stop_mhz: 1000, bin_khz: 50, gain: 40, passes: 0}`. `passes: 0` repeats
until stopped. `interval_s` is ignored. Speed is about 30 s per GHz (each retune of the R820T takes ~49 ms).

New WS message, many per second during a pass:
```
{"t":"sweep_partial","d":{pass:int, start_hz, stop_hz, bin_hz, nbins:int, i0:int,
                          db:[float...], progress:0..1, current_hz}}
```
`db` holds grid bins `i0 .. i0+len(db)-1` of the pass in progress. Paint them as they arrive.

The final `sweep` message (SweepFrame) gains `pass, duration_s, hotspots_found, new_hotspots`.
`Status.mission.params` during a sweep gains `pass` and `current_hz`.

Grid values are the peak of the averaged FFT within each bin (dB, the same scale as spectrum).

`GET /api/sweep/overview?start_hz=&stop_hz=&n=1000` returns
`{start_hz, stop_hz, n, db: [float|null] (length n), ts: oldest-contributing-sweep-ts|null}`.
This is a best-effort picture of the range, merged from recent sweeps of any grid (newest wins).
`null` means no data. The spectrum navigator uses it.

## 5. Investigate

`mission.params` gains `targets: [{freq_hz, band, status: "pending"|"probing"|"identified"|"nothing", identified: string|null}]`
and `current_hz`. With no eligible targets, it ends immediately: state `done`, plus a `result` that explains why
(only hotspots between 290 and 930 MHz outside broadcast/cellular/aviation bands qualify; run a sweep first).

## 6. Spectrum: seek and scan

`POST /api/scan` body:
```
{action: "seek_up"|"seek_down"|"scan"|"stop"|"skip",
 lo_hz?, hi_hz?,            // limits; seek default = whole tuner range 24–1766 MHz; scan default = center ± 10 MHz
 threshold_db?: 12,         // dB above the local noise floor that counts as a signal
 dwell_s?: 10,              // scan: longest time to stay on one active signal
 hang_s?: 2}                // scan: how long a signal must be gone before resuming
```
→ Status. 409 if spectrum isn't running.
- **seek_up / seek_down** steps the center by about 1.9 MHz until a signal is found that isn't in the current
  passband. It then centers there with `offset_hz` on the signal and stops (`scan.mode` becomes null). If nothing turns
  up across the whole range, it stops and `scan.last_result` says so.
- **scan** loops through `lo..hi`. It stops on each signal, stays while the signal is present (up to `dwell_s`),
  then resumes. **skip** blacklists the current hit for this scan and resumes. **stop** ends seek or scan and
  stays tuned where it is.

`Status.mission.params` during spectrum gains:
```
noise_db: number,            // median FFT level (noise floor) of the latest frame
scan: {mode: null|"seek"|"scan", state: "idle"|"searching"|"holding", lo_hz, hi_hz,
       threshold_db, current_hz, hit: Hit|null, hits: [Hit] (newest first, ≤50),
       skipped: [freq_hz], last_result: string|null}
Hit = {freq_hz, db, above_db, ts, band, ident: Ident|null}
```
Every hit is also counted as a hotspot. The first hit in each 100 kHz bucket in a session also logs an
event of kind `"scan"`, so the activity feed shows discoveries.

New event kind: `"scan"`.

## 7. Band guide

`GET /api/bands` → `[{lo_hz, hi_hz, label, category, description, demod, bandwidth_hz, mission?}]`
`category` is one of `broadcast, aviation, weather, amateur, public, devices, cellular, satellite, other`.
`description` says what you'll hear or see. `demod` and `bandwidth_hz` are the suggested listening setup, with `demod:"off"`
for digital or encrypted traffic. `mission` names a better mission if there is one (e.g. `"adsb"`).

`GET /api/poi` → curated starting points:
`[{name, freq_hz, demod, bandwidth_hz, category, description}]`

## 8. Identification (knowledge.py)

Every device carries `profile = {category, category_label, icon, title, description, protocol_desc, ...}`. The extras depend on the kind:
- **aircraft**: `n_number, country, operator, flight`
- **meters**: `commodity, units_note`
- **APRS**: `aprs: {packet_type, symbol, symbol_code, equipment, station_info, altitude_ft, comment, relayed, weather: {temp_F, humidity, wind_mph, wind_dir_deg, gust_mph, pressure_hPa, rain_*_in}}`

`GET /api/devices/{key}` also includes `insight`:
```
{fields: [{key, label, value, unit, description}],   // plain-English glossary of the last message
 rhythm: {median_s, samples, regular} | null,          // how often it reports
 proximity: {level: near|mid|far, label} | null,       // rtl_433 devices only, from median SNR
 snr_median,
 usage: {delta, hours, per_hour, readings},            // meters: register change while watched
 neighbours: [{key, model, serial}]}                    // meters with serials within ±8 (same building/batch)
```
Meter `last_data.meter` may carry `suspect` (string): the register value was implausible, so it was dropped.

`GET /api/vehicles` → `[{vehicle_id, model, make_hint, tires: [{key, id, psi, temperature_C, battery_ok, last_seen, count, low}], tires_heard, first_seen, last_seen, sightings, low_tire, verdict}]`.
Here `sightings` counts visits, i.e. bursts of transmissions more than 10 minutes apart.

Hotspots and scanner hits carry `ident = {title, detail, confidence: exact|likely|band} | null`. It comes from US channel
plans: FM stations, ATSC TV RF channels (pilot carrier at +309 kHz), NOAA WX1–7, AIS, marine, railroad AAR,
MURS, FRS/GMRS (scanner precision only), airband, ham repeater sub-bands, 800 MHz trunking, cellular bands, and paging
(identified only, never decoded).
