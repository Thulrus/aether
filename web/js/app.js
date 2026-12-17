// AETHER frontend entry: router, header, activity strip, global shortcuts.
import { $, esc, fmtDuration, fmtBytes, fmtInt, parseTs, ago, parseHash, clockTime, setHour12 } from './util.js';
import { on } from './bus.js';
import { state, startLive, refreshStatus, loadSettings, loadPresets, loadRoam, serverNow } from './store.js';
import { stopMission, roamStop, roamStart, startMission } from './api.js';
import { audio } from './audio.js';
import { openSettings } from './views/settings.js';
import { describeMission, missionInfo, errorHint, cleanParams, ROAM_INFO } from './missions.js';
import { focusRemaining } from './widgets/focus.js';
import { toast } from './widgets/toast.js';

import ops from './views/ops.js';
import spectrum from './views/spectrum.js';
import devices from './views/devices.js';
import sweep from './views/sweep.js';
import mapView from './views/map.js';
import roam from './views/roam.js';
import log from './views/log.js';
import utilities from './views/utilities.js';

const VIEWS = [ops, spectrum, devices, sweep, mapView, roam, log, utilities];
const NAV = {
  ops: { label: 'OVERVIEW', hint: "what's happening" },
  spectrum: { label: 'SPECTRUM', hint: 'tune & listen' },
  devices: { label: 'DEVICES', hint: 'everything heard' },
  sweep: { label: 'SWEEP', hint: 'find activity' },
  map: { label: 'MAP', hint: 'planes & beacons' },
  roam: { label: 'ROAM', hint: 'autopilot' },
  log: { label: 'LOG', hint: 'raw history' },
  utilities: { label: 'UTILITIES', hint: 'meters & usage' },
};
const byId = Object.fromEntries(VIEWS.map((v) => [v.id, v]));
let current = null;

function buildNav() {
  const nav = $('#nav');
  nav.innerHTML = VIEWS.map((v, i) => `
    <a href="#${v.id}" data-view="${v.id}" class="nav-item" title="${esc((NAV[v.id]?.label || v.label) + ' — ' + (NAV[v.id]?.hint || ''))}">
      <span class="nav-icon">${v.icon}</span>
      <span class="nav-text"><span class="nav-label">${esc(NAV[v.id]?.label || v.label)}</span><span class="nav-hint">${esc(NAV[v.id]?.hint || '')}</span></span>
      <span class="nav-key">${i + 1}</span>
    </a>`).join('') +
    `<div class="nav-foot"><div class="nav-foot-line">RX-ONLY</div><div class="nav-foot-line dim">one radio ·<br>one mission at a time</div></div>`;
  const main = $('#views');
  for (const v of VIEWS) {
    const sec = document.createElement('section');
    sec.className = 'view hidden';
    sec.id = 'view-' + v.id;
    main.appendChild(sec);
    v.root = sec;
  }
}

function route() {
  const { id } = parseHash();
  const v = byId[id] || ops;
  if (current === v) { try { v.onRoute?.(); } catch (e) { console.error(e); } return; }
  if (current) {
    current.root.classList.add('hidden');
    try { current.hide?.(); } catch (e) { console.error(e); }
  }
  current = v;
  if (!v.inited) {
    v.init(v.root);
    v.inited = true;
  }
  v.root.classList.remove('hidden');
  try { v.show?.(); } catch (e) { console.error(e); }
  try { v.onRoute?.(); } catch (e) { console.error(e); }
  for (const a of document.querySelectorAll('.nav-item')) {
    a.classList.toggle('active', a.dataset.view === v.id);
  }
  document.title = `AETHER // ${NAV[v.id]?.label || v.label}`;
}

/* ---------- header ---------- */

