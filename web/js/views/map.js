// MAP: aircraft (ADS-B) and APRS stations on a dark Leaflet map.
//
// Aircraft glide between fixes (1 Hz updates are tweened), trails are drawn on a canvas layer and
// coloured by altitude, and the trail display is user-controlled (all / selected only / off, and
// how far back) so a busy sky stays readable. Selecting an aircraft opens a detail card with its
// route, airframe and live state, and draws its route to the origin/destination airports.
import { $, esc, ago, fmtInt } from '../util.js';
import { on } from '../bus.js';
import { get, startMission } from '../api.js';
import { state, missionType } from '../store.js';
import { toast } from '../widgets/toast.js';

const TWEEN_MS = 1000;        // matches the server's 1 Hz aircraft stream
const TRAIL_MIN_M = 120;      // same thinning as the server
const TRAIL_MIN_S = 3;
const TRAIL_GAP_S = 90;       // a longer gap breaks the trail instead of drawing a straight jump
const STALE_S = 15;           // position older than this: icon dims
const EMERGENCY = { '7500': 'HIJACK', '7600': 'RADIO FAIL', '7700': 'EMERGENCY' };

const PREFS_KEY = 'aether.map.prefs';
const DEFAULT_PREFS = { trails: 'all', trailMin: 10, labels: true, aprs: true };

// Altitude → colour (orange near the ground, through green and cyan, to violet at cruise).
export function altColor(alt, ground = false) {
  if (ground) return '#8a9499';
  if (alt === null || alt === undefined) return '#9fb3bb';
  const stops = [[0, 18], [4000, 45], [10000, 95], [20000, 150], [30000, 195], [40000, 260]];
  const a = Math.max(0, Math.min(45000, alt));
  let h = stops[stops.length - 1][1];
  for (let i = 1; i < stops.length; i++) {
    if (a <= stops[i][0]) {
      const [a0, h0] = stops[i - 1]; const [a1, h1] = stops[i];
      h = h0 + (h1 - h0) * ((a - a0) / (a1 - a0));
      break;
    }
  }
  return `hsl(${Math.round(h)}, 95%, 58%)`;
}
const altBucket = (alt, ground) => (ground ? 'g' : alt === null || alt === undefined ? 'n' : Math.round(alt / 1500));

const PLANE_PATH = 'M16 2 L18.5 12 L29 17 L29 19.5 L18.5 16.5 L17.8 25 L21.5 28 L21.5 30 L16 28.5 L10.5 30 L10.5 28 L14.2 25 L13.5 16.5 L3 19.5 L3 17 L13.5 12 Z';
const planeSvg = (heading, color, size) => `
  <svg viewBox="0 0 32 32" width="${size}" height="${size}" style="transform:rotate(${heading || 0}deg)">
    <path d="${PLANE_PATH}" fill="${color}" stroke="#001014" stroke-width="1.2" />
  </svg>`;

function distM(a, b) {
  const R = 6371000; const r = Math.PI / 180;
  const dLat = (b[0] - a[0]) * r; const dLon = (b[1] - a[1]) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}
const has = (v) => v !== null && v !== undefined;
const routeTxt = (a) => (a.orig && a.dest
  ? (a.route_ok === false ? `<span class="rt-doubt" title="Published route doesn't match where this plane is">${esc(a.orig)}→${esc(a.dest)}?</span>` : `${esc(a.orig)}→${esc(a.dest)}`)
  : '');
const fmtAlt = (a) => (a.on_ground ? 'GND' : has(a.altitude_ft) ? fmtInt(a.altitude_ft) + ' ft' : '—');

