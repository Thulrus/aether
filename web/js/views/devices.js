// DEVICES: catalog of discovered emitters + detail drawer.
import { $, esc, ago, fmtMHz, fmtInt, fmtDateTime, kindBadge, rssiBar, debounce, throttle, KIND_ICON, KIND_HELP, parseHash, parseTs } from '../util.js';
import { on } from '../bus.js';
import { get, patch, post, del, qs, roamFocus } from '../api.js';
import { state } from '../store.js';
import { timeChart, C } from '../widgets/charts.js';
import { eventRowHtml, EVENT_HEAD } from '../widgets/eventrow.js';
import { toast } from '../widgets/toast.js';

const FILTER_KINDS = ['all', 'ism', 'meter', 'adsb', 'aprs', 'vehicles'];
const KIND_LABEL = { all: 'ALL', ism: 'SENSORS', meter: 'METERS', adsb: 'AIRCRAFT', aprs: 'HAM', vehicles: 'VEHICLES' };
const NEW_MS = 10 * 60 * 1000;
const CHART_COLORS = [C.cyan, C.green, C.amber, '#c38bff', '#ff7ac6', '#7ad7ff'];

const clock = (epoch) => {
  const d = new Date(epoch * 1000);
  const hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return Date.now() - d.getTime() > 20 * 3600 * 1000 ? `${d.toLocaleDateString([], { weekday: 'short' })} ${hm}` : hm;
};