function renderHeader() {
  const s = state.status;
  const radio = $('#chip-radio');
  if (!s) {
    radio.textContent = 'RADIO —';
    radio.className = 'chip';
  } else if (s.radio?.mode === 'remote') {
    const r = s.radio;
    const ok = r.reachable && r.present && !r.error;
    radio.textContent = ok ? 'RADIO ● REMOTE' : r.reachable === false ? 'RADIO ✕ UNREACHABLE'
      : r.reachable == null ? 'RADIO … REMOTE' : 'RADIO ✕ ' + (r.present ? 'REMOTE' : 'NO DONGLE');
    radio.className = 'chip ' + (ok ? 'chip-ok' : r.reachable == null ? '' : 'chip-bad');
    radio.title = ok ? `SDR on the radio host ${r.host}` + (r.client ? ` · streaming to ${r.client}` : '')
      : `Radio host ${r.host}: ${r.error || 'checking…'}`;
  } else if (s.radio?.present) {
    radio.textContent = 'RADIO ●';
    radio.className = 'chip chip-ok';
    radio.title = 'SDR connected: ' + (s.radio.name || '');
  } else {
    radio.textContent = 'RADIO ✕ NOT FOUND';
    radio.className = 'chip chip-bad';
    radio.title = 'No RTL-SDR dongle detected — plug it in.';
  }
  $('#chip-roam').classList.toggle('hidden', !s?.roam?.running);
  if (s?.roam?.running) {
    const f = s.roam.focus;
    const chip = $('#chip-roam');
    chip.className = 'chip chip-amber';
    chip.textContent = f ? `◎ ${f.name.toUpperCase()}` : '⟳ ROAM';
    chip.title = f ? `Focused on ${f.name}, ${focusRemaining(f, serverNow())}` : 'Autonomous Roam is running';
  }

  const rec = $('#chip-rec');
  if (s?.recording?.active) {
    rec.classList.remove('hidden');
    rec.textContent = '● REC ' + fmtBytes(s.recording.bytes);
  } else rec.classList.add('hidden');
}

/* ---------- activity strip ---------- */

function roamStepInfo() {
  const r = state.status?.roam;
  if (!r?.running) return null;
  const steps = state.roamCfg?.steps || [];
  const i = r.step_index ?? 0;
  const step = steps[i];
  let next = null;
  if (steps.length) {
    for (let k = 1; k <= steps.length; k++) {
      const j = (i + k) % steps.length;
      if (steps[j]?.enabled !== false) { next = steps[j]; break; }
    }
  }
  const st = parseTs(r.step_started_at), en = parseTs(r.step_ends_at), now = serverNow();
  return {
    index: i, total: steps.length || null, step, next, cycle: r.cycle,
    left: en ? Math.max(0, (en - now) / 1000) : null,
    pct: st && en && en > st ? Math.min(1, Math.max(0, (now - st) / (en - st))) : null,
  };
}

