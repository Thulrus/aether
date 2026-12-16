// SVG charts for the Utilities view: a stacked timeline (one panel per measure, shared time axis, one
// crosshair), a strip plot (one dot per meter, ours ringed), and an hour-of-day profile.
// Commodity colors are validated for the dark surface (dataviz validator: band, chroma, CVD, contrast).
import { esc } from '../util.js';

export const UCOLOR = { electric: '#c9850e', gas: '#9d6fe8', water: '#14a6c0', neutral: '#8fa9a2' };
const INK = '#b9d3cc', INK2 = '#6f8f86', GRID = 'rgba(185,211,204,0.08)', BAND = 'rgba(185,211,204,0.09)';
const NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}

export function fmtVal(v, digits) {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  const d = digits ?? (a >= 100 ? 0 : a >= 10 ? 1 : 2);
  return v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
}

function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const m = v / p;
  return ([1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find((x) => m <= x + 1e-9)) * p;
}

function timeTicks(t0, t1, width) {
  const span = t1 - t0;
  const want = Math.max(2, Math.floor(width / 110));
  const hours = [1, 3, 6, 12].find((h) => span / (h * 3600) <= want);
  const out = [];
  const d = new Date(t0 * 1000);
  d.setMinutes(0, 0, 0);
  if (hours) {
    for (let t = d.getTime() / 1000; t <= t1; t += 3600) {
      if (t >= t0 && new Date(t * 1000).getHours() % hours === 0) out.push(t);
    }
    return out;
  }
  const days = [1, 2, 7].find((n) => span / (n * 86400) <= want) || 7;
  d.setHours(0);
  let i = 0;
  for (let dd = new Date(d); dd.getTime() / 1000 <= t1; dd.setDate(dd.getDate() + 1), i++) {
    const t = dd.getTime() / 1000;
    if (t >= t0 && i % days === 0) out.push(t);
  }
  return out;
}

function fmtTick(t, span) {
  const d = new Date(t * 1000);
  if (span > 2 * 86400) return d.toLocaleDateString([], { weekday: 'short', day: 'numeric' });
  const hh = d.getHours();
  if (hh === 0) return d.toLocaleDateString([], { weekday: 'short' }) + ' 00:00';
  return String(hh).padStart(2, '0') + ':00';
}

export function fmtWhen(t, withDay = true) {
  const d = new Date(t * 1000);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  return withDay ? d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }) + ' ' + time : time;
}

/**
 * Stacked timeline.
 * opts: {start, end, bands: [[a,b]], bandLabel,
 *        panels: [{key, label, unit, color, kind: 'area'|'bars'|'line', points: [[t, v|null]], step, height, digits}]}
 * Bars: each point is a bucket starting at t, `step` seconds wide. Gaps (null) are left empty, never zero.
 */
