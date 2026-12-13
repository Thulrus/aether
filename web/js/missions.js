// Shared mission catalog + plain-language descriptions (see docs/UX.md).

export const MISSIONS = {
  spectrum: {
    name: 'Live Spectrum', icon: '≋',
    blurb: 'See and hear a slice of the airwaves — tune, listen, scan for signals.',
    results: { label: 'Spectrum', hash: '#spectrum' }, firstResult: 'instant',
  },
  ism: {
    name: 'Device Sniffer', icon: '◈',
    blurb: 'Decode wireless sensors, weather stations, remotes and tire sensors.',
    results: { label: 'Devices', hash: '#devices' }, firstResult: '~30 s',
  },
  meters: {
    name: 'Utility Meters', icon: 'ϟ',
    blurb: 'Read broadcasts from nearby electric, gas and water meters.',
    results: { label: 'Devices', hash: '#devices' }, firstResult: '~1 min',
  },
  adsb: {
    name: 'Aircraft Tracker', icon: '✈',
    blurb: 'Track planes overhead from their 1090 MHz transponders.',
    results: { label: 'Map', hash: '#map' }, firstResult: '~30 s',
  },
  aprs: {
    name: 'Ham Beacons', icon: '✦',
    blurb: 'Ham radio position & weather beacons (APRS, 144.39 MHz).',
    results: { label: 'Map', hash: '#map' }, firstResult: '~1 min',
  },
  sweep: {
    name: 'Band Survey', icon: '▤',
    blurb: 'Sweep a wide frequency range to find out where the activity is.',
    results: { label: 'Sweep', hash: '#sweep' }, firstResult: '~30 s per GHz',
  },
  investigate: {
    name: 'Hotspot Probe', icon: '⌖',
    blurb: 'Visit busy unknown frequencies and try to identify what is there.',
    results: { label: 'Sweep', hash: '#sweep' }, firstResult: '~30 s per target',
  },
};

export const ROAM_INFO = {
  name: 'Autonomous Roam', icon: '⟳',
  blurb: 'Run a playlist of missions in a loop, unattended.',
  results: { label: 'Overview feed', hash: '#ops' },
};

export const MISSION_ORDER = ['spectrum', 'ism', 'meters', 'adsb', 'aprs', 'sweep', 'investigate'];

export function missionInfo(type) {
  return MISSIONS[type] || { name: type || 'Unknown', icon: '•', blurb: '', results: null, firstResult: '' };
}

export function missionName(type) {
  return missionInfo(type).name;
}

const mhz = (hz) => (Number(hz) / 1e6).toFixed(3).replace(/\.?0+$/, '');

/** One-line plain summary of a mission's params ("433.92 MHz", "88–1000 MHz survey"). */
export function paramSummary(type, p = {}) {
  p = p || {};
  switch (type) {
    case 'spectrum': {
      const f = (Number(p.center_hz) || 0) + (Number(p.offset_hz) || 0);
      return f ? `${mhz(f)} MHz${p.demod && p.demod !== 'off' ? ' · ' + String(p.demod).toUpperCase() : ''}` : 'tune & listen';
    }
    case 'ism':
      if (Array.isArray(p.hop) && p.hop.length > 1) return `hopping ${p.hop.join(' / ')} MHz`;
      return `${p.freq_mhz ?? 433.92} MHz`;
    case 'meters': return `${mhz(p.centerfreq_hz || 912600000)} MHz ERT meters`;
    case 'adsb': return '1090 MHz transponders';
    case 'aprs': return `${mhz(p.freq_hz || 144390000)} MHz packet`;
    case 'sweep': {
      const r = `${p.start_mhz ?? 88}–${p.stop_mhz ?? 1000} MHz survey`;
      return Number(p.passes) > 0 ? `${r} · ${p.passes} pass${p.passes > 1 ? 'es' : ''}` : r;
    }
    case 'investigate': return `probe top ${p.top_n ?? 5} for ${p.dwell_s ?? 30} s each`;
    default: return '';
  }
}

