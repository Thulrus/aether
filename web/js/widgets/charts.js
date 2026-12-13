// Hand-drawn canvas charts.
import { fitCanvas, parseTs } from '../util.js';

export const C = {
  green: '#39ff9f', cyan: '#2de2ff', amber: '#ffb020', red: '#ff4d5e',
  grid: 'rgba(57,255,159,0.08)', axis: 'rgba(185,211,204,0.45)', text: '#6f8f86',
};
const FONT = '10px "JetBrains Mono", ui-monospace, monospace';

/** Bar chart of [[label, value], ...]. */
export function barChart(canvas, data, { color = C.green, labelEvery = 6, fmtLabel = (l) => l } = {}) {
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  if (!data || !data.length) {
    ctx.fillStyle = C.text; ctx.font = FONT; ctx.fillText('NO DATA', 8, h / 2);
    return;
  }
  const padB = 14, padT = 12;
  const max = Math.max(1, ...data.map((d) => d[1]));
  const bw = w / data.length;
  ctx.font = FONT;
  for (let i = 0; i < data.length; i++) {
    const v = data[i][1];
    const bh = ((h - padB - padT) * v) / max;
    const x = i * bw;
    const g = ctx.createLinearGradient(0, h - padB - bh, 0, h - padB);
    g.addColorStop(0, color);
    g.addColorStop(1, 'rgba(57,255,159,0.15)');
    ctx.fillStyle = g;
    ctx.fillRect(x + 1, h - padB - bh, Math.max(1, bw - 2), bh);
    if (i % labelEvery === 0) {
      ctx.fillStyle = C.text;
      ctx.fillText(fmtLabel(data[i][0]), x + 1, h - 2);
    }
  }
  ctx.fillStyle = C.text;
  ctx.fillText('max ' + max, w - 50, 10);
}

/** Time-series line chart. points: [[ts, value], ...] */
export function timeChart(canvas, points, { color = C.cyan, label = '', unit = '' } = {}) {
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  ctx.font = FONT;
  const pts = (points || [])
    .map(([t, v]) => [typeof t === 'number' ? t : parseTs(t), Number(v)])
    .filter(([t, v]) => t !== null && Number.isFinite(v));
  if (pts.length === 0) {
    ctx.fillStyle = C.text; ctx.fillText('NO DATA', 8, h / 2);
    return;
  }
  const padL = 44, padR = 8, padT = 14, padB = 16;
  let t0 = pts[0][0], t1 = pts[pts.length - 1][0];
  if (t1 === t0) { t0 -= 60000; t1 += 60000; }
  let vmin = Infinity, vmax = -Infinity;
  for (const [, v] of pts) { if (v < vmin) vmin = v; if (v > vmax) vmax = v; }
  if (vmax === vmin) { vmax += 1; vmin -= 1; }
  const pad = (vmax - vmin) * 0.1; vmin -= pad; vmax += pad;
  const X = (t) => padL + ((t - t0) / (t1 - t0)) * (w - padL - padR);
  const Y = (v) => padT + (1 - (v - vmin) / (vmax - vmin)) * (h - padT - padB);

  // grid + y labels
  ctx.strokeStyle = C.grid; ctx.fillStyle = C.text; ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const v = vmin + ((vmax - vmin) * i) / 4;
    const y = Y(v);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(w - padR, y); ctx.stroke();
    ctx.fillText(fmtAxis(v), 2, y + 3);
  }
  // x labels
  for (let i = 0; i <= 3; i++) {
    const t = t0 + ((t1 - t0) * i) / 3;
    const d = new Date(t);
    const s = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    ctx.fillText(s, Math.min(w - 34, X(t) - (i ? 16 : 0)), h - 3);
  }
  // line + glow fill
  ctx.beginPath();
  pts.forEach(([t, v], i) => (i ? ctx.lineTo(X(t), Y(v)) : ctx.moveTo(X(t), Y(v))));
  ctx.strokeStyle = color; ctx.lineWidth = 1.5;
  ctx.shadowColor = color; ctx.shadowBlur = 6;
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.lineTo(X(pts[pts.length - 1][0]), h - padB);
  ctx.lineTo(X(pts[0][0]), h - padB);
  ctx.closePath();
  ctx.globalAlpha = 0.08; ctx.fillStyle = color; ctx.fill(); ctx.globalAlpha = 1;
  if (pts.length < 40) {
    ctx.fillStyle = color;
    for (const [t, v] of pts) { ctx.beginPath(); ctx.arc(X(t), Y(v), 2, 0, 7); ctx.fill(); }
  }
  // title + last value
  const last = pts[pts.length - 1][1];
  ctx.fillStyle = color;
  ctx.fillText(`${label}  ${fmtAxis(last)}${unit}`, padL + 4, 10);
}

function fmtAxis(v) {
  const a = Math.abs(v);
  if (a >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (a >= 1e4) return (v / 1e3).toFixed(0) + 'k';
  if (a >= 100) return v.toFixed(0);
  if (a >= 10) return v.toFixed(1);
  return v.toFixed(2);
}

/** Plain XY line for spectra: values over an x range. */
export function spectrumLine(ctx, w, h, values, vmin, vmax, { color = C.green, fill = true, y0 = 0 } = {}) {
  const n = values.length;
  if (!n) return;
  const Y = (v) => y0 + (1 - (v - vmin) / (vmax - vmin || 1)) * h;
  ctx.beginPath();
  // Decimate by max-hold so peaks don't vanish when n > w.
  const step = n / w;
  if (step > 1) {
    for (let x = 0; x < w; x++) {
      const a = Math.floor(x * step), b = Math.max(a + 1, Math.floor((x + 1) * step));
      let m = -Infinity;
      for (let i = a; i < b && i < n; i++) if (values[i] > m) m = values[i];
      const y = Y(m);
      x ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * w, y = Y(values[i]);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
  }
  ctx.strokeStyle = color; ctx.lineWidth = 1.2;
  ctx.shadowColor = color; ctx.shadowBlur = 4;
  ctx.stroke();
  ctx.shadowBlur = 0;
  if (fill) {
    ctx.lineTo(w, y0 + h); ctx.lineTo(0, y0 + h); ctx.closePath();
    const g = ctx.createLinearGradient(0, y0, 0, y0 + h);
    g.addColorStop(0, 'rgba(57,255,159,0.22)');
    g.addColorStop(1, 'rgba(57,255,159,0.0)');
    ctx.fillStyle = g; ctx.fill();
  }
}

/** Nice tick step for a span. */
export function niceStep(span, target = 8) {
  const raw = span / target;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  return (m < 1.5 ? 1 : m < 3.5 ? 2 : m < 7.5 ? 5 : 10) * p;
}

/** Frequency axis ticks along the bottom of [x0..x0+w], f in Hz. */
export function freqAxis(ctx, x0, y, w, fStart, fStop, { color = C.text } = {}) {
  const span = fStop - fStart;
  if (span <= 0) return;
  const step = niceStep(span, Math.max(3, Math.floor(w / 90)));
  const first = Math.ceil(fStart / step) * step;
  ctx.font = FONT; ctx.fillStyle = color; ctx.strokeStyle = C.axis; ctx.lineWidth = 1;
  const digits = step >= 1e6 ? 0 : step >= 1e5 ? 1 : step >= 1e4 ? 2 : 3;
  for (let f = first; f <= fStop; f += step) {
    const x = x0 + ((f - fStart) / span) * w;
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x, y + 4); ctx.stroke();
    const s = (f / 1e6).toFixed(digits);
    ctx.fillText(s, x - s.length * 3, y + 14);
  }
}
