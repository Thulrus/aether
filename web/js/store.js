// Global app state fed by /ws/live and a few REST calls.
import { on, emit } from './bus.js';
import { ReconnectingWS } from './ws.js';
import { get } from './api.js';

export const state = {
  status: null,
  statusAt: 0,         // Date.now() when status received
  serverSkew: 0,       // serverTime - clientTime (ms)
  settings: null,
  presets: [],
  logs: [],            // system log lines (max 1000)
  aircraft: [],
  liveConnected: false,
  roamCfg: null,       // RoamConfig (steps, results, …) — kept fresh from /api/roam + `roam` WS
};

let live;

export function startLive() {
  live = new ReconnectingWS('/ws/live', {
    onMessage: (m) => {
      if (!m || !m.t) return;
      emit('rx', m.t);
      emit(m.t, m.d);
    },
    onState: (ok) => {
      state.liveConnected = ok;
      emit('live-state', ok);
      if (ok) refreshStatus();
    },
  });
}

on('status', (s) => {
  if (!s) return;
  state.status = s;
  state.statusAt = Date.now();
  const st = Date.parse(s.server_time);
  if (!Number.isNaN(st)) state.serverSkew = st - Date.now();
  emit('status-changed', s);
});

on('log', (l) => {
  state.logs.push(l);
  if (state.logs.length > 1000) state.logs.splice(0, state.logs.length - 1000);
});

on('aircraft', (list) => { state.aircraft = Array.isArray(list) ? list : []; });

on('roam', (r) => {
  if (!r) return;
  state.roamCfg = { ...(state.roamCfg || {}), ...r };
  emit('roam-cfg', state.roamCfg);
});

export async function loadRoam() {
  try {
    state.roamCfg = await get('/api/roam', { quiet: true });
    emit('roam-cfg', state.roamCfg);
  } catch { /* ignore */ }
  return state.roamCfg;
}

/** Server-aligned "now" in ms. */
export const serverNow = () => Date.now() + state.serverSkew;

export async function refreshStatus() {
  try {
    const s = await get('/api/status', { quiet: true });
    emit('status', s);
  } catch { /* backend not up yet */ }
}

export async function loadSettings() {
  try {
    state.settings = await get('/api/settings', { quiet: true });
    emit('settings', state.settings);
  } catch { /* ignore */ }
  return state.settings;
}

export async function loadPresets() {
  try {
    state.presets = (await get('/api/presets', { quiet: true })) || [];
    emit('presets', state.presets);
  } catch { /* ignore */ }
  return state.presets;
}

export const missionType = () => state.status?.mission?.type || null;
export const missionParams = () => state.status?.mission?.params || {};
