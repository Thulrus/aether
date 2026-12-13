// Small shared helpers: DOM, formatting, timing.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/[&<>"']/g, (c) => ESC[c]);
}

/** Create an element from an HTML string (first element). */
export function frag(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

export function fmtMHz(hz, digits = 3) {
  if (hz === null || hz === undefined || Number.isNaN(hz)) return '—';
  return (hz / 1e6).toFixed(digits);
}

export function fmtHz(hz) {
  if (hz === null || hz === undefined) return '—';
  const a = Math.abs(hz);
  if (a >= 1e6) return (hz / 1e6).toFixed(3) + ' MHz';
  if (a >= 1e3) return (hz / 1e3).toFixed(1) + ' kHz';
  return Math.round(hz) + ' Hz';
}

export function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return n.toFixed(i ? 1 : 0) + ' ' + u[i];
}

export function fmtNum(n, d = 1) {
  if (n === null || n === undefined || Number.isNaN(n)) return '—';
  return Number(n).toFixed(d);
}

export function fmtInt(n) {
  if (n === null || n === undefined) return '—';
  return Number(n).toLocaleString();
}

export function parseTs(ts) {
  if (!ts) return null;
  const t = Date.parse(ts);
  return Number.isNaN(t) ? null : t;
}

export function ago(ts) {
  const t = typeof ts === 'number' ? ts : parseTs(ts);
  if (t === null) return '—';
  let s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return s + 's ago';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60);
  if (h < 48) return h + 'h ' + (m % 60) + 'm ago';
  return Math.floor(h / 24) + 'd ago';
}

export function fmtDuration(sec) {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return '—';
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  const p = (x) => String(x).padStart(2, '0');
  return (h ? h + ':' : '') + p(m) + ':' + p(s);
}

export function fmtTime(ts) {
  const t = parseTs(ts);
  if (t === null) return '—';
  return new Date(t).toLocaleTimeString([], { hour12: false });
}

export function fmtDateTime(ts) {
  const t = parseTs(ts);
  if (t === null) return '—';
  const d = new Date(t);
  return d.toLocaleDateString([], { month: 'short', day: '2-digit' }) + ' ' +
    d.toLocaleTimeString([], { hour12: false });
}

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/** Leading+trailing throttle. */
export function throttle(fn, ms) {
  let last = 0, timer = null, lastArgs;
  return (...a) => {
    lastArgs = a;
    const now = Date.now();
    const wait = ms - (now - last);
    if (wait <= 0) {
      last = now;
      fn(...lastArgs);
    } else if (!timer) {
      timer = setTimeout(() => { timer = null; last = Date.now(); fn(...lastArgs); }, wait);
    }
  };
}

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export const KIND_ICON = {
  ism: '◈', meter: 'ϟ', adsb: '✈', aprs: '✦', hotspot: '⌖', scan: '⊙', system: '▪',
};
export const KINDS = ['ism', 'meter', 'adsb', 'aprs', 'hotspot', 'scan', 'system'];
/** Plain-language meaning of each event/device kind (tooltips, legends). */
export const KIND_HELP = {
  ism: 'Wireless gadgets decoded by Device Sniffer: weather stations, thermometers, remotes, tire sensors.',
  meter: 'Utility meters (electric, gas, water) broadcasting their readings.',
  adsb: 'Aircraft heard via their 1090 MHz transponders.',
  aprs: 'Ham radio stations sending position/weather/status beacons.',
  hotspot: 'Active frequencies found by Band Survey, and Hotspot Probe results.',
  scan: 'Signals stopped on by the Live Spectrum seek/scan.',
  system: 'Messages from AETHER itself.',
};

/** Parse "#view/rest?x=1" -> {id, rest, query: URLSearchParams}. */
export function parseHash(h = location.hash) {
  const raw = (h || '').replace(/^#/, '');
  const [path, q = ''] = raw.split('?');
  const [id, ...rest] = path.split('/');
  return { id: id || 'ops', rest: rest.join('/'), query: new URLSearchParams(q) };
}

export function kindBadge(kind) {
  const k = esc(kind || 'system');
  return `<span class="badge k-${k}">${KIND_ICON[kind] || '▪'} ${k.toUpperCase()}</span>`;
}

/** Map an rssi-ish dB number to 0..100 for bars. rtl_433 levels are ~ -40..+5 dB. */
export function rssiPct(rssi) {
  if (rssi === null || rssi === undefined) return 0;
  return clamp(((rssi + 40) / 45) * 100, 2, 100);
}

export function rssiBar(rssi) {
  if (rssi === null || rssi === undefined) return '<span class="dim">—</span>';
  const p = rssiPct(rssi);
  return `<span class="rssi"><span class="rssi-fill" style="width:${p.toFixed(0)}%"></span></span>` +
    `<span class="rssi-num">${fmtNum(rssi, 1)}</span>`;
}

/** Make a canvas crisp at devicePixelRatio; returns {ctx, w, h} in CSS pixels. */
export function fitCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const r = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(r.width)), h = Math.max(1, Math.round(r.height));
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

/** Percentile of a numeric array-like (copies). */
export function percentile(arr, p) {
  const a = Array.from(arr).filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return 0;
  return a[clamp(Math.floor((a.length - 1) * p), 0, a.length - 1)];
}
