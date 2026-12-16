// ROAM: Autonomous Roam — friendly playlist editor, cycle timeline, per-step results.
import { $, esc, fmtDuration, fmtInt, parseTs, ago } from '../util.js';
import { on } from '../bus.js';
import { get, put, post, roamStart, roamStop } from '../api.js';
import { focusPickerHtml, bindFocusPicker, focusRemaining } from '../widgets/focus.js';
import { state, serverNow } from '../store.js';
import { emit } from '../bus.js';
import { toast } from '../widgets/toast.js';
import { MISSIONS, ROAM_INFO, missionInfo, paramSummary } from '../missions.js';

const TYPES = ['ism', 'meters', 'adsb', 'aprs', 'sweep', 'investigate', 'spectrum'];
const DEFAULTS = {
  spectrum: { center_hz: 162550000, demod: 'nfm', bandwidth_hz: 12500 },
  ism: { freq_mhz: 433.92 },
  meters: {},
  adsb: {},
  aprs: {},
  sweep: { start_mhz: 88, stop_mhz: 1000, bin_khz: 50 },
  investigate: { top_n: 3, dwell_s: 25 },
};
const DEFAULT_DUR = { sweep: 120, investigate: 120, spectrum: 120 };

/** Small typed form for the common params of each type. Each field: [key, label, kind, extra] */
const FIELDS = {
  ism: [['freq_mhz', 'Frequency', 'mhz', { list: [433.92, 315, 345, 868, 915] }]],
  sweep: [['start_mhz', 'From', 'num', { unit: 'MHz' }], ['stop_mhz', 'To', 'num', { unit: 'MHz' }], ['bin_khz', 'Bin', 'num', { unit: 'kHz' }]],
  investigate: [['top_n', 'Targets', 'int', { unit: 'hotspots' }], ['dwell_s', 'Each', 'int', { unit: 's' }]],
  spectrum: [['center_hz', 'Center', 'hz', {}], ['demod', 'Listen', 'sel', { opts: ['off', 'nfm', 'am', 'wfm'] }]],
  meters: [], adsb: [], aprs: [],
};