/** Fallback headline when the backend doesn't provide mission.activity. */
function fallbackHeadline(m) {
  const p = m.params || {};
  switch (m.type) {
    case 'spectrum': return `Live Spectrum tuned to ${paramSummary('spectrum', p)}`;
    case 'ism': return `Listening for wireless sensors on ${paramSummary('ism', p)}`;
    case 'meters': return 'Listening for utility meter broadcasts around 912 MHz';
    case 'adsb': return 'Listening for aircraft transponders on 1090 MHz';
    case 'aprs': return 'Listening for ham radio beacons on 144.39 MHz';
    case 'sweep': return `Surveying ${p.start_mhz ?? '?'}–${p.stop_mhz ?? '?'} MHz`;
    case 'investigate': return p.current_hz ? `Probing hotspot ${mhz(p.current_hz)} MHz` : 'Probing hotspots';
    default: return `Running ${missionName(m.type)}`;
  }
}

/** -> {title, headline, detail, progress} for a Status.mission (tolerates missing v2 fields). */
export function describeMission(m) {
  if (!m) return { title: 'Idle', headline: 'Radio idle', detail: null, progress: null };
  const a = m.activity || {};
  const info = missionInfo(m.type);
  let headline = a.headline || fallbackHeadline(m);
  if (m.state === 'starting' && !a.headline) headline = `Starting ${info.name}…`;
  if (m.state === 'done') headline = m.result || a.headline || `${info.name} finished`;
  if (m.state === 'error') headline = m.error || `${info.name} failed`;
  return {
    title: info.name,
    headline,
    detail: a.detail || null,
    progress: typeof a.progress === 'number' ? a.progress : null,
  };
}

/** Friendly hint for common backend errors. */
export function errorHint(err) {
  const e = String(err || '');
  if (/usb_claim_interface|cannot open the SDR|Failed to open|busy/i.test(e))
    return 'Another program is using the SDR — close gqrx / rtl_433 / rtl_tcp and try again.';
  if (/No supported devices|not found|plugged/i.test(e)) return 'Check that the SDR dongle is plugged in.';
  if (/not installed|not found \(/i.test(e)) return 'A required decoder tool is missing — see README.';
  if (/exited unexpectedly/i.test(e)) return 'The decoder stopped. Try starting the mission again.';
  return '';
}

/** Expected seconds for one survey pass (backend measured ~30 s per GHz: ~49 ms per retune). */
export function sweepEstimateS(startMhz, stopMhz) {
  return Math.max(1, Math.round(((Number(stopMhz) - Number(startMhz)) / 1000) * 30));
}

/** What happens next, in plain words — shown as a toast right after starting a mission. */
export function startHint(type, p = {}) {
  p = p || {};
  switch (type) {
    case 'spectrum': return 'Live Spectrum on — click the waterfall to tune, pick a demod to listen.';
    case 'ism': return `Device Sniffer listening on ${paramSummary('ism', p)}. Sensors usually report every 30–60 s; new devices pop up as toasts and on Devices.`;
    case 'meters': return 'Utility Meters listening near 912 MHz. Meters report every 30 s – 5 min; readings land on Devices (kind: meter).';
    case 'adsb': return 'Aircraft Tracker on. Planes appear on the Map as their transponders are heard.';
    case 'aprs': return 'Ham Beacons on. Stations appear on the Map, usually within a few minutes.';
    case 'sweep': return `Band Survey started: ${p.start_mhz ?? 88}–${p.stop_mhz ?? 1000} MHz. First pass ≈ ${sweepEstimateS(p.start_mhz ?? 88, p.stop_mhz ?? 1000)} s — the heatmap fills in left to right.`;
    case 'investigate': return `Hotspot Probe started: up to ${p.top_n ?? 5} targets, ${p.dwell_s ?? 30} s each. Watch progress on Sweep.`;
    default: return `${missionName(type)} started.`;
  }
}

/** Keys the backend adds to params at runtime; strip them before re-sending params. */
const RUNTIME_KEYS = ['signal_db', 'noise_db', 'scan', 'targets', 'current_hz', 'pass', 'sweeps', 'messages'];
export function cleanParams(p = {}) {
  const out = { ...(p || {}) };
  for (const k of RUNTIME_KEYS) delete out[k];
  return out;
}
