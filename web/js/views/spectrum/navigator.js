// Band navigator: a zoomable frequency ruler above the live FFT.
// Shows band allocations, merged survey data, hotspots, bookmarks, the current 2.4 MHz view
// and the scanner's sweep position. Click to tune, drag to pan, wheel to zoom.
import { get } from '../../api.js';
import { esc, fmtMHz, clamp, debounce, fitCanvas } from '../../util.js';
import { niceStep } from '../../widgets/charts.js';
import { bandAt, bandsIn, catColor } from './bands.js';

export const F_MIN = 24e6;
export const F_MAX = 1766e6;
const MIN_SPAN = 5e6;
const BAND_H = 16;
const AXIS_H = 14;

export class Navigator {
  /**
   * @param {HTMLElement} host
   * @param {{getView: () => {center:number, rate:number, tuned:number, scan:object|null, running:boolean},
   *          onTune: (f:number) => void, onRange?: (lo:number, hi:number) => void}} opts
   */
  constructor(host, opts) {
    this.opts = opts;
    this.host = host;
    host.innerHTML = '<canvas class="nav-canvas"></canvas><div class="nav-tip hidden"></div>';
    this.canvas = host.querySelector('canvas');
    this.tip = host.querySelector('.nav-tip');
    this.lo = 433e6 - 25e6;
    this.hi = 433e6 + 25e6;
    this.overview = null;
    this.hotspots = [];
    this.bookmarks = [];
    this.userMoved = 0;       // ms timestamp of last manual pan/zoom
    this.fetchOverview = debounce(() => this._fetchOverview(), 250);
    this._bind();
  }

  get span() { return this.hi - this.lo; }

  setRange(lo, hi, { fetch = true } = {}) {
    let span = clamp(hi - lo, MIN_SPAN, F_MAX - F_MIN);
    let mid = (lo + hi) / 2;
    mid = clamp(mid, F_MIN + span / 2, F_MAX - span / 2);
    this.lo = mid - span / 2;
    this.hi = mid + span / 2;
    this.opts.onRange?.(this.lo, this.hi);
    if (fetch) this.fetchOverview();
    this.draw();
  }

  centerOn(f, span = this.span) { this.setRange(f - span / 2, f + span / 2); }
  zoom(factor, about = (this.lo + this.hi) / 2) {
    const lo = about - (about - this.lo) * factor;
    const hi = about + (this.hi - about) * factor;
    this.userMoved = Date.now();
    this.setRange(lo, hi);
  }
  full() { this.userMoved = Date.now(); this.setRange(F_MIN, F_MAX); }

  /** Keep the live view window inside the navigator (e.g. after seek / page). */
  follow(center, rate) {
    const a = center - rate / 2, b = center + rate / 2;
    if (a >= this.lo && b <= this.hi) return;
    // Recentre, keeping the span the user chose.
    this.centerOn(center);
  }

  setHotspots(list) { this.hotspots = Array.isArray(list) ? list : []; this.draw(); }
  setBookmarks(list) { this.bookmarks = Array.isArray(list) ? list : []; this.draw(); }

  async _fetchOverview() {
    const w = Math.max(200, Math.min(2000, Math.round(this.canvas.clientWidth || 1000)));
    const lo = Math.round(this.lo), hi = Math.round(this.hi);
    try {
      const o = await get(`/api/sweep/overview?start_hz=${lo}&stop_hz=${hi}&n=${w}`, { quiet: true });
      if (o && Array.isArray(o.db)) this.overview = o;
    } catch {
      this.overview = null; // endpoint missing or failed: draw the "no data" hint
    }
    this.draw();
  }

  xToF(x, w) { return this.lo + (x / w) * this.span; }
  fToX(f, w) { return ((f - this.lo) / this.span) * w; }

