# AETHER: signals collection console

A receive-only web console for an RTL-SDR (NooElec NESDR SMArTee). It decodes and catalogs the radio traffic
around you: weather sensors, utility meters, aircraft and ham beacons. It also gives you a live
waterfall you can listen to, and a Roam mode that surveys the bands on its own.

## Setup

You need Linux, Python 3.11+, and an RTL-SDR dongle (any RTL2832U stick should work; it was built on an R820T).

```bash
# radio tools (Debian/Ubuntu)
sudo apt install rtl-sdr rtl-433 direwolf golang
go install github.com/bemasher/rtlamr@latest      # lands in ~/go/bin, which AETHER checks

# Python environment
python3 -m venv .venv                              # or: uv venv .venv
.venv/bin/pip install -r requirements.txt          # or: uv pip install --python .venv/bin/python -r requirements.txt
```

If the dongle can't be opened, make sure the kernel's DVB driver isn't holding it (`dvb_usb_rtl28xxu` should be
blacklisted; the `rtl-sdr` package usually does this) and that your user can access it (udev rules from `rtl-sdr`).

## Run

```bash
./run.sh                    # then open http://localhost:8433
./run.sh --host 0.0.0.0     # reachable from your LAN / Tailscale (there is no login!)
```

Collected data goes to `data/aether.db` and recordings to `captures/`. Both are created on first run and are
git-ignored.

## Missions

There is one dongle, so only one mission runs at a time. Starting one stops the current one.

| Mission | Tooling | What you get |
| --- | --- | --- |
| **Spectrum** | rtl_tcp → numpy/scipy | Live waterfall (2.4 MHz wide). Click to tune; NFM/AM/WFM audio in the browser; squelch; raw IQ recording |
| **ISM** | rtl_433 | 250+ device types at 433.92 / 315 / 915 MHz: weather stations, thermometers, TPMS, remotes, door sensors |
| **Meters** | rtl_tcp + rtlamr | ERT electric, gas and water meter readings (SCM, SCM+, IDM, R900) |
| **Sky** | rtl_adsb + pyModeS | Aircraft callsign, altitude, speed and position on the map |
| **APRS** | rtl_fm + direwolf | Ham radio position, weather and status beacons on the map |
| **Sweep** (Band Survey) | librtlsdr direct hopping | Band activity heatmap that paints live (~30 s per GHz); logs active frequencies as "hotspots" and names them from US channel plans (FM stations, TV RF channels, NOAA WX, trunked sites, cell bands…) |
| **Investigate** | rtl_433 | Visits the strongest unprobed hotspots in device bands and tries to decode them |

**Roam** (autonomous mode) loops through a playlist of these missions unattended. The default playlist
takes about 20 minutes per cycle. Edit it on the ROAM page.

**Focus** narrows Roam to one subject (cars, weather, utility meters, aircraft or ham/APRS) and keeps that
mission running without a break, until further notice or for a set time before returning to the full playlist.
Pick one on the Overview or ROAM page. Like Roam, it resumes after a restart.

## Views

- **OVERVIEW**: what's running, what it's capturing, live intercept feed.
- **SPECTRUM**: waterfall + audio. Band map and guide of places to look; page/pan across the whole range;
  **SEEK ▶** jumps to the next real signal and **SCAN** patrols a range, stopping on each one (hits list).
