# Remote radio: split AETHER into a radio host and an app host

Status: **live since 2026-12-16 16:31**: the dongle is on the radio host, AETHER runs in Docker on the app host.
Phases A and B done except the 24-hour check (step 8); results below. Day-to-day deploys: `AGENTS.md`.
This page is the work order for the agent that builds it.

## Goal

The RTL-SDR dongle moves to a small always-on computer where the antenna cable arrives (the **radio host**).
That host runs only a thin radio service: it owns the USB dongle, accepts tuning commands, and streams raw IQ samples over the LAN.
All of AETHER (decoders, database, analysis, web UI) runs on the home server (the **app host**).
The desktop where AETHER runs today (the **dev host**) goes back to being only where the code is edited.

```
antenna ── dongle ──USB── radio host                    app host                         browser
                          ├ rtl_tcp  :1234 ──IQ (TCP)──▶ AETHER (Docker, :8433) ◀────── LAN / Tailscale
                          └ aether-radio agent :8434 ◀── health / reset (HTTP)
```

Site specifics (host names, addresses, access, what else runs on each machine) are **not in this file**: the repo is public.
They are in `deploy/SITE.md` and `deploy/site.env`, which are git-ignored and exist only on the dev host. Read `deploy/SITE.md` before starting.

## Rules for this work