let stripMode = '', stripDyn = null, stripSide = null;
function renderStrip() {
  const el = $('#activity');
  const s = state.status;
  if (!state.liveConnected && !s) {
    setStrip(el, 'offline', `<span class="act-ico">✕</span><div class="act-main"><div class="act-head">Connecting to the AETHER backend…</div>
      <div class="act-detail">If this persists, start it with <b>./run.sh</b> (or the VS Code task “AETHER: run backend”).</div></div>`, '');
    return;
  }
  const m = s?.mission;
  const ri = roamStepInfo();
  const focus = s?.roam?.running ? s.roam.focus : null;
  const roamPart = focus ? `<span class="act-roam" title="Roam is focused on one subject">◎ FOCUS: ${esc(focus.name)} · ${esc(focusRemaining(focus, serverNow()))}</span>`
    : ri ? `<span class="act-roam" title="Autonomous Roam is driving the radio">⟳ ROAM ${ri.index + 1}${ri.total ? '/' + ri.total : ''}
      ${ri.left !== null ? '· ' + fmtDuration(ri.left) + ' left' : ''}${ri.next ? ' · next: ' + esc(missionInfo(ri.next.type).name) : ''}</span>` : '';
  const roamStopBtn = focus ? '<button class="btn btn-danger act-roamstop">■ END FOCUS</button>' : '<button class="btn btn-danger act-roamstop">■ STOP ROAM</button>';

  if (!m) {
    setStrip(el, 'idle', `<span class="act-ico dim">◌</span>
      <div class="act-main"><div class="act-head">${ri ? 'Roam is switching missions…' : 'Radio idle.'}</div>
      <div class="act-detail">${ri ? roamPart : 'Pick a mission on Overview, or open Live Spectrum to explore.'}</div></div>`,
      ri ? roamStopBtn : `
        <a class="btn" href="#ops">MISSIONS</a>
        <a class="btn" href="#spectrum">≋ LIVE SPECTRUM</a>
        <button class="btn btn-amber act-roamgo">⟳ ENGAGE ROAM</button>`);
    return;
  }

  const info = missionInfo(m.type);
  const d = describeMission(m);
  const a = m.activity || {};
  const up = (serverNow() - (parseTs(m.started_at) ?? serverNow())) / 1000;
  const mode = m.state === 'error' ? 'error' : m.state === 'done' ? 'done' : m.state === 'starting' ? 'starting' : 'running';

  let progress = '';
  if (mode === 'running' || mode === 'starting') {
    if (d.progress !== null) progress = `<div class="act-bar"><span style="width:${(d.progress * 100).toFixed(1)}%"></span></div>`;
    else if (ri && ri.pct !== null && !focus) progress = `<div class="act-bar amber"><span style="width:${(ri.pct * 100).toFixed(1)}%"></span></div>`;
    else if (m.type !== 'spectrum') progress = '<div class="act-bar indet"><span></span></div>';
  }

  let detail = '';
  if (mode === 'error') {
    const hint = errorHint(m.error);
    detail = hint ? `<span class="act-hint">${esc(hint)}</span>` : '';
  } else {
    detail = d.detail && d.detail !== d.headline ? esc(d.detail) : '';
  }

  const caps = a.captures === undefined || a.captures === null || ((m.type === 'spectrum' || m.type === 'sweep') && !a.captures) ? null : a.captures;
  const counter = caps !== null ? `<div class="act-count" title="Observations stored during this run">
      <b>${fmtInt(caps)}</b> capture${caps === 1 ? '' : 's'}${a.new_devices ? ` · <b class="ok">${fmtInt(a.new_devices)}</b> new device${a.new_devices === 1 ? '' : 's'}` : ''}</div>` : '';
  const last = a.last_capture ? `<div class="act-last" title="${esc(a.last_capture.summary)}">last: ${esc(a.last_capture.summary)} · ${ago(a.last_capture.ts)}</div>` : '';

  const icon = mode === 'error' ? '⚠' : mode === 'done' ? '✓' : info.icon;
  const pill = { error: 'FAILED', done: 'DONE', starting: 'STARTING', running: 'LIVE' }[mode];
  const results = info.results && !(current && info.results.hash === '#' + current.id)
    ? `<a class="btn" href="${info.results.hash}">VIEW ${esc(info.results.label.toUpperCase())} →</a>` : '';
  const actions = mode === 'error'
    ? `<button class="btn btn-primary act-retry">↻ RETRY</button>${ri ? roamStopBtn : '<button class="btn act-stop">DISMISS</button>'}`
    : mode === 'done'
      ? `${results}${ri ? '' : '<a class="btn" href="#ops">NEXT MISSION</a>'}`
      : `${results}${focus ? roamStopBtn : `<button class="btn btn-danger act-stop" title="Stop this mission${ri ? ' and disengage Roam' : ''}">■ STOP</button>`}`;

  setStrip(el, mode, `
    <span class="act-ico">${icon}</span>
    <div class="act-id"><div class="act-name">${esc(info.name)}</div>
      <div class="act-sub"><span class="act-pill p-${mode}">${pill}</span> ${mode === 'done' ? '' : fmtDuration(up)}</div></div>
    <div class="act-main">
      <div class="act-head" title="${esc(d.headline)}">${esc(d.headline)}</div>
      <div class="act-detail${detail || roamPart ? "" : " hidden"}">${detail}${roamPart ? (detail ? ' · ' : '') + roamPart : ''}</div>
      ${progress}
    </div>
    <div class="act-stats">${counter}${last}</div>`, actions);
}

/** Dynamic text and the button area are updated separately so ticking counters never
 *  re-create buttons under the user's cursor (which would swallow clicks). */
function setStrip(el, mode, dynHtml, sideHtml) {
  if (!el.firstElementChild) el.innerHTML = '<div class="act-dyn"></div><div class="act-side"></div>';
  if (mode !== stripMode) { el.className = 'activity act-' + mode; stripMode = mode; }
  if (dynHtml !== stripDyn) { el.firstElementChild.innerHTML = dynHtml; stripDyn = dynHtml; }
  if (sideHtml !== stripSide) { el.lastElementChild.innerHTML = sideHtml; stripSide = sideHtml; }
}