function loadPrefs() {
  try { return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') }; } catch { return { ...DEFAULT_PREFS }; }
}

const view = {
  id: 'map', label: 'MAP', icon: '✈',
  map: null,
  canvas: null,
  ac: new Map(),          // icao -> { data, marker, trail: [[lat,lon,alt,t]], trailLayer, from, to, t0, iconKey }
  aprsMarkers: new Map(),
  home: null,
  routeLayer: null,
  fitted: false,
  selected: null,
  detail: null,
  visible: false,
  prefs: loadPrefs(),
  raf: null,

  init(root) {
    this.root = root;
    root.innerHTML = `
      <div class="view-head"><h1>TACTICAL MAP</h1><span class="view-sub">aircraft (ADS-B 1090 MHz) · APRS (144.39 MHz)</span>
        <span class="grow"></span>
        <button class="btn mp-adsb">▶ SKY (ADS-B)</button>
        <button class="btn mp-aprs">▶ APRS</button>
      </div>
      <div class="map-main">
        <div class="panel map-panel"><div id="leaflet-map"></div>
          <div class="map-ctl">
            <div class="seg" data-pref="trails" title="Which aircraft draw a trail">
              <span class="seg-l">TRAILS</span>
              <button data-v="all">ALL</button><button data-v="sel">SELECTED</button><button data-v="off">OFF</button>
            </div>
            <div class="seg" data-pref="trailMin" title="How far back trails reach">
              <span class="seg-l">LENGTH</span>
              <button data-v="2">2m</button><button data-v="10">10m</button><button data-v="0">FULL</button>
            </div>
            <div class="seg" data-pref="labels"><span class="seg-l">LABELS</span>
              <button data-v="true">ON</button><button data-v="false">OFF</button>
            </div>
            <div class="seg" data-pref="aprs"><span class="seg-l">APRS</span>
              <button data-v="true">ON</button><button data-v="false">OFF</button>
            </div>
          </div>
          <div class="alt-legend" title="Trail and icon colour by altitude">
            <span>GND</span><i></i><span>10k</span><i></i><span>20k</span><i></i><span>30k</span><i></i><span>40k ft</span>
          </div>
          <div class="map-note dim"></div></div>
        <div class="panel map-side">
          <div class="ac-detail"></div>
          <div class="panel-title">AIRCRAFT <span class="dim ac-count"></span></div>
          <div class="ac-list"></div>
          <div class="panel-title">APRS STATIONS <span class="dim aprs-count"></span></div>
          <div class="aprs-list"></div>
        </div>
      </div>`;

    $('.mp-adsb', root).addEventListener('click', () => startMission('adsb', {}).then(() => toast('Listening for aircraft on 1090 MHz')).catch(() => {}));
    $('.mp-aprs', root).addEventListener('click', () => startMission('aprs', {}).then(() => toast('Listening for APRS on 144.390 MHz')).catch(() => {}));

    root.querySelectorAll('.map-ctl .seg').forEach((seg) => {
      seg.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (!b) return;
        const k = seg.dataset.pref;
        const v = b.dataset.v;
        this.prefs[k] = k === 'trailMin' ? Number(v) : k === 'labels' || k === 'aprs' ? v === 'true' : v;
        localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs));
        this.renderCtl();
        for (const ac of this.ac.values()) { ac.iconKey = null; this.drawTrail(ac); this.updateIcon(ac); }
        this.applyAprsVisibility();
      });
    });
    this.renderCtl();

    on('aircraft', (list) => { if (this.visible) this.updateAircraft(list); });
    on('settings', () => this.placeHome());
    on('status-changed', () => { if (this.visible) this.renderNote(); });
    setInterval(() => { if (this.visible) this.refresh(); }, 15000);
    setInterval(() => { if (this.visible && this.selected) this.loadDetail(); }, 5000);

    root.querySelector('.ac-list').addEventListener('click', (e) => {
      const row = e.target.closest('[data-icao]');
      if (!row) return;
      this.select(row.dataset.icao, { pan: true });
    });
    root.querySelector('.ac-detail').addEventListener('click', (e) => {
      if (e.target.closest('.acd-close')) this.select(null);
      else if (e.target.closest('.acd-center')) this.select(this.selected, { pan: true });
    });
    root.querySelector('.aprs-list').addEventListener('click', (e) => {
      const row = e.target.closest('[data-call]');
      if (!row) return;
      const m = this.aprsMarkers.get(row.dataset.call);
      if (!m) return;
      if (!this.prefs.aprs) { this.prefs.aprs = true; localStorage.setItem(PREFS_KEY, JSON.stringify(this.prefs)); this.renderCtl(); this.applyAprsVisibility(); }
      this.map.setView(m.getLatLng(), Math.max(this.map.getZoom(), 11)); m.openPopup();
    });
  },

  applyAprsVisibility() {
    if (!this.map || !this.aprsLayer) return;
    if (this.prefs.aprs) this.aprsLayer.addTo(this.map); else this.aprsLayer.remove();
  },

  renderCtl() {
    this.root.querySelectorAll('.map-ctl .seg').forEach((seg) => {
      const cur = String(this.prefs[seg.dataset.pref]);
      seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === cur));
    });
  },

  ensureMap() {
    if (this.map) return true;
    if (!window.L) {
      $('#leaflet-map', this.root).innerHTML = '<div class="empty">Leaflet failed to load (no internet?). Lists still update.</div>';
      return false;
    }
    const L = window.L;
    this.map = L.map('leaflet-map', { zoomControl: true, attributionControl: true, worldCopyJump: true })
      .setView([39.5, -98.35], 4);
    // OpenStreetMap tiles (no API key), darkened with a CSS filter on .osm-dark
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, className: 'osm-dark',
      attribution: '&copy; OpenStreetMap contributors · routes: adsbdb.com',
    }).addTo(this.map);
    this.canvas = L.canvas({ padding: 0.3 });
    this.routeLayer = L.layerGroup().addTo(this.map);
    this.aprsLayer = L.layerGroup();
    this.applyAprsVisibility();
    this.map.on('click', () => this.select(null));
    this.map.on('zoomend', () => { for (const ac of this.ac.values()) { ac.iconKey = null; this.updateIcon(ac); } });
    this.placeHome();
    return true;
  },

  placeHome() {
    const s = state.settings;
    if (!this.map || !s || !has(s.lat) || !has(s.lon)) return;
    const L = window.L;
    const ll = [s.lat, s.lon];
    if (!this.home) this.home = L.layerGroup().addTo(this.map);
    this.home.clearLayers();
    L.circleMarker(ll, { radius: 6, color: '#39ff9f', weight: 2, fillColor: '#39ff9f', fillOpacity: 0.6 })
      .bindTooltip(esc(s.station_name || 'STATION'), { permanent: false }).addTo(this.home);
    for (const km of [25, 100, 250]) {
      L.circle(ll, { radius: km * 1000, color: '#39ff9f', weight: 1, opacity: 0.25, fill: false, dashArray: '4 6', interactive: false }).addTo(this.home);
    }
    if (!this.fitted) { this.map.setView(ll, 9); this.fitted = true; }
  },

  async show() {
    this.visible = true;
    if (this.ensureMap()) setTimeout(() => this.map.invalidateSize(), 50);
    this.renderNote();
    this.startAnim();
    await this.refresh();
  },
  hide() {
    this.visible = false;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = null;
  },

  async refresh() {
    try {
      const m = await get('/api/map', { quiet: true });
      if (!m) return;
      this.updateAircraft(m.aircraft || [], { withTrails: true });
      this.updateAprs(m.aprs || []);
      if (!this.fitted && this.map) { this.placeHome(); if (!this.fitted) this.fitToMarkers(); }
    } catch { /* ignore */ }
  },

  fitToMarkers() {
    let pts = [...this.ac.values()].filter((a) => a.marker).map((a) => a.marker.getLatLng());
    if (!pts.length) pts = [...this.aprsMarkers.values()].map((m) => m.getLatLng());
    if (pts.length) {
      this.map.fitBounds(window.L.latLngBounds(pts).pad(0.3), { maxZoom: 10 });
      this.fitted = true;
    }
  },

  renderNote() {
    const t = missionType();
    const note = $('.map-note', this.root);
    note.textContent = t === 'adsb' ? '● SKY mission live — 1090 MHz' : t === 'aprs' ? '● APRS mission live — 144.390 MHz'
      : 'No map mission running. Showing last known positions.';
    $('.mp-adsb', this.root).classList.toggle('btn-primary', t === 'adsb');
    $('.mp-aprs', this.root).classList.toggle('btn-primary', t === 'aprs');
  },

  // ------------------------------------------------------------ aircraft

  updateAircraft(list, { withTrails = false } = {}) {
    list = list || [];
    const L = window.L;
    const seen = new Set();
    const now = performance.now();
    for (const a of list) {
      seen.add(a.icao);
      let ac = this.ac.get(a.icao);
      if (!ac) { ac = { data: a, trail: [], marker: null, trailLayer: null, iconKey: null }; this.ac.set(a.icao, ac); }
      ac.data = a;
      if (withTrails && Array.isArray(a.trail)) ac.trail = a.trail.slice();
      const hasPos = has(a.lat) && has(a.lon);
      if (hasPos && !withTrails) this.appendTrail(ac, a);
      if (!this.map) continue;
      if (!hasPos) {
        if (ac.marker) { ac.marker.remove(); ac.marker = null; }
        this.drawTrail(ac);
        continue;
      }
      const to = [a.lat, a.lon];
      if (!ac.marker) {
        ac.marker = L.marker(to, { icon: L.divIcon({ html: '', className: 'ac-divicon' }), keyboard: false })
          .addTo(this.map).on('click', (e) => { L.DomEvent.stopPropagation(e); this.select(a.icao); });
        ac.from = to; ac.to = to; ac.t0 = now;
      } else if (to[0] !== ac.to[0] || to[1] !== ac.to[1]) {
        const cur = ac.marker.getLatLng();
        // a big jump (new segment after a gap) snaps instead of sliding across the map
        ac.from = distM([cur.lat, cur.lng], to) > 20000 ? to : [cur.lat, cur.lng];
        ac.to = to; ac.t0 = now; ac.done = false;
      }
      this.updateIcon(ac);
      this.drawTrail(ac);
    }
    for (const [icao, ac] of this.ac) {
      if (!seen.has(icao)) {
        ac.marker?.remove(); ac.trailLayer?.remove(); this.ac.delete(icao);
        if (this.selected === icao) this.select(null);
      }
    }
    this.renderList(list);
    if (this.selected && this.detail) { this.drawRoute(); this.renderDetail(); }
  },

  appendTrail(ac, a) {
    const t = Date.now() / 1000;
    const last = ac.trail[ac.trail.length - 1];
    const pt = [a.lat, a.lon, a.altitude_ft ?? null, t];
    if (!last) { ac.trail.push(pt); return; }
    if (t - last[3] > TRAIL_GAP_S || (t - last[3] >= TRAIL_MIN_S && distM(last, pt) >= TRAIL_MIN_M)) ac.trail.push(pt);
    if (ac.trail.length > 900) ac.trail.splice(0, ac.trail.length - 900);
  },

  trailVisible(icao) {
    const p = this.prefs.trails;
    return p === 'all' || (p === 'sel' && icao === this.selected);
  },

  drawTrail(ac) {
    if (!this.map) return;
    const L = window.L;
    const icao = ac.data.icao;
    if (!ac.trailLayer) ac.trailLayer = L.layerGroup().addTo(this.map);
    ac.trailLayer.clearLayers();
    if (!this.trailVisible(icao) || !ac.trail.length) return;
    const sel = icao === this.selected;
    const dim = this.selected && !sel;
    const minT = this.prefs.trailMin && !sel ? Date.now() / 1000 - this.prefs.trailMin * 60 : 0;
    const pts = ac.trail.filter((p) => p[3] >= minT);
    const a = ac.data;
    if (has(a.lat) && pts.length) pts.push([a.lat, a.lon, a.altitude_ft ?? null, Date.now() / 1000, true]);
    const style = { renderer: this.canvas, weight: sel ? 3 : 1.6, opacity: dim ? 0.18 : sel ? 0.95 : 0.6, interactive: false, lineCap: 'round', lineJoin: 'round' };
    // split on gaps, then into runs of one altitude band so the colour follows the climb/descent
    let run = []; let bucket = null;
    const flush = () => {
      if (run.length > 1) L.polyline(run.map((p) => [p[0], p[1]]), { ...style, color: altColor(run[run.length - 1][2], a.on_ground) }).addTo(ac.trailLayer);
    };
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]; const prev = pts[i - 1];
      if (prev && p[3] - prev[3] > TRAIL_GAP_S && !p[4]) { flush(); run = [p]; bucket = altBucket(p[2]); continue; }
      const b = altBucket(p[2]);
      if (bucket !== null && b !== bucket) { run.push(p); flush(); run = [p]; } else run.push(p);
      bucket = b;
    }
    flush();
  },

  updateIcon(ac) {
    if (!ac.marker) return;
    const L = window.L;
    const a = ac.data;
    const sel = a.icao === this.selected;
    const stale = (a.pos_age ?? 0) > STALE_S;
    const emerg = EMERGENCY[a.squawk];
    const color = emerg ? '#ff4d4d' : altColor(a.altitude_ft, a.on_ground);
    const showLabel = sel || (this.prefs.labels && this.map.getZoom() >= 7);
    const hdg = Math.round(a.heading || 0);
    const key = [hdg, color, sel, stale, showLabel, a.callsign, a.altitude_ft, a.orig, a.dest, emerg, !!this.selected].join('|');
    if (key === ac.iconKey) return;
    ac.iconKey = key;
    const size = sel ? 30 : 24;
    const route = a.route_ok === false ? '' : routeTxt(a);
    const label = showLabel ? `<div class="ac-label">${esc(a.callsign || a.reg || a.icao)}${emerg ? ` <b class="ac-emerg">${emerg}</b>` : ''}
        <br><span>${fmtAlt(a)}${route ? ' · ' + route : ''}</span></div>` : '';
    const cls = `ac-icon${sel ? ' sel' : ''}${stale ? ' stale' : ''}${this.selected && !sel ? ' dim' : ''}${emerg ? ' emerg' : ''}`;
    ac.marker.setIcon(L.divIcon({
      html: `<div class="${cls}" style="--c:${color}">${planeSvg(a.heading, color, size)}${label}</div>`,
      className: 'ac-divicon', iconSize: [size, size], iconAnchor: [size / 2, size / 2],
    }));
    ac.marker.setZIndexOffset(sel ? 1000 : emerg ? 900 : 0);
  },

  startAnim() {
    if (this.raf) return;
    const step = () => {
      this.raf = requestAnimationFrame(step);
      const now = performance.now();
      for (const ac of this.ac.values()) {
        if (!ac.marker || !ac.from) continue;
        const k = Math.min(1, (now - ac.t0) / TWEEN_MS);
        if (k >= 1 && ac.done) continue;
        ac.done = k >= 1;
        ac.marker.setLatLng([ac.from[0] + (ac.to[0] - ac.from[0]) * k, ac.from[1] + (ac.to[1] - ac.from[1]) * k]);
      }
    };
    this.raf = requestAnimationFrame(step);
  },

  // ------------------------------------------------------------ selection + detail

  select(icao, { pan = false } = {}) {
    const prev = this.selected;
    this.selected = icao || null;
    if (prev !== this.selected) {
      this.detail = null;
      for (const ac of this.ac.values()) { this.updateIcon(ac); this.drawTrail(ac); }
      this.routeLayer?.clearLayers();
    }
    const ac = icao && this.ac.get(icao);
    if (pan && ac?.marker) this.map.setView(ac.marker.getLatLng(), Math.max(this.map.getZoom(), 9));
    this.renderDetail();
    this.root.querySelectorAll('.ac-row').forEach((r) => r.classList.toggle('sel', r.dataset.icao === this.selected));
    if (this.selected) this.loadDetail();
  },

  async loadDetail() {
    const icao = this.selected;
    if (!icao) return;
    try {
      const d = await get(`/api/aircraft/${encodeURIComponent(icao)}`, { quiet: true });
      if (this.selected !== icao || !d) return;
      this.detail = d;
      const ac = this.ac.get(icao);
      if (ac && Array.isArray(d.trail)) { ac.trail = d.trail; this.drawTrail(ac); }
      this.drawRoute();
      this.renderDetail();
    } catch { /* aircraft may have just left */ }
  },

  drawRoute() {
    const L = window.L;
    if (!this.routeLayer) return;
    this.routeLayer.clearLayers();
    const d = this.detail; const ac = this.ac.get(this.selected);
    const r = d?.route;
    if (!r || !ac?.marker || d.route_fit?.plausible === false) return;
    const here = ac.marker.getLatLng();
    const apt = (p, cls) => {
      if (!p || !has(p.lat)) return null;
      L.circleMarker([p.lat, p.lon], { radius: 5, color: '#fff', weight: 1.5, fillColor: cls === 'o' ? '#39ff9f' : '#ffb020', fillOpacity: 0.9 })
        .bindTooltip(esc(p.iata || p.icao || ''), { permanent: true, direction: 'top', className: 'apt-tip' }).addTo(this.routeLayer);
      return [p.lat, p.lon];
    };
    const o = apt(r.origin, 'o'); const de = apt(r.destination, 'd');
    if (o) L.polyline([o, here], { color: '#39ff9f', weight: 1.2, opacity: 0.5, dashArray: '2 6', interactive: false }).addTo(this.routeLayer);
    if (de) L.polyline([here, de], { color: '#ffb020', weight: 1.5, opacity: 0.7, dashArray: '6 6', interactive: false }).addTo(this.routeLayer);
  },

  renderDetail() {
    const el = $('.ac-detail', this.root);
    const ac = this.selected && this.ac.get(this.selected);
    if (!ac) { el.innerHTML = ''; this.detailHtml = ''; el.classList.remove('open'); return; }
    el.classList.add('open');
    const a = { ...(this.detail || {}), ...ac.data };
    const d = this.detail || {};
    const info = d.info || {};
    const r = d.route;
    const fit = d.route_fit;
    const prof = d.profile || {};
    const emerg = EMERGENCY[a.squawk];
    const cell = (k, v) => `<div class="acd-cell"><span>${k}</span><b>${v}</b></div>`;
    const vs = has(a.vrate_fpm) ? (a.vrate_fpm > 150 ? '▲ ' : a.vrate_fpm < -150 ? '▼ ' : '') + fmtInt(Math.abs(a.vrate_fpm)) + ' fpm' : '—';
    const place = (p) => (p ? `<div class="acd-apt"><b>${esc(p.iata || p.icao || '?')}</b><span>${esc(p.city || p.name || '')}</span></div>` : '<div class="acd-apt"><b>?</b></div>');
    let routeHtml;
    if (r && (r.origin || r.destination)) {
      const pct = fit ? Math.round(fit.progress * 100) : null;
      routeHtml = `
        <div class="acd-route${fit && !fit.plausible ? ' doubt' : ''}">
          ${place(r.origin)}
          <div class="acd-bar">${pct !== null ? `<i style="width:${pct}%"></i><em style="left:${pct}%">✈</em>` : '<i class="unk"></i>'}</div>
          ${place(r.destination)}
        </div>
        ${fit && fit.plausible ? `<div class="acd-sub dim">${fmtInt(fit.flown_km)} km flown · ${fmtInt(fit.remaining_km)} km to go</div>` : ''}
        ${fit && !fit.plausible ? `<div class="acd-warn">Position is ${fmtInt(fit.off_route_km)} km off this route. The published route for ${esc(a.callsign)} may be out of date.</div>` : ''}
        <div class="acd-sub dim">${esc([r.origin?.name, r.destination?.name].filter(Boolean).join(' → '))}</div>`;
    } else if (!a.callsign) {
      routeHtml = '<div class="acd-sub dim">Waiting for the callsign broadcast…</div>';
    } else if (state.settings?.online_lookup === false) {
      routeHtml = '<div class="acd-sub dim">Online flight lookup is off (Settings).</div>';
    } else if (!this.detail) {
      routeHtml = '<div class="acd-sub dim">Looking up route…</div>';
    } else {
      routeHtml = `<div class="acd-sub dim">No published route for ${esc(a.callsign)} (private, military, cargo charter or not in the database). ADS-B doesn't carry a route itself.</div>`;
    }
    const airline = r?.airline || (prof.operator && !prof.operator.startsWith('Private') ? prof.operator : null);
    const flightNo = r?.iata_flight && r.iata_flight !== a.callsign ? r.iata_flight : null;
    const typeLine = [info.manufacturer, info.type].filter(Boolean).join(' ') || a.category || '';
    const html = `
      <div class="acd-head">
        <div>
          <div class="acd-cs">${esc(a.callsign || info.registration || a.icao)}${flightNo ? ` <span class="dim">${esc(flightNo)}</span>` : ''}</div>
          <div class="acd-airline">${esc(airline || (prof.operator ?? ''))}</div>
        </div>
        <span class="grow"></span>
        <button class="icon-btn acd-center" title="Center on map">⌖</button>
        <button class="icon-btn acd-close" title="Close">✕</button>
      </div>
      ${emerg ? `<div class="acd-emerg">SQUAWK ${esc(a.squawk)} · ${emerg}</div>` : ''}
      ${routeHtml}
      <div class="acd-grid">
        ${cell('ALT', `<span style="color:${altColor(a.altitude_ft, a.on_ground)}">${fmtAlt(a)}</span>`)}
        ${cell('V/S', vs)}
        ${cell('GS', has(a.speed_kt) ? Math.round(a.speed_kt) + ' kt' : '—')}
        ${cell('TRK', has(a.heading) ? Math.round(a.heading) + '°' : '—')}
        ${cell('SQK', esc(a.squawk || '—'))}
        ${cell('RANGE', has(d.range_km) ? fmtInt(d.range_km) + ' km' : '—')}
      </div>
      <div class="acd-frame">
        ${info.photo_thumb ? `<a href="${esc(info.photo || info.photo_thumb)}" target="_blank" rel="noopener noreferrer"><img src="${esc(info.photo_thumb)}" alt="" loading="lazy" referrerpolicy="no-referrer"></a>` : ''}
        <div>
          ${typeLine ? `<div><b>${esc(typeLine)}</b>${info.icao_type ? ` <span class="dim">(${esc(info.icao_type)})</span>` : ''}</div>` : ''}
          ${info.registration || prof.n_number ? `<div><span class="dim">REG</span> ${esc(info.registration || prof.n_number)}</div>` : ''}
          ${info.owner ? `<div><span class="dim">OWNER</span> ${esc(info.owner)}</div>` : ''}
          <div><span class="dim">HEX</span> ${esc(a.icao)}${prof.country ? ` · ${esc(prof.country)}` : ''}</div>
          ${a.category && typeLine !== a.category ? `<div><span class="dim">CLASS</span> ${esc(a.category)}</div>` : ''}
        </div>
      </div>
      <div class="acd-foot dim"></div>`;
    if (html !== this.detailHtml) { el.innerHTML = html; this.detailHtml = html; }
    $('.acd-foot', el).textContent = `${fmtInt(a.messages)} msgs · heard ${ago(a.last_seen)}`
      + (has(a.pos_age) && a.pos_age > STALE_S ? ` · position ${Math.round(a.pos_age)} s old` : '');
  },

  renderList(list) {
    const s = state.settings;
    const ref = s && has(s.lat) && has(s.lon) ? [s.lat, s.lon] : null;
    const rows = list.map((a) => ({ a, dist: ref && has(a.lat) ? distM(ref, [a.lat, a.lon]) / 1000 : null }));
    rows.sort((x, y) => (x.dist ?? 1e9) - (y.dist ?? 1e9) || String(x.a.callsign || x.a.icao).localeCompare(String(y.a.callsign || y.a.icao)));
    $('.ac-count', this.root).textContent = `· ${list.length} (${list.filter((a) => has(a.lat)).length} on map)`;
    $('.ac-list', this.root).innerHTML = rows.length ? rows.map(({ a, dist }) => `
      <div class="ac-row${a.icao === this.selected ? ' sel' : ''}${EMERGENCY[a.squawk] ? ' emerg' : ''}" data-icao="${esc(a.icao)}">
        <span class="ac-cs" style="border-left:3px solid ${altColor(a.altitude_ft, a.on_ground)}">${esc(a.callsign || a.reg || a.icao)}</span>
        <span class="mono dim">${esc(a.actype || '')}</span>
        <span class="mono ac-rt">${routeTxt(a)}</span>
        <span class="mono">${a.on_ground ? 'GND' : has(a.altitude_ft) ? fmtInt(Math.round(a.altitude_ft / 100) * 100) : '—'}</span>
        <span class="mono dim">${has(a.speed_kt) ? Math.round(a.speed_kt) + 'kt' : ''}</span>
        <span class="mono dim">${dist !== null ? Math.round(dist) + 'km' : has(a.lat) ? '⌖' : 'no pos'}</span>
      </div>`).join('') : '<div class="empty small">No aircraft tracked. Start SKY — 1090 MHz needs a clear view of the sky.</div>';
  },

  // ------------------------------------------------------------ APRS

  updateAprs(list) {
    const L = window.L;
    for (const s of list) {
      if (!this.map || s.lat === null || s.lon === null) continue;
      const icon = L.divIcon({
        html: `<div class="aprs-icon"><span class="aprs-dot"></span><span class="aprs-label">${esc(s.callsign)}</span></div>`,
        className: 'aprs-divicon', iconSize: [12, 12], iconAnchor: [6, 6],
      });
      const popup = `<div class="pop"><b>${esc(s.callsign)}</b> <span class="dim">${esc(s.symbol || '')}</span><br>
        ${esc(s.comment || '')}<br><span class="dim">${esc(s.path || '')}</span><br><span class="dim">${ago(s.last_seen)}</span></div>`;
      let m = this.aprsMarkers.get(s.callsign);
      if (!m) {
        m = L.marker([s.lat, s.lon], { icon }).addTo(this.aprsLayer).bindPopup(popup);
        this.aprsMarkers.set(s.callsign, m);
      } else {
        m.setLatLng([s.lat, s.lon]).setPopupContent(popup);
      }
    }
    $('.aprs-count', this.root).textContent = `· ${list.length}`;
    $('.aprs-list', this.root).innerHTML = list.length ? list.map((s) => `
      <div class="aprs-row" data-call="${esc(s.callsign)}" title="${esc(s.raw || '')}">
        <span class="ac-cs">${esc(s.callsign)}</span>
        <span class="dim aprs-cmt">${esc(s.comment || '')}</span>
        <span class="dim">${ago(s.last_seen)}</span>
      </div>`).join('') : '<div class="empty small">No APRS stations heard yet.</div>';
  },
};

export default view;