- **Never commit anything private.** That means host names, IP addresses, the tailnet name, tokens, passwords, meter serial numbers, the HA URL or entity IDs, and location hints. Before every commit, grep the staged diff for these. `data/`, `captures/`, `deploy/SITE.md` and `deploy/site.env` are git-ignored; keep them that way.
- Commit straight to `main`, with no branches. Ask before pushing.
- The radio host is also the house's **primary DNS/DHCP server** (Pi-hole). Never touch its Pi-hole, network, firewall, NUT/UPS or watchdog configuration. Don't reboot it. After every change there, check that DNS still answers (the check script does this).
- The app host is a shared home server running other services. Use Docker (the user is in the `docker` group; there's no passwordless sudo). Don't touch the other containers or services.
- Read-only toward Home Assistant (a rule of the owner's HA project).
- The user prefers no pager decoding. Neighbours' meters stay aggregate, by serial only.
- Until the user says the dongle has moved, **leave the dev host's AETHER running**: it is collecting meter data. Don't stop it, restart it or use its dongle.

## How AETHER reaches the dongle today

| Mission (`aether/missions/`) | How it gets samples now | What changes for a remote radio |
|---|---|---|
| `spectrum` (live waterfall, scanner, IQ record) | spawns a local `rtl_tcp`, reads it with `connect_rtl_tcp()`, and already retunes with rtl_tcp commands (`CMD_FREQ` etc.) | connect to the radio host instead of spawning; send the start-up settings (freq, rate, ppm, gain) as commands, because they're CLI arguments today |
| `meters` (rtlamr) | spawns a local `rtl_tcp`, and `rtlamr -server=127.0.0.1:port` | skip the spawn; `-server=RADIO_HOST:1234` |
| `ism`, `investigate` (rtl_433, incl. the meter focus at 915 MHz / 2.4 Msps) | rtl_433 opens the USB device itself | add `-d rtl_tcp:RADIO_HOST:1234`. rtl_433 25.x supports it (`rtl_433 -V` lists "rtl_tcp" under inputs). Check that hopping (`-H` with several `-f`) works over rtl_tcp |
| `sweep` (band survey) | `aether/rtlsdr.py`, a ctypes librtlsdr binding: `tune()` + `read_bytes()` | a `RemoteRtlSdr` with the same interface, built on an rtl_tcp client. After each retune, drop the samples still in flight from the old frequency (measure how many). The survey will be slower; measure how much |
| `adsb` | spawns `rtl_adsb` (rtl-sdr package), which has no network input | see "ADS-B" below |
| `aprs` | `rtl_fm` → `direwolf` | a Python relay: read rtl_tcp at ~240 ksps tuned off-centre, shift, FM-demodulate in numpy, decimate to 24 kHz S16LE, pipe to `direwolf -r 24000` |
| `core.py` `_usb_reset()` (clears the libusb -9 wedge with `usbreset 0bda:2838`) | runs locally | in remote mode, POST to the radio agent's `/reset` instead |

Also: `knowledge.py` runs `rtl_433 -R help` once to list protocol names (no device needed). The app image still needs rtl_433.

### ADS-B

`rtl_adsb` can't read from the network. The repo is MIT-licensed, so **don't port GPL code** (rtl_adsb.c, dump1090) into it. Running GPL programs as separate processes is fine. Options, in order of preference:
1. A relay that reads rtl_tcp (1090 MHz, 2 Msps, gain) and writes raw unsigned 8-bit IQ to the stdin of a decoder that reads IQ from a file or stdin. dump1090-fa (`--ifile`, `--iformat UC8`) and readsb both have file input. Build one in the Docker image, check that stdin works, and translate its raw output (`*8D…;` lines) into what `AdsbMission._read` already parses.
2. Our own Mode S demodulator in numpy, written from the public spec (preamble at 2 Msps, PPM bits, CRC via pyModeS). It's more work, but has no external dependency.

Time-box option 1. ADS-B is the least-used mode, so a gap here doesn't block the move. Leave it failing with a clear message ("not yet available with a remote radio") rather than holding up the rest.

## Design

### Radio host: `radio/` in the repo (new)

- `radio/aether_radio.py`: Python standard library only (the radio host has Python 3.13). It:
  - runs `rtl_tcp -a <bind address> -p 1234 -n 64` as a child process and restarts it when it exits. Use `-n 64`: the default 500 buffers can use more than 100 MB of RAM on a 1 GB machine;
  - parses rtl_tcp's stderr: client connected/disconnected, `ll+, now N` (the client isn't reading fast enough: count and expose it), and the wedge signs (`rtlsdr_demod_write_reg failed with -9`, `No supported devices found` loops);
  - on a wedge: kills rtl_tcp, runs `usbreset 0bda:2838`, and restarts with backoff (at most once a minute, the same rate limit as `core.py`);
  - serves HTTP on port 8434:
    - `GET /health` returns JSON: agent version, rtl_tcp pid/uptime/restarts, client connected (and from where), `ll+` count, whether the dongle is on USB (scan `/sys/bus/usb/devices/*/idVendor`), `vcgencmd get_throttled` (needs the `video` group), SoC temperature, load, free memory, and `systemctl is-active pihole-FTL` (report only);
    - `POST /reset` (USB reset and restart) and `POST /restart`.
- `radio/aether-radio.service`: a systemd system unit.
  - Runs as a dedicated system user `aether-radio` in groups `plugdev` (dongle access via the rtl-sdr udev rule, which also makes `usbreset` work) and `video`.
  - `Restart=always`.
  - Protects DNS: `Nice=10`, `CPUWeight=50`, `IOSchedulingClass=idle`, `MemoryMax=200M`.
  - Network: `IPAddressAllow=` the app host, the dev host and localhost, then `IPAddressDeny=any`. Neither rtl_tcp nor the agent has authentication, and this limits who can connect without touching the host's firewall. It covers the child rtl_tcp too, because it's per-unit.
- `radio/install.sh`, run on the radio host with sudo:
  - `apt-get install -y rtl-sdr`;
  - check that the DVB kernel driver is blacklisted (`/etc/modprobe.d/` should block `dvb_usb_rtl28xxu`; add `rtl-sdr-blacklist.conf` only if the package didn't);
  - create the user, install the script to `/opt/aether-radio/`, install the unit with the allowed addresses filled in from `deploy/site.env`, and `daemon-reload` + `enable --now`.
  - Must be idempotent.
- With no dongle plugged in, the agent must sit idle and healthy (`dongle: absent`) and retry slowly. It may not spin.

### App host: Docker

- `Dockerfile` (repo root or `deploy/`):
  - Debian trixie base, Python venv from `requirements.txt`;
  - `rtl-433` and `direwolf` from apt;
  - `rtlamr` built in a Go build stage;
  - the ADS-B decoder if option 1 works out.
  - Check that the apt rtl_433 (25.02) still decodes the meter protocols AETHER uses (`rtl_433 -R help` should list 149, 154, 160, 161 and 228). If it doesn't, build the 25.12 release from source in the image (the dev host runs 25.12).
- `deploy/compose.yaml`:
  - `network_mode: host` (simplest: AETHER binds 0.0.0.0:8433 and reaches the LAN services directly), `restart: unless-stopped`;
  - volumes: `data/` → the app host's data directory (see SITE.md), and the HA token file mounted read-only;
  - environment comes from a git-ignored env file on the app host.
- AETHER reads its paths from `aether/config.py` (`DATA_DIR` = repo `data/`). Let an env var override `DATA_DIR`/`CAPTURES_DIR` (e.g. `AETHER_DATA_DIR`), so the container can mount them anywhere.

### AETHER code changes

- A new setting `radio` = `{mode: "local" | "remote", host, port: 1234, agent_port: 8434}`.
  - Default `local`, so the dev host keeps working unchanged, and it stays switchable until the move.
  - Expose it at `GET/PUT /api/radio`, plus the agent's `/health` passed through (`GET /api/radio/health`), and document both in `docs/API.md`.
- `aether/rtltcp.py` (new): `RtlTcpClient(host, port)` with `connect()` (checks the 12-byte `RTL0` header; keep the tuner type it reports), `set_freq/rate/gain_mode/gain/ppm/agc`, `read_bytes(n)` and `close()`. Add `RemoteRtlSdr` for the sweep.
  - Move `connect_rtl_tcp()` and the command constants out of `missions/base.py`/`spectrum.py` into it.
  - One helper, e.g. `radio_endpoint(ctx) -> (host, port, spawn_local: bool)`, used by every mission, so the local/remote choice lives in one place.
- When the radio host is unreachable, missions must fail fast with a plain message ("radio host … not answering"). Roam must keep retrying with backoff and must not wedge. The radio host reboots by itself sometimes (unattended upgrades at night).
- The status bar shows where the radio is ("radio: remote ✓" / "radio: unreachable") from `/api/radio/health`.
- Spur masks are stored per rate and source (`spurmask_tcp_…`). The dongle is the same physical one, so the existing masks still apply; re-confirm one after the move.

### Scripts (all read `deploy/site.env`; none contain host names)

| Script | Runs on | Does |
|---|---|---|
| `deploy/deploy-app.sh` | dev host | warns on a dirty tree; rsyncs the code (excluding `.git`, `data`, `captures`, `.venv`, `.claude`, `deploy/site.env`, `deploy/SITE.md`) to the app host; `docker compose up -d --build`; waits for `GET /api/status`; prints the deployed commit (also written to a `DEPLOYED` file in the image) |
| `deploy/deploy-radio.sh` | dev host | rsyncs `radio/` to the radio host and runs `sudo radio/install.sh`; then runs `check-radio.sh` |
| `deploy/check-radio.sh` | dev host | via SSH and HTTP: agent `/health`; unit active; dongle on USB; throttled flags; new `Undervoltage detected` kernel lines since a given time; temperature; `ll+` count; restarts; **DNS still answers** (`dig @radio-host example.com`, with the time taken) and `pihole-FTL` active. Exit code ≠ 0 on any problem; `--json` for machine use |
| `deploy/check-app.sh` | dev host | container up and healthy; `/api/status`; current mission/roam; meter events in the last 10 min; radio health as AETHER sees it |
| `tools/rtl_tcp_probe.py` | dev or app host | connects to an rtl_tcp, sets freq/rate/gain, reads for N seconds, and reports MB/s vs the expected `2 × rate`, gaps and mean power. This is the main test of the network path |
| `tools/fake_rtl_tcp.py` | anywhere | a stand-in rtl_tcp: sends the `RTL0` header, logs the commands it receives, and serves IQ from a `.cu8` file (looped) or noise plus a tone. It lets everything above be tested **before** the dongle moves |
| `deploy/pull-db.sh` | dev host | copies a consistent snapshot of the app host's DB to the dev host (sqlite `.backup` inside the container) for local development |

Each script prints what it checked in plain words and ends with a one-line verdict.

## Phase A: everything that doesn't need the dongle

Do these in order. Commit as you go (privacy check first).

1. Read `deploy/SITE.md`, this file, `README.md`, `docs/API.md` and the project memory notes. Run `ssh <radio host> true` and `ssh <app host> true` (key-only; both already work from the dev host).
2. **The AETHER changes above**, with `radio.mode=local` as the default. Test with `tools/fake_rtl_tcp.py`:
   - spectrum connects, retunes, and renders noise plus the tone;
   - rtlamr and rtl_433 connect and send their commands (look at the fake's command log);
   - **real decode test:** serve ERT meter `.cu8` samples from the public `merbanan/rtl_433_tests` repository (download into its own folder under the scratchpad; they're data, not code). Run `rtl_433 -d rtl_tcp:127.0.0.1:PORT -s <the file's sample rate> -R 149 -R 154 -R 160 -R 161 -R 228` and check that it decodes the same as `rtl_433 -r file.cu8`;
   - the sweep runs end to end against the fake;
   - the APRS relay produces audio direwolf accepts (a synthetic AFSK tone is enough to see it decode nothing without crashing; a real APRS `.cu8` from rtl_433_tests or elsewhere is better).
   - Don't touch the running server on the dev host. Run the test copy on another port (`./run.sh --port 8533`, with `AETHER_DATA_DIR` pointing at a scratch copy of the DB with roam turned off).
3. **Radio agent** (`radio/`), tested on the dev host with the fake (point it at `tools/fake_rtl_tcp.py` instead of `rtl_tcp` via a flag).
4. **Install on the radio host** with `deploy/deploy-radio.sh`.
   - Before: run `check-radio.sh` once and save the output as the baseline. Note the throttled value and the undervoltage count (see SITE.md: there were already many before any dongle).
   - After: check that the agent is up and healthy with `dongle: absent`, DNS is fine, the unit's memory/CPU are tiny, and `pihole-FTL` is untouched.
5. **App host:** Dockerfile, compose, `deploy-app.sh`. Build the image there.
   - Start a **trial** container on a scratch DB copy (roam off, `radio.mode=remote` pointed at the radio host): the UI loads over LAN and Tailscale, and missions fail cleanly with "no dongle".
   - Stop the trial container afterwards. Two AETHERs must never record into diverging DBs.
6. Write `check-app.sh`, `pull-db.sh` and `rtl_tcp_probe.py`, and update `README.md` (a "Remote radio" section) and `docs/API.md`.
7. Prepare (don't run) the cut-over commands in Phase B, and **then stop and ask the user** (next section).

## The gate: ask the user to move the dongle

Send one message with:
- what's ready (one line each) and what isn't (e.g. ADS-B);
- what will happen:
  1. the agent stops the dev host's AETHER (exact PID, `pgrep -f "^.venv/bin/python -m aether --host 0.0.0.0$"`; don't kill anything else). This stops the meter logging until step 3;
  2. the user moves the dongle;
  3. the agent brings everything up on the app host;
- **hardware instructions for the user:**
  - unplug the dongle from the desktop;
  - plug it into the radio host, **through a powered USB hub if they have one**. The radio host already logs under-voltage without the dongle (SITE.md);
  - connect the antenna coax to the dongle;
  - don't unplug the radio host's power or network (it's the house's DNS);
- the questions only the user can answer, asked together:
  1. Home Assistant token on the app host: copy the existing token file there, or make a new long-lived token just for AETHER (recommended: HA → Profile → Security → Long-lived access tokens, name it "AETHER on the server", and put it in the file path from SITE.md)?
  2. OK to stop the dev host's server now?

Stop the dev host's server only after the user says yes, and before they unplug the dongle (so the DB is closed cleanly).

## Phase B: after the dongle is on the radio host

Stop and report at the first failed check; don't push through.

1. `check-radio.sh`: the dongle is on USB (`0bda:2838`), the agent sees it, rtl_tcp is running and listening, and there are no new under-voltage lines.
2. **Stream test:** `tools/rtl_tcp_probe.py` from the app host at 915 MHz, 2.4 Msps for 5 minutes.
   - Pass: ≥ 99.5 % of the expected bytes, `ll+` stays at 0 (or flat), DNS answer time from `check-radio.sh` is unchanged during the test, and there are no new under-voltage lines.
   - Also try 2.048 Msps. Don't go above 2.4 Msps (the 100 Mb/s Ethernet shares the radio host's USB 2.0 bus with the dongle).
   - If there's under-voltage: stop and ask the user for a powered hub.
3. **Decode test:** a 10-minute rtl_433 run from the app host over the network, meter focus settings. Compare with the baseline in SITE.md (decodes/hour and distinct meters).
4. **Migrate the data** (the dev host's AETHER is already stopped):
   - copy `data/` to the app host's data directory (SITE.md). Use sqlite's `.backup` for `aether.db`, not a raw copy of a DB with a `-wal` file;
   - run `PRAGMA integrity_check` there;
   - set `radio` = remote and `homeassistant.token_file` = the in-container path.
   - Keep the dev host's copy, renamed `data/aether.pre-move.db`, so nobody restarts the old server on stale data by accident.
5. `deploy-app.sh` → the container starts. Roam resumes the meters focus on its own (the setting is in the DB). `check-app.sh` should pass:
   - meter events arriving;
   - our electric and gas meters heard within ~10 min (serials in SITE.md);
   - HA sync OK;
   - Frigate matching configured (its URL is unchanged).
6. **Try each mission once, briefly:**
   - spectrum (waterfall moves; retune; record 5 s of IQ);
   - sweep (one pass; note the time vs before);
   - ism hop;
   - meters (rtlamr);
   - aprs;
   - adsb (or its "not available" message).
   - Then hand back to roam/meters focus.
7. **Recovery tests:**
   - `POST /reset` on the agent while a mission runs: AETHER reconnects by itself;
   - restart the container: roam resumes;
   - ask the user before testing a radio-host reboot (it's the DNS server). Skip it unless they agree; the night-time unattended reboot will test it anyway.
8. Run `check-radio.sh` and `check-app.sh` again after ~1 h and after ~24 h. Look at throttled, temperature, memory, `ll+`, restarts and DNS. Report the numbers.
9. Docs and notes:
   - `README.md` / `docs/API.md` for the radio setting and endpoints;
   - **the owner's network notes** (SITE.md says where): the new service on the radio host (packages, unit, ports, how to check it, how to remove it) and the new port on the app host. Follow that project's own conventions; read its README first;
   - the project memory.
   - Commit (privacy check), then ask about pushing.

## Findings in Phase A (2026-12-16)

- **rtl_433 over rtl_tcp decodes exactly what it decodes from a file:** 11 of 11 ERT SCM, SCM+, IDM, NetIDM and R900 samples
  from `rtl_433_tests` gave identical output through `tools/fake_rtl_tcp.py`. Hopping (`-H`) works over rtl_tcp too.
- **rtl_433 sends rate, gain mode and frequency itself** (ppm only with `-p`). rtlamr doesn't set gain mode or ppm the way
  rtl_tcp's CLI did, so the meters mission "primes" the dongle first (connect, set, disconnect). The dongle keeps the last
  client's settings, which is why every remote client sets everything.
- **The apt rtl_433 (25.02) is enough:** the meter protocols have the same numbers and names as 25.12 and are on by default,
  and every decoder AETHER has ever logged exists in 25.02 (two were only renamed).
- **ADS-B (option 1) works:** dump1090-fa built without SDR drivers reads UC8 IQ on `--ifile -` (no `--quiet`, which hides the
  frames). It **demodulates only at 2.4 Msps**. Checked end to end in the image with synthetic DF17 frames.
- **APRS relay:** checked end to end with a synthetic AX.25 packet. direwolf truncates long `-c` paths, so it now runs in the
  data directory with `-c direwolf.conf`.
- **Survey over rtl_tcp:** samples arrive in 256 KiB USB transfers (~55 ms at 2.4 Msps), and the socket also holds a
  backlog. Without throwing those away a hop reads only the old frequency. The defaults (`settle_ms` 60 + `flush_kb` 256)
  give ~124 ms per hop, about 55 s per 88–1000 MHz pass (vs ~27 s direct). Measure the real tuner with
  `tools/rtl_tcp_probe.py RADIO --retune <strong FM station>,<empty channel> --gain 30`, then tune the defaults in `sweep.py`.
  Roam's survey step (150 s, 3 passes) will then end after ~2.7 passes; that's fine.
- **No memory cgroup on Raspberry Pi OS:** the kernel runs without the memory controller, so the unit's `MemoryMax`
  is not enforced (CPU weight, nice, I/O class and the IP allow-list are; the allow-list was tested). The real bound is
  rtl_tcp's `-n 64` (at most 64 queued 256 KiB buffers, ~16 MB). Enabling the controller needs a kernel command-line
  change and a reboot of the DNS host, so it's left alone.
- **Radio host power:** its notes say nearly every under-voltage dip starts within 1 s of a single DNS health-check query: the
  supply has almost no headroom. A powered hub for the dongle (and the better PSU/cable those notes recommend) matters.

## Phase B results (2026-12-16)

- **Stream:** 5 min at 2.4 Msps from the app host: 100.02 % of the bytes, worst 10 s window 99.73 %, longest gap 37 ms, no
  `ll+`; 2.048 Msps: 100.10 %. DNS answer time unchanged (~1 ms), no new under-voltage (dongle on a powered hub).
  rtl_tcp on the Pi 3 B: ~8 % of one core, ~3 MB.
- **Decode:** 10 min of rtl_433 over the network at 915 MHz / 2.4 Msps heard 47 meters (the desktop's best 10-min slot: 47).
  In AETHER: 190 meter decodes from 47 meters in its first 10 min (~1,140/h; desktop baseline hours 1,105 and 1,437).
- **Missions:** all work remotely. Spectrum (waterfall, retune, 5 s recording = 24.0 MB); survey 88–1000 MHz in 60 s a pass
  (27 s direct); ISM hop; rtlamr; APRS; ADS-B through dump1090-fa (8 aircraft in a minute).
- **Retune:** the real R820T leaves at most 376 KiB (80 ms) of old samples after a retune (40 trials); the survey's
  defaults drop ~540 KiB, so they stay.
- **Recovery:** agent `POST /reset` mid-mission → streaming again in 10 s, by itself; container restart → Roam's focus
  running again in 4 s. A radio-host reboot was not tested on purpose (it's the DNS server); the nightly window will.

## Rollback

Any time: stop the container, move the dongle back to the dev host, copy the DB back (sqlite `.backup`), set `radio.mode=local`, and start `./run.sh --host 0.0.0.0` on the dev host. The radio agent can stay installed. It idles without a dongle, and `sudo systemctl disable --now aether-radio` removes it from the picture.

## Later (not part of this work)

- Add radio and app health lines to the owner's existing daily report on the app host (ask first).
- Prune or downsample old raw meter events (the DB grows about 18 MB a day in meter focus).
- A second dongle on the app host for ADS-B, so meters can run 24/7 without being interrupted.
