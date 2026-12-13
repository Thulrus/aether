// SWEEP: Band Survey (live, progressive heatmap) + hotspots + Hotspot Probe feedback.
import { $, esc, fmtMHz, fmtDateTime, ago, fitCanvas, percentile, clamp, throttle, parseTs } from '../util.js';
import { on } from '../bus.js';
import { get, startMission, stopMission } from '../api.js';
import { state, missionType } from '../store.js';
import { LUT32 } from '../widgets/colormap.js';
import { C, freqAxis } from '../widgets/charts.js';
import { toast } from '../widgets/toast.js';
import { missionInfo, startHint, sweepEstimateS } from '../missions.js';

const MAX_ROWS = 120;
const MAX_COLS = 1600;

const RANGES = [
  { name: 'Everything', start: 24, stop: 1700, bin: 100, tip: 'The whole tuner range. Slowest (~50 s per pass) but shows the big picture.' },
  { name: 'VHF/UHF', start: 88, stop: 1000, bin: 50, tip: 'FM radio up through cellular — where most local activity is.' },
  { name: 'Devices', start: 300, stop: 470, bin: 25, tip: '315 / 433 MHz gadgets, business radios, ham 70 cm.' },
  { name: 'Meters & ISM', start: 902, stop: 928, bin: 10, tip: 'Smart meters, LoRa, 915 MHz sensors.' },
  { name: 'Airband', start: 118, stop: 137, bin: 10, tip: 'Aircraft voice (AM).' },
  { name: 'Probe-able', start: 300, stop: 930, bin: 50, tip: 'The range Hotspot Probe can identify — survey this before probing.' },
];

export const CAT_COLORS = {
  broadcast: '#2de2ff', aviation: '#7ad7ff', weather: '#39ff9f', amateur: '#c38bff', public: '#ffb020',
  devices: '#ff7ac6', cellular: '#61807a', satellite: '#ffe66d', other: '#8a9aa6',
};