const view = {
  id: 'roam', label: 'ROAM', icon: '⟳',
  cfg: { steps: [], running: false, step_index: null, cycle: 0, results: [] },
  dirty: false,
  visible: false,
  open: new Set(),   // indices with the advanced JSON open

  init(root) {
    this.root = root;
    root.innerHTML = `
      <div class="view-head"><h1>AUTONOMOUS ROAM</h1><span class="view-sub">${esc(ROAM_INFO.blurb)}</span></div>
      <div class="panel roam-hero">
        <div class="roam-hero-main">
          <div class="roam-state"></div>
          <div class="roam-explain dim">Roam drives the radio by itself: it runs each enabled step below for its dwell time, then moves to the next, and loops forever.
            Everything it decodes lands in the Overview feed and on Devices / Map / Sweep. Starting any mission manually <b>disengages Roam</b>.
            Steps that finish early (Hotspot Probe, single-pass surveys) hand over to the next step right away.</div>
        </div>
        <div class="roam-hero-act">
          <button class="btn btn-amber btn-huge rm-toggle">⟳ ENGAGE ROAM</button>
          <div class="dim cycle-total"></div>
        </div>
      </div>
      <div class="panel roam-focus-panel">
        <div class="panel-title">FOCUS <span class="dim">· keep the radio on one subject instead of the playlist: until further notice, or for a while and then back to the playlist</span></div>
        <div class="roam-focus"></div>
      </div>
      <div class="panel roam-timeline-panel">
        <div class="panel-title">CYCLE TIMELINE <span class="dim rt-note"></span></div>
        <div class="roam-timeline"></div>
      </div>
      <div class="toolbar roam-tools">
        <span class="sec-lbl">PLAYLIST</span>
        <span class="dirty-tag hidden">● UNSAVED CHANGES</span>
        <span class="grow"></span>
        <select class="add-type">${TYPES.map((t) => `<option value="${t}">${MISSIONS[t].icon} ${esc(MISSIONS[t].name)}</option>`).join('')}</select>
        <button class="btn add-step">＋ ADD STEP</button>
        <button class="btn rm-reset" title="Replace the playlist with AETHER's default">RESET TO DEFAULT</button>
        <button class="btn btn-primary rm-save">SAVE PLAYLIST</button>
      </div>
      <div class="roam-steps"></div>`;

    $('.rm-save', root).addEventListener('click', () => this.save());
    $('.rm-toggle', root).addEventListener('click', () => this.toggle());
    bindFocusPicker($('.roam-focus', root), () => this.renderState());
    $('.rm-reset', root).addEventListener('click', () => this.reset());
    $('.add-step', root).addEventListener('click', () => {
      const t = $('.add-type', root).value;
      this.cfg.steps.push({ type: t, params: { ...DEFAULTS[t] }, duration_s: DEFAULT_DUR[t] || 180, enabled: true });
      this.markDirty(); this.renderSteps();
      root.querySelector('.roam-steps').lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });

    const list = $('.roam-steps', root);
    list.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      const i = Number(b.closest('.step').dataset.i);
      const s = this.cfg.steps;
      const act = b.dataset.act;
      if (act === 'adv') { this.open.has(i) ? this.open.delete(i) : this.open.add(i); this.renderSteps(); return; }
      if (act === 'up' && i > 0) [s[i - 1], s[i]] = [s[i], s[i - 1]];
      else if (act === 'down' && i < s.length - 1) [s[i + 1], s[i]] = [s[i], s[i + 1]];
      else if (act === 'del') s.splice(i, 1);
      else if (act === 'dup') s.splice(i + 1, 0, JSON.parse(JSON.stringify(s[i])));
      else return;
      this.open.clear();
      this.markDirty(); this.renderSteps();
    });
    list.addEventListener('change', (e) => {
      const st = e.target.closest('.step');
      if (!st) return;
      const i = Number(st.dataset.i);
      const step = this.cfg.steps[i];
      const f = e.target.dataset.f;
      if (f === 'enabled') step.enabled = e.target.checked;
      else if (f === 'type') { step.type = e.target.value; step.params = { ...DEFAULTS[step.type] }; }
      else if (f === 'duration') step.duration_s = Math.max(10, Math.round(Number(e.target.value) * 60));
      else if (f === 'param') {
        const k = e.target.dataset.k, kind = e.target.dataset.kind;
        const v = e.target.value;
        if (kind === 'sel') step.params[k] = v;
        else if (kind === 'hz') step.params[k] = Math.round(Number(v) * 1e6);
        else if (kind === 'int') step.params[k] = Math.round(Number(v));
        else step.params[k] = Number(v);
      } else return;
      this.markDirty();
      this.renderSteps();
    });
    list.addEventListener('input', (e) => {
      if (e.target.dataset.f !== 'json') return;
      const i = Number(e.target.closest('.step').dataset.i);
      try {
        const p = JSON.parse(e.target.value || '{}');
        if (typeof p !== 'object' || Array.isArray(p) || p === null) throw new Error('must be an object');
        this.cfg.steps[i].params = p;
        e.target.classList.remove('bad');
        e.target.title = '';
        const sum = e.target.closest('.step').querySelector('.step-sum');
        if (sum) sum.textContent = paramSummary(this.cfg.steps[i].type, p);
      } catch (err) {
        e.target.classList.add('bad');
        e.target.title = 'Invalid JSON: ' + err.message;
      }
      this.markDirty();
    });

    on('roam-cfg', (r) => this.applyRuntime(r));
    on('status-changed', () => { if (this.visible) this.renderState(); });
    setInterval(() => { if (this.visible) this.renderState(); }, 1000);
  },

  async show() {
    this.visible = true;
    if (!this.dirty) await this.load();
    this.renderState();
  },
  hide() { this.visible = false; },

  async load() {
    try {
      const c = await get('/api/roam', { quiet: true });
      if (c) { this.cfg = c; this.dirty = false; this.renderSteps(); this.renderDirty(); }
    } catch { /* ignore */ }
  },

  applyRuntime(r) {
    if (!r) return;
    for (const k of ['running', 'step_index', 'cycle', 'results', 'next_index']) if (k in r) this.cfg[k] = r[k];
    if (!this.dirty && Array.isArray(r.steps)) this.cfg.steps = r.steps;
    if (this.visible) { this.renderSteps(); this.renderState(); }
  },

  markDirty() { this.dirty = true; this.renderDirty(); },
  renderDirty() { $('.dirty-tag', this.root).classList.toggle('hidden', !this.dirty); },

  async save(quiet = false) {
    if (this.root.querySelector('textarea.bad')) { toast('Fix the invalid params JSON first', 'warn'); return false; }
    try {
      const c = await put('/api/roam', { steps: this.cfg.steps });
      if (c) { this.cfg = { ...this.cfg, ...c }; emit('roam', c); }
      this.dirty = false;
      this.renderDirty();
      this.renderSteps();
      if (!quiet) toast('Roam playlist saved' + (state.status?.roam?.running ? ' — takes effect from the next step.' : '.'));
      return true;
    } catch { return false; }
  },

  async reset() {
    if (!confirm('Replace the playlist with the default one?')) return;
    try {
      const c = await post('/api/roam/reset');
      if (c) { this.cfg = { ...this.cfg, ...c }; emit('roam', c); }
      this.dirty = false; this.open.clear();
      this.renderDirty(); this.renderSteps();
      toast('Default playlist restored.');
    } catch { /* toast */ }
  },

  async toggle() {
    const running = state.status?.roam?.running ?? this.cfg.running;
    const focused = running && state.status?.roam?.focus;
    try {
      if (focused) {
        if (this.dirty && !(await this.save(true))) return;
        await roamStart(); toast('Back to the full Roam playlist.');
      } else if (running) {
        await roamStop();
        toast('Roam disengaged — radio idle.');
      } else {
        if (this.dirty && !(await this.save(true))) return;
        if (!this.cfg.steps.some((s) => s.enabled)) { toast('Enable at least one step', 'warn'); return; }
        await roamStart();
        const first = this.cfg.steps.find((s) => s.enabled);
        toast(`Roam engaged — starting with ${missionInfo(first.type).name}. It will keep cycling until you disengage it.`, 'info', 7000);
      }
    } catch { /* toast */ }
    this.renderState();
  },

  enabledTotal() {
    return (this.cfg.steps || []).filter((s) => s.enabled).reduce((a, s) => a + (s.duration_s || 0), 0);
  },

  renderState() {
    const r = state.status?.roam;
    const running = r?.running ?? this.cfg.running;
    const focus = running ? r?.focus : null;
    const btn = $('.rm-toggle', this.root);
    btn.textContent = focus ? '⟳ BACK TO PLAYLIST' : running ? '■ DISENGAGE' : '⟳ ENGAGE ROAM';
    btn.className = 'btn btn-huge rm-toggle ' + (running && !focus ? 'btn-danger' : 'btn-amber');
    const fkey = JSON.stringify([focus?.id, focus?.until, (state.roamCfg?.focuses || []).length]);
    if (fkey !== this.focusKey) { this.focusKey = fkey; $('.roam-focus', this.root).innerHTML = focusPickerHtml(focus); }
    $('.cycle-total', this.root).textContent = `one cycle ≈ ${fmtDuration(this.enabledTotal())} (at most)`;
    const st = $('.roam-state', this.root);
    const now = serverNow();
    let left = null, pct = 0;
    if (focus) {
      const m = state.status?.mission;
      st.innerHTML = `<span class="big-type amber">◎ FOCUS: ${esc(focus.name.toUpperCase())}</span>
        <span class="kv"><span class="k">NOW</span><span class="v">${esc(missionInfo(m?.type || focus.steps[0]?.type).name)}</span></span>
        <span class="kv"><span class="k">HOW LONG</span><span class="v">${esc(focusRemaining(focus, now))}</span></span>
        ${m?.activity?.captures !== undefined ? `<span class="kv"><span class="k">CAPTURES</span><span class="v">${fmtInt(m.activity.captures)}</span></span>` : ''}
        <span class="dim">The playlist below is paused. <a href="${esc(focus.results)}">See results →</a></span>`;
    } else if (running && r) {
      const s0 = parseTs(r.step_started_at), e0 = parseTs(r.step_ends_at);
      left = e0 ? Math.max(0, (e0 - now) / 1000) : null;
      pct = s0 && e0 && e0 > s0 ? Math.min(1, (now - s0) / (e0 - s0)) : 0;
      const step = this.cfg.steps[r.step_index ?? -1];
      const m = state.status?.mission;
      st.innerHTML = `<span class="big-type amber">⟳ ROAMING</span>
        <span class="kv"><span class="k">CYCLE</span><span class="v">${r.cycle + 1}</span></span>
        <span class="kv"><span class="k">STEP</span><span class="v">${(r.step_index ?? 0) + 1}/${this.cfg.steps.length}</span></span>
        <span class="kv"><span class="k">NOW</span><span class="v">${esc(missionInfo(step?.type || m?.type).name)}</span></span>
        <span class="kv"><span class="k">NEXT IN</span><span class="v">${left !== null ? fmtDuration(left) : '—'}</span></span>
        ${m?.activity?.captures !== undefined ? `<span class="kv"><span class="k">THIS STEP</span><span class="v">${fmtInt(m.activity.captures)} captures</span></span>` : ''}`;
    } else {
      st.innerHTML = '<span class="big-type dim">DORMANT</span><span class="dim">Press ENGAGE to run the playlist below unattended.</span>';
    }
    this.cfg.running = running;
    if (r) { this.cfg.step_index = r.step_index; this.cfg.cycle = r.cycle; }
    this.renderTimeline(running && !focus, pct, left);
    this.root.querySelectorAll('.step').forEach((el) => {
      const cur = running && !focus && Number(el.dataset.i) === this.cfg.step_index;
      el.classList.toggle('current', cur);
      const c = el.querySelector('.step-count');
      if (c) c.textContent = cur && left !== null ? `▶ NOW · ${fmtDuration(left)} left` : '';
    });
  },

  renderTimeline(running, pct, left) {
    const el = $('.roam-timeline', this.root);
    const steps = this.cfg.steps || [];
    const total = this.enabledTotal();
    if (!total) { el.innerHTML = '<div class="empty small">No enabled steps.</div>'; return; }
    el.innerHTML = steps.map((s, i) => {
      if (!s.enabled) return '';
      const info = missionInfo(s.type);
      const cur = running && i === this.cfg.step_index;
      const w = (100 * s.duration_s) / total;
      return `<div class="rt-seg ${cur ? 'current' : ''}" style="flex:${w}" title="${esc(`${i + 1}. ${info.name} — ${paramSummary(s.type, s.params)} · ${fmtDuration(s.duration_s)}`)}">
        ${cur ? `<span class="rt-fill" style="width:${(pct * 100).toFixed(1)}%"></span>` : ''}
        <span class="rt-lbl">${info.icon} ${esc(s.type === 'ism' && s.params?.freq_mhz ? s.params.freq_mhz + ' MHz' : info.name)}</span></div>`;
    }).join('');
    $('.rt-note', this.root).textContent = running
      ? `cycle ${(this.cfg.cycle ?? 0) + 1}${left !== null ? ' · step ends in ' + fmtDuration(left) : ''}`
      : 'width = dwell time of each enabled step';
  },

  fieldHtml(i, s, [k, label, kind, extra]) {
    const v = s.params?.[k];
    let input;
    if (kind === 'sel') {
      input = `<select data-f="param" data-k="${k}" data-kind="sel">${extra.opts.map((o) => `<option ${o === v ? 'selected' : ''}>${o}</option>`).join('')}</select>`;
    } else {
      const shown = kind === 'hz' ? (v ? v / 1e6 : '') : (v ?? '');
      const listId = extra.list ? `dl-${i}-${k}` : '';
      input = `<input class="n-in" type="number" step="any" data-f="param" data-k="${k}" data-kind="${kind}" value="${esc(shown)}" ${listId ? `list="${listId}"` : ''}>` +
        (extra.list ? `<datalist id="${listId}">${extra.list.map((o) => `<option value="${o}">`).join('')}</datalist>` : '');
    }
    const unit = kind === 'hz' || kind === 'mhz' ? 'MHz' : extra.unit || '';
    return `<label class="sf"><span class="dim">${esc(label)}</span>${input}${unit ? `<span class="dim">${esc(unit)}</span>` : ''}</label>`;
  },

  resultHtml(res) {
    if (!res) return '<span class="dim">not run yet</span>';
    if (res.error) return `<span class="st-err">⚠ ${esc(res.error)}</span>`;
    const bits = [`${fmtInt(res.captures ?? 0)} capture${res.captures === 1 ? '' : 's'}`];
    if (res.new_devices) bits.push(`<span class="ok">${fmtInt(res.new_devices)} new device${res.new_devices === 1 ? '' : 's'}</span>`);
    if (res.result) bits.push(esc(res.result));
    bits.push(res.ended_at ? 'ended ' + ago(res.ended_at) : 'running');
    return bits.join(' · ');
  },

  renderSteps() {
    const list = $('.roam-steps', this.root);
    const steps = this.cfg.steps || [];
    const results = this.cfg.results || [];
    list.innerHTML = steps.length ? steps.map((s, i) => {
      const info = missionInfo(s.type);
      const fields = FIELDS[s.type] || [];
      return `
      <div class="step panel ${s.enabled ? '' : 'disabled'}" data-i="${i}">
        <div class="step-idx">${String(i + 1).padStart(2, '0')}</div>
        <div class="step-main">
          <div class="step-row">
            <span class="step-ico">${info.icon}</span>
            <select class="step-type" data-f="type" title="Mission for this step">${TYPES.map((t) => `<option value="${t}" ${t === s.type ? 'selected' : ''}>${esc(MISSIONS[t].name)}</option>`).join('')}</select>
            <span class="step-sum">${esc(paramSummary(s.type, s.params))}</span>
            <span class="grow"></span>
            <span class="step-count amber"></span>
          </div>
          <div class="step-row step-form">
            ${fields.map((f) => this.fieldHtml(i, s, f)).join('')}
            <label class="sf"><span class="dim">Dwell</span><input class="n-in" type="number" min="0.2" step="0.5" data-f="duration" value="${+(s.duration_s / 60).toFixed(2)}"><span class="dim">min</span></label>
            <label class="mini-check sf"><input type="checkbox" data-f="enabled" ${s.enabled ? 'checked' : ''}> ENABLED</label>
            <span class="grow"></span>
            <button class="btn btn-xs" data-act="adv" title="Edit raw params JSON">${this.open.has(i) ? '▾' : '▸'} ADVANCED</button>
          </div>
          <div class="step-blurb dim">${esc(info.blurb)}</div>
          <div class="step-res">LAST RUN: ${this.resultHtml(results[i])}</div>
          ${this.open.has(i) ? `<textarea data-f="json" rows="2" spellcheck="false">${esc(JSON.stringify(s.params || {}))}</textarea>` : ''}
        </div>
        <div class="step-actions">
          <button class="icon-btn" data-act="up" title="Move up">▲</button>
          <button class="icon-btn" data-act="down" title="Move down">▼</button>
          <button class="icon-btn" data-act="dup" title="Duplicate">⧉</button>
          <button class="icon-btn" data-act="del" title="Remove">✕</button>
        </div>
      </div>`;
    }).join('') : '<div class="empty">Playlist empty. Add a step above, or reset to the default playlist.</div>';
    this.renderState();
  },
};

export default view;