const view = {
  id: 'devices', label: 'DEVICES', icon: '◈',
  devices: new Map(),
  kind: 'all', q: '', sort: 'last_seen', favOnly: false,
  openKey: null,
  visible: false,

  init(root) {
    this.root = root;
    root.innerHTML = `
      <div class="view-head"><h1>DEVICES</h1><span class="view-sub">every transmitter AETHER has decoded · one row per device, updated live · click for history</span>
        <span class="grow"></span><span class="dev-count dim"></span></div>
      <div class="toolbar">
        <div class="seg kind-seg">${FILTER_KINDS.map((k) => `<button data-k="${k}" class="${k === 'all' ? 'on' : ''}" title="${esc(k === 'all' ? 'Every device heard' : k === 'vehicles' ? 'Tire-pressure sensors grouped into cars, with when each was here' : KIND_HELP[k] || '')}">${k === 'all' ? 'ALL' : k === 'vehicles' ? '🚗 VEHICLES' : (KIND_ICON[k] + ' ' + KIND_LABEL[k])}</button>`).join('')}</div>
        <input class="search" placeholder="search model, id, label…">
        <label class="mini-check"><input type="checkbox" class="fav-only"> ★ ONLY</label>
        <span class="grow"></span>
        <span class="dim">SORT</span>
        <select class="sort-sel">
          <option value="last_seen">last seen</option>
          <option value="count">count</option>
          <option value="first_seen">first seen</option>
        </select>
      </div>
      <div class="cat-strip"></div>
      <div class="panel veh-panel hidden"></div>
      <div class="panel table-panel">
        <table class="grid-table dev-table">
          <thead><tr><th></th><th>WHAT IS IT</th><th>DEVICE</th><th>ID / KEY</th><th title="When AETHER first heard it">FIRST SEEN</th><th>LAST SEEN</th><th class="num" title="Times heard">HEARD</th><th>MHz</th><th title="Signal strength (rtl_433 dB)">SIGNAL</th><th>LAST READING</th></tr></thead>
          <tbody></tbody>
        </table>
        <div class="empty dev-empty hidden"></div>
      </div>
      <aside class="drawer hidden">
        <div class="drawer-head"><span class="drawer-title"></span><span class="grow"></span><button class="icon-btn d-close" title="Close (Esc)">✕</button></div>
        <div class="drawer-body"></div>
      </aside>`;

    root.querySelectorAll('.kind-seg button').forEach((b) => b.addEventListener('click', () => this.setKind(b.dataset.k)));
    root.querySelector('.dev-empty').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-k]');
      if (b) this.setKind('all');
    });
    $('.search', root).addEventListener('input', debounce((e) => { this.q = e.target.value.trim(); if (this.kind === 'vehicles') this.renderVehicles(); else this.load(); }, 250));
    $('.sort-sel', root).addEventListener('change', (e) => { this.sort = e.target.value; this.load(); });
    $('.fav-only', root).addEventListener('change', (e) => { this.favOnly = e.target.checked; this.render(); });
    $('.d-close', root).addEventListener('click', () => this.closeDrawer());
    document.addEventListener('aether-escape', () => { if (this.visible) this.closeDrawer(); });

    root.querySelector('tbody').addEventListener('click', (e) => {
      const tr = e.target.closest('tr[data-key]');
      if (!tr) return;
      const key = tr.dataset.key;
      if (e.target.closest('.star')) { this.toggleFav(key); return; }
      location.hash = '#devices/' + encodeURIComponent(key);
    });

    const rerender = throttle(() => { if (this.visible) this.render(); }, 1000);
    // not while the browser tab is in the background: it's reloaded when the tab comes back
    const refreshVehicles = throttle(() => { if (this.visible && !document.hidden && this.kind === 'vehicles' && !this.veh.editing) this.loadVehicles(); }, 15000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden && this.visible && this.kind === 'vehicles' && !this.veh.editing) this.loadVehicles(); });
    const vehPanel = $('.veh-panel', root);
    this.veh.tip = document.createElement('div');
    this.veh.tip.className = 'veh-tip';
    this.veh.tip.hidden = true;
    document.body.appendChild(this.veh.tip);
    vehPanel.addEventListener('mousemove', (e) => this.tlHover(e));
    vehPanel.addEventListener('mouseleave', () => { this.veh.tip.hidden = true; });
    let lastW = 0;
    new ResizeObserver(() => {
      const w = vehPanel.clientWidth;
      if (w && w !== lastW) { lastW = w; this.drawTimelines(); }
    }).observe(vehPanel);
    on('device', (d) => {
      if (!d || !d.key) return;
      if ((d.profile || {}).category === 'tpms') refreshVehicles();
      const isNew = !this.devices.has(d.key);
      this.devices.set(d.key, { ...this.devices.get(d.key), ...d, _flash: Date.now() });
      if (isNew && this.visible) this.render(); else rerender();
      if (this.openKey === d.key) this.refreshDrawerLive(d);
    });
    on('event', (ev) => {
      if (this.openKey && ev.device_key === this.openKey) {
        const list = $('.d-events', this.root);
        if (list) list.insertAdjacentHTML('afterbegin', eventRowHtml(ev, { flash: true }));
      }
    });
    window.addEventListener('hashchange', () => this.routeDrawer());
    setInterval(() => { if (this.visible) this.updateAges(); }, 5000);
  },

  setKind(k, reload = true) {
    this.kind = FILTER_KINDS.includes(k) ? k : 'all';
    this.root.querySelectorAll('.kind-seg button').forEach((x) => x.classList.toggle('on', x.dataset.k === this.kind));
    if (reload) this.load();
  },

  show() {
    this.visible = true;
    const k = parseHash().query.get('kind');
    if (k) this.setKind(k, false);
    this.load().then(() => this.routeDrawer());
  },
  onRoute() {
    const k = parseHash().query.get('kind');
    if (k && k !== this.kind) this.setKind(k);
  },
  hide() { this.visible = false; },

  async load() {
    if (this.kind === 'vehicles') return this.loadVehicles();
    $('.veh-panel', this.root).classList.add('hidden');
    $('.table-panel', this.root).classList.remove('hidden');
    try {
      const list = await get('/api/devices' + qs({ kind: this.kind === 'all' ? '' : this.kind, q: this.q, sort: this.sort }), { quiet: true });
      this.devices = new Map((list || []).map((d) => [d.key, d]));
      this.render();
    } catch { /* ignore */ }
  },

  matches(d) {
    if (this.kind !== 'all' && d.kind !== this.kind) return false;
    if (this.favOnly && !d.favorite) return false;
    if (this.cat && (d.profile || {}).category !== this.cat) return false;
    if (this.q) {
      const p = d.profile || {};
      const hay = `${d.key} ${d.model} ${d.label} ${d.summary} ${d.notes} ${p.title} ${p.category_label} ${p.operator || ''} ${p.n_number || ''}`.toLowerCase();
      if (!hay.includes(this.q.toLowerCase())) return false;
    }
    return true;
  },

  sorted() {
    const arr = [...this.devices.values()].filter((d) => this.matches(d));
    const k = this.sort;
    arr.sort((a, b) => {
      if (!!b.favorite !== !!a.favorite) return b.favorite ? 1 : -1;
      if (k === 'count') return (b.count || 0) - (a.count || 0);
      const ta = Date.parse(a[k]) || 0, tb = Date.parse(b[k]) || 0;
      return k === 'first_seen' ? ta - tb : tb - ta;
    });
    return arr;
  },

  render() {
    if (this.kind === 'vehicles') return;
    this.renderCats();
    const arr = this.sorted();
    const tb = this.root.querySelector('tbody');
    const now = Date.now();
    tb.innerHTML = arr.map((d) => {
      const idPart = shortId(d);
      return `<tr data-key="${esc(d.key)}" class="${d._flash && now - d._flash < 1500 ? 'flash' : ''} ${this.openKey === d.key ? 'sel' : ''}">
        <td><span class="star ${d.favorite ? 'on' : ''}" title="Favorite">${d.favorite ? '★' : '☆'}</span></td>
        <td class="what" title="${esc((d.profile || {}).description || '')}">${whatHtml(d)}</td>
        <td class="dev-name">${nameHtml(d)}</td>
        <td class="mono dim" title="${esc(d.key)}">${esc(idPart)}</td>
        <td class="dim" title="${esc(fmtDateTime(d.first_seen))}">${now - (parseTs(d.first_seen) || 0) < NEW_MS ? '<span class="new-badge">NEW</span> ' : ''}${esc(fmtDateTime(d.first_seen))}</td>
        <td class="age" data-ts="${esc(d.last_seen)}">${ago(d.last_seen)}</td>
        <td class="num">${fmtInt(d.count)}</td>
        <td class="mono">${d.last_freq_hz ? fmtMHz(d.last_freq_hz) : '—'}</td>
        <td>${rssiBar(d.last_rssi)}</td>
        <td class="sum" title="${esc(d.summary)}">${esc(d.summary || '')}</td>
      </tr>`;
    }).join('');
    const empty = $('.dev-empty', this.root);
    empty.classList.toggle('hidden', arr.length > 0);
    if (!arr.length) {
      empty.innerHTML = this.devices.size || this.kind !== 'all' || this.q || this.favOnly
        ? `No devices match this filter. <button class="btn btn-xs" data-k="all">SHOW ALL</button>`
        : `No devices yet — start <a href="#ops">Device Sniffer</a> (sensors), <a href="#ops">Utility Meters</a>, or <a href="#roam">Roam</a>. Every transmitter that gets decoded shows up here.`;
    }
    $('.dev-count', this.root).textContent = `${arr.length} shown · ${this.devices.size} loaded`;
  },

  renderCats() {
    const counts = new Map();
    for (const d of this.devices.values()) {
      const p = d.profile || {};
      if (!p.category) continue;
      const c = counts.get(p.category) || { n: 0, label: p.category_label, icon: p.icon };
      c.n++; counts.set(p.category, c);
    }
    const el = $('.cat-strip', this.root);
    if (counts.size < 2) { el.innerHTML = ''; return; }
    el.innerHTML = `<span class="dim">TYPE</span> <button class="cat ${!this.cat ? 'on' : ''}" data-cat="">all</button>` +
      [...counts.entries()].sort((a, b) => b[1].n - a[1].n).map(([k, c]) =>
        `<button class="cat ${this.cat === k ? 'on' : ''}" data-cat="${esc(k)}">${esc(c.icon || '')} ${esc(c.label)} <b>${c.n}</b></button>`).join('');
    el.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { this.cat = b.dataset.cat || null; this.render(); }));
  },

  // ---------------------------------------------------------------- vehicles (TPMS)

  veh: { hours: 48, filter: 'all', showHidden: false, list: [], editing: false, helpOpen: null, pick: {}, cam: null },

  async loadVehicles() {
    $('.table-panel', this.root).classList.add('hidden');
    const el = $('.veh-panel', this.root);
    el.classList.remove('hidden');
    $('.cat-strip', this.root).innerHTML = '';
    try {
      const [list, cam] = await Promise.all([
        get('/api/vehicles' + qs({ hours: this.veh.hours }), { quiet: true }),
        get('/api/camera', { quiet: true }).catch(() => null)]);
      this.veh.list = list || [];
      this.veh.cam = cam;
    } catch { /* ignore */ }
    this.renderVehicles();
  },

  async vehAction(promise) {
    try { const list = await promise; if (Array.isArray(list)) this.veh.list = list; } catch { /* toast */ }
    this.veh.editing = false;
    this.renderVehicles();
  },

  renderVehicles() {
    const el = $('.veh-panel', this.root);
    const V = this.veh;
    const all = V.list;
    const q = (this.q || '').toLowerCase();
    const shown = all.filter((v) => {
      if (v.hidden && !V.showHidden) return false;
      if (V.filter === 'mine' && !v.mine) return false;
      if (V.filter === 'here' && v.now !== 'here') return false;
      if (V.filter === 'regular' && !['resident', 'regular'].includes(v.role)) return false;
      if (V.filter === 'passing' && v.role !== 'passing') return false;
      if (V.filter === 'camera' && !(v.camera && v.camera.hits)) return false;
      if (q && !`${v.name || ''} ${v.make_hint} ${v.model} ${v.vehicle_id} ${v.tires.map((t) => t.id).join(' ')} ${v.notes || ''}`.toLowerCase().includes(q)) return false;
      return true;
    });
    const nHidden = all.filter((v) => v.hidden).length;
    const nMine = all.filter((v) => v.mine).length;
    if (V.helpOpen === null) V.helpOpen = nMine === 0;
    $('.dev-count', this.root).textContent = `${shown.length} of ${all.length} vehicles`;
    const F = [['all', 'ALL'], ['mine', '★ MINE'], ['here', 'HERE NOW'], ['regular', 'REGULARS'], ['passing', 'PASSING'],
      ...(V.cam?.configured ? [['camera', '📷 ON CAMERA']] : [])];
    const cam = V.cam;
    const camLine = !cam?.configured ? '' : cam.ok === false
      ? `<span class="warn-text" title="${esc(cam.error || '')}">📷 Frigate unreachable</span>`
      : cam.last_sync ? `<span class="dim" title="${fmtInt(cam.events)} car detections copied from Frigate">📷 Frigate synced ${ago(new Date(cam.last_sync * 1000).toISOString())}</span>` : '<span class="dim">📷 connecting to Frigate…</span>';
    const H = [[12, '12H'], [48, '48H'], [168, '7D']];
    el.innerHTML = `
      <div class="veh-bar">
        <div class="seg seg-xs veh-filter">${F.map(([k, l]) => `<button data-f="${k}" class="${V.filter === k ? 'on' : ''}">${l}</button>`).join('')}</div>
        <span class="dim">TIMELINE</span>
        <div class="seg seg-xs veh-hours">${H.map(([h, l]) => `<button data-h="${h}" class="${V.hours === h ? 'on' : ''}">${l}</button>`).join('')}</div>
        ${nHidden ? `<label class="mini-check"><input type="checkbox" class="veh-showhidden" ${V.showHidden ? 'checked' : ''}> show ${nHidden} hidden</label>` : ''}
        <span class="grow"></span>
        ${camLine}
        <button class="btn btn-xs veh-help-btn">${V.helpOpen ? 'HIDE HELP' : 'WHICH CAR IS MINE?'}</button>
      </div>
      ${V.helpOpen ? `<div class="veh-intro">
        <p>Every car sold in the US since 2007 has a tire-pressure (TPMS) sensor in each wheel that broadcasts its own ID on 315 MHz (some on 433). Sensors of one car have near-consecutive IDs and are heard at the same moments, so AETHER groups them into a car. The bar under each car shows when it was <span class="lg lg-here">here</span>, <span class="lg lg-warm">here with warm tires</span> (just driven), <span class="lg lg-away">not heard while AETHER was listening</span>, and blank where AETHER was not listening on that band.</p>
        <p><b>To find your own car:</b> look at the cars that are <i>here now</i>, then drive yours away for at least 30 minutes while Roam or the Device Sniffer runs on 315 MHz. When you're back, the car whose bar has a gap at exactly that time, ending in a warm-tire mark, is yours. Click ☆ to mark it as yours and ✎ to name it. A car on the far side of yours often has one tire hidden behind its body, so seeing 3 of 4 tires is normal; if a tire landed in the wrong car, move it with its ⇄ menu.</p>
        <p class="dim">The full Roam playlist only listens on 315 MHz for 90 s every cycle (about every 18 min), so the bar has that resolution. Focusing on cars listens continuously, so a car leaving or arriving shows up within a minute or two.
          ${state.status?.roam?.focus?.id === 'cars' ? '<b class="ok">Focused on cars now.</b>' : '<button class="btn btn-xs btn-amber veh-focus">◎ FOCUS ON CARS</button>'}</p>
      </div>` : ''}
      ${shown.length ? shown.map((v) => this.vehCardHtml(v, all)).join('') : `<div class="empty">${all.length ? 'No vehicles match this filter.' : 'No tire sensors heard yet. Run the Device Sniffer on 315 MHz (US cars) or 433 MHz, ideally near a road.'}</div>`}`;
    this.bindVehicles(el);
    V.tip.hidden = true;
    this.drawTimelines();
  },

  vehCardHtml(v, all) {
    const title = v.name || v.make_hint || v.model;
    const roleChip = { resident: 'chip-ok', regular: '', passing: '', visitor: '', old: '' }[v.role] ?? '';
    const ROLE = { resident: 'RESIDENT', regular: 'REGULAR', passing: 'PASSING', visitor: 'VISITOR', old: 'NOT RECENT' };
    const nowChip = v.now === 'here' ? '<span class="chip chip-ok">HERE NOW</span>' : v.now === 'away' ? '<span class="chip">AWAY</span>' : '';
    const GROUP = { id: 'grouped by sensor IDs', timing: 'grouped by IDs and matching timing', single: 'single sensor', you: 'grouped by you' };
    const missing = v.tires_heard < 4 && v.role !== 'passing'
      ? ` <span class="dim" title="The missing tire may be on the side facing away from the antenna (the car's body blocks it), have a different sensor model, or be a tire without a sensor. It may also have been grouped as a separate car: see the suggestion below, or move it with ⇄.">(why?)</span>` : '';
    const others = all.filter((o) => o.vehicle_id !== v.vehicle_id && o.model === v.model);
    const moveOpts = (t) => `<option value="">⇄</option>` + others.map((o) => `<option value="${esc(o.vehicle_id)}">to ${esc(o.name || o.make_hint)} (${esc(o.tires.map((x) => x.id).join(', ') || 'empty')})</option>`).join('') +
      (v.tires.length > 1 ? `<option value="__new">to a car of its own</option>` : '');
    return `
      <div class="veh ${v.low_tire ? 'veh-low' : ''} ${v.mine ? 'veh-mine' : ''} ${v.hidden ? 'veh-hidden' : ''}" data-vid="${esc(v.vehicle_id)}">
        <div class="veh-head">
          <button class="icon-btn veh-star ${v.mine ? 'on' : ''}" title="${v.mine ? 'Marked as yours' : 'Mark as one of your cars'}">${v.mine ? '★' : '☆'}</button>
          <span class="veh-icon">🚗</span>
          <span class="veh-name"><b>${esc(title)}</b>${v.name ? ` <span class="dim">${esc(v.make_hint)}</span>` : ''}</span>
          <button class="icon-btn veh-rename" title="Name this car">✎</button>
          <span class="dim mono small">${esc(v.band ? v.band + ' MHz' : '')}</span>
          <span class="grow"></span>
          ${v.low_tire ? '<span class="chip chip-amber">LOW TIRE</span>' : ''}
          ${v.heavy ? '<span class="chip" title="Over 50 psi. Heavy-duty pickups, vans and RVs run 60–80 psi, so this is normal for them; no car tire holds that much.">HEAVY DUTY</span>' : ''}
          ${nowChip}<span class="chip ${roleChip}">${ROLE[v.role] || ''}</span>
          <span class="dim" title="First heard ${esc(fmtDateTime(v.first_seen))}">last ${ago(v.last_seen)}</span>
          <select class="veh-menu" title="More">
            <option value="">⋯</option>
            <option value="hide">${v.hidden ? 'Unhide' : 'Hide this car'}</option>
            <option value="calibrate">Match pressures to the car's dashboard…</option>
            ${v.psi_scale ? '<option value="uncalibrate">Undo pressure calibration</option>' : ''}
            ${v.pinned ? '<option value="reset">Forget name and grouping</option>' : ''}
          </select>
        </div>
        <div class="veh-verdict dim">${esc(v.verdict)} · ${v.tires_heard} of 4 tires heard${missing} · ${GROUP[v.grouped_by] || ''}</div>
        ${this.vehTimelineHtml(v)}
        ${this.vehChangesHtml(v)}
        <div class="tires">${v.tires.map((t) => `
          <div class="tire ${t.low ? 'low' : ''} ${t.heavy ? 'heavy' : ''}" title="Sensor ${esc(t.id)} · heard ${t.count}× in all · ${t.heard_in_range} in this timeline${t.bad_reads ? ` · ${t.bad_reads} garbled ${t.bad_reads === 1 ? 'decode' : 'decodes'} ignored (${esc(t.bad_why)})` : ''}">
            <a class="tire-main" href="#devices/${encodeURIComponent(t.key)}">
              <span class="psi">${t.psi == null ? '—' : t.psi.toFixed(1)}</span><span class="u">psi</span>
              <span class="dim">${t.temperature_C == null ? '' : Math.round(t.temperature_C * 9 / 5 + 32) + '°F'}</span>
              <span class="mono dim tid">${esc(t.id)} · ${ago(t.last_seen)}</span></a>
            ${others.length || v.tires.length > 1 ? `<select class="tire-move" data-key="${esc(t.key)}" title="Move this tire to another car">${moveOpts(t)}</select>` : ''}
          </div>`).join('')}</div>
        ${this.vehCameraHtml(v)}
        ${v.psi_doubt ? `<div class="veh-cand"><span>Every tire reads about the same low pressure. That is far likelier a decoder scale that doesn't fit this sensor than ${v.tires_heard} low tires. If this is your car, enter what its dashboard shows.</span>
          <button class="btn btn-xs veh-calibrate">MATCH DASHBOARD</button></div>` : ''}
        ${v.psi_scale ? `<div class="veh-notes dim">Pressures scaled ×${v.psi_scale.toFixed(2)} to match your dashboard reading.</div>` : ''}
        ${(v.candidates || []).map((c) => `<div class="veh-cand"><span>Possibly another of its tires: <span class="mono">${esc(c.id)}</span>, heard at the same times ${Math.round(c.together * 100)}% of the time</span>
          <button class="btn btn-xs veh-add" data-key="${esc(c.key)}">ADD TO THIS CAR</button></div>`).join('')}
        ${v.notes ? `<div class="veh-notes dim">${esc(v.notes)}</div>` : ''}
      </div>`;
  },

  // The presence bar is a canvas: ~200 cells per car as DOM elements made tens of thousands of nodes.
  vehTimelineHtml(v) {
    const { since, until } = v.range;
    const span = until - since;
    const pct = (t) => ((t - since) / span * 100).toFixed(3);
    // axis: a tick every 3 h (12 h for a week), labelled with the local time
    const step = (span > 3 * 86400 ? 12 : span > 86400 ? 6 : 3) * 3600;
    const d0 = new Date(since * 1000); d0.setMinutes(0, 0, 0);
    let t = d0.getTime() / 1000;
    while (t < since || new Date(t * 1000).getHours() % (step / 3600)) t += 3600;
    const ticks = [];
    for (; t < until; t += step) {
      const d = new Date(t * 1000);
      const lbl = d.getHours() === 0 ? d.toLocaleDateString([], { weekday: 'short' }) : String(d.getHours()).padStart(2, '0') + 'h';
      ticks.push(`<span style="left:${pct(t)}%">${lbl}</span>`);
    }
    return `<div class="veh-tl"><canvas></canvas></div><div class="veh-axis">${ticks.join('')}<span class="now" style="left:100%">now</span></div>`;
  },

  // cell class: before the car was first heard, "not heard" is no news, so it is drawn faintly
  tlClass(v, c, i) {
    if (v._first === undefined) v._first = v.timeline.findIndex((x) => x.state === 'here');
    return c.state === 'here' ? (c.warm || c.moving ? 'warm' : 'here') : c.state === 'away' && (v._first < 0 || i < v._first) ? 'pre' : c.state;
  },

  drawTimelines() {
    const css = getComputedStyle(document.documentElement);
    const COL = {
      here: css.getPropertyValue('--green-d').trim() || '#1f9e66', warm: css.getPropertyValue('--amber').trim() || '#ffb020',
      away: 'rgba(255,77,94,.45)', pre: 'rgba(255,77,94,.12)', unknown: 'rgba(255,255,255,.12)',
    };
    const dpr = window.devicePixelRatio || 1;
    const byId = new Map(this.veh.list.map((v) => [v.vehicle_id, v]));
    this.root.querySelectorAll('.veh-panel .veh').forEach((card) => {
      const v = byId.get(card.dataset.vid);
      const cv = card.querySelector('.veh-tl canvas');
      if (!v || !cv) return;
      const w = cv.clientWidth, h = cv.clientHeight;
      if (!w || !h) return;
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      const g = cv.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      const { since, until } = v.range;
      const k = w / (until - since);
      const minW = Math.max(2, w * 0.0015);
      v.timeline.forEach((c, i) => {
        g.fillStyle = COL[this.tlClass(v, c, i)] || COL.unknown;
        g.fillRect((c.s - since) * k, 0, Math.max(minW, (c.e - c.s) * k), h);
      });
    });
  },

  tlHover(e) {
    const tip = this.veh.tip;
    const cv = e.target.closest?.('.veh-tl canvas');
    const v = cv && this.veh.list.find((x) => x.vehicle_id === cv.closest('.veh').dataset.vid);
    if (!v) { tip.hidden = true; return; }
    const r = cv.getBoundingClientRect();
    const { since, until } = v.range;
    const t = since + (e.clientX - r.left) / r.width * (until - since);
    const slack = 3 / r.width * (until - since); // 3 px either side, so thin cells are easy to hit
    let best = -1, bestD = Infinity;
    v.timeline.forEach((c, i) => {
      const d = t < c.s ? c.s - t : t > c.e ? t - c.e : 0;
      if (d <= slack && d < bestD) { best = i; bestD = d; }
    });
    if (best < 0) { tip.hidden = true; return; }
    const c = v.timeline[best];
    const what = c.state === 'here' ? `here (${c.n} transmission${c.n === 1 ? '' : 's'})${c.warm ? ', tires warmer than the other parked cars: just driven' : ''}${c.moving ? ', sensor reports moving' : ''}`
      : c.state === 'away' ? 'not heard while listening' : 'listening too briefly to tell';
    tip.textContent = `${clock(c.s)}–${clock(c.e)}: ${what}`;
    tip.hidden = false;
    tip.style.left = Math.min(e.clientX + 12, window.innerWidth - tip.offsetWidth - 8) + 'px';
    tip.style.top = (e.clientY + 16) + 'px';
  },

  // Frigate photos of the car that was on camera when this car's sensors arrived, left or drove by
  vehCameraHtml(v) {
    const cm = v.camera;
    if (!cm) return '';
    const odds = (p) => (p >= 0.2 ? 'easily by chance' : `by chance: 1 in ${fmtInt(Math.round(1 / Math.max(p, 1e-9)))}`);
    const PASSES = (n) => `${n} ${n === 1 ? 'pass' : 'passes'}`;
    if (!cm.hits && !cm.photo) {
      return `<div class="veh-cam veh-cam-none dim">📷 ${cm.passes
        ? `No car on camera at any of its ${PASSES(cm.passes)} (arriving, leaving or driving by while AETHER listened). It may not pass a camera.`
        : 'No camera match yet: AETHER hasn\'t heard it arrive, leave or drive by while listening on its band.'}</div>`;
    }
    const LEVEL = { confirmed: ['chip-ok', '✓ CONFIRMED'], strong: ['chip-ok', 'STRONG MATCH'], likely: ['', 'LIKELY MATCH'], possible: ['', 'POSSIBLE MATCH'], none: ['', 'NO MATCH'] };
    const [lcls, ltxt] = LEVEL[cm.level] || LEVEL.none;
    const pickId = this.veh.pick[v.vehicle_id];
    const main = cm.photo || cm.candidates.find((c) => c.id === pickId) || cm.best;
    const base = (this.veh.cam?.url || '').replace(/\/$/, '');
    const link = (id) => (base ? `${base}/explore?event_id=${encodeURIComponent(id)}` : `/api/camera/${encodeURIComponent(id)}.jpg`);
    const when = (c) => `${c.camera} · ${clock(c.time)}${c.kind ? ` · ${c.kind}` : ''}`;
    const others = cm.candidates.filter((c) => c.id !== main?.id);
    const help = cm.photo
      ? 'You confirmed this photo.'
      : `Seen on camera at ${cm.hits} of its ${PASSES(cm.passes)} (${odds(cm.chance)}). Are the photos the same car?`;
    return `<div class="veh-cam">
      ${main ? `<a class="veh-cam-main" href="${esc(link(main.id))}" target="_blank" rel="noopener" title="Open in Frigate">
        <img src="/api/camera/${encodeURIComponent(main.id)}.jpg" alt="" loading="lazy"><span class="veh-cam-cap">${esc(when(main))}</span></a>` : ''}
      <div class="veh-cam-info">
        <div><span class="chip ${lcls}">📷 ${ltxt}</span></div>
        <div class="small">${esc(help)}</div>
        ${main?.shared ? `<div class="small warn-text">${main.shared} other sensor ${main.shared === 1 ? 'group was' : 'groups were'} heard at that same moment, so this photo may show ${main.shared === 1 ? 'that' : 'one of those'} car${main.shared === 1 ? '' : 's'} instead (or they are all this car, decoded more than one way).</div>` : ''}
        ${main ? `<div class="veh-cam-acts">
          ${cm.photo ? '<button class="btn btn-xs veh-cam-undo">UNDO CONFIRM</button>'
            : `<button class="btn btn-xs btn-primary veh-cam-yes" data-id="${esc(main.id)}">✓ THIS IS IT</button>`}
          <button class="btn btn-xs veh-cam-no" data-id="${esc(main.id)}" title="Never suggest this photo for this car again">✗ NOT THIS CAR</button>
        </div>` : ''}
        ${others.length ? `<div class="veh-cam-strip">${others.map((c) => `<button class="veh-cam-thumb" data-id="${esc(c.id)}" title="${esc(when(c))}${c.shared ? ` · also matches ${c.shared} other sensor group(s)` : ''} · click to compare">
          <img src="/api/camera/${encodeURIComponent(c.id)}.jpg" alt="" loading="lazy"></button>`).join('')}</div>` : ''}
        ${cm.rejected ? `<div class="small dim">${cm.rejected} photo${cm.rejected === 1 ? '' : 's'} rejected by you</div>` : ''}
      </div>
    </div>`;
  },

  vehChangesHtml(v) {
    const ch = (v.changes || []).slice(-6).reverse();
    if (!ch.length) return '';
    return `<div class="veh-changes">${ch.map((c) => {
      const when = `${clock(c.after)}–${clock(c.before)}`;
      const maybe = c.sure === false ? ' <span class="dim">(maybe: missed only one short listen)</span>' : '';
      return c.type === 'left'
        ? `<span class="vc vc-left">↗ left ${esc(when)}${maybe}</span>`
        : `<span class="vc vc-arr">↙ arrived ${esc(when)}${c.warm ? ' <b class="warm-tag">warm tires</b>' : ''}</span>`;
    }).join('')}</div>`;
  },

  bindVehicles(el) {
    const V = this.veh;
    const vid = (node) => node.closest('.veh')?.dataset.vid;
    const patchVeh = (id, body) => this.vehAction(patch('/api/vehicles/' + encodeURIComponent(id) + qs({ hours: V.hours }), body));
    el.querySelectorAll('.veh-filter button').forEach((b) => b.addEventListener('click', () => { V.filter = b.dataset.f; this.renderVehicles(); }));
    el.querySelectorAll('.veh-hours button').forEach((b) => b.addEventListener('click', () => { V.hours = +b.dataset.h; this.loadVehicles(); }));
    el.querySelector('.veh-showhidden')?.addEventListener('change', (e) => { V.showHidden = e.target.checked; this.renderVehicles(); });
    el.querySelector('.veh-help-btn').addEventListener('click', () => { V.helpOpen = !V.helpOpen; this.renderVehicles(); });
    el.querySelector('.veh-focus')?.addEventListener('click', async () => {
      try { await roamFocus('cars'); toast('Focused on cars until further notice. End it from the strip at the top.', 'info', 6000); } catch { /* api toasts */ }
      this.renderVehicles();
    });
    el.querySelectorAll('.veh-star').forEach((b) => b.addEventListener('click', () => {
      const v = V.list.find((x) => x.vehicle_id === vid(b));
      if (v) patchVeh(v.vehicle_id, { mine: !v.mine });
    }));
    el.querySelectorAll('.veh-rename').forEach((b) => b.addEventListener('click', () => {
      const v = V.list.find((x) => x.vehicle_id === vid(b));
      const box = b.closest('.veh-head').querySelector('.veh-name');
      V.editing = true;
      box.innerHTML = `<input class="veh-name-in" maxlength="60" placeholder="e.g. My Corolla" value="${esc(v.name || '')}">`;
      const inp = box.querySelector('input');
      inp.focus(); inp.select();
      let done = false;
      const finish = (save) => {
        if (done) return; done = true;
        if (save && inp.value.trim() !== (v.name || '')) patchVeh(v.vehicle_id, { name: inp.value.trim() || null });
        else { V.editing = false; this.renderVehicles(); }
      };
      inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') finish(true); if (e.key === 'Escape') { e.stopPropagation(); finish(false); } });
      inp.addEventListener('blur', () => finish(true));
    }));
    const calibrate = (v) => {
      const ans = window.prompt(`What does the car's own display show for its tires right now (psi, the average if they differ)?\nAETHER will scale this car's ${v.tires_heard} sensor${v.tires_heard === 1 ? '' : 's'} to match.`, '');
      const n = parseFloat(ans);
      if (ans === null) { this.renderVehicles(); return; }
      if (!(n > 5 && n < 150)) { toast('Enter a pressure in psi, like 35', 'warn'); this.renderVehicles(); return; }
      patchVeh(v.vehicle_id, { dash_psi: n });
    };
    el.querySelectorAll('.veh-calibrate').forEach((b) => b.addEventListener('click', () => calibrate(V.list.find((x) => x.vehicle_id === vid(b)))));
    el.querySelectorAll('.veh-menu').forEach((s) => s.addEventListener('change', () => {
      const v = V.list.find((x) => x.vehicle_id === vid(s));
      if (s.value === 'hide') patchVeh(v.vehicle_id, { hidden: !v.hidden });
      else if (s.value === 'calibrate') calibrate(v);
      else if (s.value === 'uncalibrate') patchVeh(v.vehicle_id, { dash_psi: null });
      else if (s.value === 'reset') this.vehAction(del('/api/vehicles/' + encodeURIComponent(v.vehicle_id) + qs({ hours: V.hours })));
    }));
    el.querySelectorAll('.tire-move').forEach((s) => {
      s.addEventListener('click', (e) => e.stopPropagation());
      s.addEventListener('change', () => {
        if (!s.value) return;
        this.vehAction(post('/api/vehicles/move' + qs({ hours: V.hours }), { sensor: s.dataset.key, to: s.value === '__new' ? null : s.value }));
      });
    });
    el.querySelectorAll('.veh-cam-thumb').forEach((b) => b.addEventListener('click', () => {
      V.pick[vid(b)] = b.dataset.id;
      this.renderVehicles();
    }));
    el.querySelectorAll('.veh-cam-yes').forEach((b) => b.addEventListener('click', () => patchVeh(vid(b), { photo: b.dataset.id })));
    el.querySelectorAll('.veh-cam-no').forEach((b) => b.addEventListener('click', () => {
      delete V.pick[vid(b)];
      patchVeh(vid(b), { photo_reject: b.dataset.id });
    }));
    el.querySelectorAll('.veh-cam-undo').forEach((b) => b.addEventListener('click', () => patchVeh(vid(b), { photo: null })));
    el.querySelectorAll('.veh-add').forEach((b) => b.addEventListener('click', () => {
      this.vehAction(post('/api/vehicles/move' + qs({ hours: V.hours }), { sensor: b.dataset.key, to: vid(b) }));
    }));
  },

  updateAges() {
    this.root.querySelectorAll('td.age').forEach((td) => { td.textContent = ago(td.dataset.ts); });
    const fs = $('.d-lastseen', this.root);
    if (fs) fs.textContent = ago(fs.dataset.ts);
  },

  async toggleFav(key) {
    const d = this.devices.get(key);
    if (!d) return;
    try {
      const nd = await patch('/api/devices/' + encodeURIComponent(key), { favorite: !d.favorite });
      this.devices.set(key, nd);
      this.render();
    } catch { /* toast */ }
  },

  routeDrawer() {
    if (!this.visible) return;
    const h = parseHash();
    if (h.id !== 'devices') return;
    const key = h.rest ? decodeURIComponent(h.rest) : null;
    if (key) this.openDrawer(key); else this.hideDrawerEl();
  },

  closeDrawer() {
    if (location.hash.startsWith('#devices/')) location.hash = '#devices';
    this.hideDrawerEl();
  },

  hideDrawerEl() {
    this.openKey = null;
    $('.drawer', this.root).classList.add('hidden');
    this.root.querySelectorAll('tr.sel').forEach((t) => t.classList.remove('sel'));
  },

  async openDrawer(key) {
    this.openKey = key;
    const dr = $('.drawer', this.root);
    dr.classList.remove('hidden');
    this.root.querySelectorAll('tbody tr').forEach((t) => t.classList.toggle('sel', t.dataset.key === key));
    const body = $('.drawer-body', dr);
    body.innerHTML = '<div class="empty">LOADING…</div>';
    let d, series;
    try {
      [d, series] = await Promise.all([
        get('/api/devices/' + encodeURIComponent(key)),
        get('/api/devices/' + encodeURIComponent(key) + '/series?hours=24').catch(() => ({ fields: {} })),
      ]);
    } catch {
      body.innerHTML = '<div class="empty">DEVICE NOT FOUND</div>';
      return;
    }
    if (this.openKey !== key) return;
    $('.drawer-title', dr).innerHTML = `${kindBadge(d.kind)} ${esc(d.label || (d.profile || {}).title || d.model || d.key)}`;
    const fields = Object.entries(series?.fields || {}).filter(([, pts]) => pts && pts.length);
    body.innerHTML = `
      ${identityHtml(d)}
      <div class="d-meta">
        <div><span class="k">KEY</span><span class="v mono">${esc(d.key)}</span></div>
        <div><span class="k">MODEL</span><span class="v">${esc(d.model || '—')}</span></div>
        <div><span class="k">FIRST SEEN</span><span class="v">${fmtDateTime(d.first_seen)}</span></div>
        <div><span class="k">LAST SEEN</span><span class="v d-lastseen" data-ts="${esc(d.last_seen)}">${ago(d.last_seen)}</span></div>
        <div><span class="k">INTERCEPTS</span><span class="v">${fmtInt(d.count)}</span></div>
        <div><span class="k">FREQ</span><span class="v">${d.last_freq_hz ? fmtMHz(d.last_freq_hz, 4) + ' MHz' : '—'}</span></div>
      </div>
      <form class="d-edit form-grid">
        <label>CODENAME / LABEL<input name="label" value="${esc(d.label || '')}" placeholder="e.g. BACKYARD THERMO"></label>
        <label>NOTES<textarea name="notes" rows="2" placeholder="observations…">${esc(d.notes || '')}</textarea></label>
        <div class="form-actions"><label class="mini-check"><input type="checkbox" name="favorite" ${d.favorite ? 'checked' : ''}> ★ FAVORITE</label>
          <span class="grow"></span><button class="btn btn-primary" type="submit">SAVE</button></div>
      </form>
      <div class="sec-title">WHAT IT SAID · LAST MESSAGE</div>
      <div class="d-gloss">${glossHtml(d.insight)}</div>
      ${intervalsHtml(d)}
      <details class="raw"><summary>RAW DECODE</summary><div class="d-fields">${fieldsHtml(d.last_data)}</div></details>
      <div class="sec-title">TELEMETRY · 24H</div>
      <div class="d-charts">${fields.length ? fields.map(([f], i) => `<canvas class="d-chart" data-f="${esc(f)}" data-c="${i}"></canvas>`).join('') : '<div class="empty small">No numeric history yet.</div>'}</div>
      <div class="sec-title">RECENT INTERCEPTS</div>
      <div class="ev-list compact">${EVENT_HEAD}<div class="d-events">${(d.recent || []).map((e) => eventRowHtml(e)).join('')}</div></div>`;

    body.querySelector('.d-edit').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = e.target;
      try {
        const nd = await patch('/api/devices/' + encodeURIComponent(key), {
          label: f.label.value.trim() || null, notes: f.notes.value, favorite: f.favorite.checked,
        });
        this.devices.set(key, nd);
        this.render();
        $('.drawer-title', dr).innerHTML = `${kindBadge(nd.kind)} ${esc(nd.label || nd.model || nd.key)}`;
        toast('Device updated');
      } catch { /* toast */ }
    });

    this._series = Object.fromEntries(fields);
    requestAnimationFrame(() => this.drawCharts());
  },

  drawCharts() {
    this.root.querySelectorAll('.d-chart').forEach((cv) => {
      const f = cv.dataset.f;
      timeChart(cv, this._series?.[f] || [], { color: CHART_COLORS[Number(cv.dataset.c) % CHART_COLORS.length], label: f.toUpperCase() });
    });
  },

  refreshDrawerLive(d) {
    const fs = $('.d-fields', this.root);
    if (fs) fs.innerHTML = fieldsHtml(d.last_data);
    const ls = $('.d-lastseen', this.root);
    if (ls) { ls.dataset.ts = d.last_seen; ls.textContent = ago(d.last_seen); }
    // append newest numeric values to charts
    if (this._series && d.last_data) {
      let changed = false;
      for (const [k, v] of Object.entries(d.last_data)) {
        if (typeof v === 'number' && this._series[k]) { this._series[k].push([d.last_seen, v]); changed = true; }
      }
      if (typeof d.last_rssi === 'number' && this._series.rssi) { this._series.rssi.push([d.last_seen, d.last_rssi]); changed = true; }
      if (changed) this.drawCharts();
    }
  },
};