const view = {
  id: 'sweep', label: 'SWEEP', icon: '▤',
  grid: null,          // {start_hz, stop_hz, bin_hz, n}
  rows: [],            // completed passes: [{ts, db: Float32Array, ds: Float32Array}]
  live: null,          // {pass, db: Float32Array(n) NaN-filled, progress, current_hz}
  hotspots: new Map(),
  bands: [],
  visible: false,
  sortKey: 'max_db', sortDir: -1, filter: 'all',
  single: false,
  probeSeen: {},       // freq_hz -> Date.now() when we first saw it probing
  awaiting: null,

  init(root) {
    this.root = root;
    root.innerHTML = `
      <div class="view-head"><h1>BAND SURVEY</h1><span class="view-sub">sweep a wide range · see where the activity is · probe what you find</span></div>
      <div class="panel sw-controls">
        <div class="sw-row">
          <span class="sw-lbl">RANGE</span>
          <div class="seg sw-ranges">${RANGES.map((r, i) => `<button data-i="${i}" title="${esc(r.tip)}">${esc(r.name)} <span class="dim">${r.start}–${r.stop}</span></button>`).join('')}</div>
          <span class="sw-custom">
            <input class="n-in sw-start" type="number" value="88" step="any" title="Start MHz"><span class="dim">–</span>
            <input class="n-in sw-stop" type="number" value="1000" step="any" title="Stop MHz"><span class="dim">MHz · bin</span>
            <input class="n-in sw-bin" type="number" value="50" step="any" title="Resolution in kHz (smaller = finer, same speed)"><span class="dim">kHz</span>
          </span>
        </div>
        <div class="sw-row">
          <span class="sw-lbl">MODE</span>
          <div class="seg sw-mode"><button data-m="0" class="on" title="Keep sweeping until stopped — builds up the heatmap over time">Continuous</button><button data-m="1" title="One pass, then the radio goes idle">Single pass</button></div>
          <span class="dim sw-est"></span>
          <span class="grow"></span>
          <span class="mc-note sw-note"></span>
          <button class="btn btn-primary btn-big sw-go">▶ START SURVEY</button>
        </div>
      </div>
      <div class="sweep-main">
        <div class="panel sweep-display">
          <div class="panel-title">ACTIVITY HEATMAP <span class="dim sw-meta"></span><span class="grow"></span><span class="sw-live"></span></div>
          <div class="sw-progress hidden"><span></span></div>
          <div class="heat-wrap">
            <canvas class="heat"></canvas>
            <div class="scan-cursor hidden"></div>
            <div class="hover-line hidden"></div><div class="hover-readout hidden"></div>
            <div class="heat-pop hidden"></div>
            <div class="sw-empty"></div>
          </div>
          <canvas class="sweep-line"></canvas>
          <div class="band-strip"></div>
          <div class="sw-legend dim">Each row is one pass (newest on top) — brighter = stronger. Green line = current pass, dim = previous. Amber ticks = hotspots. Colored strip = what the band is used for (hover it). Click the heatmap to tune or probe a spot.</div>
        </div>
        <div class="sw-side">
          <div class="panel probe-panel"></div>
          <div class="panel hot-panel">
            <div class="panel-title">HOTSPOTS <span class="dim hot-count"></span><span class="grow"></span>
              <div class="seg seg-xs hot-filter"><button data-f="all" class="on">ALL</button><button data-f="unprobed">UNPROBED</button><button data-f="identified">IDENTIFIED</button></div></div>
            <div class="hot-explain dim">A hotspot is a frequency that stood ≥12 dB above the noise during a survey. TUNE to listen, PROBE to try decoding it.</div>
            <div class="hot-scroll">
              <table class="grid-table hot-table">
                <thead><tr>
                  <th data-s="freq_hz">MHz</th><th data-s="band">WHAT IT IS</th><th class="num" data-s="max_db">PEAK dB</th>
                  <th class="num" data-s="hits">HITS</th><th data-s="last_seen">LAST</th><th></th></tr></thead>
                <tbody></tbody>
              </table>
            </div>
          </div>
        </div>
      </div>`;

    this.heat = $('.heat', root);
    this.heatCtx = this.heat.getContext('2d');

    root.querySelectorAll('.sw-ranges button').forEach((b) => b.addEventListener('click', () => {
      const r = RANGES[Number(b.dataset.i)];
      $('.sw-start', root).value = r.start; $('.sw-stop', root).value = r.stop; $('.sw-bin', root).value = r.bin;
      this.syncForm();
    }));
    root.querySelectorAll('.sw-custom input').forEach((i) => i.addEventListener('input', () => this.syncForm()));
    root.querySelectorAll('.sw-mode button').forEach((b) => b.addEventListener('click', () => {
      this.single = b.dataset.m === '1';
      root.querySelectorAll('.sw-mode button').forEach((x) => x.classList.toggle('on', x === b));
      this.syncForm();
    }));
    $('.sw-go', root).addEventListener('click', () => this.onGo());

    root.querySelectorAll('.hot-filter button').forEach((b) => b.addEventListener('click', () => {
      this.filter = b.dataset.f;
      root.querySelectorAll('.hot-filter button').forEach((x) => x.classList.toggle('on', x === b));
      this.renderHotspots();
    }));
    root.querySelector('.hot-table thead').addEventListener('click', (e) => {
      const th = e.target.closest('th[data-s]');
      if (!th) return;
      const k = th.dataset.s;
      if (this.sortKey === k) this.sortDir *= -1;
      else { this.sortKey = k; this.sortDir = (k === 'freq_hz' || k === 'band') ? 1 : -1; }
      this.renderHotspots();
    });
    root.querySelector('.hot-table tbody').addEventListener('click', (e) => this.onHotAction(e));
    $('.probe-panel', root).addEventListener('click', (e) => this.onProbeAction(e));
    $('.heat-pop', root).addEventListener('click', (e) => this.onHotAction(e));

    this.bindHover();
    this.syncForm();

    const redraw = throttle(() => { if (this.visible) this.draw(); }, 200);
    on('sweep_partial', (d) => { this.addPartial(d); redraw(); });
    on('sweep', (fr) => { this.addFrame(fr, true); redraw(); });
    const rh = throttle(() => { if (this.visible) this.renderHotspots(); }, 1000);
    on('hotspot', (h) => { if (h) { this.hotspots.set(h.freq_hz, h); rh(); } });
    on('status-changed', () => { if (this.visible) { this.renderStatus(); this.renderProbe(); rh(); } });
    setInterval(() => { if (this.visible) { this.renderProbe(); this.renderStatus(); } }, 1000);
    window.addEventListener('resize', () => { if (this.visible) { this.draw(); this.renderBands(); } });
    document.addEventListener('aether-escape', () => $('.heat-pop', root).classList.add('hidden'));
  },

  async show() {
    this.visible = true;
    await Promise.all([this.loadHistory(), this.loadHotspots(), this.loadBands()]);
    this.renderStatus();
    this.renderProbe();
    this.draw();
    this.renderBands();
  },
  hide() { this.visible = false; },

  /* ---------- controls ---------- */

  formParams() {
    const r = this.root;
    return {
      start_mhz: Number($('.sw-start', r).value), stop_mhz: Number($('.sw-stop', r).value),
      bin_khz: Number($('.sw-bin', r).value), passes: this.single ? 1 : 0,
    };
  },

  syncForm() {
    const p = this.formParams();
    this.root.querySelectorAll('.sw-ranges button').forEach((b) => {
      const r = RANGES[Number(b.dataset.i)];
      b.classList.toggle('on', r.start === p.start_mhz && r.stop === p.stop_mhz);
    });
    const ok = p.stop_mhz > p.start_mhz;
    $('.sw-est', this.root).textContent = ok
      ? `≈ ${sweepEstimateS(p.start_mhz, p.stop_mhz)} s per pass${this.single ? '' : ', repeating until stopped'}`
      : 'stop must be above start';
    if (!this.grid) this.renderBands();
    this.renderStatus();
  },

  async onGo() {
    const btn = $('.sw-go', this.root);
    if (missionType() === 'sweep' && ['running', 'starting'].includes(state.status?.mission?.state)) {
      try { await stopMission(); toast('Survey stopped — radio idle. The heatmap keeps what was captured.'); } catch { /* toast */ }
      return;
    }
    const p = this.formParams();
    if (!(p.stop_mhz > p.start_mhz)) { toast('Stop must be above start', 'warn'); return; }
    if (p.start_mhz < 24 || p.stop_mhz > 1766) toast('The tuner covers about 24–1766 MHz; the range will be clipped.', 'warn');
    btn.disabled = true; btn.textContent = 'STARTING…';
    this.awaiting = Date.now();
    this.renderEmpty();
    try {
      await startMission('sweep', p);
      toast(startHint('sweep', p), 'info', 7000);
    } catch { this.awaiting = null; } finally {
      setTimeout(() => { btn.disabled = false; this.renderStatus(); }, 600);
    }
  },

  /* ---------- status / probe panel ---------- */

  renderStatus() {
    const m = state.status?.mission;
    const btn = $('.sw-go', this.root);
    const sweeping = m?.type === 'sweep' && ['running', 'starting'].includes(m.state);
    if (!btn.disabled) {
      btn.textContent = sweeping ? '■ STOP SURVEY' : '▶ START SURVEY';
      btn.className = 'btn btn-big sw-go ' + (sweeping ? 'btn-danger' : 'btn-primary');
    }
    const note = $('.sw-note', this.root);
    const other = m && ['running', 'starting'].includes(m.state) && m.type !== 'sweep';
    note.textContent = sweeping ? '' : other ? `Will stop ${missionInfo(m.type).name}${state.status?.roam?.running ? ' and disengage Roam' : ''}.`
      : state.status?.roam?.running ? 'Will disengage Roam.' : '';

    if (!sweeping && this.live) this.live.stalled = true;   // sweep ended mid-pass: keep it, stop the cursor
    if (!sweeping && this.awaiting && m?.type !== 'sweep' && Date.now() - this.awaiting > 5000) this.awaiting = null;
    const live = $('.sw-live', this.root);
    const bar = $('.sw-progress', this.root);
    if (sweeping) {
      const p = m.params || {};
      const prog = this.live && !this.live.stalled ? this.live.progress : m.activity?.progress;
      const cur = this.live?.current_hz ?? p.current_hz;
      const pass = p.pass ?? this.live?.pass;
      live.innerHTML = `<span class="live-dot"></span> ${pass ? 'PASS ' + esc(pass) + ' · ' : ''}${cur ? fmtMHz(cur, 1) + ' MHz · ' : ''}${prog !== null && prog !== undefined ? Math.round(prog * 100) + '%' : 'warming up…'}`;
      bar.classList.remove('hidden');
      bar.firstElementChild.style.width = ((prog || 0) * 100).toFixed(1) + '%';
    } else {
      live.innerHTML = m?.type === 'sweep' && m.state === 'done' ? `<span class="ok">✓ ${esc(m.result || 'survey complete')}</span>` : '';
      bar.classList.add('hidden');
    }
    this.renderEmpty();
  },

  renderEmpty() {
    const el = $('.sw-empty', this.root);
    const m = state.status?.mission;
    const sweeping = m?.type === 'sweep' && ['running', 'starting'].includes(m.state);
    if (this.rows.length || this.live) { el.classList.add('hidden'); return; }
    el.classList.remove('hidden');
    let html;
    if (sweeping || this.awaiting) {
      const p = (m?.type === 'sweep' && m.params) || this.formParams();
      html = `<div class="sw-wait"><div class="spinner"></div><div class="big-type">WARMING UP THE RADIO…</div>
        <div class="dim">Surveying ${esc(p.start_mhz)}–${esc(p.stop_mhz)} MHz. The first pass takes ≈ ${sweepEstimateS(p.start_mhz, p.stop_mhz)} s and paints in left to right.</div></div>`;
    } else {
      html = `<div class="sw-wait"><div class="big-type dim">NO SURVEY DATA YET</div>
        <div class="dim">Pick a range above and press <b>START SURVEY</b>. The radio hops across the range measuring how loud each frequency is; busy spots become hotspots.</div></div>`;
    }
    if (el.dataset.k !== html) { el.innerHTML = html; el.dataset.k = html; }
  },

  renderProbe() {
    const el = $('.probe-panel', this.root);
    const m = state.status?.mission;
    const isProbe = m?.type === 'investigate';
    const explain = `<div class="probe-explain dim">Hotspot Probe parks the radio on each unidentified hotspot and runs the rtl_433 decoder there.
      It recognizes <b>known device protocols only</b> (sensors, remotes, meters, tire sensors) — voice, cellular, TV and digital trunking won't decode.
      Eligible: unprobed hotspots between 290–930 MHz outside broadcast / cellular / aviation bands.</div>`;
    if (!isProbe) {
      const elig = [...this.hotspots.values()].filter((h) => !h.investigated && h.freq_hz >= 290e6 && h.freq_hz <= 930e6).length;
      const html = `<div class="panel-title">⌖ HOTSPOT PROBE</div>${explain}
        <div class="row-actions"><button class="btn btn-amber pr-go">⌖ PROBE TOP 5</button>
        <span class="dim pr-elig">${elig ? `${elig} unprobed hotspot${elig === 1 ? '' : 's'} in 290–930 MHz` : 'no candidates yet'}</span>
        ${elig ? '' : '<button class="btn pr-survey">▤ SURVEY 300–930, THEN PROBE</button>'}</div>`;
      if (el.dataset.k !== html) { el.innerHTML = html; el.dataset.k = html; }
      return;
    }
    const p = m.params || {};
    const targets = p.targets || [];
    const dwell = Number(p.dwell_s) || 30;
    const now = Date.now();
    for (const t of targets) if (t.status === 'probing' && !this.probeSeen[t.freq_hz]) this.probeSeen[t.freq_hz] = now;
    const done = m.state === 'done' || m.state === 'error';
    let body;
    if (done && !targets.length) {
      body = `<div class="probe-none"><div class="amber"><b>Nothing to probe.</b></div><div>${esc(m.result || m.error || 'No eligible hotspots.')}</div>
        <div class="row-actions"><button class="btn btn-primary pr-survey">▤ RUN A 300–930 MHz SURVEY, THEN PROBE</button></div></div>`;
    } else if (!targets.length) {
      body = `<div class="dim"><span class="spinner sm"></span> ${p.current_hz ? `Probing ${fmtMHz(p.current_hz)} MHz…` : 'Picking targets…'}</div>`;
    } else {
      body = `<div class="probe-list">${targets.map((t) => {
        const st = t.status || 'pending';
        let right;
        if (st === 'probing') {
          const left = Math.max(0, dwell - (now - (this.probeSeen[t.freq_hz] || now)) / 1000);
          right = `<span class="spinner sm"></span> <span class="amber">listening · ${Math.ceil(left)} s</span>`;
        } else if (st === 'identified') right = `<span class="ok">✓ ${esc(t.identified || 'identified')}</span>`;
        else if (st === 'nothing') right = '<span class="dim">✕ nothing decodable</span>';
        else right = '<span class="dim">⧗ queued</span>';
        return `<div class="probe-row st-${esc(st)}"><span class="hot-f">${fmtMHz(t.freq_hz)}</span>
          <span class="probe-band dim">${esc(t.band || '')}</span><span class="probe-st">${right}</span></div>`;
      }).join('')}</div>`;
    }
    const pdone = targets.filter((t) => t.status === 'identified' || t.status === 'nothing').length;
    const head = `<div class="panel-title">⌖ HOTSPOT PROBE <span class="${done ? 'ok' : 'amber'}">${done ? '✓ DONE' : `RUNNING · ${pdone}/${targets.length || '?'} probed`}</span>
      <span class="grow"></span>${done ? '<button class="btn btn-xs pr-go">PROBE AGAIN</button>' : '<button class="btn btn-xs btn-danger pr-stop">■ STOP</button>'}</div>`;
    const res = done && targets.length ? `<div class="probe-result">${esc(m.result || 'Probe complete.')} Anything identified is on the <a href="#devices">Devices</a> page.</div>` : '';
    const html = head + body + res + (done ? explain : '');
    if (el.dataset.k !== html) { el.innerHTML = html; el.dataset.k = html; }
  },

  async onProbeAction(e) {
    const b = e.target.closest('button');
    if (!b) return;
    try {
      if (b.classList.contains('pr-go')) {
        const p = { top_n: 5, dwell_s: 30 };
        await startMission('investigate', p);
        toast(startHint('investigate', p), 'info', 7000);
      } else if (b.classList.contains('pr-stop')) {
        await stopMission(); toast('Probe stopped — radio idle.');
      } else if (b.classList.contains('pr-survey')) {
        const p = { start_mhz: 300, stop_mhz: 930, bin_khz: 50, passes: 2, then: { type: 'investigate', params: { top_n: 5, dwell_s: 30 } } };
        await startMission('sweep', p);
        this.awaiting = Date.now();
        toast(`Surveying 300–930 MHz (2 passes, ≈ ${2 * sweepEstimateS(300, 930)} s); Hotspot Probe starts automatically afterwards.`, 'info', 8000);
        this.renderEmpty();
      }
    } catch { /* toast */ }
  },

  async onHotAction(e) {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    const f = Number(b.dataset.f);
    $('.heat-pop', this.root).classList.add('hidden');
    try {
      if (b.dataset.act === 'tune') {
        await startMission('spectrum', { center_hz: Math.round(f - 250000), offset_hz: 250000, rate: 2400000 });
        toast(`Live Spectrum tuned to ${fmtMHz(f)} MHz — pick NFM / AM / WFM to listen.`);
        location.hash = '#spectrum';
      } else if (b.dataset.act === 'probe') {
        const p = { freq_mhz: Number((f / 1e6).toFixed(4)) };
        await startMission('ism', p);
        toast(`Device Sniffer parked on ${fmtMHz(f)} MHz. Anything it decodes appears as a new device (toast + Devices page).`, 'info', 7000);
      }
    } catch { /* toast */ }
  },

  /* ---------- data ---------- */

  async loadBands() {
    if (this.bands.length) return;
    try { this.bands = (await get('/api/bands', { quiet: true })) || []; } catch { this.bands = []; }
  },

  bandAt(f) {
    let best = null;
    for (const b of this.bands) {
      if (f >= b.lo_hz && f < b.hi_hz && (!best || (b.hi_hz - b.lo_hz) < (best.hi_hz - best.lo_hz))) best = b;
    }
    return best;
  },

  async loadHistory() {
    if (this.live) return; // a pass is streaming; keep what we have
    try {
      const h = await get('/api/sweep/history?limit=' + MAX_ROWS, { quiet: true });
      if (h && h.rows && h.rows.length) {
        this.setGrid(h.start_hz, h.stop_hz, h.bin_hz, h.rows[0].db.length);
        this.rows = h.rows.map((r) => this.mkRow(r.ts, r.db));
        this._range = null;
      } else {
        const latest = await get('/api/sweep/latest', { quiet: true });
        if (latest) this.addFrame(latest, false);
      }
    } catch { /* ignore */ }
  },

  setGrid(start, stop, bin, n) {
    const g = this.grid;
    if (g && g.start_hz === start && g.stop_hz === stop && g.bin_hz === bin && g.n === n) return false;
    this.grid = { start_hz: start, stop_hz: stop, bin_hz: bin, n };
    this.rows = [];
    this.live = null;
    this._range = null;
    this.cols = Math.min(n, MAX_COLS);
    this.renderBands();
    return true;
  },

  downsample(db) {
    const n = db.length, W = this.cols || Math.min(n, MAX_COLS);
    const out = new Float32Array(W).fill(NaN);
    for (let j = 0; j < W; j++) {
      const a = Math.floor((j * n) / W), z = Math.max(a + 1, Math.floor(((j + 1) * n) / W));
      let m = -Infinity;
      for (let i = a; i < z; i++) { const v = db[i]; if (v > m) m = v; }
      if (m > -Infinity) out[j] = m;
    }
    return out;
  },

  mkRow(ts, db) {
    const a = db instanceof Float32Array ? db : Float32Array.from(db, (x) => (x === null ? NaN : x));
    return { ts, db: a, ds: this.downsample(a) };
  },

  addPartial(d) {
    if (!d || !Array.isArray(d.db)) return;
    const n = d.nbins || Math.round((d.stop_hz - d.start_hz) / d.bin_hz);
    this.setGrid(d.start_hz, d.stop_hz, d.bin_hz, n);
    this.awaiting = null;
    if (this.live && this.live.pass !== d.pass) {
      this.pushRow(this.live.ts, this.live.db);   // missed the final message: keep what we painted
      this.live = null;
    }
    if (!this.live) this.live = { pass: d.pass, db: new Float32Array(n).fill(NaN), ts: new Date().toISOString() };
    const L = this.live;
    for (let k = 0; k < d.db.length; k++) {
      const i = d.i0 + k;
      if (i >= 0 && i < n && d.db[k] !== null) L.db[i] = d.db[k];
    }
    L.progress = d.progress;
    L.current_hz = d.current_hz;
    L.stalled = false;
  },

  addFrame(fr, isLive) {
    if (!fr || !fr.db) return;
    this.setGrid(fr.start_hz, fr.stop_hz, fr.bin_hz, fr.db.length);
    if (isLive) this.live = null;
    this.pushRow(fr.ts, fr.db);
    this.awaiting = null;
    if (isLive && this.visible && fr.new_hotspots) {
      toast(`Survey pass ${fr.pass ?? ''} done: ${fr.hotspots_found ?? '?'} active frequencies, ${fr.new_hotspots} new hotspot${fr.new_hotspots === 1 ? '' : 's'}.`, 'info', 5000);
    }
  },

  pushRow(ts, db) {
    this.rows.push(this.mkRow(ts, db));
    if (this.rows.length > MAX_ROWS) this.rows.splice(0, this.rows.length - MAX_ROWS);
    this._range = null;
  },

  async loadHotspots() {
    try {
      const list = (await get('/api/hotspots?limit=300', { quiet: true })) || [];
      this.hotspots = new Map(list.map((h) => [h.freq_hz, h]));
      this.renderHotspots();
    } catch { /* ignore */ }
  },

  renderHotspots() {
    const m = state.status?.mission;
    const probing = m?.type === 'investigate' && m.state === 'running' ? m.params?.current_hz : null;
    let arr = [...this.hotspots.values()];
    const total = arr.length;
    if (this.filter === 'unprobed') arr = arr.filter((h) => !h.investigated);
    else if (this.filter === 'identified') arr = arr.filter((h) => h.identified);
    const k = this.sortKey, dir = this.sortDir;
    arr.sort((a, b) => {
      let x = a[k], y = b[k];
      if (k === 'last_seen') { x = parseTs(x) || 0; y = parseTs(y) || 0; }
      if (k === 'band') { x = a.identified || a.ident?.title || a.band || ''; y = b.identified || b.ident?.title || b.band || ''; }
      return (x > y ? 1 : x < y ? -1 : 0) * dir || (b.max_db - a.max_db);
    });
    $('.hot-count', this.root).textContent = total ? `· ${arr.length}${arr.length !== total ? ' of ' + total : ''}` : '';
    this.root.querySelectorAll('.hot-table th[data-s]').forEach((th) => {
      th.classList.toggle('sorted', th.dataset.s === k);
      th.dataset.dir = th.dataset.s === k ? (dir > 0 ? '▲' : '▼') : '';
    });
    this.root.querySelector('.hot-table tbody').innerHTML = arr.length ? arr.map((h) => {
      const isProbing = probing && Math.abs(h.freq_hz - probing) < 1000;
      const intel = isProbing ? '<span class="amber"><span class="spinner sm"></span> probing now…</span>'
        : h.identified ? `<span class="ok">✓ ${esc(h.identified)}</span>`
          : h.ident ? `<span class="hot-ident ${h.ident.confidence}" title="${esc(h.ident.detail + (h.ident.confidence === 'exact' ? ' (matches a known channel plan exactly)' : ' (best guess from the US band plan)'))}">${h.ident.confidence === 'exact' ? '◆ ' : ''}${esc(h.ident.title)}</span>${h.investigated ? ' <span class="dim">· probed</span>' : ''}`
            : h.investigated ? `<span class="dim">probed: nothing decodable${h.band ? ' · ' + esc(h.band) : ''}</span>`
              : `<span class="hot-band" title="Best guess from the US band plan — not yet probed">${esc(h.band || 'unknown band')}</span>`;
      return `<tr class="${isProbing ? 'probing' : ''}">
        <td class="mono hot-f">${fmtMHz(h.freq_hz, 3)}</td>
        <td class="hot-intel">${intel}</td>
        <td class="num">+${Number(h.max_db).toFixed(1)}</td>
        <td class="num">${h.hits}</td>
        <td title="${esc(fmtDateTime(h.last_seen))}">${ago(h.last_seen)}</td>
        <td class="nowrap"><button class="btn btn-xs" data-act="tune" data-f="${h.freq_hz}" title="Open Live Spectrum here">TUNE</button>
          <button class="btn btn-xs" data-act="probe" data-f="${h.freq_hz}" title="Run Device Sniffer (rtl_433) here">PROBE</button></td>
      </tr>`;
    }).join('') : `<tr><td colspan="6" class="empty">${total ? 'No hotspots match this filter.' : 'No hotspots yet — run a survey; anything that pops ≥10 dB above the noise lands here.'}</td></tr>`;
    if (this.visible) this.drawLine();
  },

  /* ---------- drawing ---------- */

  range() {
    if (this._range && this._rangeN === this.rows.length) return this._range;
    const samp = [];
    const src = this.rows.length ? this.rows.slice(-20).map((r) => r.ds) : this.live ? [this.downsample(this.live.db)] : [];
    for (const d of src) for (let i = 0; i < d.length; i += 2) if (Number.isFinite(d[i])) samp.push(d[i]);
    if (!samp.length) return [-60, -20];
    const lo = percentile(samp, 0.1) - 2, hi = Math.max(lo + 20, percentile(samp, 0.999) + 2);
    if (this.rows.length) { this._range = [lo, hi]; this._rangeN = this.rows.length; }
    return [lo, hi];
  },

  draw() {
    const g = this.grid;
    const has = g && (this.rows.length || this.live);
    $('.sw-meta', this.root).textContent = g
      ? `· ${fmtMHz(g.start_hz, 0)}–${fmtMHz(g.stop_hz, 0)} MHz · ${(g.bin_hz / 1e3).toFixed(0)} kHz bins · ${this.rows.length} pass${this.rows.length === 1 ? '' : 'es'}`
      : '';
    this.renderEmpty();
    const cursor = $('.scan-cursor', this.root);
    if (!has) {
      const { ctx, w, h } = fitCanvas($('.sweep-line', this.root)); ctx.clearRect(0, 0, w, h);
      this.heatCtx.clearRect(0, 0, this.heat.width, this.heat.height);
      cursor.classList.add('hidden');
      return;
    }
    const W = this.cols;
    const liveDs = this.live ? this.downsample(this.live.db) : null;
    const nrows = this.rows.length + (liveDs ? 1 : 0);
    // Few passes → tall rows (each pass is clearly visible); shrinks as history builds up.
    const H = Math.max(8, Math.min(MAX_ROWS, nrows));
    if (this.heat.width !== W || this.heat.height !== H) { this.heat.width = W; this.heat.height = H; }
    const img = this.heatCtx.createImageData(W, H);
    const px = new Uint32Array(img.data.buffer);
    px.fill(0xff000000);
    const [lo, hi] = this.range();
    const k = 255 / (hi - lo);
    const paint = (d, r) => {
      const base = r * W;
      for (let i = 0; i < W; i++) {
        const v = d[i];
        if (!Number.isFinite(v)) { px[base + i] = 0xff140d06; continue; }
        let c = ((v - lo) * k) | 0;
        c = c < 0 ? 0 : c > 255 ? 255 : c;
        px[base + i] = LUT32[c];
      }
    };
    let r = 0;
    if (liveDs) paint(liveDs, r++);
    for (let j = this.rows.length - 1; j >= 0 && r < H; j--) paint(this.rows[j].ds, r++);
    this.heatCtx.putImageData(img, 0, 0);

    if (this.live && !this.live.stalled && this.live.progress !== undefined) {
      cursor.classList.remove('hidden');
      cursor.style.left = (clamp(this.live.progress, 0, 1) * 100).toFixed(2) + '%';
      cursor.style.height = (100 / H).toFixed(3) + '%';
    } else cursor.classList.add('hidden');
    this.drawLine(liveDs);
  },

  drawLine(liveDs) {
    const cv = $('.sweep-line', this.root);
    const { ctx, w, h } = fitCanvas(cv);
    ctx.clearRect(0, 0, w, h);
    const g = this.grid;
    if (!g || !(this.rows.length || this.live)) return;
    if (liveDs === undefined) liveDs = this.live ? this.downsample(this.live.db) : null;
    const [lo, hi] = this.range();
    const axisH = 18, ph = h - axisH;
    ctx.strokeStyle = C.grid;
    ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
    ctx.fillStyle = C.text;
    for (let d = Math.ceil(lo / 10) * 10; d <= hi; d += 10) {
      const y = (1 - (d - lo) / (hi - lo)) * ph;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      ctx.fillText(d + ' dB', 3, y - 2);
    }
    const path = (d, color, width, fill) => {
      const n = d.length;
      ctx.beginPath();
      let pen = false, firstX = null, lastX = null;
      for (let i = 0; i < n; i++) {
        const v = d[i];
        const x = (i / Math.max(1, n - 1)) * w;
        if (!Number.isFinite(v)) { pen = false; continue; }
        const y = (1 - clamp((v - lo) / (hi - lo), 0, 1)) * ph;
        if (!pen) { ctx.moveTo(x, y); pen = true; if (firstX === null) firstX = x; } else ctx.lineTo(x, y);
        lastX = x;
      }
      ctx.strokeStyle = color; ctx.lineWidth = width; ctx.stroke();
      if (fill && firstX !== null) {
        ctx.lineTo(lastX, ph); ctx.lineTo(firstX, ph); ctx.closePath();
        ctx.fillStyle = 'rgba(57,255,159,0.08)'; ctx.fill();
      }
    };
    const prev = this.rows.length ? this.rows[this.rows.length - 1].ds : null;
    if (liveDs) {
      if (prev) path(prev, 'rgba(185,211,204,0.28)', 1, false);
      path(liveDs, C.green, 1.2, false);
    } else if (prev) {
      if (this.rows.length > 1) path(this.rows[this.rows.length - 2].ds, 'rgba(185,211,204,0.22)', 1, false);
      path(prev, C.green, 1.2, true);
    }
    ctx.fillStyle = C.amber;
    for (const hsp of this.hotspots.values()) {
      if (hsp.freq_hz < g.start_hz || hsp.freq_hz > g.stop_hz) continue;
      const x = ((hsp.freq_hz - g.start_hz) / (g.stop_hz - g.start_hz)) * w;
      ctx.fillRect(x - 1, 0, 2, 6);
    }
    freqAxis(ctx, 0, ph, w, g.start_hz, g.stop_hz);
  },

  renderBands() {
    const el = $('.band-strip', this.root);
    if (!el) return;
    let g = this.grid;
    if (!g) { const p = this.formParams(); g = { start_hz: p.start_mhz * 1e6, stop_hz: p.stop_mhz * 1e6 }; }
    if (!this.bands.length || !(g.stop_hz > g.start_hz)) { el.innerHTML = ''; return; }
    const span = g.stop_hz - g.start_hz;
    const vis = this.bands.filter((b) => b.hi_hz > g.start_hz && b.lo_hz < g.stop_hz)
      .sort((a, b) => a.lo_hz - b.lo_hz || (b.hi_hz - b.lo_hz) - (a.hi_hz - a.lo_hz));
    const laneEnd = [];
    const wpx = el.getBoundingClientRect().width || 800;
    el.innerHTML = vis.map((b) => {
      const lo = Math.max(b.lo_hz, g.start_hz), hi = Math.min(b.hi_hz, g.stop_hz);
      let lane = laneEnd.findIndex((e) => e <= lo);
      if (lane < 0) { lane = laneEnd.length; laneEnd.push(0); }
      laneEnd[lane] = hi;
      const left = ((lo - g.start_hz) / span) * 100, width = ((hi - lo) / span) * 100;
      const col = CAT_COLORS[b.category] || CAT_COLORS.other;
      const showLabel = (width / 100) * wpx > b.label.length * 6.2 + 8;
      return `<div class="band-seg" style="left:${left}%;width:${width}%;top:${lane * 15}px;--bc:${col}"
        title="${esc(b.label)} (${fmtMHz(b.lo_hz, 1)}–${fmtMHz(b.hi_hz, 1)} MHz)\n${esc(b.description || '')}">${showLabel ? esc(b.label) : ''}</div>`;
    }).join('');
    el.style.height = Math.max(1, laneEnd.length) * 15 + 'px';
  },

  bindHover() {
    const wrap = $('.heat-wrap', this.root);
    const hl = $('.hover-line', this.root), hr = $('.hover-readout', this.root);
    const pop = $('.heat-pop', this.root);
    const freqAt = (e) => {
      const r = wrap.getBoundingClientRect();
      const tx = clamp((e.clientX - r.left) / r.width, 0, 1);
      return { r, tx, f: this.grid.start_hz + tx * (this.grid.stop_hz - this.grid.start_hz) };
    };
    wrap.addEventListener('mousemove', (e) => {
      if (!this.grid || !(this.rows.length || this.live) || e.target.closest('.heat-pop')) return;
      const { r, tx, f } = freqAt(e);
      const ty = clamp((e.clientY - r.top) / r.height, 0, 0.9999);
      const rowIdx = Math.floor(ty * this.heat.height);
      const liveOff = this.live ? 1 : 0;
      const row = rowIdx === 0 && this.live ? { db: this.live.db, live: true } : this.rows[this.rows.length - 1 - (rowIdx - liveOff)];
      const i = clamp(Math.floor(tx * this.grid.n), 0, this.grid.n - 1);
      const band = this.bandAt(f);
      const v = row ? row.db[i] : NaN;
      hl.classList.remove('hidden'); hr.classList.remove('hidden');
      hl.style.left = (e.clientX - r.left) + 'px';
      hr.innerHTML = `<b>${fmtMHz(f, 3)} MHz</b>${Number.isFinite(v) ? ` · ${v.toFixed(1)} dB` : ''}${row ? (row.live ? ' · this pass' : ' · ' + ago(row.ts)) : ''}${band ? `<br><span class="dim">${esc(band.label)}</span>` : ''}`;
      hr.style.left = clamp(e.clientX - r.left + 10, 0, r.width - 240) + 'px';
      hr.style.top = clamp(e.clientY - r.top + 10, 0, r.height - 40) + 'px';
    });
    wrap.addEventListener('mouseleave', () => { hl.classList.add('hidden'); hr.classList.add('hidden'); });
    wrap.addEventListener('click', (e) => {
      if (!this.grid || e.target.closest('.heat-pop')) return;
      const { r, f } = freqAt(e);
      const fr = Math.round(f / 1000) * 1000;
      const band = this.bandAt(fr);
      pop.innerHTML = `<div class="hp-f">${fmtMHz(fr, 3)} MHz</div>${band ? `<div class="dim">${esc(band.label)}</div>` : ''}
        <div class="row-actions"><button class="btn btn-xs btn-primary" data-act="tune" data-f="${fr}">≋ TUNE HERE</button>
        <button class="btn btn-xs" data-act="probe" data-f="${fr}">⌖ PROBE</button>
        <button class="icon-btn hp-x" title="Close">✕</button></div>`;
      pop.querySelector('.hp-x').addEventListener('click', (ev) => { ev.stopPropagation(); pop.classList.add('hidden'); });
      pop.classList.remove('hidden');
      hl.classList.add('hidden'); hr.classList.add('hidden');
      pop.style.left = clamp(e.clientX - r.left + 8, 0, r.width - 230) + 'px';
      pop.style.top = clamp(e.clientY - r.top + 8, 0, r.height - 90) + 'px';
    });
  },
};

export default view;