export function timeline(el, opts) {
  el.innerHTML = '';
  el.classList.add('uc');
  const W = Math.max(320, el.clientWidth || 800);
  const padL = 52, padR = 14, axisH = 20, gap = 10;
  const panels = opts.panels.filter((p) => p.points && p.points.length);
  if (!panels.length) { el.innerHTML = '<div class="empty small">No usage data in this window yet.</div>'; return; }
  const heights = panels.map((p) => p.height || 92);
  const H = heights.reduce((a, b) => a + b + gap, 0) + axisH;
  const svg = svgEl('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img',
    'aria-label': 'Usage over time: ' + panels.map((p) => p.label).join(', ') });
  el.appendChild(svg);
  const t0 = opts.start, t1 = opts.end;
  const X = (t) => padL + ((t - t0) / (t1 - t0)) * (W - padL - padR);
  let y = 0;
  const geo = [];
  panels.forEach((p, i) => {
    const h = heights[i];
    const top = y + 14, bot = y + h;
    const vals = p.points.map((q) => q[1]).filter((v) => v !== null && Number.isFinite(v));
    const vmax = niceMax(Math.max(...vals, 0) * 1.05);
    const Y = (v) => bot - (v / vmax) * (bot - top);
    // furnace bands under the data
    if (p.bands !== false) {
      for (const [a, b] of opts.bands || []) {
        if (b < t0 || a > t1) continue;
        svgEl('rect', { x: X(Math.max(a, t0)), y: top, width: Math.max(1, X(Math.min(b, t1)) - X(Math.max(a, t0))),
          height: bot - top, fill: BAND }, svg);
      }
    }
    // grid: 0, half, max
    for (const f of [0, 0.5, 1]) {
      const gy = Y(vmax * f);
      svgEl('line', { x1: padL, x2: W - padR, y1: gy, y2: gy, stroke: GRID, 'stroke-width': 1 }, svg);
      const lbl = svgEl('text', { x: padL - 6, y: gy + 3, 'text-anchor': 'end', fill: INK2, 'font-size': 10 }, svg);
      lbl.textContent = fmtVal(vmax * f, vmax * f >= 10 || f === 0 ? 0 : 1);
    }
    const title = svgEl('text', { x: padL, y: y + 10, fill: INK, 'font-size': 11, 'font-weight': 600 }, svg);
    title.textContent = p.label;
    const tu = svgEl('tspan', { fill: INK2, 'font-weight': 400 }, title);
    tu.textContent = '  ' + p.unit;
    if (p.kind === 'bars') {
      const bw = Math.max(1, X(t0 + p.step) - X(t0));
      const gapPx = bw > 6 ? 2 : bw > 3 ? 1 : 0;
      for (const [t, v] of p.points) {
        if (v === null || !(v > 0)) continue;
        const x = X(t), yy = Y(v);
        const hh = Math.max(1, bot - yy);
        const r = Math.min(2, (bw - gapPx) / 2, hh);
        const w = Math.max(1, bw - gapPx);
        // rounded data end, square at the baseline
        svgEl('path', { d: `M${x},${bot}V${yy + r}Q${x},${yy} ${x + r},${yy}H${x + w - r}Q${x + w},${yy} ${x + w},${yy + r}V${bot}Z`,
          fill: p.color }, svg);
      }
    } else {
      // line (and area) broken at gaps
      let d = '', area = '', run = [];
      const flush = () => {
        if (run.length > 1) {
          d += 'M' + run.map(([x, yy]) => `${x.toFixed(1)},${yy.toFixed(1)}`).join('L');
          if (p.kind === 'area') area += `M${run[0][0].toFixed(1)},${bot}L` + run.map(([x, yy]) => `${x.toFixed(1)},${yy.toFixed(1)}`).join('L') + `L${run[run.length - 1][0].toFixed(1)},${bot}Z`;
        } else if (run.length === 1) {
          svgEl('circle', { cx: run[0][0], cy: run[0][1], r: 2, fill: p.color }, svg);
        }
        run = [];
      };
      for (const [t, v] of p.points) {
        if (v === null || !Number.isFinite(v)) { flush(); continue; }
        run.push([X(t + (p.step || 0) / 2), Y(v)]);
      }
      flush();
      if (area) svgEl('path', { d: area, fill: p.color, 'fill-opacity': 0.16 }, svg);
      if (d) svgEl('path', { d, fill: 'none', stroke: p.color, 'stroke-width': 2, 'stroke-linejoin': 'round' }, svg);
    }
    geo.push({ p, top, bot, Y, vmax });
    y += h + gap;
  });
  // time axis
  const axY = y + 2;
  const ticks = timeTicks(t0, t1, W - padL - padR);
  for (const t of ticks) {
    const x = X(t);
    svgEl('line', { x1: x, x2: x, y1: 0, y2: axY - 6, stroke: GRID }, svg);
    const tx = svgEl('text', { x, y: axY + 10, 'text-anchor': 'middle', fill: INK2, 'font-size': 10 }, svg);
    tx.textContent = fmtTick(t, t1 - t0);
  }
  if ((opts.bands || []).length) {
    // legend for the shaded spans, top right of the first panel (clear of the time labels)
    const lx = W - padR - 128;
    svgEl('rect', { x: lx, y: 2, width: 12, height: 10, fill: 'rgba(185,211,204,0.22)' }, svg);
    const lt = svgEl('text', { x: lx + 16, y: 11, fill: INK2, 'font-size': 10 }, svg);
    lt.textContent = opts.bandLabel || 'furnace on';
  }
  // crosshair + tooltip
  const cross = svgEl('line', { y1: 0, y2: axY - 6, stroke: INK, 'stroke-opacity': 0.5, 'stroke-width': 1, visibility: 'hidden' }, svg);
  const dots = geo.map((g) => svgEl('circle', { r: 4, fill: g.p.color, stroke: '#070c10', 'stroke-width': 2, visibility: 'hidden' }, svg));
  const tip = document.createElement('div');
  tip.className = 'uc-tip hidden';
  el.appendChild(tip);
  const hit = svgEl('rect', { x: padL, y: 0, width: W - padL - padR, height: axY, fill: 'transparent' }, svg);
  const hide = () => { cross.setAttribute('visibility', 'hidden'); dots.forEach((d) => d.setAttribute('visibility', 'hidden')); tip.classList.add('hidden'); };
  hit.addEventListener('mouseleave', hide);
  hit.addEventListener('mousemove', (ev) => {
    const r = svg.getBoundingClientRect();
    const mx = ev.clientX - r.left;
    const t = t0 + ((mx - padL) / (W - padL - padR)) * (t1 - t0);
    cross.setAttribute('x1', mx); cross.setAttribute('x2', mx); cross.setAttribute('visibility', 'visible');
    const rows = [];
    geo.forEach((g, i) => {
      const pts = g.p.points;
      let best = null;
      for (const q of pts) {
        const inBucket = g.p.step ? (t >= q[0] && t < q[0] + g.p.step) : false;
        if (inBucket) { best = q; break; }
        if (!g.p.step && (best === null || Math.abs(q[0] - t) < Math.abs(best[0] - t))) best = q;
      }
      const v = best ? best[1] : null;
      if (v !== null && v !== undefined && Number.isFinite(v)) {
        dots[i].setAttribute('cx', g.p.kind === 'bars' ? mx : X(best[0] + (g.p.step || 0) / 2));
        dots[i].setAttribute('cy', g.Y(v));
        dots[i].setAttribute('visibility', 'visible');
      } else dots[i].setAttribute('visibility', 'hidden');
      rows.push(`<div class="uc-tip-row"><span class="uc-sw" style="background:${g.p.color}"></span>${esc(g.p.label)}<b>${fmtVal(v, g.p.digits)}</b><span class="dim">${esc(g.p.unit)}</span></div>`);
    });
    const on = (opts.bands || []).some(([a, b]) => t >= a && t < b);
    tip.innerHTML = `<div class="uc-tip-h">${esc(fmtWhen(t))}${on ? ' · <span class="amber">furnace on</span>' : ''}</div>` + rows.join('');
    tip.classList.remove('hidden');
    const tw = tip.offsetWidth;
    tip.style.left = (mx + 14 + tw > W ? mx - tw - 14 : mx + 14) + 'px';
    tip.style.top = '8px';
  });
}

