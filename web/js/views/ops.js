// OVERVIEW (id "ops"): start here — guide, mission launcher, captured-so-far, live feed.
import { $, esc, fmtInt, parseTs, throttle, KIND_ICON, KIND_HELP } from '../util.js';
import { on } from '../bus.js';
import { get, startMission, stopMission, roamStart, roamStop } from '../api.js';
import { state } from '../store.js';
import { barChart } from '../widgets/charts.js';
import { eventRowHtml, EVENT_HEAD } from '../widgets/eventrow.js';
import { toast } from '../widgets/toast.js';
import { MISSIONS, MISSION_ORDER, ROAM_INFO, missionInfo, startHint } from '../missions.js';
import { focusPickerHtml, bindFocusPicker } from '../widgets/focus.js';

const MAX_FEED = 150;
const GUIDE_KEY = 'aether.guide.hidden';

// Where to go after starting a mission (only when it helps to watch it there).
const GO_AFTER = { spectrum: '#spectrum', sweep: '#sweep', investigate: '#sweep', adsb: '#map', aprs: '#map' };

// Default params when a launcher card's START is pressed.
const CARD_DEFAULTS = {
  spectrum: { rate: 2400000 },
  ism: { freq_mhz: 433.92 },
  meters: {},
  adsb: {},
  aprs: {},
  sweep: { start_mhz: 88, stop_mhz: 1000, bin_khz: 50, passes: 0 },
  investigate: { top_n: 5, dwell_s: 30 },
};

const CAPTURE_TILES = [
  { kind: 'ism', label: 'Sensors & gadgets', href: '#devices?kind=ism' },
  { kind: 'meter', label: 'Utility meters', href: '#devices?kind=meter' },
  { kind: 'adsb', label: 'Aircraft', href: '#devices?kind=adsb' },
  { kind: 'aprs', label: 'Ham stations', href: '#devices?kind=aprs' },
];