  /** Survey dB at frequency f from the cached overview, or null. */
  surveyAt(f) {
    const o = this.overview;
    if (!o || !o.db?.length || f < o.start_hz || f > o.stop_hz) return null;
    const i = Math.round(((f - o.start_hz) / (o.stop_hz - o.start_hz)) * (o.db.length - 1));
    const v = o.db[clamp(i, 0, o.db.length - 1)];
    return v === null || v === undefined ? null : v;
  }

  draw() {
    if (!this.canvas.isConnected) return;
    const { ctx, w, h } = fitCanvas(this.canvas);
    if (!w || !h) return;
    const view = this.opts.getView();
    ctx.clearRect(0, 0, w, h);
    ctx.font = '10px "JetBrains Mono", ui-monospace, monospace';
    const sy0 = BAND_H + 1, sy1 = h - AXIS_H;          // survey area
    const sh = sy1 - sy0;

    // background
    ctx.fillStyle = 'rgba(3,8,10,0.9)';
    ctx.fillRect(0, 0, w, h);

    // ---- band allocations
    for (const b of bandsIn(this.lo, this.hi)) {
      const x0 = Math.max(0, this.fToX(b.lo_hz, w)), x1 = Math.min(w, this.fToX(b.hi_hz, w));
      if (x1 - x0 < 0.5) continue;
      const col = catColor(b.category);
      ctx.globalAlpha = 0.22;
      ctx.fillStyle = col;
      ctx.fillRect(x0, 0, x1 - x0, BAND_H);
      ctx.globalAlpha = 0.07;
      ctx.fillRect(x0, sy0, x1 - x0, sh);
      ctx.globalAlpha = 1;
      ctx.fillStyle = col;
      ctx.fillRect(x0, 0, x1 - x0, 2);
      const label = b.label;
      const tw = ctx.measureText(label).width;
      if (x1 - x0 > tw + 8) {
        ctx.fillStyle = 'rgba(228,255,246,0.85)';
        ctx.fillText(label, x0 + Math.max(3, Math.min((x1 - x0 - tw) / 2, 6)), 12);
      } else if (x1 - x0 > 22) {
        ctx.fillStyle = 'rgba(228,255,246,0.6)';
        ctx.save(); ctx.beginPath(); ctx.rect(x0, 0, x1 - x0, BAND_H); ctx.clip();
        ctx.fillText(label, x0 + 3, 12); ctx.restore();
      }
    }

    // ---- survey data
    const o = this.overview;
    let any = false;
    if (o && o.db?.length) {
      const vals = o.db.filter((v, i) => {
        if (v === null || v === undefined) return false;
        const f = o.start_hz + (i / (o.db.length - 1)) * (o.stop_hz - o.start_hz);
        return f >= this.lo && f <= this.hi;
      });
      if (vals.length > 1) {
        any = true;
        const sorted = Float32Array.from(vals).sort();
        const floor = sorted[Math.floor(sorted.length * 0.15)];
        const top = Math.max(sorted[sorted.length - 1], floor + 20);
        const n = o.db.length;
        ctx.strokeStyle = 'rgba(57,255,159,0.75)';
        ctx.fillStyle = 'rgba(57,255,159,0.16)';
        ctx.lineWidth = 1;
        let open = false, startX = 0, lastX = 0;
        const closeRun = () => {
          if (!open) return;
          ctx.lineTo(lastX, sy1); ctx.lineTo(startX, sy1); ctx.closePath(); ctx.fill();
          open = false;
        };
        ctx.beginPath();
        for (let i = 0; i < n; i++) {
          const v = o.db[i];
          const f = o.start_hz + (i / (n - 1)) * (o.stop_hz - o.start_hz);
          const x = this.fToX(f, w);
          if (v === null || v === undefined || x < -2 || x > w + 2) { closeRun(); ctx.beginPath(); continue; }
          const y = sy1 - clamp((v - floor) / (top - floor), 0, 1) * (sh - 2);
          if (!open) { ctx.moveTo(x, sy1); ctx.lineTo(x, y); startX = x; open = true; } else ctx.lineTo(x, y);
          lastX = x;
        }
        closeRun();
        // outline pass
        ctx.beginPath();
        let pen = false;
        for (let i = 0; i < n; i++) {
          const v = o.db[i];
          const f = o.start_hz + (i / (n - 1)) * (o.stop_hz - o.start_hz);
          const x = this.fToX(f, w);
          if (v === null || v === undefined) { pen = false; continue; }
          const y = sy1 - clamp((v - floor) / (top - floor), 0, 1) * (sh - 2);
          if (!pen) { ctx.moveTo(x, y); pen = true; } else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }
    if (!any) {
      ctx.fillStyle = 'rgba(95,122,115,0.9)';
      const msg = 'no survey data in this range: press SURVEY THIS RANGE to map it';
      ctx.fillText(msg, Math.max(6, (w - ctx.measureText(msg).width) / 2), sy0 + sh / 2 + 3);
    }

    // ---- scan range + position
    const sc = view.scan;
    if (sc && sc.mode) {
      if (sc.mode === 'scan' && sc.lo_hz && sc.hi_hz) {
        const x0 = this.fToX(sc.lo_hz, w), x1 = this.fToX(sc.hi_hz, w);
        ctx.fillStyle = 'rgba(255,176,32,0.08)';
        ctx.fillRect(x0, sy0, x1 - x0, sh);
        ctx.strokeStyle = 'rgba(255,176,32,0.5)';
        ctx.setLineDash([3, 3]);
        ctx.strokeRect(x0 + 0.5, sy0 + 0.5, x1 - x0 - 1, sh - 1);
        ctx.setLineDash([]);
      }
      if (sc.current_hz) {
        const x = this.fToX(sc.current_hz, w);
        ctx.fillStyle = 'rgba(255,176,32,0.95)';
        ctx.fillRect(x - 1, 0, 2, sy1);
        ctx.beginPath(); ctx.moveTo(x - 5, 0); ctx.lineTo(x + 5, 0); ctx.lineTo(x, 6); ctx.closePath(); ctx.fill();
      }
    }

    // ---- hotspots (amber ticks, top of survey area) and bookmarks (cyan, bottom)
    ctx.fillStyle = 'rgba(255,176,32,0.85)';
    for (const hs of this.hotspots) {
      if (hs.freq_hz < this.lo || hs.freq_hz > this.hi) continue;
      const x = this.fToX(hs.freq_hz, w);
      ctx.beginPath(); ctx.moveTo(x - 3, sy0); ctx.lineTo(x + 3, sy0); ctx.lineTo(x, sy0 + 5); ctx.closePath(); ctx.fill();
    }
    ctx.fillStyle = 'rgba(45,226,255,0.9)';
    for (const bm of this.bookmarks) {
      if (bm.freq_hz < this.lo || bm.freq_hz > this.hi) continue;
      const x = this.fToX(bm.freq_hz, w);
      ctx.fillRect(x - 1, sy1 - 6, 2, 6);
    }

    // ---- live view window
    if (view.center) {
      const a = this.fToX(view.center - view.rate / 2, w), b2 = this.fToX(view.center + view.rate / 2, w);
      const bw = Math.max(3, b2 - a);
      const ax = b2 - a < 3 ? (a + b2) / 2 - 1.5 : a;
      ctx.fillStyle = view.running ? 'rgba(45,226,255,0.16)' : 'rgba(45,226,255,0.06)';
      ctx.fillRect(ax, 0, bw, sy1);
      ctx.strokeStyle = view.running ? 'rgba(45,226,255,0.95)' : 'rgba(45,226,255,0.45)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(ax + 0.5, 0.5, bw - 1, sy1 - 1);
      ctx.lineWidth = 1;
      const tx = this.fToX(view.tuned, w);
      ctx.fillStyle = '#39ff9f';
      ctx.fillRect(tx - 0.5, 0, 1.5, sy1);
    }

    // ---- axis
    ctx.fillStyle = 'rgba(3,8,10,0.95)';
    ctx.fillRect(0, sy1, w, AXIS_H);
    ctx.strokeStyle = 'rgba(57,255,159,0.18)';
    ctx.beginPath(); ctx.moveTo(0, sy1 + 0.5); ctx.lineTo(w, sy1 + 0.5); ctx.stroke();
    const step = niceStep(this.span, Math.max(4, Math.floor(w / 90)));
    const digits = step >= 1e6 ? 0 : step >= 1e5 ? 1 : step >= 1e4 ? 2 : 3;
    ctx.fillStyle = '#6f8f86';
    for (let f = Math.ceil(this.lo / step) * step; f <= this.hi; f += step) {
      const x = this.fToX(f, w);
      ctx.fillRect(x, sy1, 1, 4);
      const t = fmtMHz(f, digits);
      ctx.fillText(t, clamp(x - ctx.measureText(t).width / 2, 0, w - ctx.measureText(t).width), h - 2);
    }
  }

  _bind() {
    const c = this.canvas;
    let down = null;
    const rect = () => c.getBoundingClientRect();
    c.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      down = { x: e.clientX, lo: this.lo, hi: this.hi, moved: false };
      if (e.pointerType === 'touch') c.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    });
    window.addEventListener('pointermove', (e) => {
      if (!down) return;
      const dx = e.clientX - down.x;
      if (Math.abs(dx) > 4) down.moved = true;
      if (down.moved) {
        const shift = -(dx / rect().width) * (down.hi - down.lo);
        this.userMoved = Date.now();
        this.setRange(down.lo + shift, down.hi + shift, { fetch: false });
        c.classList.add('panning');
      }
    });
    window.addEventListener('pointerup', (e) => {
      if (!down) return;
      const d = down; down = null;
      c.classList.remove('panning');
      if (d.moved) { this.fetchOverview(); return; }
      const r = rect();
      if (e.clientX < r.left || e.clientX > r.right) return;
      this.opts.onTune(Math.round(this.xToF(e.clientX - r.left, r.width)));
    });
    window.addEventListener('pointercancel', () => {
      if (!down) return;
      const d = down; down = null;
      c.classList.remove('panning');
      if (d.moved) this.fetchOverview();
    });
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = rect();
      const f = this.xToF(e.clientX - r.left, r.width);
      this.zoom(e.deltaY < 0 ? 0.8 : 1.25, f);
    }, { passive: false });
    c.addEventListener('pointermove', (e) => this._hover(e));
    c.addEventListener('pointerleave', () => this.tip.classList.add('hidden'));
  }

  _hover(e) {
    const r = this.canvas.getBoundingClientRect();
    const x = e.clientX - r.left;
    const f = this.xToF(x, r.width);
    const band = bandAt(f);
    const db = this.surveyAt(f);
    const tol = (8 / r.width) * this.span;
    let hs = null;
    for (const h of this.hotspots) {
      const d = Math.abs(h.freq_hz - f);
      if (d < tol && (!hs || d < Math.abs(hs.freq_hz - f))) hs = h;
    }
    let html = `<b>${fmtMHz(f, 3)} MHz</b>`;
    if (band) html += `<br><span style="color:${catColor(band.category)}">${esc(band.label)}</span>`;
    html += `<br><span class="dim">survey:</span> ${db === null ? '<span class="dim">no data</span>' : db.toFixed(1) + ' dB'}`;
    if (hs) html += `<br><span class="amber">hotspot ${fmtMHz(hs.freq_hz, 3)} · ${hs.hits} hits${hs.identified ? ' · ' + esc(hs.identified) : ''}</span>`;
    html += '<br><span class="dim">click to tune · drag to pan · wheel to zoom</span>';
    this.tip.innerHTML = html;
    this.tip.classList.remove('hidden');
    const tw = this.tip.offsetWidth || 200;
    this.tip.style.left = clamp(x + 12, 0, r.width - tw) + 'px';
    this.tip.style.top = '4px';
  }
}
