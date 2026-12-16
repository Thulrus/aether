// LIVE SPECTRUM: live FFT + waterfall, band navigator, wander/seek/scan, click-to-tune,
// demod controls, audio, IQ recording, band guide, hits, bookmarks.
import { $, esc, fmtMHz, fmtHz, fmtBytes, fmtDateTime, fmtTime, clamp, throttle, percentile, fitCanvas, parseTs } from '../util.js';
import { on, emit } from '../bus.js';
import { get, post, del, startMission, tune, record } from '../api.js';
import { state, missionType, missionParams } from '../store.js';
import { ReconnectingWS } from '../ws.js';
import { audio } from '../audio.js';
import { LUT32 } from '../widgets/colormap.js';
import { C, spectrumLine, freqAxis } from '../widgets/charts.js';
import { toast } from '../widgets/toast.js';
import { bands, loadBands, bandAt, CATEGORY_ORDER, catColor, catName } from './spectrum/bands.js';
import { Navigator, F_MIN, F_MAX } from './spectrum/navigator.js';

const PARK = 250000;           // keep the signal off the DC spike when jumping to a new frequency
const WF_ROWS = 420;           // waterfall history rows (internal canvas height)
const BW_DEFAULT = { nfm: 12500, am: 10000, wfm: 200000, off: 12500 };
const BW_OPTIONS = [5000, 6250, 10000, 12500, 25000, 50000, 100000, 150000, 200000];
const STEPS = [100, 1000, 5000, 6250, 12500, 25000, 100000];
const PAGE_FRACTION = 0.8;