function whatHtml(d) {
  const p = d.profile;
  if (!p) return kindBadge(d.kind);
  return `<span class="cat-ico">${esc(p.icon || '')}</span> ${esc(p.category_label || '')}`;
}

function nameHtml(d) {
  const p = d.profile || {};
  const title = p.title || d.model || '—';
  const extra = [p.operator, p.flight && p.flight !== title ? p.flight : null].filter(Boolean).join(' · ');
  const main = d.label ? `<b>${esc(d.label)}</b> <span class="dim">${esc(title)}</span>` : esc(title);
  return main + (extra ? ` <span class="dim">${esc(extra)}</span>` : '');
}

function fmtInterval(s) {
  if (s < 90) return `${Math.round(s)} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${(s / 3600).toFixed(1)} h`;
}

function identityHtml(d) {
  const p = d.profile || {}, ins = d.insight || {};
  const facts = [];
  if (p.n_number) facts.push(['REGISTRATION', p.n_number]);
  if (p.country) facts.push(['REGISTERED IN', p.country]);
  if (p.operator) facts.push(['OPERATOR', p.operator]);
  if (p.flight) facts.push(['FLIGHT', p.flight]);
  if (p.commodity) facts.push(['MEASURES', p.commodity.toUpperCase()]);
  if (ins.rhythm) facts.push(['REPORTS', `every ~${fmtInterval(ins.rhythm.median_s)}${ins.rhythm.regular ? ' (like clockwork)' : ' (irregular)'}`]);
  const ap = p.aprs;
  if (ap) {
    if (ap.packet_type) facts.push(['PACKET', ap.packet_type]);
    if (ap.object_name) facts.push(['OBJECT', ap.object_name]);
    if (ap.status) facts.push(['STATUS', ap.status]);
    if (ap.symbol) facts.push(['MAP SYMBOL', ap.symbol]);
    if (ap.equipment) facts.push(['RADIO / SOFTWARE', ap.equipment]);
    if (ap.altitude_ft != null) facts.push(['ALTITUDE', `${fmtInt(ap.altitude_ft)} ft`]);
    if (ap.station_info) facts.push(['STATION', ap.station_info]);
    if (ap.relayed) facts.push(['RELAYING', `${ap.relayed} (an internet packet re-broadcast on the air by this gateway)`]);
    const w = ap.weather;
    if (w) {
      const parts = [];
      if (w.temp_F != null) parts.push(`${w.temp_F}°F`);
      if (w.humidity != null) parts.push(`${w.humidity}% humidity`);
      if (w.wind_mph != null) parts.push(`wind ${w.wind_mph} mph${w.wind_dir_deg != null ? ' from ' + w.wind_dir_deg + '°' : ''}${w.gust_mph != null ? ', gusts ' + w.gust_mph : ''}`);
      if (w.pressure_hPa != null) parts.push(`${w.pressure_hPa.toFixed(1)} hPa`);
      if (w.rain_24h_in) parts.push(`${w.rain_24h_in}" rain (24 h)`);
      facts.push(['WEATHER', parts.join(' · ')]);
    }
    if (ap.comment) facts.push(['SAYS', ap.comment]);
  }
  if (ins.usage) {
    const u = ins.usage;
    facts.push(['USAGE WHILE WATCHED', u.delta === 0
      ? `register unchanged over ${fmtInterval(u.hours * 3600)}`
      : `+${fmtInt(u.delta)} over ${fmtInterval(u.hours * 3600)} (≈ ${u.per_hour} per hour)`]);
  }
  if (ins.proximity) facts.push(['DISTANCE', ins.proximity.label + (ins.snr_median != null ? ` (SNR ${ins.snr_median} dB)` : '')]);
  return `<div class="ident">
    <div class="ident-head"><span class="ident-ico">${esc(p.icon || '?')}</span>
      <div><div class="ident-cat">${esc(p.category_label || d.kind)}</div><div class="ident-title">${esc(p.title || d.model || d.key)}</div></div></div>
    ${p.description ? `<p class="ident-desc">${esc(p.description)}</p>` : ''}
    ${p.units_note ? `<p class="ident-desc dim">${esc(p.units_note)}</p>` : ''}
    ${p.protocol_desc ? `<p class="ident-proto dim" title="rtl_433 decoder that matched">Decoder: ${esc(p.protocol_desc)}</p>` : ''}
    ${ins.neighbours ? `<p class="ident-desc">🏢 <b>Installed together</b> with ${ins.neighbours.length} meter${ins.neighbours.length > 1 ? 's' : ''} whose serial is next to this one (${ins.neighbours.map((n) => `<a href="#devices/${encodeURIComponent(n.key)}">${esc(n.model)} #${n.serial}</a>`).join(', ')}). Consecutive serials usually mean a bank of meters on one building (apartments, condos) or a subdivision fitted on the same day.</p>` : ''}
    ${facts.length ? `<div class="d-meta">${facts.map(([k, v]) => `<div><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></div>`).join('')}</div>` : ''}
  </div>`;
}