const view = {
  id: 'ops', label: 'OVERVIEW', icon: '◉',
  feed: [],
  stats: null,
  visible: false,

  init(root) {
    root.innerHTML = `
      <div class="view-head"><h1>OVERVIEW</h1><span class="view-sub">what's happening · start here</span>
        <span class="grow"></span><button class="btn btn-xs guide-show hidden">? HOW AETHER WORKS</button></div>

      <div class="panel guide">
        <div class="panel-title">HOW AETHER WORKS <span class="grow"></span><button class="icon-btn guide-hide" title="Hide this guide">✕ got it</button></div>
        <div class="guide-steps">
          <div class="guide-step"><div class="gs-n">1</div><div class="gs-body">
            <div class="gs-t">≋ Explore</div>
            <div class="gs-d">Open <b>Live Spectrum</b> to see a slice of the airwaves as a waterfall. Click a bright line to tune it, pick FM/AM to listen, or use the band guide and seek to wander.</div>
            <a class="btn btn-primary" href="#spectrum">OPEN LIVE SPECTRUM</a></div></div>
          <div class="guide-step"><div class="gs-n">2</div><div class="gs-body">
            <div class="gs-t">◈ Collect</div>
            <div class="gs-d">Start a <b>mission</b> below to decode a kind of traffic — sensors, meters, planes, beacons — or survey the bands. There is <b>one radio</b>, so <b>one mission runs at a time</b>; the strip at the top always says what it's doing.</div>
            <button class="btn btn-primary gs-missions">CHOOSE A MISSION ↓</button></div></div>
          <div class="guide-step"><div class="gs-n">3</div><div class="gs-body">
            <div class="gs-t">⟳ Go autonomous</div>
            <div class="gs-d"><b>Roam</b> runs a playlist of missions in a loop, unattended, and logs everything it hears. Leave it running and come back to the Devices page and the feed.</div>
            <a class="btn btn-amber" href="#roam">SET UP ROAM</a></div></div>
        </div>
      </div>

      <div class="ov-grid">
        <div class="panel ov-missions">
          <div class="panel-title">MISSIONS <span class="dim ov-mnote">one radio · starting a mission stops the current one</span></div>
          <div class="mission-cards"></div>
        </div>

        <div class="panel ov-captured">
          <div class="panel-title">CAPTURED SO FAR</div>
          <div class="cap-tiles"></div>
          <div class="cap-census"></div>
          <div class="cap-more"></div>
        </div>

        <div class="panel ops-feed">
          <div class="panel-title">LIVE INTERCEPT FEED <span class="live-dot"></span>
            <span class="dim feed-note">every decode, newest first · click a row for the device</span><a class="panel-link" href="#log">FULL LOG →</a></div>
          <div class="ev-list feed-list">${EVENT_HEAD}<div class="feed-rows"></div></div>
        </div>

        <div class="ov-side">
          <div class="panel ops-chart">
            <div class="panel-title">INTERCEPTS / HOUR · LAST 24 H</div>
            <canvas class="chart24"></canvas>
          </div>
          <div class="panel ops-top">
            <div class="panel-title">MOST HEARD MODELS</div>
            <div class="top-models"></div>
          </div>
        </div>
      </div>`;
    this.root = root;

    const hidden = localStorage.getItem(GUIDE_KEY) === '1';
    this.setGuide(!hidden);
    $('.guide-hide', root).addEventListener('click', () => this.setGuide(false));
    $('.guide-show', root).addEventListener('click', () => this.setGuide(true));
    $('.gs-missions', root).addEventListener('click', () => $('.ov-missions', root).scrollIntoView({ behavior: 'smooth', block: 'start' }));

    root.querySelector('.feed-rows').addEventListener('click', (e) => {
      const row = e.target.closest('.ev-row[data-key]');
      if (row) location.hash = '#devices/' + encodeURIComponent(row.dataset.key);
    });
    $('.mission-cards', root).addEventListener('click', (e) => this.onCardClick(e));
    bindFocusPicker($('.mission-cards', root), () => this.renderCards(true));
    on('roam-cfg', () => { if (this.visible) this.renderCards(); });

    on('status-changed', () => { if (this.visible) { this.renderCards(); this.renderCaptured(); } });
    const statsSoon = throttle(() => { if (this.visible) this.loadStats(); }, 5000);
    on('event', (ev) => { this.addEvent(ev); statsSoon(); });
    on('presets', () => this.renderCards(true));
    setInterval(() => { if (this.visible) this.loadStats(); }, 30000);
    window.addEventListener('resize', () => { if (this.visible) this.renderStats(); });

    this.loadFeed();
    this.renderCards(true);
  },

  show() {
    this.visible = true;
    this.renderCards(true);
    this.loadStats();
  },
  hide() { this.visible = false; },

  setGuide(showIt) {
    $('.guide', this.root).classList.toggle('hidden', !showIt);
    $('.guide-show', this.root).classList.toggle('hidden', showIt);
    localStorage.setItem(GUIDE_KEY, showIt ? '0' : '1');
  },

  /* ---------- mission launcher ---------- */

  cardsKey: '',
  renderCards(force = false) {
    const host = $('.mission-cards', this.root);
    if (!host) return;
    const s = state.status;
    const cur = s?.mission;
    const curActive = cur && (cur.state === 'running' || cur.state === 'starting');
    const roaming = !!s?.roam?.running;
    const focus = s?.roam?.focus || null;
    const key = JSON.stringify([cur?.type, cur?.state, roaming, focus?.id, focus?.until, (state.presets || []).length, (state.roamCfg?.focuses || []).length]);
    if (!force && key === this.cardsKey) return;
    this.cardsKey = key;

    const presetsByType = {};
    (state.presets || []).forEach((p, i) => { (presetsByType[p.type] ||= []).push([p, i]); });

    const card = (type) => {
      const m = MISSIONS[type];
      const running = curActive && cur.type === type;
      let note = '';
      const leave = focus ? 'end the focus' : 'disengage Roam';
      if (!running && curActive) note = `Will stop ${esc(missionInfo(cur.type).name)}${roaming ? ' and ' + leave : ''}.`;
      else if (!running && roaming) note = `Will ${leave}.`;
      const btn = running
        ? '<button class="btn btn-danger mc-stop">■ STOP</button>'
        : `<button class="btn ${curActive || roaming ? 'btn-amber' : 'btn-primary'} mc-start" data-type="${type}">${curActive || roaming ? '⇄ SWITCH TO' : '▶ START'}</button>`;
      const list = presetsByType[type] || [];
      const SHOW = 3;
      const open = this.openChips?.has(type);
      const chips = list.map(([p, i], k) =>
        `<button class="preset-chip ${k >= SHOW && !open ? 'hidden' : ''}" data-i="${i}" title="Start ${esc(m.name)}: ${esc(p.name)}">${esc(p.name)}</button>`).join('') +
        (list.length > SHOW ? `<button class="preset-chip more-chip" data-more="${type}">${open ? '− less' : `+${list.length - SHOW} more`}</button>` : '');
      return `<div class="mcard ${running ? 'running' : ''}" data-type="${type}">
        <div class="mc-top"><span class="mc-ico">${m.icon}</span><span class="mc-name">${esc(m.name)}</span>
          ${running ? '<span class="act-pill p-running">RUNNING</span>' : ''}</div>
        <div class="mc-blurb">${esc(m.blurb)}</div>
        <div class="mc-meta"><span>first results ${esc(m.firstResult)}</span><span>results → <a href="${m.results.hash}">${esc(m.results.label)}</a></span></div>
        ${chips ? `<div class="mc-presets">${chips}</div>` : ''}
        <div class="mc-foot">${note ? `<span class="mc-note">${note}</span>` : '<span class="grow"></span>'}${btn}</div>
      </div>`;
    };

    const focusCard = `<div class="mcard focus-card ${focus ? 'running' : ''}">
        <div class="mc-top"><span class="mc-ico amber">◎</span><span class="mc-name">Focus</span>
          ${focus ? `<span class="act-pill p-roam">${esc(focus.icon)} ${esc(focus.name.toUpperCase())}</span>` : ''}</div>
        <div class="mc-blurb">${focus ? `Listening only for ${esc(focus.name.toLowerCase())}. ${esc(focus.blurb)} ${focus.until ? `Until ${new Date(focus.until * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}, then back to the full Roam playlist.` : 'Until further notice.'} <a href="${esc(focus.results)}">See results →</a>` : 'Keep the radio on one subject instead of rotating: pick what you care about right now. Survives a restart, like Roam.'}</div>
        ${focusPickerHtml(focus)}
      </div>`;

    const roamCard = `<div class="mcard roam ${roaming && !focus ? 'running' : ''}">
        <div class="mc-top"><span class="mc-ico amber">${ROAM_INFO.icon}</span><span class="mc-name">${esc(ROAM_INFO.name)}</span>
          ${roaming && !focus ? '<span class="act-pill p-roam">ENGAGED</span>' : ''}</div>
        <div class="mc-blurb">${esc(ROAM_INFO.blurb)} Sweeps for hotspots, probes them, and rotates through every decoder.</div>
        <div class="mc-meta"><span>runs until you stop it</span><span>playlist → <a href="#roam">Roam</a></span></div>
        <div class="mc-foot">${roaming ? '' : curActive ? `<span class="mc-note">Will take over from ${esc(missionInfo(cur.type).name)}.</span>` : '<span class="grow"></span>'}
          ${roaming && !focus ? '<span class="grow"></span><button class="btn btn-danger mc-roamstop">■ DISENGAGE</button>' : `<button class="btn btn-amber mc-roam">${focus ? '⟳ BACK TO ROAM' : '⟳ ENGAGE'}</button>`}</div>
      </div>`;

    host.innerHTML = MISSION_ORDER.map(card).join('') + roamCard + focusCard;
  },

  async onCardClick(e) {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.more) {
      this.openChips ||= new Set();
      this.openChips.has(b.dataset.more) ? this.openChips.delete(b.dataset.more) : this.openChips.add(b.dataset.more);
      this.renderCards(true);
      return;
    }
    try {
      if (b.classList.contains('mc-start')) {
        await this.launch(b.dataset.type, CARD_DEFAULTS[b.dataset.type] || {}, b);
      } else if (b.classList.contains('preset-chip')) {
        const p = state.presets[Number(b.dataset.i)];
        if (p) await this.launch(p.type, p.params || {}, b, p.name);
      } else if (b.classList.contains('mc-stop')) {
        await stopMission(); toast('Mission stopped — radio idle.');
      } else if (b.classList.contains('mc-roam')) {
        await roamStart(); toast('Autonomous Roam engaged — it will cycle through the playlist on its own. Watch the strip at the top.');
      } else if (b.classList.contains('mc-roamstop')) {
        await roamStop(); toast('Roam disengaged — radio idle.');
      }
    } catch { /* api toasts */ }
  },

  async launch(type, params, btn, label) {
    const old = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'STARTING…';
    try {
      await startMission(type, params);
      toast((label ? `${label}: ` : '') + startHint(type, params), 'info', 7000);
      if (GO_AFTER[type]) location.hash = GO_AFTER[type];
    } finally {
      btn.disabled = false;
      btn.textContent = old;
      this.renderCards(true);
    }
  },

  /* ---------- feed ---------- */

  async loadFeed() {
    try {
      this.feed = (await get('/api/events?limit=60', { quiet: true })) || [];
      const rows = this.root.querySelector('.feed-rows');
      rows.innerHTML = this.feed.map((e) => eventRowHtml(e)).join('') ||
        '<div class="empty">Nothing intercepted yet. Start a mission (above) or engage Roam — every decode appears here the moment it happens.</div>';
    } catch { /* backend not up */ }
  },

  addEvent(ev) {
    const rows = this.root.querySelector('.feed-rows');
    rows.querySelector('.empty')?.remove();
    rows.insertAdjacentHTML('afterbegin', eventRowHtml(ev, { flash: true }));
    while (rows.children.length > MAX_FEED) rows.lastElementChild.remove();
  },

  /* ---------- stats ---------- */

  async loadStats() {
    try {
      this.stats = await get('/api/stats', { quiet: true });
      this.renderStats();
    } catch { /* ignore */ }
  },

  renderStats() {
    const s = this.stats;
    if (!s) return;
    this.renderCaptured();
    const data = (s.events_per_hour || []).map(([h, n]) => [h, n]);
    barChart(this.root.querySelector('.chart24'), data, {
      labelEvery: 4,
      fmtLabel: (h) => { const t = parseTs(h); return t ? String(new Date(t).getHours()).padStart(2, '0') + 'h' : ''; },
    });
    const top = s.top_models || [];
    const max = Math.max(1, ...top.map((t) => t[1]));
    this.root.querySelector('.top-models').innerHTML = top.length ? top.slice(0, 8).map(([m, n]) => `
      <div class="top-row"><span class="top-name">${esc(m)}</span>
      <span class="top-bar"><span style="width:${(100 * n / max).toFixed(0)}%"></span></span>
      <span class="top-n">${fmtInt(n)}</span></div>`).join('') : '<div class="empty small">Nothing yet.</div>';
  },

  renderCaptured() {
    const s = this.stats;
    if (!s || !this.root) return;
    const dk = s.devices_by_kind || {}, ek = s.events_by_kind || {};
    const c = state.status?.counts || {};
    $('.cap-tiles', this.root).innerHTML = CAPTURE_TILES.map((t) => `
      <a class="cap-tile k-${t.kind}" href="${t.href}" title="${esc(KIND_HELP[t.kind] || '')}">
        <span class="cap-v">${fmtInt(dk[t.kind] || 0)}</span>
        <span class="cap-l">${KIND_ICON[t.kind] || ''} ${esc(t.label)}</span>
        <span class="cap-s">${fmtInt(ek[t.kind] || 0)} intercepts</span></a>`).join('') + `
      <a class="cap-tile k-hotspot" href="#sweep" title="${esc(KIND_HELP.hotspot)}">
        <span class="cap-v">${fmtInt(c.hotspots ?? 0)}</span><span class="cap-l">${KIND_ICON.hotspot} Hotspots</span>
        <span class="cap-s">active frequencies found</span></a>`;
    const cen = s.census || [];
    $('.cap-census', this.root).innerHTML = cen.length ? `<div class="sec-title">AROUND YOU</div>` + cen.map((x) =>
      `<a class="cen-row" href="${x.href}"><span class="cen-ico">${esc(x.icon)}</span><span>${esc(x.text)}</span></a>`).join('') : '';
    $('.cap-more', this.root).innerHTML = `
      <a href="#log">${fmtInt(c.events ?? 0)} intercepts total</a> · ${fmtInt(c.events_last_hour ?? 0)} in the last hour ·
      <a href="#devices">${fmtInt(c.devices ?? 0)} devices</a>${ek.scan ? ` · <a href="#log?kind=scan">${fmtInt(ek.scan)} scan hits</a>` : ''}`;
  },
};

export default view;