// Mission names: prefer the shared catalog (js/missions.js), fall back to UX.md's table.
const FALLBACK_MISSIONS = {
  spectrum: { name: 'Live Spectrum', results: { label: 'Spectrum', hash: '#spectrum' } },
  ism: { name: 'Device Sniffer', results: { label: 'Devices', hash: '#devices' } },
  meters: { name: 'Utility Meters', results: { label: 'Devices', hash: '#devices' } },
  adsb: { name: 'Aircraft Tracker', results: { label: 'Map', hash: '#map' } },
  aprs: { name: 'Ham Beacons', results: { label: 'Map', hash: '#map' } },
  sweep: { name: 'Band Survey', results: { label: 'Sweep', hash: '#sweep' } },
  investigate: { name: 'Hotspot Probe', results: { label: 'Sweep', hash: '#sweep' } },
};
let MM = null;
import('../missions.js').then((m) => { MM = m; }).catch(() => { /* not there yet: use fallback */ });
const mInfo = (t) => MM?.MISSIONS?.[t] || FALLBACK_MISSIONS[t] || { name: t };
function mName(t) {
  try { return MM?.missionName?.(t) || mInfo(t).name || t; } catch { return mInfo(t).name || t; }
}
function mHash(t) {
  const r = mInfo(t).results || FALLBACK_MISSIONS[t]?.results;
  const h = (r && (r.hash || r)) || '#ops';
  return typeof h === 'string' ? (h.startsWith('#') ? h : '#' + h) : '#ops';
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const demodLabel = (d, bw) => (d && d !== 'off' ? `${d.toUpperCase()} ${fmtHz(bw || BW_DEFAULT[d])}` : 'no audio');

const view = {
  id: 'spectrum', label: 'SPECTRUM', icon: '≋',
  visible: false,
  ws: null,
  // Latest known radio parameters (frame header is authoritative for center/rate/offset/bw).
  p: { center_hz: 433920000, rate: 2400000, offset_hz: 0, bandwidth_hz: 12500, demod: 'off', gain: 'auto', squelch_db: null, volume: 1 },
  frame: null, avg: null, peak: null,
  floorS: null, maxS: null,
  auto: true, manMin: -60, manMax: 0,
  lastFrameAt: 0,
  pendingOffset: null,
  step: 1000,
  drawQueued: false,
  lastHeader: null,
  scan: null,            // params.scan from status
  noiseDb: null,         // params.noise_db from status
  sqlRel: null,          // squelch "open at +X dB over noise" (null = off)
  scanCfg: { range: 'band', threshold_db: 12, dwell_s: 10 },
  hotspots: [],
  bookmarks: [],
  tab: 'guide',
  unreadHits: 0,
  openCats: new Set(['weather', 'amateur', 'aviation']),
  navInited: false,

  init(root) {
    this.root = root;
    root.innerHTML = `
      <div class="view-head sx-head"><h1>LIVE SPECTRUM</h1><span class="view-sub">see &amp; hear a 2.4 MHz slice of the airwaves · wander the bands · seek &amp; scan for signals</span></div>
      <div class="spec-controls panel sx-top">
        <div class="freq-block">
          <div class="freq-label">TUNED <span class="dim">MHz</span></div>
          <input class="freq-input" spellcheck="false" title="Type a frequency (e.g. 162.55) and press Enter. Mouse wheel: ±step">
          <div class="freq-sub"></div>
        </div>
        <div class="ctl sx-wander">
          <div class="ctl-l">WANDER <span class="sx-hint">page · seek next signal</span></div>
          <div class="sx-wander-row">
            <button class="btn sx-page" data-d="-1" title="Move down one screen (PageDown)">◀◀</button>
            <button class="btn btn-primary sx-seek" data-d="down" title="Jump down to the next signal above the threshold">◀ SEEK</button>
            <button class="btn btn-primary sx-seek" data-d="up" title="Jump up to the next signal above the threshold">SEEK ▶</button>
            <button class="btn sx-page" data-d="1" title="Move up one screen (PageUp)">▶▶</button>
          </div>
        </div>
        <div class="ctl">
          <div class="ctl-l">DEMOD</div>
          <div class="seg demod-seg">
            ${['off', 'nfm', 'am', 'wfm'].map((m) => `<button data-m="${m}" title="${{ off: 'No audio: just watch', nfm: 'Narrow FM: two-way radio, ham, NOAA', am: 'AM: aircraft, CB', wfm: 'Wide FM: broadcast radio' }[m]}">${m.toUpperCase()}</button>`).join('')}
          </div>
        </div>
        <div class="ctl">
          <div class="ctl-l">BANDWIDTH</div>
          <select class="bw-sel">${BW_OPTIONS.map((b) => `<option value="${b}">${fmtHz(b)}</option>`).join('')}</select>
        </div>
        <div class="ctl">
          <div class="ctl-l">STEP</div>
          <select class="step-sel" title="Tuning step for wheel / arrow keys">${STEPS.map((s) => `<option value="${s}" ${s === 1000 ? 'selected' : ''}>${fmtHz(s)}</option>`).join('')}</select>
        </div>
        <div class="sx-row2">
          <div class="sx-context"></div>
          <div class="sx-buttons">
            <button class="btn btn-primary audio-btn">🔊 ENABLE AUDIO</button>
            <button class="btn rec-btn" title="Record raw IQ samples of the whole 2.4 MHz view">● REC IQ</button>
          </div>
        </div>
      </div>

      <div class="spec-main sx-main">
        <div class="spec-display panel">
          <div class="sx-nav-bar">
            <span class="sx-nav-title">BAND MAP</span>
            <span class="dim sx-nav-range"></span>
            <span class="sx-legend"><i class="lg-view"></i>view <i class="lg-hot"></i>hotspot <i class="lg-bm"></i>bookmark</span>
            <span class="grow"></span>
            <button class="btn btn-xs sx-zoom" data-z="in" title="Zoom in">＋</button>
            <button class="btn btn-xs sx-zoom" data-z="out" title="Zoom out">－</button>
            <button class="btn btn-xs sx-zoom" data-z="tuned" title="Center the map on the tuned frequency">⌖ TUNED</button>
            <button class="btn btn-xs sx-zoom" data-z="full" title="Show the whole tuner range">FULL</button>
            <button class="btn btn-xs btn-amber sx-survey" title="Run a one-pass Band Survey over the map's range, then come back here">▤ SURVEY THIS RANGE</button>
          </div>
          <div class="sx-nav"></div>
          <div class="sx-scan">
            <div class="sx-scan-status"></div>
            <div class="sx-scan-ctl">
              <select class="sx-scan-range" title="What range SCAN patrols">
                <option value="band">this band</option>
                <option value="visible">band map range</option>
                <option value="custom">custom…</option>
              </select>
              <span class="sx-custom hidden"><input class="sx-lo" placeholder="from MHz"><span class="dim">–</span><input class="sx-hi" placeholder="to MHz"></span>
              <label class="sx-num" title="How far above the noise floor counts as a signal">THR <input type="number" class="sx-thr" value="12" min="4" max="40" step="1">dB</label>
              <label class="sx-num" title="Longest time SCAN stays on one active signal">DWELL <input type="number" class="sx-dwell" value="10" min="2" max="120" step="1">s</label>
              <button class="btn btn-xs btn-primary sx-scan-go" title="Patrol the range and stop on every active signal">⟳ SCAN</button>
              <button class="btn btn-xs sx-skip" title="Ignore this signal for the rest of the scan">SKIP ⏭</button>
              <button class="btn btn-xs btn-danger sx-stop" title="Stop seek/scan and stay here">■ STOP</button>
            </div>
          </div>
          <div class="fft-wrap"><canvas class="fft"></canvas></div>
          <div class="wf-wrap">
            <canvas class="wf"></canvas>
            <div class="passband"><div class="pb-center"></div></div>
            <div class="hover-line hidden"></div>
            <div class="hover-readout hidden"></div>
          </div>
          <div class="scale-ctl">
            <label class="mini-check"><input type="checkbox" class="sc-auto" checked> AUTO dB</label>
            <span class="dim">MIN</span><input type="range" class="sc-min" min="-160" max="40" step="1" value="-60" disabled>
            <span class="sc-min-v">—</span>
            <span class="dim">MAX</span><input type="range" class="sc-max" min="-160" max="40" step="1" value="0" disabled>
            <span class="sc-max-v">—</span>
            <span class="grow"></span>
            <span class="dim sx-mouse-hint">click: tune · drag: fine-tune · shift/middle-drag: pan · wheel: step</span>
            <span class="dim spec-fps"></span>
          </div>
          <div class="spec-overlay hidden"><div class="sx-start"></div></div>
        </div>

        <div class="spec-side">
          <div class="panel sx-signal">
            <div class="panel-title">SIGNAL</div>
            <div class="smeter"><div class="smeter-fill"></div><div class="smeter-sql"></div></div>
            <div class="smeter-scale"><span>0</span><span>10</span><span>20</span><span>30</span><span>40</span><span>50 dB</span></div>
            <div class="smeter-read"></div>
            <div class="audio-read dim"></div>
            <div class="sx-rx">
              <div class="sx-rx-row">
                <span class="sx-rx-l">GAIN</span>
                <label class="mini-check"><input type="checkbox" class="gain-auto" checked> AUTO</label>
                <input type="range" class="gain-r" min="0" max="50" step="0.5" value="30" disabled><span class="gain-v">AUTO</span>
              </div>
              <div class="sx-rx-row" title="Audio only plays when the signal is this far above the noise floor">
                <span class="sx-rx-l">SQUELCH</span>
                <label class="mini-check"><input type="checkbox" class="sql-on"> ON</label>
                <input type="range" class="sql-r" min="0" max="40" step="1" value="10" disabled><span class="sql-v">OFF</span>
              </div>
              <div class="sx-rx-row">
                <span class="sx-rx-l">VOLUME</span>
                <span></span>
                <input type="range" class="vol-r" min="0" max="3" step="0.05" value="1"><span class="vol-v">1.00</span>
              </div>
            </div>
          </div>
          <div class="panel sx-tabs-panel">
            <div class="sx-tabs">
              <button data-t="guide" class="on">GUIDE</button>
              <button data-t="hits">HITS <span class="sx-hits-n"></span></button>
              <button data-t="bm">BOOKMARKS</button>
              <button data-t="rec">REC</button>
            </div>
            <div class="sx-tab" data-t="guide">
              <input class="sx-search" placeholder="search bands &amp; places… (e.g. weather, ham, 462)">
              <div class="sx-guide"></div>
            </div>
            <div class="sx-tab hidden" data-t="hits">
              <div class="sx-note">Signals found by SEEK/SCAN. Every hit is also logged as a <a href="#sweep">hotspot</a> and shows in the Overview feed. Click a hit to go back; ★ bookmarks it.</div>
              <div class="sx-hits"></div>
            </div>
            <div class="sx-tab hidden" data-t="bm">
              <form class="bm-add"><input class="bm-name" placeholder="name current freq…"><button class="btn" type="submit" title="Bookmark the tuned frequency">＋</button></form>
              <div class="bm-list"></div>
              <div class="sx-sub-h">PRESETS</div>
              <div class="sp-presets"></div>
            </div>
            <div class="sx-tab hidden" data-t="rec">
              <div class="sx-note">Raw IQ captures of the whole 2.4 MHz view (REC IQ). Replay with <code>rtl_433 -r file.cu8</code>.</div>
              <div class="rec-list"></div>
            </div>
          </div>
        </div>
      </div>`;

    this.fftCanvas = $('.fft', root);
    this.wf = $('.wf', root);
    this.wfCtx = this.wf.getContext('2d');
    this.wf.width = 2048; this.wf.height = WF_ROWS;
    this.wfCtx.fillStyle = '#000'; this.wfCtx.fillRect(0, 0, 2048, WF_ROWS);

    this.nav = new Navigator($('.sx-nav', root), {
      getView: () => ({ center: this.p.center_hz, rate: this.p.rate, tuned: this.tunedHz(), scan: this.scan, running: this.running() }),
      onTune: (f) => this.tuneTo(f),
      onRange: (lo, hi) => { $('.sx-nav-range', root).textContent = `${fmtMHz(lo, 1)} – ${fmtMHz(hi, 1)} MHz`; },
    });
    this.nav.centerOn(this.p.center_hz, 50e6);

    this.bindControls();
    this.bindWander();
    this.bindScan();
    this.bindTabs();
    this.bindWaterfall();

    on('status-changed', () => this.syncFromStatus());
    on('presets', () => this.renderPresets());
    on('audio-state', () => this.renderAudio());
    on('sweep', () => { if (this.visible) this.nav.fetchOverview(); });
    on('hotspot', (h) => this.onHotspot(h));
    window.addEventListener('resize', () => { if (this.visible) { this.queueDraw(); this.nav.draw(); } });
    setInterval(() => {
      if (!this.visible) return;
      this.renderOverlay(); this.renderAudio(); this.renderScan(); this.reanchorSquelch();
    }, 500);
    setInterval(() => { if (this.visible) { this.loadHotspots(); this.nav.fetchOverview(); } }, 45000);

    loadBands().then(() => { this.renderGuide(); this.renderContext(); this.nav.draw(); this._startSig = null; this.renderOverlay(); });
    this.syncFromStatus();
    this.renderPresets();
    this.renderAudio();
    this.renderGuide();
  },

  show() {
    this.visible = true;
    if (!this.ws) {
      this.ws = new ReconnectingWS('/ws/spectrum', { binary: true, onMessage: (b) => this.onFrame(b) });
    }
    this.loadBookmarks();
    this.loadRecordings();
    this.loadHotspots();
    this.syncFromStatus();
    this.nav.fetchOverview();
    this.queueDraw();
    requestAnimationFrame(() => this.nav.draw());
  },

  hide() {
    this.visible = false;
    if (this.ws) { this.ws.close(); this.ws = null; }
  },

  onKey(e) {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const d = (e.key === 'ArrowRight' ? 1 : -1) * this.step * (e.shiftKey ? 10 : 1);
      this.setOffset(this.curOffset() + d, true);
      e.preventDefault();
    } else if (e.key === 'PageUp' || e.key === 'PageDown') {
      this.page(e.key === 'PageUp' ? 1 : -1);
      e.preventDefault();
    }
  },

  /* ---------------- state sync ---------------- */

  running() { return missionType() === 'spectrum'; },
  curOffset() { return this.pendingOffset ?? this.p.offset_hz; },
  tunedHz() { return this.p.center_hz + this.curOffset(); },
  noise() { return this.noiseDb ?? this.floorS; },

  syncFromStatus() {
    if (!this.root) return;
    if (!this.running()) this.updateMeter();
    if (this.running()) {
      const mp = missionParams();
      for (const k of ['demod', 'gain', 'squelch_db', 'volume']) if (k in mp) this.p[k] = mp[k];
      if (!this.lastHeader || Date.now() - this.lastFrameAt > 1500) {
        for (const k of ['center_hz', 'rate', 'offset_hz', 'bandwidth_hz']) if (mp[k] !== undefined && mp[k] !== null) this.p[k] = mp[k];
      }
      this.scan = mp.scan || null;
      if (typeof mp.noise_db === 'number') this.noiseDb = mp.noise_db;
      if (this.p.squelch_db === null || this.p.squelch_db === undefined) this.sqlRel = null;
      else if (this.sqlRel === null && this.noise() !== null) this.sqlRel = clamp(Math.round(this.p.squelch_db - this.noise()), 0, 40);
      if (!this.navInited && this.p.center_hz) { this.nav.centerOn(this.p.center_hz, 50e6); this.navInited = true; }
    } else {
      this.scan = null;
    }
    this.renderControls();
    this.renderOverlay();
    this.renderRec();
    this.renderScan();
    this.renderHits();
    this.nav.draw();
  },

  renderControls() {
    const r = this.root;
    const fi = $('.freq-input', r);
    if (document.activeElement !== fi) fi.value = fmtMHz(this.tunedHz(), 4);
    $('.freq-sub', r).innerHTML =
      `CENTER <b>${fmtMHz(this.p.center_hz, 3)}</b> · OFFSET <b>${this.curOffset() >= 0 ? '+' : ''}${fmtHz(this.curOffset())}</b> · VIEW <b>${fmtMHz(this.p.center_hz - this.p.rate / 2, 2)}–${fmtMHz(this.p.center_hz + this.p.rate / 2, 2)}</b>`;
    for (const b of r.querySelectorAll('.demod-seg button')) b.classList.toggle('on', b.dataset.m === this.p.demod);
    const bw = $('.bw-sel', r);
    if (![...bw.options].some((o) => Number(o.value) === this.p.bandwidth_hz)) {
      bw.insertAdjacentHTML('beforeend', `<option value="${this.p.bandwidth_hz}">${fmtHz(this.p.bandwidth_hz)}</option>`);
    }
    if (document.activeElement !== bw) bw.value = String(this.p.bandwidth_hz);
    const ga = $('.gain-auto', r), gr = $('.gain-r', r);
    if (document.activeElement !== gr) {
      const auto = this.p.gain === 'auto' || this.p.gain === null || this.p.gain === undefined;
      ga.checked = auto; gr.disabled = auto;
      if (!auto) gr.value = this.p.gain;
      $('.gain-v', r).textContent = auto ? 'AUTO' : Number(this.p.gain).toFixed(1) + ' dB';
    }
    const so = $('.sql-on', r), sr = $('.sql-r', r);
    if (document.activeElement !== sr) {
      const on_ = this.sqlRel !== null;
      so.checked = on_; sr.disabled = !on_;
      if (on_) sr.value = this.sqlRel;
      $('.sql-v', r).textContent = on_ ? `+${this.sqlRel} dB` : 'OFF';
    }
    const vr = $('.vol-r', r);
    if (document.activeElement !== vr && this.p.volume !== undefined) {
      vr.value = this.p.volume;
      $('.vol-v', r).textContent = Number(this.p.volume).toFixed(2);
    }
    this.placePassband();
    this.renderContext();
  },

  /** Band label/description for the tuned frequency + suggested mode. */
  renderContext() {
    const el = $('.sx-context', this.root);
    if (!el) return;
    const f = this.tunedHz();
    const b = bandAt(f);
    const key = `${b?.label}|${this.p.demod}|${this.p.bandwidth_hz}|${this.running()}`;
    if (key === this._ctxKey) return;
    this._ctxKey = key;
    if (!b) {
      el.innerHTML = `<span class="sx-ctx-band dim">No allocation listed here</span><span class="sx-ctx-desc dim">uncharted territory. Use SEEK ▶ or the band map to find activity.</span>`;
      return;
    }
    let action = '';
    if (b.mission) {
      action = `<button class="btn btn-xs btn-amber sx-ctx-mission" data-m="${esc(b.mission)}">better with ${esc(mName(b.mission))} →</button>`;
    } else if (b.demod && b.demod !== 'off' && (b.demod !== this.p.demod || (b.bandwidth_hz && b.bandwidth_hz !== this.p.bandwidth_hz))) {
      action = `<button class="btn btn-xs btn-primary sx-ctx-use" title="Switch demodulator and bandwidth to the usual setup for this band">USE ${esc(demodLabel(b.demod, b.bandwidth_hz))}</button>`;
    } else if (b.demod === 'off') {
      action = '<span class="dim">· digital/data: little to hear, watch the waterfall</span>';
    } else {
      action = '<span class="ok">· mode matches ✓</span>';
    }
    el.innerHTML = `<span class="sx-ctx-dot" style="background:${catColor(b.category)}"></span>` +
      `<span class="sx-ctx-band" style="color:${catColor(b.category)}">${esc(b.label)}</span>` +
      `<span class="sx-ctx-desc" title="${esc(b.description || '')}">${esc(b.description || '')}${b.demod && b.demod !== 'off' ? `<span class="dim"> · try ${esc(demodLabel(b.demod, b.bandwidth_hz))}</span>` : ''}</span>` +
      `<span class="sx-ctx-act">${action}</span>`;
    $('.sx-ctx-use', el)?.addEventListener('click', () => {
      const extra = { demod: b.demod, bandwidth_hz: b.bandwidth_hz || BW_DEFAULT[b.demod] };
      Object.assign(this.p, extra);
      this.renderControls();
      this.send(extra);
      if (!audio.enabled) toast('Mode set. Click ENABLE AUDIO to listen.', 'info');
    });
    $('.sx-ctx-mission', el)?.addEventListener('click', () => this.launchMission(b.mission, b));
  },

  /* ---------------- overlay / start panel ---------------- */

  renderOverlay() {
    const ov = $('.spec-overlay', this.root);
    const box = $('.sx-start', ov);
    const m = state.status?.mission;
    if (this.running()) {
      const stale = Date.now() - this.lastFrameAt > 2500;
      if (m.state === 'error') {
        ov.classList.remove('hidden', 'ov-soft');
        this.setStart('err|' + m.error, () => `
          <div class="ov-title">RECEIVER FAULT</div>
          <div class="sx-start-p">${esc(m.error || 'Live Spectrum reported an error.')}</div>
          <div class="sx-start-p dim">Often another program (gqrx, rtl_433…) is holding the dongle. Close it and retry.</div>
          <button class="btn btn-primary btn-big sx-retry">↻ RETRY</button>`, (el) => {
          $('.sx-retry', el).addEventListener('click', () => this.startAt(this.tunedHz(), {}));
        });
      } else if (stale) {
        ov.classList.remove('hidden');
        ov.classList.add('ov-soft');
        this.setStart('acq', () => `<div class="ov-title">ACQUIRING…</div><div class="sx-start-p dim">Opening the radio and waiting for the first spectrum frames.</div>`);
      } else ov.classList.add('hidden');
      return;
    }
    ov.classList.remove('hidden', 'ov-soft');
    // Band Survey that will come back here
    if (m && m.type === 'sweep' && m.params?.then?.type === 'spectrum' && m.state !== 'error') {
      const act = m.activity || {};
      const pct = act.progress !== null && act.progress !== undefined ? Math.round(act.progress * 100) : null;
      this.setStart('survey', () => `
        <div class="ov-title">SURVEYING…</div>
        <div class="sx-start-p sx-survey-line"></div>
        <div class="sx-prog"><div class="sx-prog-fill"></div></div>
        <div class="sx-start-p dim">Live Spectrum resumes automatically when the pass is done; the band map will show the new survey data.</div>
        <button class="btn sx-survey-cancel">✕ CANCEL &amp; RETURN NOW</button>`, (el) => {
        $('.sx-survey-cancel', el).addEventListener('click', async () => {
          const back = state.status?.mission?.params?.then?.params || {};
          try { await startMission('spectrum', back); toast('Survey cancelled: back to Live Spectrum'); } catch { /* toast */ }
        });
      });
      $('.sx-survey-line', box).textContent = `${act.headline || `Band Survey ${m.params.start_mhz}–${m.params.stop_mhz} MHz`}${pct !== null ? ` · ${pct}%` : ''}${act.detail ? ' · ' + act.detail : ''}`;
      $('.sx-prog-fill', box).style.width = (pct ?? 5) + '%';
      return;
    }
    const busy = m && m.state !== 'done' && m.state !== 'error' ? m.type : null;
    const sig = `start|${busy}|${bands.poi.length}|${bands.list.length}`;
    this.setStart(sig, () => {
      const poi = bands.poi.slice(0, 10).map((p, i) => `
        <button class="sx-poi" data-i="${i}" style="--c:${catColor(p.category)}" title="${esc(p.description || '')}">
          <span class="sx-poi-n">${esc(p.name)}</span>
          <span class="sx-poi-f">${fmtMHz(p.freq_hz, 3)} MHz · ${esc(demodLabel(p.demod, p.bandwidth_hz))}</span>
          <span class="sx-poi-d">${esc(p.description || '')}</span>
        </button>`).join('');
      const chips = bands.list.filter((b) => !b.mission && b.category !== 'cellular')
        .map((b) => `<button class="sx-chip" data-l="${esc(b.label)}" style="--c:${catColor(b.category)}" title="${esc(b.description || '')}">${esc(b.label)}</button>`).join('');
      return `
        <div class="ov-title">LIVE SPECTRUM</div>
        <div class="sx-start-p">Live Spectrum shows a <b>2.4 MHz slice of the airwaves</b> as a waterfall: time scrolls downward and every bright streak is a transmission. <b>Click a signal to listen.</b> The band map, ◀◀ ▶▶ and SEEK let you wander anywhere from 24 MHz to 1.7 GHz.</div>
        ${busy ? `<div class="sx-start-p amber">⚠ The radio is busy with <b>${esc(mName(busy))}</b>; starting Live Spectrum will stop it (one radio, one mission at a time).</div>` : ''}
        <div class="ov-row"><input class="ov-freq" value="${fmtMHz(this.tunedHz(), 3)}"><span class="dim">MHz</span><button class="btn btn-primary btn-big ov-start">▶ START LISTENING</button></div>
        <div class="sx-start-h">GOOD PLACES TO START</div>
        <div class="sx-poi-grid">${poi}</div>
        <div class="sx-start-h">OR JUMP TO A BAND</div>
        <div class="sx-chips">${chips}</div>`;
    }, (el) => {
      const start = () => {
        const f = parseFreq($('.ov-freq', el).value);
        if (!f) { toast('Enter a frequency in MHz, e.g. 162.55', 'warn'); return; }
        this.startAt(f, {});
      };
      $('.ov-start', el).addEventListener('click', start);
      $('.ov-freq', el).addEventListener('keydown', (e) => { if (e.key === 'Enter') start(); });
      el.querySelectorAll('.sx-poi').forEach((b) => b.addEventListener('click', () => this.goPoi(bands.poi[Number(b.dataset.i)])));
      el.querySelectorAll('.sx-chip').forEach((b) => b.addEventListener('click', () => this.goBand(bands.list.find((x) => x.label === b.dataset.l))));
    });
  },

  /** Re-render the overlay box only when its signature changes (keeps input focus). */
  setStart(sig, html, bind) {
    if (this._startSig === sig) return;
    this._startSig = sig;
    const box = $('.sx-start', this.root);
    box.innerHTML = html();
    bind?.(box);
  },

  renderRec() {
    const rec = state.status?.recording;
    const b = $('.rec-btn', this.root);
    const active = !!rec?.active;
    b.classList.toggle('rec-on', active);
    b.textContent = active ? `■ STOP ${fmtBytes(rec.bytes)}` : '● REC IQ';
    b.disabled = !this.running();
    if (this._wasRec && !active) this.loadRecordings();
    this._wasRec = active;
  },

  renderAudio() {
    const st = audio.state();
    const b = $('.audio-btn', this.root);
    if (!st.enabled) { b.textContent = '🔊 ENABLE AUDIO'; b.className = 'btn btn-primary audio-btn'; }
    else if (st.muted) { b.textContent = '🔇 MUTED'; b.className = 'btn btn-amber audio-btn'; }
    else { b.textContent = '🔊 MUTE'; b.className = 'btn audio-btn'; }
    const ar = $('.audio-read', this.root);
    if (!st.enabled) ar.textContent = 'audio off: press ENABLE AUDIO';
    else if (this.p.demod === 'off') ar.textContent = 'demod OFF: pick NFM / AM / WFM to hear the passband';
    else ar.textContent = st.flowing ? `audio ▶ level ${(audio.level * 100).toFixed(0)}%` : 'audio idle (squelch closed or no stream)';
  },

  /* ---------------- controls ---------------- */

  bindControls() {
    const r = this.root;
    const fi = $('.freq-input', r);
    fi.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const f = parseFreq(fi.value);
        if (f) this.tuneTo(f);
        fi.blur();
      } else if (e.key === 'Escape') { fi.blur(); this.renderControls(); }
    });
    fi.addEventListener('blur', () => this.renderControls());
    fi.addEventListener('wheel', (e) => {
      e.preventDefault();
      this.setOffset(this.curOffset() + (e.deltaY < 0 ? 1 : -1) * this.step, true);
    }, { passive: false });

    r.querySelectorAll('.demod-seg button').forEach((b) => b.addEventListener('click', () => {
      const m = b.dataset.m;
      this.p.demod = m;
      this.p.bandwidth_hz = BW_DEFAULT[m];
      this.renderControls();
      this.send({ demod: m, bandwidth_hz: BW_DEFAULT[m] });
      if (m !== 'off' && !audio.enabled) toast('Click ENABLE AUDIO to listen', 'info');
    }));
    $('.bw-sel', r).addEventListener('change', (e) => {
      this.p.bandwidth_hz = Number(e.target.value);
      this.placePassband();
      this.send({ bandwidth_hz: this.p.bandwidth_hz });
    });
    $('.step-sel', r).addEventListener('change', (e) => { this.step = Number(e.target.value); });

    const ga = $('.gain-auto', r), gr = $('.gain-r', r);
    ga.addEventListener('change', () => {
      gr.disabled = ga.checked;
      this.p.gain = ga.checked ? 'auto' : Number(gr.value);
      $('.gain-v', r).textContent = ga.checked ? 'AUTO' : Number(gr.value).toFixed(1) + ' dB';
      this.send({ gain: this.p.gain });
    });
    const sendGain = throttle((v) => this.send({ gain: v }), 250);
    gr.addEventListener('input', () => {
      this.p.gain = Number(gr.value);
      $('.gain-v', r).textContent = this.p.gain.toFixed(1) + ' dB';
      sendGain(this.p.gain);
    });

    // Squelch is shown relative to the noise floor; the backend gets an absolute dB value.
    const so = $('.sql-on', r), sr = $('.sql-r', r);
    so.addEventListener('change', () => {
      sr.disabled = !so.checked;
      this.sqlRel = so.checked ? Number(sr.value) || 10 : null;
      sr.value = this.sqlRel ?? sr.value;
      $('.sql-v', r).textContent = so.checked ? `+${this.sqlRel} dB` : 'OFF';
      this.p.squelch_db = this.absSquelch();
      this.send({ squelch_db: this.p.squelch_db });
      if (so.checked) toast(`Squelch: audio opens when a signal is ${this.sqlRel} dB over the noise floor`);
      this.queueDraw();
    });
    const sendSql = throttle((v) => this.send({ squelch_db: v }), 250);
    sr.addEventListener('input', () => {
      this.sqlRel = Number(sr.value);
      $('.sql-v', r).textContent = `+${this.sqlRel} dB`;
      this.p.squelch_db = this.absSquelch();
      sendSql(this.p.squelch_db);
      this.queueDraw();
    });

    const vr = $('.vol-r', r);
    const sendVol = throttle((v) => this.send({ volume: v }), 250);
    vr.addEventListener('input', () => {
      this.p.volume = Number(vr.value);
      $('.vol-v', r).textContent = this.p.volume.toFixed(2);
      sendVol(this.p.volume);
    });

    $('.audio-btn', r).addEventListener('click', async () => {
      if (!audio.enabled) {
        try { await audio.enable(); } catch (e) { toast('Audio failed: ' + e.message, 'error'); }
      } else audio.toggleMute();
      this.renderAudio();
    });
    $('.audio-btn', r).addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (audio.enabled) { audio.disable(); this.renderAudio(); toast('Audio stream closed'); }
    });
    $('.audio-btn', r).title = 'Click: enable / mute (space). Right-click: close audio stream.';

    $('.rec-btn', r).addEventListener('click', async () => {
      const active = !!state.status?.recording?.active;
      try {
        await record(!active);
        toast(active ? 'Recording stopped: see the REC tab' : 'Recording raw IQ of the whole view…');
        if (active) setTimeout(() => { this.loadRecordings(); this.setTab('rec'); }, 500);
      } catch { /* toast shown */ }
    });

    const sc = $('.sc-auto', r), mn = $('.sc-min', r), mx = $('.sc-max', r);
    sc.addEventListener('change', () => {
      this.auto = sc.checked;
      mn.disabled = mx.disabled = this.auto;
      if (!this.auto) {
        const [a, b] = this.range();
        mn.value = Math.round(a); mx.value = Math.round(b);
        this.manMin = Number(mn.value); this.manMax = Number(mx.value);
      }
      this.queueDraw();
    });
    const upd = () => {
      this.manMin = Math.min(Number(mn.value), Number(mx.value) - 5);
      this.manMax = Math.max(Number(mx.value), this.manMin + 5);
      this.queueDraw();
    };
    mn.addEventListener('input', upd); mx.addEventListener('input', upd);

    $('.bm-add', r).addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = $('.bm-name', r).value.trim() || fmtMHz(this.tunedHz(), 4) + ' MHz';
      await this.addBookmark(name, Math.round(this.tunedHz()), this.p.demod, this.p.bandwidth_hz);
      $('.bm-name', r).value = '';
    });
  },

  absSquelch() {
    if (this.sqlRel === null) return null;
    const n = this.noise();
    return n === null ? -40 : Math.round(n + this.sqlRel);
  },

  /** Keep squelch relative to the noise floor after retunes (noise changes from band to band). */
  reanchorSquelch() {
    if (!this.running() || this.sqlRel === null || this.noise() === null) return;
    const want = this.absSquelch();
    if (this.p.squelch_db === null || Math.abs(want - this.p.squelch_db) > 3) {
      this.p.squelch_db = want;
      this.send({ squelch_db: want });
    }
  },

  send: async function (params) {
    if (!this.running()) return;
    try { await tune(params); } catch { /* toast shown */ }
  },

  setOffset(off, immediate = false) {
    const half = this.p.rate / 2;
    off = Math.round(clamp(off, -half * 0.98, half * 0.98));
    this.pendingOffset = off;
    this.renderControls();
    this.queueDraw();
    this.nav.draw();
    if (immediate) this.sendOffsetNow(off); else this.sendOffset(off);
  },

  sendOffset: throttle(function (off) { view.sendOffsetNow(off); }, 120),

  async sendOffsetNow(off) {
    if (!this.running()) return;
    try {
      await tune({ offset_hz: off }, { quiet: false });
      this.p.offset_hz = off;
    } catch { /* toast shown */ }
    if (this.pendingOffset === off) setTimeout(() => { if (this.pendingOffset === off) this.pendingOffset = null; }, 400);
  },

  /** Tune to an absolute frequency, retuning the center only when it's outside the current span. */
  async tuneTo(f, extra = {}) {
    f = clamp(f, F_MIN, F_MAX);
    if (!this.running()) return this.startAt(f, extra);
    const inSpan = Math.abs(f - this.p.center_hz) < this.p.rate * 0.42;
    if (inSpan) {
      this.pendingOffset = Math.round(f - this.p.center_hz);
      this.renderControls();
      await this.send({ offset_hz: this.pendingOffset, ...extra });
    } else {
      this.p.center_hz = Math.round(f - PARK);
      this.pendingOffset = PARK;
      this.renderControls();
      this.markRetune();
      this.nav.follow(this.p.center_hz, this.p.rate);
      await this.send({ center_hz: this.p.center_hz, offset_hz: PARK, ...extra });
    }
    this.nav.draw();
  },

  async startAt(f, extra) {
    try {
      const prev = state.status?.mission;
      await startMission('spectrum', {
        center_hz: Math.round(f - PARK), offset_hz: PARK, rate: 2400000,
        demod: this.p.demod || 'off', bandwidth_hz: this.p.bandwidth_hz, gain: this.p.gain ?? 'auto', ...extra,
      });
      this.p.center_hz = Math.round(f - PARK);
      this.pendingOffset = null;
      this.p.offset_hz = PARK;
      this.nav.follow(this.p.center_hz, this.p.rate);
      const stopped = prev && prev.type !== 'spectrum' && prev.state !== 'done' ? ` (stopped ${mName(prev.type)})` : '';
      toast(`Live Spectrum starting at ${fmtMHz(f, 4)} MHz${stopped}`);
    } catch { /* toast shown */ }
  },

  /** Start the receiver if needed; resolves true once it's streaming. */
  async ensureRunning() {
    const m = state.status?.mission;
    if (m?.type === 'spectrum' && m.state === 'running') return true;
    if (m?.type !== 'spectrum') await this.startAt(this.tunedHz(), {});
    const t0 = Date.now();
    while (Date.now() - t0 < 10000) {
      await sleep(300);
      const s = state.status?.mission;
      if (s?.type === 'spectrum' && s.state === 'running') return true;
      if (s?.type === 'spectrum' && s.state === 'error') return false;
    }
    toast('Live Spectrum did not come up in time', 'warn');
    return false;
  },

  /* ---------------- wander: page / pan / band guide ---------------- */

  bindWander() {
    const r = this.root;
    r.querySelectorAll('.sx-page').forEach((b) => b.addEventListener('click', () => this.page(Number(b.dataset.d))));
    r.querySelectorAll('.sx-seek').forEach((b) => b.addEventListener('click', () => this.seek(b.dataset.d)));
    r.querySelectorAll('.sx-zoom').forEach((b) => b.addEventListener('click', () => {
      const z = b.dataset.z;
      if (z === 'in') this.nav.zoom(0.5, this.tunedHz());
      else if (z === 'out') this.nav.zoom(2, this.tunedHz());
      else if (z === 'full') this.nav.full();
      else this.nav.centerOn(this.tunedHz());
    }));
    $('.sx-survey', r).addEventListener('click', () => this.surveyRange());
    $('.sx-search', r).addEventListener('input', () => this.renderGuide());
  },

  async page(dir) {
    const rate = this.p.rate || 2400000;
    const target = clamp(this.p.center_hz + dir * PAGE_FRACTION * rate, F_MIN + rate / 2, F_MAX - rate / 2);
    if (!this.running()) { await this.startAt(target + this.curOffset(), {}); return; }
    if (this.scan?.mode) await this.postScan({ action: 'stop' }, true);
    this.p.center_hz = Math.round(target);
    this.renderControls();
    this.markRetune();
    this.nav.follow(this.p.center_hz, rate);
    this.nav.draw();
    this.sendCenter(this.p.center_hz);
  },

  sendCenter: throttle(function (c) { view.send({ center_hz: Math.round(c) }); }, 200),

  goPoi(p) {
    if (!p) return;
    const extra = {};
    if (p.demod) extra.demod = p.demod;
    if (p.bandwidth_hz) extra.bandwidth_hz = p.bandwidth_hz;
    Object.assign(this.p, extra);
    this.renderControls();
    this.tuneTo(p.freq_hz, extra);
    this.nav.centerOn(p.freq_hz, Math.max(this.nav.span, 10e6));
    if (extra.demod && extra.demod !== 'off' && !audio.enabled) toast(`${p.name}: click ENABLE AUDIO to listen`, 'info');
    else toast(`Tuning to ${p.name}`);
  },

  goBand(b) {
    if (!b) return;
    if (b.mission) { this.launchMission(b.mission, b); return; }
    const width = b.hi_hz - b.lo_hz;
    const rate = this.p.rate || 2400000;
    const f = width <= rate * 0.8 ? (b.lo_hz + b.hi_hz) / 2 : b.lo_hz + rate * 0.5;
    const extra = {};
    if (b.demod) { extra.demod = b.demod; extra.bandwidth_hz = b.bandwidth_hz || BW_DEFAULT[b.demod]; }
    Object.assign(this.p, extra);
    this.renderControls();
    this.nav.userMoved = Date.now();
    this.nav.setRange(b.lo_hz - width * 0.1, b.hi_hz + width * 0.1);
    this.tuneTo(Math.round(f), extra);
    toast(`${b.label}: ${fmtMHz(b.lo_hz, 1)}–${fmtMHz(b.hi_hz, 1)} MHz. Page with ▶▶ or SEEK to explore it`, 'info', 5000);
  },

  async launchMission(type, band) {
    const name = mName(type);
    const busy = this.running() ? ' This stops Live Spectrum.' : '';
    if (!confirm(`${band?.label ? band.label + ' is best explored with ' : 'Start '}${name}.${busy}\n\nStart ${name} now?`)) return;
    const params = {};
    if (type === 'ism' && band) {
      const mid = (band.lo_hz + band.hi_hz) / 2;
      params.freq_mhz = band.lo_hz <= 433.92e6 && band.hi_hz > 433.92e6 ? 433.92 : Math.round(mid / 1e4) / 100;
    }
    try {
      await startMission(type, params);
      toast(`${name} started. Results appear in ${mInfo(type).results?.label || 'the feed'}`, 'info', 5000);
      location.hash = mHash(type);
    } catch { /* toast */ }
  },

  async surveyRange() {
    const lo = Math.max(F_MIN, this.nav.lo), hi = Math.min(F_MAX, this.nav.hi);
    const span = hi - lo;
    const want = span / 1500 / 1e3;
    const bin_khz = [10, 25, 50, 100, 250].find((x) => x >= want) || 250;
    const est = Math.max(3, Math.round((span / 1e9) * 30 + 2));
    const back = {
      center_hz: Math.round(this.p.center_hz), rate: this.p.rate || 2400000, offset_hz: Math.round(this.curOffset()),
      demod: this.p.demod, bandwidth_hz: this.p.bandwidth_hz, gain: this.p.gain ?? 'auto',
      squelch_db: this.p.squelch_db ?? null, volume: this.p.volume ?? 1,
    };
    const m = state.status?.mission;
    const what = this.running() ? 'pauses Live Spectrum' : (m && m.state !== 'done' && m.state !== 'error' ? `stops ${mName(m.type)}` : 'uses the radio');
    if (!confirm(`Survey ${fmtMHz(lo, 1)}–${fmtMHz(hi, 1)} MHz?\n\nOne Band Survey pass takes about ${est} s and ${what}. Live Spectrum comes back here automatically when it's done.`)) return;
    try {
      await startMission('sweep', {
        start_mhz: Math.round(lo / 1e4) / 100, stop_mhz: Math.round(hi / 1e4) / 100, bin_khz, gain: 40, passes: 1,
        then: { type: 'spectrum', params: back },
      });
      toast(`Surveying ${fmtMHz(lo, 1)}–${fmtMHz(hi, 1)} MHz (one pass, ~${est} s). Live Spectrum resumes automatically when it's done.`, 'info', 8000);
    } catch { /* toast */ }
  },

  /* ---------------- seek / scan ---------------- */

  bindScan() {
    const r = this.root;
    const rangeSel = $('.sx-scan-range', r);
    rangeSel.addEventListener('change', () => {
      this.scanCfg.range = rangeSel.value;
      $('.sx-custom', r).classList.toggle('hidden', rangeSel.value !== 'custom');
      if (rangeSel.value === 'custom') {
        const { lo, hi } = this.scanRange('visible');
        $('.sx-lo', r).value = fmtMHz(lo, 3); $('.sx-hi', r).value = fmtMHz(hi, 3);
      }
    });
    $('.sx-thr', r).addEventListener('change', (e) => { this.scanCfg.threshold_db = clamp(Number(e.target.value) || 12, 4, 40); });
    $('.sx-dwell', r).addEventListener('change', (e) => { this.scanCfg.dwell_s = clamp(Number(e.target.value) || 10, 2, 120); });
    $('.sx-scan-go', r).addEventListener('click', () => this.startScan());
    $('.sx-skip', r).addEventListener('click', () => this.postScan({ action: 'skip' }));
    $('.sx-stop', r).addEventListener('click', () => this.postScan({ action: 'stop' }).then(() => toast('Scanner stopped: staying here')));
  },

  scanRange(kind = this.scanCfg.range) {
    if (kind === 'custom') {
      const lo = parseFreq($('.sx-lo', this.root).value), hi = parseFreq($('.sx-hi', this.root).value);
      if (lo && hi && hi > lo) return { lo, hi, label: 'custom range' };
      return null;
    }
    if (kind === 'band') {
      const b = bandAt(this.tunedHz());
      if (b) return { lo: b.lo_hz, hi: b.hi_hz, label: b.label };
    }
    return { lo: Math.max(F_MIN, this.nav.lo), hi: Math.min(F_MAX, this.nav.hi), label: 'band map range' };
  },

  async postScan(body, quiet = false) {
    try {
      const s = await post('/api/scan', body, { quiet });
      if (s && typeof s === 'object') emit('status', s);
      return true;
    } catch (e) {
      if (e?.status === 404 && !quiet) toast('Seek/scan needs the updated backend (POST /api/scan). Restart AETHER.', 'warn', 7000);
      return false;
    }
  },

  async seek(dir) {
    if (!(await this.ensureRunning())) return;
    const ok = await this.postScan({ action: dir === 'up' ? 'seek_up' : 'seek_down', threshold_db: this.scanCfg.threshold_db });
    if (ok) toast(`Seeking ${dir === 'up' ? '▶ up' : '◀ down'} for the next signal +${this.scanCfg.threshold_db} dB over the noise…`);
  },

  async startScan() {
    const rg = this.scanRange();
    if (!rg) { toast('Enter a custom range: from / to in MHz', 'warn'); return; }
    if (rg.hi - rg.lo < 2e6) {
      // Narrow bands (e.g. NOAA's 150 kHz) fit in one view: patrol a 2 MHz window around them.
      const mid = (rg.lo + rg.hi) / 2;
      rg.lo = clamp(mid - 1e6, F_MIN, F_MAX - 2e6); rg.hi = rg.lo + 2e6;
      rg.label += ' ±1 MHz';
    }
    if (!(await this.ensureRunning())) return;
    const ok = await this.postScan({
      action: 'scan', lo_hz: Math.round(rg.lo), hi_hz: Math.round(rg.hi),
      threshold_db: this.scanCfg.threshold_db, dwell_s: this.scanCfg.dwell_s, hang_s: 2,
    });
    if (ok) {
      toast(`Scanning ${fmtMHz(rg.lo, 3)}–${fmtMHz(rg.hi, 3)} MHz (${rg.label}). It stops on every signal; hits collect in the HITS tab.`, 'info', 6000);
      this.nav.follow((rg.lo + rg.hi) / 2, rg.hi - rg.lo);
    }
  },

  renderScan() {
    const r = this.root;
    const st = $('.sx-scan-status', r);
    if (!st) return;
    const sc = this.scan;
    const running = this.running();
    let html, cls = '';
    if (!running) {
      html = 'Scanner offline. SEEK and SCAN start Live Spectrum for you.';
      cls = 'dim';
    } else if (!sc || !sc.mode) {
      if (sc?.last_result) { html = '◌ ' + esc(sc.last_result); cls = 'amber'; }
      else { html = 'Scanner idle. <b>SEEK</b> jumps to the next signal; <b>SCAN</b> patrols a range and stops on every active signal.'; cls = 'dim'; }
    } else if (sc.state === 'holding' && sc.hit) {
      const h = sc.hit;
      let left = '';
      if (sc.mode === 'scan') {
        const t = parseTs(h.ts);
        if (t !== null) left = ` · resumes in ≤${Math.max(0, Math.ceil(this.scanCfg.dwell_s - (Date.now() - t) / 1000))} s`;
      }
      html = `<span class="sx-pulse hold">◉</span> HOLDING <b>${fmtMHz(h.freq_hz, 4)} MHz</b> +${Number(h.above_db).toFixed(0)} dB${h.ident || h.band ? ' · ' + esc(h.ident?.title || h.band) : ''}${left}`;
      cls = 'ok';
    } else {
      const cur = sc.current_hz ? ` · now <b>${fmtMHz(sc.current_hz, 1)} MHz</b>` : '';
      if (sc.mode === 'seek') html = `<span class="sx-pulse">◉</span> SEEKING for a signal +${sc.threshold_db ?? this.scanCfg.threshold_db} dB${cur}…`;
      else html = `<span class="sx-pulse">◉</span> SCANNING ${fmtMHz(sc.lo_hz, 3)}–${fmtMHz(sc.hi_hz, 3)} MHz${cur}…`;
      cls = 'amber';
    }
    if (st._html !== html) { st.innerHTML = html; st._html = html; }
    st.className = 'sx-scan-status ' + cls;
    const mode = sc?.mode;
    $('.sx-scan-go', r).disabled = mode === 'scan';
    $('.sx-skip', r).disabled = !(mode === 'scan' && sc.state === 'holding');
    $('.sx-stop', r).disabled = !mode;
    r.querySelectorAll('.sx-seek').forEach((b) => b.classList.toggle('busy', mode === 'seek'));
    const rs = $('.sx-scan-range', r);
    const bandOpt = rs.querySelector('option[value="band"]');
    const b = bandAt(this.tunedHz());
    const lbl = b ? `this band: ${b.label}` : 'this band (none here)';
    if (bandOpt.textContent !== lbl) bandOpt.textContent = lbl;
  },

  renderHits() {
    const el = $('.sx-hits', this.root);
    if (!el) return;
    const hits = this.scan?.hits || this._lastHits || [];
    if (this.scan?.hits) this._lastHits = this.scan.hits;
    const sig = hits.length + '|' + (hits[0] ? hits[0].ts + hits[0].freq_hz : '');
    if (sig === this._hitsSig) return;
    const isNew = this._hitsSig !== undefined && hits.length && hits[0] && sig !== this._hitsSig;
    this._hitsSig = sig;
    if (isNew && this.tab !== 'hits') {
      this.unreadHits += 1;
      const tb = this.root.querySelector('.sx-tabs button[data-t="hits"]');
      tb.classList.remove('flash'); void tb.offsetWidth; tb.classList.add('flash');
    }
    const n = $('.sx-hits-n', this.root);
    n.textContent = hits.length ? `${hits.length}${this.unreadHits ? ' •' : ''}` : '';
    el.innerHTML = hits.length ? hits.map((h, i) => `
      <div class="sx-hit" data-i="${i}" title="Click to tune back">
        <span class="sx-hit-t">${esc(fmtTime(h.ts))}</span>
        <span class="sx-hit-f">${fmtMHz(h.freq_hz, 4)}</span>
        <span class="sx-hit-b" title="${esc(h.ident?.detail || h.band || '')}">${esc(h.ident?.title || h.band || '—')}</span>
        <span class="sx-hit-db">+${Number(h.above_db).toFixed(0)}</span>
        <button class="icon-btn sx-hit-star" title="Bookmark this hit">★</button>
      </div>`).join('') : '<div class="empty small">No hits yet. Press SEEK ▶ or SCAN; every signal found lands here.</div>';
    el.querySelectorAll('.sx-hit').forEach((row) => {
      const h = hits[Number(row.dataset.i)];
      row.addEventListener('click', (e) => {
        if (e.target.closest('.sx-hit-star')) return;
        if (this.scan?.mode) this.postScan({ action: 'stop' }, true);
        this.tuneTo(h.freq_hz);
      });
      row.querySelector('.sx-hit-star').addEventListener('click', () =>
        this.addBookmark(`${h.ident?.title || h.band || 'Hit'} ${fmtMHz(h.freq_hz, 3)}`, h.freq_hz, this.p.demod, this.p.bandwidth_hz));
    });
  },

  /* ---------------- tabs + guide ---------------- */

  bindTabs() {
    this.root.querySelectorAll('.sx-tabs button').forEach((b) => b.addEventListener('click', () => this.setTab(b.dataset.t)));
  },

  setTab(t) {
    this.tab = t;
    this.root.querySelectorAll('.sx-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
    this.root.querySelectorAll('.sx-tab').forEach((p) => p.classList.toggle('hidden', p.dataset.t !== t));
    if (t === 'hits') { this.unreadHits = 0; this._hitsSig = null; this.renderHits(); }
    if (t === 'rec') this.loadRecordings();
    if (t === 'bm') this.loadBookmarks();
  },

  renderGuide() {
    const el = $('.sx-guide', this.root);
    if (!el) return;
    const q = ($('.sx-search', this.root)?.value || '').trim().toLowerCase();
    const match = (...xs) => !q || xs.some((x) => String(x ?? '').toLowerCase().includes(q));
    const poi = bands.poi.map((p, i) => ({ p, i })).filter(({ p }) =>
      match(p.name, p.description, p.category, catName(p.category), fmtMHz(p.freq_hz, 3)));
    let html = '';
    if (poi.length) {
      html += '<div class="sx-sub-h">GOOD PLACES TO START</div>' + poi.map(({ p, i }) => `
        <div class="sx-g-row" data-poi="${i}">
          <span class="sx-g-dot" style="background:${catColor(p.category)}"></span>
          <div class="sx-g-main">
            <div><b>${esc(p.name)}</b></div>
            <div class="sx-g-meta">${fmtMHz(p.freq_hz, 4)} MHz · ${esc(demodLabel(p.demod, p.bandwidth_hz))}</div>
            ${p.description ? `<div class="sx-g-desc">${esc(p.description)}</div>` : ''}
          </div>
          <button class="btn btn-xs btn-primary sx-go" title="Tune here">GO</button>
        </div>`).join('');
    }
    for (const cat of CATEGORY_ORDER) {
      const list = bands.list.map((b, i) => ({ b, i })).filter(({ b }) => (b.category || 'other') === cat &&
        match(b.label, b.description, cat, catName(cat), fmtMHz(b.lo_hz, 1), fmtMHz(b.hi_hz, 1)));
      if (!list.length) continue;
      const open = q || this.openCats.has(cat);
      html += `<details class="sx-cat" data-cat="${cat}" ${open ? 'open' : ''}>
        <summary><span class="sx-g-dot" style="background:${catColor(cat)}"></span>${esc(catName(cat))} <span class="dim">(${list.length})</span></summary>
        ${list.map(({ b, i }) => `
          <div class="sx-g-row" data-band="${i}" title="Click to show on the band map">
            <div class="sx-g-main">
              <div><b>${esc(b.label)}</b></div>
              <div class="sx-g-meta">${fmtMHz(b.lo_hz, 3)}–${fmtMHz(b.hi_hz, 3)} MHz${b.demod && b.demod !== 'off' ? ' · ' + esc(demodLabel(b.demod, b.bandwidth_hz)) : ' · data/digital'}</div>
              ${b.description ? `<div class="sx-g-desc">${esc(b.description)}</div>` : ''}
            </div>
            ${b.mission
              ? `<button class="btn btn-xs btn-amber sx-go" title="This band is decoded by a dedicated mission">${esc(mName(b.mission))} →</button>`
              : '<button class="btn btn-xs btn-primary sx-go" title="Tune here with the suggested mode">GO</button>'}
          </div>`).join('')}
      </details>`;
    }
    el.innerHTML = html || '<div class="empty small">Nothing matches.</div>';
    el.querySelectorAll('details.sx-cat').forEach((d) => d.addEventListener('toggle', () => {
      if (q) return;
      if (d.open) this.openCats.add(d.dataset.cat); else this.openCats.delete(d.dataset.cat);
    }));
    el.querySelectorAll('.sx-g-row').forEach((row) => {
      const go = row.querySelector('.sx-go');
      if (row.dataset.poi !== undefined) {
        const p = bands.poi[Number(row.dataset.poi)];
        go.addEventListener('click', (e) => { e.stopPropagation(); this.goPoi(p); });
        row.addEventListener('click', () => this.nav.centerOn(p.freq_hz, Math.max(this.nav.span, 10e6)));
      } else {
        const b = bands.list[Number(row.dataset.band)];
        go.addEventListener('click', (e) => { e.stopPropagation(); this.goBand(b); });
        row.addEventListener('click', () => {
          const w = b.hi_hz - b.lo_hz;
          this.nav.userMoved = Date.now();
          this.nav.setRange(b.lo_hz - w * 0.15, b.hi_hz + w * 0.15);
        });
      }
    });
  },

  /* ---------------- waterfall interaction ---------------- */

  bindWaterfall() {
    const wrap = $('.wf-wrap', this.root);
    const fftWrap = $('.fft-wrap', this.root);
    const hl = $('.hover-line', this.root), hr = $('.hover-readout', this.root);
    let dragging = false;
    let pan = null;   // {x, center, el}
    let touch = null; // {x, el} while a finger is down and hasn't committed to a tap or drag

    const xToOffset = (clientX, el) => {
      const r = el.getBoundingClientRect();
      const t = clamp((clientX - r.left) / r.width, 0, 1);
      return (t - 0.5) * this.p.rate;
    };
    const snap = (off) => Math.round(off / this.step) * this.step;
    const panTargets = () => [this.wf, this.fftCanvas];

    for (const el of [wrap, fftWrap]) {
      el.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'touch') {
          // Touch: wait for a tap or a sideways drag, so scrolling the page across the waterfall doesn't retune
          touch = { x: e.clientX, el };
          return;
        }
        if (e.button === 1 || (e.button === 0 && e.shiftKey)) {
          // Pan: drag the whole view (retunes the center on release)
          pan = { x: e.clientX, center: this.p.center_hz, w: el.getBoundingClientRect().width };
          el.classList.add('panning');
          e.preventDefault();
          return;
        }
        if (e.button !== 0) return;
        dragging = true;
        this.setOffset(snap(xToOffset(e.clientX, el)));
        e.preventDefault();
      });
      el.addEventListener('auxclick', (e) => { if (e.button === 1) e.preventDefault(); });
      el.addEventListener('pointermove', (e) => {
        if (touch && !dragging && Math.abs(e.clientX - touch.x) > 6) dragging = true;
        if (e.pointerType === 'touch' && !dragging) return;
        const off = xToOffset(e.clientX, el);
        const r = el.getBoundingClientRect();
        const x = e.clientX - r.left;
        if (el === wrap && !pan) {
          hl.classList.remove('hidden'); hr.classList.remove('hidden');
          hl.style.left = x + 'px';
          let db = '';
          if (this.frame) {
            const i = clamp(Math.floor(((off / this.p.rate) + 0.5) * this.frame.length), 0, this.frame.length - 1);
            db = ' · ' + this.frame[i].toFixed(1) + ' dB';
          }
          const b = bandAt(this.p.center_hz + off);
          hr.textContent = fmtMHz(this.p.center_hz + off, 4) + ' MHz' + db + (b ? ' · ' + b.label : '');
          hr.style.left = clamp(x + 10, 0, r.width - 220) + 'px';
          hr.style.top = clamp(e.clientY - r.top + 10, 0, r.height - 24) + 'px';
        }
        if (dragging) this.setOffset(snap(off));
      });
      el.addEventListener('pointerleave', () => { hl.classList.add('hidden'); hr.classList.add('hidden'); });
      el.addEventListener('wheel', (e) => {
        e.preventDefault();
        const mult = e.shiftKey ? 10 : 1;
        this.setOffset(this.curOffset() + (e.deltaY < 0 ? 1 : -1) * this.step * mult);
      }, { passive: false });
    }
    window.addEventListener('pointermove', (e) => {
      if (!pan) return;
      const dx = e.clientX - pan.x;
      for (const c of panTargets()) c.style.transform = `translateX(${dx}px)`;
      const c = pan.center - (dx / pan.w) * this.p.rate;
      $('.freq-sub', this.root).innerHTML = `PAN → CENTER <b>${fmtMHz(c, 3)}</b> · release to retune`;
    });
    window.addEventListener('pointercancel', () => {
      // the browser took the gesture over (a vertical scroll): drop it without retuning
      touch = null;
      if (dragging) { dragging = false; this.sendOffsetNow(this.curOffset()); }
      hl.classList.add('hidden'); hr.classList.add('hidden');
    });
    window.addEventListener('pointerup', (e) => {
      if (touch) {
        const t = touch; touch = null;
        if (!dragging) this.setOffset(snap(xToOffset(e.clientX, t.el)));
        dragging = false;
        this.sendOffsetNow(this.curOffset());
        hl.classList.add('hidden'); hr.classList.add('hidden');
        return;
      }
      if (pan) {
        const p = pan; pan = null;
        const dx = parseFloat((this.wf.style.transform.match(/-?[\d.]+/) || [0])[0]) || 0;
        for (const c of panTargets()) c.style.transform = '';
        wrap.classList.remove('panning'); fftWrap.classList.remove('panning');
        const rate = this.p.rate;
        const c = clamp(p.center - (dx / p.w) * rate, F_MIN + rate / 2, F_MAX - rate / 2);
        if (Math.abs(dx) > 3 && this.running()) {
          if (this.scan?.mode) this.postScan({ action: 'stop' }, true);
          this.p.center_hz = Math.round(c);
          this.markRetune();
          this.nav.follow(this.p.center_hz, rate);
          this.send({ center_hz: this.p.center_hz });
        }
        this.renderControls();
        this.nav.draw();
        return;
      }
      if (dragging) { dragging = false; this.sendOffsetNow(this.curOffset()); }
    });
  },

  placePassband() {
    const pb = $('.passband', this.root);
    if (!pb) return;
    const rate = this.p.rate || 1;
    const off = this.curOffset(), bw = this.p.bandwidth_hz || 0;
    const left = ((off - bw / 2) / rate + 0.5) * 100;
    const width = (bw / rate) * 100;
    pb.style.left = left + '%';
    pb.style.width = Math.max(0.15, width) + '%';
    pb.classList.toggle('pb-off', this.p.demod === 'off');
  },

  markRetune() {
    // Amber line across the waterfall to show a retune happened here.
    const ctx = this.wfCtx, W = this.wf.width;
    ctx.drawImage(this.wf, 0, 0, W, WF_ROWS - 2, 0, 2, W, WF_ROWS - 2);
    ctx.fillStyle = 'rgba(255,176,32,0.9)';
    ctx.fillRect(0, 0, W, 2);
  },

  /* ---------------- frames + drawing ---------------- */

  onFrame(buf) {
    if (buf.byteLength < 24) return;
    const dv = new DataView(buf);
    const center = dv.getFloat64(0, true);
    const rate = dv.getFloat64(8, true);
    const offset = dv.getFloat32(16, true);
    const bw = dv.getFloat32(20, true);
    const n = (buf.byteLength - 24) >> 2;
    const bins = new Float32Array(buf, 24, n);

    const hdr = this.lastHeader;
    const moved = hdr && (hdr.center !== center || hdr.rate !== rate);
    if (moved) this.markRetune();
    this.lastHeader = { center, rate };
    this.p.center_hz = center;
    this.p.rate = rate;
    this.p.offset_hz = Math.round(offset);
    this.p.bandwidth_hz = Math.round(bw);
    if (this.pendingOffset !== null && Math.abs(this.pendingOffset - offset) < 1) this.pendingOffset = null;
    if (moved || !hdr) {
      this.nav.follow(center, rate);
      this.nav.draw();
      this.renderControls();
    }

    const now = Date.now();
    this.fps = this.fps ? this.fps * 0.9 + (1000 / Math.max(1, now - this.lastFrameAt)) * 0.1 : 20;
    this.lastFrameAt = now;
    emit('spectrum-frame');

    let mx = -Infinity;
    const sample = new Float32Array(Math.ceil(n / 4));
    for (let i = 0, j = 0; i < n; i += 4, j++) sample[j] = bins[i];
    for (let i = 0; i < n; i++) if (bins[i] > mx) mx = bins[i];
    const fl = percentile(sample, 0.25);
    this.floorS = this.floorS === null ? fl : this.floorS * 0.92 + fl * 0.08;
    this.maxS = this.maxS === null ? mx : Math.max(mx, this.maxS - 0.15);

    if (!this.avg || this.avg.length !== n || moved) {
      this.avg = Float32Array.from(bins);
      this.peak = Float32Array.from(bins);
    } else {
      for (let i = 0; i < n; i++) {
        this.avg[i] = this.avg[i] * 0.55 + bins[i] * 0.45;
        this.peak[i] = Math.max(bins[i], this.peak[i] - 0.25);
      }
    }
    this.frame = bins;
    this.pushWaterfallRow(bins);
    this.queueDraw();
  },

  range() {
    if (!this.auto) return [this.manMin, this.manMax];
    const fl = this.floorS ?? -60, mx = this.maxS ?? 0;
    return [fl - 4, Math.max(fl + 30, mx + 2)];
  },

  pushWaterfallRow(bins) {
    const n = bins.length;
    if (this.wf.width !== n) {
      this.wf.width = n; this.wf.height = WF_ROWS;
      this.wfCtx.fillStyle = '#000'; this.wfCtx.fillRect(0, 0, n, WF_ROWS);
      this.rowImg = null;
    }
    if (!this.rowImg) {
      this.rowImg = this.wfCtx.createImageData(n, 1);
      this.row32 = new Uint32Array(this.rowImg.data.buffer);
    }
    const [lo, hi] = this.range();
    const k = 255 / (hi - lo || 1);
    for (let i = 0; i < n; i++) {
      let c = ((bins[i] - lo) * k) | 0;
      c = c < 0 ? 0 : c > 255 ? 255 : c;
      this.row32[i] = LUT32[c];
    }
    const ctx = this.wfCtx;
    ctx.drawImage(this.wf, 0, 0, n, WF_ROWS - 1, 0, 1, n, WF_ROWS - 1);
    ctx.putImageData(this.rowImg, 0, 0);
  },

  queueDraw() {
    if (this.drawQueued || !this.visible) return;
    this.drawQueued = true;
    requestAnimationFrame(() => { this.drawQueued = false; this.drawFFT(); this.updateMeter(); });
  },

  drawFFT() {
    const { ctx, w, h } = fitCanvas(this.fftCanvas);
    ctx.clearRect(0, 0, w, h);
    const axisH = 18;
    const ph = h - axisH;
    const [lo, hi] = this.range();
    $('.sc-min-v', this.root).textContent = lo.toFixed(0);
    $('.sc-max-v', this.root).textContent = hi.toFixed(0);
    $('.spec-fps', this.root).textContent = this.fps && Date.now() - this.lastFrameAt < 2000 ? `${this.fps.toFixed(0)} fps` : '';

    ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
    ctx.strokeStyle = C.grid; ctx.fillStyle = C.text; ctx.lineWidth = 1;
    const step = (hi - lo) > 60 ? 20 : 10;
    for (let d = Math.ceil(lo / step) * step; d <= hi; d += step) {
      const y = (1 - (d - lo) / (hi - lo)) * ph;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
      ctx.fillText(d + ' dB', 4, y - 2);
    }
    freqAxis(ctx, 0, ph, w, this.p.center_hz - this.p.rate / 2, this.p.center_hz + this.p.rate / 2);

    // noise floor reference
    const nz = this.noise();
    if (nz !== null && nz > lo && nz < hi) {
      const y = (1 - (nz - lo) / (hi - lo)) * ph;
      ctx.setLineDash([2, 4]); ctx.strokeStyle = 'rgba(111,143,134,0.6)';
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(111,143,134,0.9)'; ctx.fillText('noise', w - 38, y - 2);
    }

    const off = this.curOffset(), bw = this.p.bandwidth_hz;
    const x0 = ((off - bw / 2) / this.p.rate + 0.5) * w, x1 = ((off + bw / 2) / this.p.rate + 0.5) * w;
    ctx.fillStyle = this.p.demod === 'off' ? 'rgba(45,226,255,0.06)' : 'rgba(45,226,255,0.13)';
    ctx.fillRect(x0, 0, Math.max(1, x1 - x0), ph);
    ctx.strokeStyle = 'rgba(45,226,255,0.8)';
    const xc = (off / this.p.rate + 0.5) * w;
    ctx.beginPath(); ctx.moveTo(xc, 0); ctx.lineTo(xc, ph); ctx.stroke();

    if (this.avg) {
      ctx.save();
      ctx.beginPath(); ctx.rect(0, 0, w, ph); ctx.clip();
      spectrumLine(ctx, w, ph, this.peak, lo, hi, { color: 'rgba(255,176,32,0.35)', fill: false });
      spectrumLine(ctx, w, ph, this.avg, lo, hi, { color: C.green, fill: true });
      ctx.restore();
    }
    if (this.p.squelch_db !== null && this.p.squelch_db !== undefined) {
      const y = (1 - (this.p.squelch_db - lo) / (hi - lo)) * ph;
      ctx.setLineDash([5, 4]); ctx.strokeStyle = C.amber;
      ctx.beginPath(); ctx.moveTo(Math.max(0, x0 - 30), y); ctx.lineTo(Math.min(w, x1 + 30), y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = C.amber; ctx.fillText('SQL', Math.min(w - 24, x1 + 32), y + 3);
    }
  },

  updateMeter() {
    if (!this.running() || !this.frame) {
      const fill = $('.smeter-fill', this.root);
      if (fill) { fill.style.width = '0%'; fill.classList.remove('hot'); }
      const rd = $('.smeter-read', this.root);
      if (rd) rd.innerHTML = '<span class="dim">no live signal (Live Spectrum is not running)</span>';
      this.chanPeak = undefined;
      return;
    }
    const n = this.frame.length;
    const off = this.curOffset(), bw = Math.max(this.p.bandwidth_hz, this.p.rate / n);
    const a = clamp(Math.floor(((off - bw / 2) / this.p.rate + 0.5) * n), 0, n - 1);
    const b = clamp(Math.ceil(((off + bw / 2) / this.p.rate + 0.5) * n), a + 1, n);
    let pk = -Infinity;
    for (let i = a; i < b; i++) if (this.frame[i] > pk) pk = this.frame[i];
    this.chanPeak = this.chanPeak === undefined ? pk : Math.max(pk, this.chanPeak * 0.7 + pk * 0.3);
    const nz = this.noise() ?? this.chanPeak;
    const snr = this.chanPeak - nz;
    const pct = clamp(snr / 50, 0, 1) * 100;
    const fill = $('.smeter-fill', this.root);
    fill.style.width = pct + '%';
    fill.classList.toggle('hot', snr > 20);
    const sql = $('.smeter-sql', this.root);
    if (this.sqlRel !== null) {
      sql.style.display = 'block';
      sql.style.left = clamp(this.sqlRel / 50, 0, 1) * 100 + '%';
    } else sql.style.display = 'none';
    const open = this.sqlRel === null || snr >= this.sqlRel;
    const verdict = snr > 20 ? 'strong signal' : snr > 10 ? 'signal' : snr > 5 ? 'faint' : 'just noise';
    $('.smeter-read', this.root).innerHTML =
      `<span class="big-num">+${Math.max(0, snr).toFixed(1)}</span> dB over noise <span class="dim">(${verdict})</span><br>` +
      `<span class="dim">peak ${this.chanPeak.toFixed(1)} dB · noise ${nz.toFixed(1)} dB</span>` +
      (this.sqlRel !== null ? ` · <span class="${open ? 'ok' : 'amber'}">${open ? 'SQL OPEN' : 'SQL CLOSED'}</span>` : '');
  },

  /* ---------------- side panels ---------------- */

  async addBookmark(name, freq_hz, demod, bandwidth_hz) {
    try {
      await post('/api/bookmarks', { name, freq_hz: Math.round(freq_hz), demod, bandwidth_hz, notes: '' });
      this.loadBookmarks();
      toast('Bookmarked ' + name);
    } catch { /* toast shown */ }
  },

  async loadBookmarks() {
    let list = [];
    try { list = (await get('/api/bookmarks', { quiet: true })) || []; } catch { /* ignore */ }
    this.bookmarks = list;
    this.nav.setBookmarks(list);
    const el = $('.bm-list', this.root);
    el.innerHTML = list.length ? list.map((b) => `
      <div class="bm-row" data-id="${esc(b.id)}" title="${esc(b.notes || '')}">
        <span class="bm-f">${fmtMHz(b.freq_hz, 4)}</span>
        <span class="bm-n">${esc(b.name)}</span>
        <span class="bm-m">${esc((b.demod || '').toUpperCase())}</span>
        <button class="icon-btn bm-del" title="Delete">✕</button>
      </div>`).join('') : '<div class="empty small">No bookmarks yet. Tune somewhere interesting and press ＋.</div>';
    el.querySelectorAll('.bm-row').forEach((row) => {
      const b = list.find((x) => String(x.id) === row.dataset.id);
      row.addEventListener('click', (e) => {
        if (e.target.closest('.bm-del')) return;
        const extra = {};
        if (b.demod) extra.demod = b.demod;
        if (b.bandwidth_hz) extra.bandwidth_hz = b.bandwidth_hz;
        Object.assign(this.p, extra);
        this.tuneTo(b.freq_hz, extra);
      });
      row.querySelector('.bm-del').addEventListener('click', async () => {
        try { await del('/api/bookmarks/' + encodeURIComponent(b.id)); this.loadBookmarks(); } catch { /* toast */ }
      });
    });
  },

  async loadHotspots() {
    try {
      const l = await get('/api/hotspots?limit=300', { quiet: true });
      if (Array.isArray(l)) { this.hotspots = l; this.nav.setHotspots(l); }
    } catch { /* ignore */ }
  },

  onHotspot(h) {
    if (!h || !h.freq_hz) return;
    const i = this.hotspots.findIndex((x) => x.freq_hz === h.freq_hz);
    if (i >= 0) this.hotspots[i] = h; else this.hotspots.push(h);
    if (this.visible) this._hsDraw();
  },
  _hsDraw: throttle(function () { view.nav.setHotspots(view.hotspots); }, 1000),

  renderPresets() {
    const el = $('.sp-presets', this.root);
    if (!el) return;
    const list = (state.presets || []).filter((p) => p.type === 'spectrum');
    el.innerHTML = list.length ? list.map((p, i) => `
      <button class="preset-chip" data-i="${i}" title="${esc(JSON.stringify(p.params || {}))}">${esc(p.name)}</button>`).join('')
      : '<div class="empty small">No spectrum presets.</div>';
    el.querySelectorAll('.preset-chip').forEach((b) => b.addEventListener('click', async () => {
      const p = list[Number(b.dataset.i)];
      const params = { ...(p.params || {}) };
      if (this.running()) {
        Object.assign(this.p, params);
        if ('offset_hz' in params) this.pendingOffset = params.offset_hz;
        this.markRetune();
        await this.send(params);
      } else {
        try { await startMission('spectrum', params); toast('Live Spectrum: ' + p.name); } catch { /* toast */ }
      }
    }));
  },

  async loadRecordings() {
    let list = [];
    try { list = (await get('/api/recordings', { quiet: true })) || []; } catch { /* ignore */ }
    const el = $('.rec-list', this.root);
    el.innerHTML = list.length ? list.map((r) => `
      <div class="rec-row">
        <a href="${esc(r.url)}" download title="${esc(r.name)}">${esc(r.name)}</a>
        <span class="dim">${fmtMHz(r.center_hz, 3)} MHz · ${fmtBytes(r.size)} · ${fmtDateTime(r.created)}</span>
        <button class="icon-btn rec-del" data-n="${esc(r.name)}" title="Delete">✕</button>
      </div>`).join('') : '<div class="empty small">No IQ captures yet. Press ● REC IQ while tuned.</div>';
    el.querySelectorAll('.rec-del').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('Delete ' + b.dataset.n + '?')) return;
      try { await del('/api/recordings/' + encodeURIComponent(b.dataset.n)); this.loadRecordings(); } catch { /* toast */ }
    }));
  },
};

function parseFreq(s) {
  if (!s) return null;
  s = String(s).trim().toLowerCase().replace(/\s+/g, '');
  const m = s.match(/^([\d.]+)(ghz|mhz|khz|hz|g|m|k)?$/);
  if (!m) return null;
  let v = parseFloat(m[1]);
  if (!Number.isFinite(v)) return null;
  const u = m[2] || (v < 3 ? 'ghz' : v < 5000 ? 'mhz' : 'hz');
  if (u === 'ghz' || u === 'g') v *= 1e9;
  else if (u === 'mhz' || u === 'm') v *= 1e6;
  else if (u === 'khz' || u === 'k') v *= 1e3;
  if (v < F_MIN || v > F_MAX) { toast('Out of tuner range (24 MHz – 1.766 GHz)', 'warn'); return null; }
  return Math.round(v);
}

export default view;