const ID_KEYS = new Set(['serial', 'id', 'ert_type', 'icao', 'ID', 'EndpointID', 'ERTSerialNumber']);
function fmtVal(v, unit, key) {
  if (v == null) return '—';
  if (typeof v === 'number' && ID_KEYS.has(key)) return esc(String(v));
  if (typeof v === 'number') {
    const n = Math.abs(v) >= 1000 ? fmtInt(v) : String(Math.round(v * 100) / 100);
    if (unit === '°C') return `${n} °C <span class="dim">(${Math.round(v * 9 / 5 + 32)} °F)</span>`;
    if (unit === 'km/h') return `${n} km/h <span class="dim">(${Math.round(v / 1.609)} mph)</span>`;
    return esc(n) + (unit ? ' ' + esc(unit) : '');
  }
  return esc(typeof v === 'object' ? JSON.stringify(v) : String(v)) + (unit ? ' ' + esc(unit) : '');
}

function glossHtml(ins) {
  const f = (ins && ins.fields) || [];
  if (!f.length) return '<div class="empty small">—</div>';
  return f.map((x) => `<div class="gl"><span class="gl-k">${esc(x.label || x.key)}</span><span class="gl-v">${fmtVal(x.value, x.unit, x.key)}</span>
    ${x.description ? `<span class="gl-d">${esc(x.description)}</span>` : ''}</div>`).join('');
}