/**
 * Strip plot: one dot per meter along a value axis; ours ringed and labeled; median tick.
 * opts: {rows: [{serial, value, mine, estimated}], unit, color, median, label}
 */
export function strip(el, opts) {
  el.innerHTML = '';
  el.classList.add('uc');
  const rows = opts.rows.filter((r) => Number.isFinite(r.value));
  if (!rows.length) { el.innerHTML = '<div class="empty small">Not enough data yet.</div>'; return; }
  const W = Math.max(300, el.clientWidth || 600), H = 84;
  const padL = 12, padR = 12, cy = 44;
  const vmax = niceMax(Math.max(...rows.map((r) => r.value)) * 1.02);
  const X = (v) => padL + (v / vmax) * (W - padL - padR);
  const svg = svgEl('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': opts.label || 'Distribution' });
  el.appendChild(svg);
  svgEl('line', { x1: padL, x2: W - padR, y1: cy, y2: cy, stroke: GRID, 'stroke-width': 1 }, svg);
  for (const f of [0, 0.25, 0.5, 0.75, 1]) {
    const x = X(vmax * f);
    svgEl('line', { x1: x, x2: x, y1: cy + 12, y2: cy + 16, stroke: INK2 }, svg);
    const t = svgEl('text', { x, y: cy + 28, 'text-anchor': f === 0 ? 'start' : f === 1 ? 'end' : 'middle', fill: INK2, 'font-size': 10 }, svg);
    t.textContent = fmtVal(vmax * f, 0) + (f === 1 ? ' ' + opts.unit : '');
  }
  if (Number.isFinite(opts.median)) {
    const mx = X(opts.median);
    svgEl('line', { x1: mx, x2: mx, y1: cy - 24, y2: cy + 10, stroke: INK, 'stroke-dasharray': '2 3' }, svg);
    const mt = svgEl('text', { x: mx, y: cy - 30, 'text-anchor': 'middle', fill: INK2, 'font-size': 10 }, svg);
    mt.textContent = 'median ' + fmtVal(opts.median, 0);
  }
  // jitter dots vertically by a stable hash so overlapping meters stay visible
  const tip = document.createElement('div');
  tip.className = 'uc-tip hidden';
  el.appendChild(tip);
  const others = rows.filter((r) => !r.mine), mine = rows.filter((r) => r.mine);
  for (const r of [...others, ...mine]) {
    const jitter = r.mine ? 0 : ((r.serial * 2654435761) % 1000) / 1000 * 12 - 6;
    const x = X(r.value), yy = cy + jitter;
    const g = svgEl('g', {}, svg);
    if (r.mine) {
      svgEl('circle', { cx: x, cy: yy, r: 8, fill: 'none', stroke: '#e4fff6', 'stroke-width': 2 }, g);
      const lt = svgEl('text', { x, y: yy - 13, 'text-anchor': 'middle', fill: '#e4fff6', 'font-size': 10, 'font-weight': 700 }, g);
      lt.textContent = 'YOU';
    }
    svgEl('circle', { cx: x, cy: yy, r: r.mine ? 5 : 4, fill: opts.color, 'fill-opacity': r.mine ? 1 : 0.75,
      stroke: '#070c10', 'stroke-width': 2 }, g);
    const hitc = svgEl('circle', { cx: x, cy: yy, r: 9, fill: 'transparent' }, g);
    hitc.addEventListener('mouseenter', () => {
      tip.innerHTML = `<div class="uc-tip-h">${r.mine ? 'Your meter' : 'Meter'} #${esc(r.serial)}</div>
        <div class="uc-tip-row"><b>${fmtVal(r.value)}</b><span class="dim">${esc(opts.unit)}/day${r.estimated ? ' (estimated from a partial span)' : ''}</span></div>`;
      tip.classList.remove('hidden');
      tip.style.left = Math.min(W - tip.offsetWidth - 4, Math.max(0, x - tip.offsetWidth / 2)) + 'px';
      tip.style.top = (yy + 14) + 'px';
    });
    hitc.addEventListener('mouseleave', () => tip.classList.add('hidden'));
    if (opts.onClick) hitc.addEventListener('click', () => opts.onClick(r));
  }
}