- **DEVICES**: every decoded transmitter, labelled with what it is (weather station, tire sensor, gas meter,
  aircraft registration/operator…). The drawer explains each field in plain English, how often the device reports
  and roughly how far away it is. **VEHICLES** groups tire-pressure sensors into cars, shows a timeline of when
  each car was here (arrivals, departures, warm tires after a drive) and flags low tires; name a car, mark it as yours, or
  move a tire between cars. With a [Frigate](https://frigate.video/) viewer login (Station Settings), each car also gets
  the camera photo of the car that was on camera when its sensors arrived, left or drove by, with how unlikely that
  timing is by chance; confirm or reject the photo.
- **SWEEP**: survey heatmap, hotspot table with identities, Hotspot Probe.
- **MAP** · **ROAM** (autopilot playlist, timeline, per-step results) · **LOG**.
- **UTILITIES**: electric, gas and water meters over time. With a read-only [Home Assistant](https://www.home-assistant.io/)
  link (furnace heat-call and outdoor-temperature entities), AETHER finds which meters are this house's: the gas meter
  turns while the furnace burns, and the electric meter steps up when the blower starts. A tap test (run water or a big
  load at a known time) settles the rest. Then: 5-minute power from IDM interval data, furnace cycles and size, water
  draws (showers, flushes, laundry) and a leak check, day-by-day totals against outdoor temperature, and the
  neighbourhood: where your daily use falls, by-hour profiles, outliers and leak flags. Run the **Utility meters** focus
  (rtl_433 on 915 MHz) for a few hours to fill it in.

Keyboard shortcuts: `1`–`8` switch views, `space` mutes audio, `←/→` nudge the tuning.

## VS Code tasks

`Ctrl+Shift+B` runs the server. Other tasks (Terminal → Run Task): run on LAN, open the UI, stop the server,
free the SDR (kill stray radio tools), check the radio, install/update dependencies, back up the database, and
replay an IQ recording through rtl_433.

## Tips

- Set your station lat/lon under ⚙ settings. ADS-B then resolves positions faster, and the map centers on you.
- Set **ppm** if decoded frequencies look shifted. 433.92 MHz devices showing at about 433.95 is normal.
- To pick out *your* meter, compare the serial number printed on its face with the IDs on the DEVICES page.
  Rename it there, and star it.
- IQ recordings (`captures/iq/*.cu8`) replay through rtl_433: `rtl_433 -r captures/iq/<file>.cu8`.
- This dongle shows a few fixed "spur" signals when read through rtl_tcp. The scanner learns them and double-checks
  every hit by retuning 150 kHz (a real signal stays put, a spur moves with the tuning), so seek won't stop on them.
- The rtl_433 CLI and gqrx can't use the dongle while AETHER is running a mission. Stop the mission first.

## Layout

```text
aether/            Python backend (FastAPI)
  server.py        REST + WebSockets (contract: docs/API.md + docs/API-v2.md)
  core.py          mission manager, Roam scheduler, status
  dsp.py           FFT + NFM/WFM/AM demodulators
  knowledge.py     device identification: categories, field glossary, ERT meters, aircraft
                   registrations, frequency → channel-plan identity
  vehicles.py      tire sensors → cars, and when each car was here (from the listen_log)
  camera.py        Frigate car detections matched to tire-sensor timing (photos per car)
  spurs.py         learned dongle-spur mask
  rtlsdr.py        ctypes librtlsdr (used by the survey for fast hopping)
  store.py         SQLite (data/aether.db): events, devices, hotspots, sweeps
  missions/        one module per mission; each wraps a radio tool
web/               frontend (plain ES modules, no build step)
data/aether.db     everything collected
captures/iq/       raw IQ recordings
```

Dependencies live in `.venv` (fastapi, uvicorn, numpy, scipy, pyModeS; playwright is used only for UI testing).
External tools: rtl-sdr, rtl-433 (apt), rtlamr (`go install github.com/bemasher/rtlamr@latest`) and direwolf.

## Etiquette

AETHER only receives. It decodes signals that devices broadcast unencrypted. That's generally legal to receive
in the US, but your neighbors' meters and sensors will show up too. Keep what you log and share to your own devices.
The Utilities view compares the neighbourhood by meter serial number only and interprets usage in detail only for
your own meters; meter usage can reveal when people are home, so don't publish or share other households' data.
AETHER deliberately does not decode pagers (POCSAG/FLEX): they carry personal and medical information.