function bindStrip() {
  $('#activity').addEventListener('click', async (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    try {
      if (b.classList.contains('act-stop')) {
        const wasRoam = state.status?.roam?.running;
        await stopMission();
        toast(wasRoam ? 'Mission stopped and Roam disengaged — radio idle.' : 'Mission stopped — radio idle.');
      } else if (b.classList.contains('act-roamstop')) {
        const wasFocus = state.status?.roam?.focus;
        await roamStop(); toast(wasFocus ? 'Focus ended. Radio idle.' : 'Roam disengaged — radio idle.');
      } else if (b.classList.contains('act-roamgo')) {
        await roamStart(); toast(`${ROAM_INFO.name} engaged — it will cycle through the playlist on its own.`);
      } else if (b.classList.contains('act-retry')) {
        const m = state.status?.mission;
        if (m) { await startMission(m.type, cleanParams(m.params)); toast(`Retrying ${missionInfo(m.type).name}…`); }
      }
    } catch { /* toast shown by api */ }
  });
}

/* ---------- new-device toasts (max one per 3 s, then summarized) ---------- */

let lastNewToast = 0, pendingNew = [], newTimer = null;
function onDevice(d) {
  if (!d || !d.is_new) return;
  const now = Date.now();
  if (now - lastNewToast >= 3000 && !pendingNew.length) {
    lastNewToast = now;
    showNewDevice(d);
  } else {
    pendingNew.push(d);
    if (!newTimer) newTimer = setTimeout(flushNew, Math.max(500, 3000 - (now - lastNewToast)));
  }
}
function showNewDevice(d) {
  const id = String(d.key || '').split(':').slice(2).join(':') || d.key;
  toast(`New device: ${d.model || d.kind}${id && id !== '?' ? ' ' + id : ''}${d.summary ? ' — ' + d.summary : ''}`, 'new', 6000, {
    tag: 'NEW', onClick: () => { location.hash = '#devices/' + encodeURIComponent(d.key); },
  });
}
function flushNew() {
  newTimer = null;
  if (!pendingNew.length) return;
  lastNewToast = Date.now();
  if (pendingNew.length === 1) showNewDevice(pendingNew[0]);
  else toast(`+${pendingNew.length} more new devices`, 'new', 6000, { tag: 'NEW', onClick: () => { location.hash = '#devices'; } });
  pendingNew = [];
}

/* ---------- clock / rx ---------- */

function tickClock() {
  const d = new Date();
  $('#clock-local').textContent = clockTime(d);
  $('#clock-utc').textContent = d.toISOString().slice(11, 19);
}

let rxTimer;
function blinkRx() {
  const el = $('#rx');
  el.classList.add('on');
  clearTimeout(rxTimer);
  rxTimer = setTimeout(() => el.classList.remove('on'), 120);
}

/* ---------- boot ---------- */

function boot() {
  buildNav();
  bindStrip();
  window.addEventListener('hashchange', route);
  route();

  const refresh = () => { renderHeader(); renderStrip(); };
  on('status-changed', refresh);
  on('roam-cfg', renderStrip);
  on('device', onDevice);
  on('rx', (t) => { if (t !== 'status') blinkRx(); });
  on('spectrum-frame', blinkRx);
  on('live-state', (ok) => {
    const c = $('#chip-link');
    c.textContent = ok ? 'LINK ●' : 'LINK ✕';
    c.className = 'chip ' + (ok ? 'chip-ok' : 'chip-bad');
    c.title = ok ? 'Live link to the backend is up' : 'Lost the live link to the backend — reconnecting…';
    renderStrip();
  });
  // Roam playlist changes → refresh the cache the strip uses for "next: …"
  on('status-changed', (s) => {
    if (s?.roam?.running && !state.roamCfg) loadRoam();
  });

  // Clock format changed (here, or on another device since the last visit): redraw everything in the new one
  on('settings', (s) => { if (s && setHour12(s.hour12)) location.reload(); });
  $('#btn-settings').addEventListener('click', openSettings);

  setInterval(() => { tickClock(); refresh(); }, 1000);
  tickClock();
  renderStrip();

  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target.isContentEditable) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key >= '1' && e.key <= String(VIEWS.length)) {
      location.hash = '#' + VIEWS[Number(e.key) - 1].id;
      e.preventDefault();
    } else if (e.key === ' ' && current === spectrum) {
      if (audio.enabled) audio.toggleMute();
      e.preventDefault();
    } else if (e.key === 'Escape') {
      document.dispatchEvent(new CustomEvent('aether-escape'));
    } else {
      current?.onKey?.(e);
    }
  });

  startLive();
  refreshStatus();
  loadSettings();
  loadPresets();
  loadRoam();
}

boot();