/** Hour-of-day profile: two lines (ours, neighbourhood median), named at their right ends. */
export function profile(el, { ours, median, color, unit = 'kW' }) {
  el.innerHTML = '';
  el.classList.add('uc');
  const W = Math.max(300, el.clientWidth || 600), H = 150;
  const padL = 40, padR = 96, padT = 20, padB = 22;
  const all = [...(ours || []), ...(median || [])].filter((v) => Number.isFinite(v));
  if (!all.length) { el.innerHTML = '<div class="empty small">Not enough 5-minute data yet.</div>'; return; }
  const vmax = niceMax(Math.max(...all) * 1.05);
  const X = (h) => padL + ((h + 0.5) / 24) * (W - padL - padR);
  const Y = (v) => H - padB - (v / vmax) * (H - padT - padB);
  const svg = svgEl('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Average power by hour of day' });
  el.appendChild(svg);
  for (const f of [0, 0.5, 1]) {
    const gy = Y(vmax * f);
    svgEl('line', { x1: padL, x2: W - padR, y1: gy, y2: gy, stroke: GRID }, svg);
    const t = svgEl('text', { x: padL - 6, y: gy + 3, 'text-anchor': 'end', fill: INK2, 'font-size': 10 }, svg);
    t.textContent = fmtVal(vmax * f, f ? 1 : 0);
  }
  for (const h of [0, 6, 12, 18, 23]) {
    const t = svgEl('text', { x: X(h), y: H - 6, 'text-anchor': 'middle', fill: INK2, 'font-size': 10 }, svg);
    t.textContent = String(h).padStart(2, '0') + ':00';
  }
  const ends = [];
  const line = (arr, stroke, dash, name) => {
    if (!arr) return;
    let d = '', last = null;
    arr.forEach((v, h) => {
      if (!Number.isFinite(v)) return;
      d += (d ? 'L' : 'M') + X(h).toFixed(1) + ',' + Y(v).toFixed(1);
      last = [h, v];
    });
    if (!d) return;
    svgEl('path', { d, fill: 'none', stroke, 'stroke-width': 2, 'stroke-dasharray': dash || '' }, svg);
    if (last) ends.push({ x: X(last[0]) + 8, y: Y(last[1]) + 3, name });
  };
  line(median, UCOLOR.neutral, '4 3', 'neighbourhood');
  line(ours, color, '', 'you');
  if (ends.length === 2 && Math.abs(ends[0].y - ends[1].y) < 12) {   // keep the two end labels apart
    const [hi, lo] = ends[0].y <= ends[1].y ? ends : [ends[1], ends[0]];
    const mid = (hi.y + lo.y) / 2;
    hi.y = mid - 6; lo.y = mid + 6;
  }
  for (const e of ends) {
    const t = svgEl('text', { x: e.x, y: e.y, fill: INK, 'font-size': 10 }, svg);
    t.textContent = e.name;
  }
  const yl = svgEl('text', { x: padL - 6, y: 10, 'text-anchor': 'end', fill: INK2, 'font-size': 10 }, svg);
  yl.textContent = unit;
  // hover
  const tip = document.createElement('div');
  tip.className = 'uc-tip hidden';
  el.appendChild(tip);
  const hit = svgEl('rect', { x: padL, y: 0, width: W - padL - padR, height: H, fill: 'transparent' }, svg);
  hit.addEventListener('mousemove', (ev) => {
    const r = svg.getBoundingClientRect();
    const h = Math.max(0, Math.min(23, Math.floor(((ev.clientX - r.left - padL) / (W - padL - padR)) * 24)));
    tip.innerHTML = `<div class="uc-tip-h">${String(h).padStart(2, '0')}:00–${String(h).padStart(2, '0')}:59</div>
      <div class="uc-tip-row"><span class="uc-sw" style="background:${color}"></span>you<b>${fmtVal(ours?.[h])}</b><span class="dim">${unit}</span></div>
      <div class="uc-tip-row"><span class="uc-sw" style="background:${UCOLOR.neutral}"></span>median<b>${fmtVal(median?.[h])}</b><span class="dim">${unit}</span></div>`;
    tip.classList.remove('hidden');
    const x = X(h);
    tip.style.left = (x + 12 + tip.offsetWidth > W ? x - tip.offsetWidth - 12 : x + 12) + 'px';
    tip.style.top = '6px';
  });
  hit.addEventListener('mouseleave', () => tip.classList.add('hidden'));
}
