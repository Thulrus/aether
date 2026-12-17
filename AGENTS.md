# AETHER: notes for agents

AETHER is a receive-only RTL-SDR console (FastAPI backend in `aether/`, plain-JS frontend in `web/`, API contract in
`docs/API.md`). It is in daily use and collecting data, so treat it as production.

## Where it runs

- **App host:** AETHER runs in Docker (container `aether`, port 8433) from `APP_DIR` (`compose.yaml`, `src/` = the shipped
  code, `data/` = the live database, `captures/`).
- **Radio host:** the dongle is plugged in there; the `aether-radio` agent (`radio/`) runs rtl_tcp (port 1234) and a
  health/reset API (8434). AETHER reads the dongle over the LAN (`radio` setting = remote). Design and history:
  `docs/REMOTE-RADIO.md`.
- **Dev host** (this checkout): where code is edited and tested. It no longer runs the real server.

Host names, addresses and access are in **`deploy/SITE.md`** and `deploy/site.env` (git-ignored, dev host only). Read
SITE.md before touching either host. The radio host is also the house's primary DNS/DHCP server: never touch its
Pi-hole, network, firewall, UPS (NUT) or watchdog, and never reboot it.

## The workflow for a change

1. **Edit and test locally.** Never against the live data or the real radio:
   - `deploy/pull-db.sh` copies a consistent snapshot of the live DB to `data/server-snapshot/`; the VS Code task
     **"AETHER: Run locally on the server snapshot (:8533)"** runs on it with Roam off and no radio.
   - For radio code, use `tools/fake_rtl_tcp.py` (a stand-in rtl_tcp: noise + tone, or a `.cu8` file; it logs the
     commands it gets) and point a local server's `radio` setting at it.
   - rtl_tcp serves **one client at a time**. A local test that connects to the radio host takes the radio from the live
     server (or hangs). Don't, unless the user asked for it and the live mission is stopped.
2. **Commit** straight to `main` (no branches). Run the privacy check below first. Ask before pushing.
3. **Stage it** when the change touches the database (a migration, a schema or settings change) or is risky:
   `deploy/deploy-app.sh --stage` runs the committed code on the app host at port **8533** against a fresh *copy* of the
   live data (Roam off, no radio). Check it there (UI, the API, the log: `docker logs aether-staging`), then
   `deploy/deploy-app.sh --stage-stop`.
4. **Deploy:** `deploy/deploy-app.sh` (VS Code: "AETHER: Deploy to the server", the default build task, Ctrl+Shift+B).
   It refuses uncommitted changes; compiles and imports the code; copies it; builds the new image while the live server
   keeps running; snapshots the database to `data/backups/pre-deploy-<time>-<old>-to-<new>.db` (newest 10 kept);
   restarts (a gap of a few seconds; Roam resumes by itself); and checks that the new version answers, is the right
   commit and has no traceback in its log. If not, it **rolls back to the previous image by itself** and says so.
   It finishes with `deploy/check-app.sh`. Read its output: "deploy: FAILED" means the change is not live.
5. **If something is wrong after a deploy:** `deploy/deploy-app.sh --rollback` (previous image, the database is kept), or
   `--rollback --restore-db latest` if the new code damaged the data (it also puts back the newest pre-deploy snapshot;
   the current DB is kept as `data/backups/before-restore-*.db`, and events since the snapshot are only there). Ask the
   user before restoring a database.

Radio-host changes (`radio/`): `deploy/deploy-radio.sh` (idempotent; it restarts the agent only if something changed,
which briefly interrupts the live stream; Roam reconnects), then `deploy/check-radio.sh --want-dongle`.

New Python packages go in `requirements.txt` and new external tools in the `Dockerfile`; the next deploy builds them in.

## Data safety rules

- **Never run two recording AETHERs.** Don't start `./run.sh --host 0.0.0.0` (or any server on `data/aether.db`) on the
  dev host; `data/aether.pre-move.db` there is the pre-move copy, not live data. `deploy-app.sh` refuses to deploy while
  such a server runs.
- **Never copy files over the live database** or edit it by hand. Changes to stored data go through code: one-shot
  migrations in `store.py`, gated by a `_migrated_*` setting so they run once. Stage them first; the deploy snapshot is
  the undo.
- The code copy (`rsync`) never touches `data/` or `captures/` on either side.
- Checks: `deploy/check-app.sh` (container, mission, meter data in the last minutes, our meters, Home Assistant, Frigate,
  radio) and `deploy/check-radio.sh` (agent, dongle, power, under-voltage, DNS). Both end with a one-line verdict.

## Privacy (the repo is public)

Never commit host names, IP addresses, the tailnet name, tokens or passwords, meter serial numbers, Home Assistant URLs or
entity IDs, or location hints. `data/`, `captures/`, `deploy/SITE.md` and `deploy/site.env` are git-ignored; keep them
that way. Before every commit, grep the staged diff (`git diff --cached`) for addresses, host names and serials.
Neighbours' meters stay aggregate, by serial only. AETHER doesn't decode pagers, on purpose.

## Reference

| What | Where |
|---|---|
| Deploy / stage / roll back | `deploy/deploy-app.sh` (`--help`) |
| Checks | `deploy/check-app.sh`, `deploy/check-radio.sh` |
| Live DB snapshot for local work | `deploy/pull-db.sh` → `data/server-snapshot/` |
| Live log | `ssh <app host> docker logs -f aether` (task "AETHER: Server log (follow)") |
| Radio path tests | `tools/fake_rtl_tcp.py`, `tools/rtl_tcp_probe.py` |
| VS Code | Terminal → Run Task → `AETHER: …` |
| Data paths | `AETHER_DATA_DIR`, `AETHER_CAPTURES_DIR` (default: `data/`, `captures/` in the repo) |
