# AETHER UX pass: shared spec for frontend work

## Problems we're fixing (from the user)
- A new user can't tell what the radio is doing, what's being captured, or where the results went.
- SWEEP: "Start sweep" and "Investigate" give almost no feedback; the heatmap just sits there.
- SPECTRUM: tuning works, but wandering and discovering is hard unless you already know where to go.
- Roam turned out to be the most interesting part, but it took a while to figure out.

## Principles
1. **Always answer "what is the radio doing right now?"** in plain English, on every page, with a progress
   indication and a live capture counter (`mission.activity`, API-v2 §1).
2. **Every action gives immediate feedback.** Pressed state, a toast that says what happens next ("Survey started:
   the first pass takes about 15 s, and the heatmap fills in left to right"), and a visible change.
3. **Show where results go.** Every mission names its output and links there ("Results → Devices").
4. **Explain without nagging.** Short helper text, empty states that say what to do next, and a dismissible
   getting-started guide. Keep the spy-console look; clarity comes first.
5. **One radio, one mission at a time.** Say this clearly wherever someone starts something, and show what it
   will interrupt ("This will stop Aircraft Tracker").

## Shared vocabulary (use these exact names in the UI)

| type | Name | Icon | One-liner | Results in |
|---|---|---|---|---|
| spectrum | Live Spectrum | ≋ | See and hear a slice of the airwaves; tune, listen, scan for signals | Spectrum |
| ism | Device Sniffer | ◈ | Decode wireless sensors, weather stations, remotes and tire sensors | Devices |
| meters | Utility Meters | ϟ | Read broadcasts from nearby electric, gas and water meters | Devices |
| adsb | Aircraft Tracker | ✈ | Track planes overhead from their 1090 MHz transponders | Map |
| aprs | Ham Beacons | ✦ | Ham radio position and weather beacons (APRS, 144.39 MHz) | Map |
| sweep | Band Survey | ▤ | Sweep a wide frequency range to find out where the activity is | Sweep |
| investigate | Hotspot Probe | ⌖ | Visit busy unknown frequencies and try to identify what's there | Sweep |
| (roam) | Autonomous Roam | ⟳ | Run a playlist of missions in a loop, unattended | Overview feed |

Event kinds: ism, meter, adsb, aprs, hotspot, scan, system.

This table lives in `web/js/missions.js`, owned by agent A and imported read-only by agent B:
```js
export const MISSIONS = { spectrum: {name, icon, blurb, results: {label, hash}, firstResult: "instant"|"~30 s"|...}, ... };
export function missionName(type)
export function describeMission(m /* Status.mission */)   // -> {title, headline, detail, progress}
```
Agent A creates it first, at the start of its work.

## File ownership (two agents work in parallel; never edit the other agent's files)
- **Agent A (shell, Overview, Sweep, Roam, Devices, Log):** index.html, css/aether.css, js/app.js, js/store.js,
  js/util.js, js/api.js, js/missions.js (new), js/widgets/*, js/views/{ops,sweep,roam,devices,log,map,settings}.js
- **Agent B (Spectrum):** js/views/spectrum.js, css/spectrum.css (new; index.html already links it),
  js/views/spectrum/*.js (new helper modules, if wanted). Agent B may *import* from util.js, api.js, store.js, bus.js,
  missions.js, widgets/*, but must not change them. If B needs a generic helper, it goes in its own files.
  To post `/api/scan`, B uses `post()` from api.js plus `emit('status', s)` from bus.js.
