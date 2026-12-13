// DEVICES: catalog of discovered emitters + detail drawer.
import { $, esc, ago, fmtMHz, fmtInt, fmtDateTime, kindBadge, rssiBar, debounce, throttle, KIND_ICON, KIND_HELP, parseHash, parseTs } from '../util.js';
import { on } from '../bus.js';
import { get, patch, qs } from '../api.js';
import { timeChart, C } from '../widgets/charts.js';
import { eventRowHtml, EVENT_HEAD } from '../widgets/eventrow.js';
import { toast } from '../widgets/toast.js';

const FILTER_KINDS = ['all', 'ism', 'meter', 'adsb', 'aprs', 'vehicles'];
const KIND_LABEL = { all: 'ALL', ism: 'SENSORS', meter: 'METERS', adsb: 'AIRCRAFT', aprs: 'HAM', vehicles: 'VEHICLES' };
const NEW_MS = 10 * 60 * 1000;
const CHART_COLORS = [C.cyan, C.green, C.amber, '#c38bff', '#ff7ac6', '#7ad7ff'];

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
        <div class="seg kind-seg">${FILTER_KINDS.map((k) => `<button data-k="${k}" class="${k === 'all' ? 'on' : ''}" title="${esc(k === 'all' ? 'Every device heard' : k === 'vehicles' ? 'Tire-pressure sensors grouped into cars' : KIND_HELP[k] || '')}">${k === 'all' ? 'ALL' : k === 'vehicles' ? '🚗 VEHICLES' : (KIND_ICON[k] + ' ' + KIND_LABEL[k])}</button>`).join('')}</div>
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
    $('.search', root).addEventListener('input', debounce((e) => { this.q = e.target.value.trim(); this.load(); }, 250));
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
    on('device', (d) => {
      if (!d || !d.key) return;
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

  async loadVehicles() {
    $('.table-panel', this.root).classList.add('hidden');
    const el = $('.veh-panel', this.root);
    el.classList.remove('hidden');
    $('.cat-strip', this.root).innerHTML = '';
    let list = [];
    try { list = await get('/api/vehicles', { quiet: true }) || []; } catch { /* ignore */ }
    $('.dev-count', this.root).textContent = `${list.length} vehicles`;
    el.innerHTML = `<div class="veh-intro dim">Since 2007, every car sold in the US has a tire-pressure (TPMS) sensor in each wheel. Each one broadcasts its own ID with pressure and temperature on 315 or 433 MHz while the car is moving. Sensors from the same car usually have consecutive IDs, so AETHER groups them. A car heard on several different occasions is probably parked or driven nearby; one heard once is most likely passing traffic.</div>` +
      (list.length ? list.map((v) => `
      <div class="veh ${v.low_tire ? 'veh-low' : ''}">
        <div class="veh-head"><span class="veh-icon">🚗</span><b>${esc(v.make_hint || v.model)}</b>
          <span class="dim mono">${esc(v.vehicle_id)}</span><span class="grow"></span>
          ${v.low_tire ? '<span class="chip chip-amber">LOW TIRE</span>' : ''}
          <span class="dim" title="${esc(fmtDateTime(v.first_seen))}">last ${ago(v.last_seen)}</span></div>
        <div class="veh-verdict dim">${esc(v.verdict)} · ${v.tires_heard} of 4 tires heard · ${v.sightings} visit${v.sightings === 1 ? "" : "s"}</div>
        <div class="tires">${v.tires.map((t) => `
          <a class="tire ${t.low ? 'low' : ''}" href="#devices/${encodeURIComponent(t.key)}" title="Sensor ${esc(t.id)} · heard ${t.count}×">
            <span class="psi">${t.psi == null ? '—' : t.psi.toFixed(1)}</span><span class="u">psi</span>
            <span class="dim">${t.temperature_C == null ? '' : Math.round(t.temperature_C * 9 / 5 + 32) + '°F'}</span>
            <span class="mono dim tid">${esc(t.id)}</span></a>`).join('')}</div>
      </div>`).join('') : '<div class="empty">No tire sensors heard yet. Run the Device Sniffer on 315 MHz (US cars) or 433 MHz, ideally near a road.</div>');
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