function intervalsHtml(d) {
  const iv = d.last_data?.meter?.intervals;
  if (!Array.isArray(iv) || !iv.length) return '';
  const vals = iv.slice().reverse(); // oldest first
  const max = Math.max(1, ...vals);
  const w = 300, h = 54, bw = w / vals.length;
  const bars = vals.map((v, i) => `<rect x="${(i * bw).toFixed(1)}" y="${(h - (v / max) * h).toFixed(1)}" width="${Math.max(1, bw - 1).toFixed(1)}" height="${((v / max) * h).toFixed(1)}"/>`).join('');
  return `<div class="sec-title">RECENT USAGE · ${vals.length} INTERVALS</div>
    <svg class="iv-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">${bars}</svg>
    <div class="dim small">${Math.min(...vals)}–${max} units per interval. Interval meters (IDM) send consumption for each recent interval (often 5 or 15 min), oldest on the left. Peaks show when power or water was being used.</div>`;
}

function shortId(d) {
  const parts = String(d.key || '').split(':');
  return parts.length > 2 ? parts.slice(2).join(':') : d.key;
}

function fieldsHtml(data) {
  if (!data || typeof data !== 'object') return '<div class="empty small">—</div>';
  return Object.entries(data).map(([k, v]) =>
    `<div class="fld"><span class="k">${esc(k)}</span><span class="v">${esc(typeof v === 'object' ? JSON.stringify(v) : v)}</span></div>`).join('');
}

export default view;
