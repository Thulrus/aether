// UTILITIES: our house's electric, gas and water meters (found by matching Home Assistant's furnace
// calls), what the usage means, and how the neighbourhood compares. Data: /api/utility/*.
import { $, $$, esc, ago, fmtInt } from '../util.js';
import { get, patch, post, roamFocus } from '../api.js';
import { state } from '../store.js';
import { on } from '../bus.js';
import { toast } from '../widgets/toast.js';
import { timeline, strip, profile, UCOLOR, fmtVal, fmtWhen } from '../widgets/uchart.js';

const COMS = ['electric', 'gas', 'water'];
const NAME = { electric: 'Electric', gas: 'Gas', water: 'Water' };
const ICON = { electric: 'ϟ', gas: '🔥', water: '💧' };
const DAY_UNIT = { electric: 'kWh', gas: 'ft³', water: 'gal' };
const money = (v) => (v === null || v === undefined || !Number.isFinite(v)) ? '—'
  : '$' + v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const PRICE_FIELDS = [   // the user's rates, from their bills (stored server-side)
  ['electric_kwh', 'Electric', '$ per kWh', 'The rate for the next kWh (the upper tier if the bill has tiers).'],
  ['gas_dth', 'Gas', '$ per Dth', 'Dekatherm price on the gas bill (1 Dth = 10 therms).'],
  ['gas_btu_factor', 'Gas heat content', 'Dth per Mcf', "The bill's BTU / heat-content factor. About 1.037 at sea level, lower at altitude."],
  ['water_kgal', 'Water', '$ per 1,000 gal', 'The volume rate on the water bill.'],
];

const view = {
  id: 'utilities', label: 'UTILITIES', icon: 'ϟ',
  days: 1, hoodDays: 7, bdDays: 7,
  data: {}, timer: null,

  init(root) {
    this.root = root;
    root.innerHTML = `
      <div class="view-head"><h1>UTILITIES</h1><span class="view-sub">Your electric, gas and water meters, what the usage means, and how the neighbourhood compares</span></div>
      <div class="panel ut-status"></div>
      <div class="panel">
        <div class="panel-title">YOUR HOUSE <span class="dim ut-mine-note"></span>
          <span class="grow"></span>
          <span class="seg seg-xs ut-range">${[1, 3, 7].map((d) => `<button data-d="${d}" class="${d === 1 ? 'on' : ''}">${d === 1 ? '24 H' : d + ' DAYS'}</button>`).join('')}</span></div>
        <div class="ut-tiles"></div>
        <div class="ut-timeline"></div>
        <div class="dim ut-tl-note"></div>
      </div>
      <div class="panel">
        <div class="panel-title">WHERE IT GOES <span class="dim">· your meters split into what uses them</span>
          <span class="grow"></span>
          <span class="seg seg-xs ut-bd-range">${[7, 14, 30].map((d) => `<button data-d="${d}" class="${d === 7 ? 'on' : ''}">${d} DAYS</button>`).join('')}</span></div>
        <div class="ut-bd"></div>
      </div>
      <div class="ut-cols">
        <div class="panel ut-events-panel">
          <div class="panel-title">WHAT HAPPENED
            <span class="grow"></span><span class="seg seg-xs ut-ev-filter">
            ${['all', 'electric', 'water', 'gas'].map((k) => `<button data-k="${k}" class="${k === 'all' ? 'on' : ''}">${k.toUpperCase()}</button>`).join('')}</span></div>
          <div class="dim ut-small">Read from the meters. The labels are educated guesses from size and duration.</div>
          <div class="ut-events"></div>
        </div>
        <div class="panel ut-daily-panel">
          <div class="panel-title">DAY BY DAY</div>
          <div class="ut-daily"></div>
        </div>
      </div>
      <div class="panel">
        <div class="panel-title">WHICH METERS ARE YOURS <span class="dim">· matched against Home Assistant's furnace calls</span></div>
        <div class="ut-ident"></div>
        <div class="sec-title">TAP TEST</div>
        <div class="ut-test"></div>
      </div>
      <div class="panel">
        <div class="panel-title">NEIGHBOURHOOD <span class="dim">· every meter in radio range, by serial number only</span>
          <span class="grow"></span>
          <span class="seg seg-xs ut-hood-range">${[7, 14, 30].map((d) => `<button data-d="${d}" class="${d === 7 ? 'on' : ''}">${d} DAYS</button>`).join('')}</span></div>
        <div class="ut-hood"></div>
      </div>
      <details class="panel ut-all">
        <summary class="panel-title">ALL METERS HEARD <span class="dim ut-all-n"></span></summary>
        <div class="ut-table"></div>
      </details>`;
    this.bindSeg('.ut-range', (b) => { this.days = +b.dataset.d; this.loadHome(); });
    this.bindSeg('.ut-hood-range', (b) => { this.hoodDays = +b.dataset.d; this.loadHood(); });
    this.bindSeg('.ut-ev-filter', () => this.renderEvents());
    this.bindSeg('.ut-bd-range', (b) => { this.bdDays = +b.dataset.d; this.loadBreakdown(); });
    root.addEventListener('change', (e) => this.onChange(e));
    root.addEventListener('click', (e) => this.onClick(e));
    let rz = null;
    window.addEventListener('resize', () => {
      if (!this.visible) return;
      clearTimeout(rz);
      rz = setTimeout(() => { this.renderHome(); this.renderHood(); this.renderBreakdown(); }, 200);
    });
    on('status', () => { if (this.visible) this.renderStatus(); });
  },

  bindSeg(sel, fn) {
    const seg = $(sel, this.root);
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      $$('button', seg).forEach((x) => x.classList.toggle('on', x === b));
      fn(b);
    });
  },

  show() {
    this.visible = true;
    this.loadAll();
    this.timer = setInterval(() => this.loadAll(), 60000);
  },
  hide() {
    this.visible = false;
    clearInterval(this.timer);
  },

  async loadAll() {
    await Promise.all([this.loadOverview(), this.loadHome(), this.loadHood(), this.loadBreakdown()]);
  },
  async loadOverview() {
    try { this.data.ov = await get('/api/utility', { quiet: true }); } catch { return; }
    this.renderStatus(); this.renderIdent(); this.renderTest(); this.renderTable();
    if (this.data.home) this.renderHome();     // costs come with the overview
    if (this.data.bd) this.renderBreakdown();
  },

  /* ---------- prices ---------- */

  unitPrice(c) { return this.data.ov?.prices?.per_unit?.[c] ?? null; },
  cost(c, amount) {
    const p = this.unitPrice(c);
    return p === null || amount === null || amount === undefined ? null : amount * p;
  },
  gasFactor() { return this.data.ov?.prices?.gas_btu_factor ?? 1.037; },
  costNote(c, amount) {
    const v = this.cost(c, amount);
    return v === null ? '' : ` <span class="dim">· ${money(v)}</span>`;
  },
  async loadHome() {
    try { this.data.home = await get('/api/utility/home?days=' + this.days, { quiet: true }); } catch { return; }
    this.renderHome();
  },
  async loadBreakdown() {
    try { this.data.bd = await get('/api/utility/breakdown?days=' + this.bdDays, { quiet: true }); } catch { return; }
    this.renderBreakdown();
    this.renderEvents();
  },
  async loadHood() {
    try { this.data.hood = await get('/api/utility/neighborhood?days=' + this.hoodDays, { quiet: true }); } catch { return; }
    this.renderHood();
  },

  /* ---------- status ---------- */

  listening() {
    const m = state.status?.mission;
    if (!m || m.state === 'error') return false;
    return m.type === 'meters' || (m.type === 'ism' && Math.abs((m.params?.freq_mhz || 0) - 915) < 1);
  },

  renderStatus() {
    const ov = this.data.ov;
    const el = $('.ut-status', this.root);
    const focus = state.status?.roam?.focus?.id === 'meters';
    const lis = this.listening();
    const ha = ov?.homeassistant;
    const n = ov?.meters?.length || 0;
    el.innerHTML = `
      <div class="ut-status-row">
        <span class="kv"><span class="k">RADIO</span><span class="v ${lis ? 'ok' : 'amber'}">${lis ? (focus ? '● meter focus on 915 MHz' : '● listening on 915 MHz') : '○ not listening to meters'}</span></span>
        ${lis && focus ? '' : '<button class="btn btn-xs btn-amber ut-focus">◎ FOCUS ON METERS</button>'}
        <span class="kv"><span class="k">METERS HEARD</span><span class="v">${fmtInt(n)}</span></span>
        <span class="kv"><span class="k">HOME ASSISTANT</span><span class="v ${ha?.ok ? 'ok' : ha?.configured ? 'amber' : 'dim'}">${
          !ha?.configured ? 'not linked' : ha.ok ? 'linked · furnace ' + esc(ha.entities?.heat || '?') : ha.ok === null ? 'connecting…' : 'error: ' + esc(ha.error || '')}</span></span>
        <span class="grow"></span>
        <span class="dim">Usage needs the radio on 915 MHz: a few hours of the meter focus fills in every chart.</span>
      </div>`;
  },

  /* ---------- your house ---------- */

  renderHome() {
    const h = this.data.home;
    if (!h) return;
    const mineNote = COMS.map((c) => h.mine[c] ? `${NAME[c]} #${h.mine[c].serial}${h.mine[c].confirmed ? '' : ' (auto)'}` : null).filter(Boolean).join(' · ');
    $('.ut-mine-note', this.root).textContent = mineNote ? '· ' + mineNote : '· no meters identified yet';
    // tiles
    const tiles = COMS.map((c) => this.tile(c, h.meters[c])).join('');
    $('.ut-tiles', this.root).innerHTML = tiles;
    // timeline
    const bucketH = h.bucket / 3600;
    const panels = [];
    const ser = (c) => h.meters[c]?.series || [];
    if (h.meters.electric) {
      panels.push({ label: 'Electric', unit: 'kW (average)', color: UCOLOR.electric, kind: 'area', step: h.bucket,
        points: ser('electric').map((b) => [b.t, b.v === null ? null : b.v / bucketH]), digits: 2, height: 110 });
    }
    if (h.meters.gas) {
      panels.push({ label: 'Gas', unit: 'ft³ per hour', color: UCOLOR.gas, kind: 'bars', step: h.bucket,
        points: ser('gas').map((b) => [b.t, b.v === null ? null : b.v / bucketH]), digits: 0 });
    }
    if (h.meters.water) {
      const per = h.bucket >= 3600 ? 'hour' : (h.bucket / 60) + ' min';
      panels.push({ label: 'Water', unit: 'gal per ' + per, color: UCOLOR.water, kind: 'bars', step: h.bucket,
        points: ser('water').map((b) => [b.t, b.v]), digits: 1, bands: false });
    }
    if (h.outdoor?.length) {
      panels.push({ label: 'Outdoors', unit: '°F', color: UCOLOR.neutral, kind: 'line', points: h.outdoor, digits: 0, height: 60, bands: false });
    }
    timeline($('.ut-timeline', this.root), { start: h.start, end: h.end, bands: h.heat, bandLabel: 'furnace on (HA)', panels });
    const missing = COMS.filter((c) => !h.meters[c]);
    $('.ut-tl-note', this.root).innerHTML = missing.length
      ? `No ${missing.map((c) => NAME[c].toLowerCase()).join(' or ')} meter is assigned to the house yet: see <b>Which meters are yours</b> below.`
      : 'Empty stretches are times the radio wasn\'t listening on 915 MHz, not zero use.';
    this.renderEvents();
    this.renderDaily();
  },

  tile(c, m) {
    if (!m) {
      return `<div class="ut-tile" style="--c:${UCOLOR[c]}"><div class="ut-tile-h">${ICON[c]} ${NAME[c].toUpperCase()}</div>
        <div class="dim ut-tile-empty">${c === 'water' ? 'Not identified yet. Run a tap test below.' : 'Not identified yet.'}</div></div>`;
    }
    const u = DAY_UNIT[c];
    const part = (x) => x && x.v !== null && x.cov < 0.95 ? `<span class="dim" title="Only ${Math.round(x.cov * 100)}% of this span was heard precisely">~</span>` : '';
    const v = (x) => x && x.v !== null ? fmtVal(x.v) : '—';
    const extra = [];
    if (c === 'gas' && m.avg_day) extra.push(`≈ ${fmtVal(m.avg_day * this.gasFactor() / 100, 1)} therms/day`);
    const sc = (this.data.ov?.identify?.by?.[c] || []).find((x) => x.serial === m.serial);
    if (c === 'gas' && sc?.furnace_ft3h) extra.push(`furnace ≈ ${fmtVal(sc.furnace_ft3h * this.gasFactor(), 0)}k BTU/h (${fmtVal(sc.furnace_ft3h, 0)} ft³/h)`);
    if (c === 'electric' && sc?.blower_w) extra.push(`blower ≈ ${fmtVal(sc.blower_w, 0)} W`);
    if (c === 'electric' && m.last_hour !== null) extra.push(`last hour ${fmtVal(m.last_hour, 2)} kW avg`);
    if (c === 'water' && m.leak_check) {
      const lc = m.leak_check;
      extra.push(lc.verdict === 'ok' ? `<span class="ok">no leak: ${lc.quiet_hours} quiet hours today</span>` :
        lc.verdict === 'continuous flow' ? '<span class="amber">⚠ water never stopped in 24 h</span>' : 'leak check needs a day of data');
    }
    if (m.flags?.leaknow) extra.push('<span class="amber">⚠ meter reports a leak now</span>');
    return `<div class="ut-tile" style="--c:${UCOLOR[c]}">
      <div class="ut-tile-h">${ICON[c]} ${NAME[c].toUpperCase()} <span class="dim">#${m.serial}${m.confirmed ? '' : ' · auto-matched'}</span></div>
      <div class="ut-tile-row">
        <div><div class="ut-big">${part(m.today)}${v(m.today)}</div><div class="tile-l">TODAY ${u.toUpperCase()}</div></div>
        <div><div class="ut-mid">${part(m.yesterday)}${v(m.yesterday)}</div><div class="tile-l">YESTERDAY</div></div>
        <div><div class="ut-mid">${m.avg_day !== null ? (m.avg_estimated ? '~' : '') + fmtVal(m.avg_day) : '—'}</div><div class="tile-l">AVG / DAY</div></div>
      </div>
      ${this.tileCost(c, m)}
      <div class="ut-tile-foot dim">${extra.join(' · ') || '&nbsp;'}<span class="grow"></span>heard ${m.last_heard ? ago(m.last_heard * 1000) : 'never'}</div>
    </div>`;
  },

  tileCost(c, m) {
    if (this.unitPrice(c) === null) return '';
    const val = (x) => x && x.v !== null ? money(this.cost(c, x.v)) : '—';
    const avg = m.avg_day !== null ? this.cost(c, m.avg_day) : null;
    return `<div class="ut-tile-cost"><span>${val(m.today)} <span class="dim">today</span></span>
      <span>${val(m.yesterday)} <span class="dim">yesterday</span></span>
      <span title="Average day × 30.4, at your marginal rate (no fixed charges or taxes)">${avg === null ? '—' : money(avg)}<span class="dim">/day ≈ </span>${avg === null ? '—' : money(avg * 30.4)}<span class="dim">/month</span></span></div>`;
  },

  renderEvents() {
    const h = this.data.home;
    if (!h) return;
    const k = $('.ut-ev-filter button.on', this.root)?.dataset.k || 'all';
    let evs = [];
    for (const c of COMS) for (const e of h.meters[c]?.events || []) evs.push({ ...e, com: c });
    const furnace = evs.filter((e) => e.kind === 'furnace');
    if (k !== 'all') evs = evs.filter((e) => e.com === k);
    if (k === 'all') evs = evs.filter((e) => e.kind !== 'furnace');   // furnace cycles have their own filter
    evs.sort((a, b) => b.start - a.start);
    this.shownEvents = evs.slice(0, 80);
    const el = $('.ut-events', this.root);
    let head = '';
    if (furnace.length && (k === 'all' || k === 'gas')) {
      const mins = furnace.reduce((s, e) => s + e.minutes, 0);
      const ft3 = furnace.reduce((s, e) => s + (e.amount || 0), 0);
      head = `<div class="ut-ev-sum"><span style="color:${UCOLOR.gas}">🔥</span> Furnace: <b>${furnace.length}</b> cycles,
        <b>${fmtVal(mins / 60, 1)} h</b> burning${ft3 ? `, about <b>${fmtVal(ft3, 0)} ft³</b> of gas${this.cost('gas', ft3) !== null ? ` (<b>${money(this.cost('gas', ft3))}</b>)` : ''}` : ''} in this window
        (average cycle ${fmtVal(mins / furnace.length, 1)} min).</div>`;
    }
    if (!evs.length) {
      el.innerHTML = head + `<div class="empty small">${k === 'water' && !h.meters.water ? 'No water meter assigned yet.' : 'Nothing notable in this window yet.'}</div>`;
      return;
    }
    el.innerHTML = head + `<table class="grid-table ut-ev-table"><thead><tr><th>WHEN</th><th>WHAT (GUESS)</th><th class="num">HOW MUCH</th><th class="num">FOR</th><th class="num">RATE</th><th>NAME</th></tr></thead><tbody>` +
      evs.slice(0, 80).map((e, i) => `<tr data-i="${i}">
        <td class="nowrap"><span class="uc-sw" style="background:${UCOLOR[e.com]}"></span>${esc(fmtWhen(e.start))}</td>
        <td>${esc(e.guess)}</td>
        <td class="num">${e.amount !== null && e.amount !== undefined ? fmtVal(e.amount) + ' ' + esc(e.unit) + this.costNote(e.com, e.amount) : '—'}</td>
        <td class="num">${fmtVal(e.minutes, 0)} min</td>
        <td class="num">${e.rate !== undefined && e.rate !== null ? fmtVal(e.rate) + ' ' + esc(e.rate_unit) : ''}</td>
        <td class="nowrap">${this.nameCell(e)}</td></tr>`).join('') +
      `</tbody></table>`;
  },

  nameCell(e) {
    if (e.kind !== 'electric' && e.kind !== 'gas') return '';
    const opts = (this.data.bd?.labels?.[e.kind] || []);
    const sel = `<select class="ut-name" title="Name this ${e.kind === 'gas' ? 'burn' : 'load'}: similar ones will get the same name suggested">
      <option value="">${e.label || e.suggest ? 'rename…' : 'name it…'}</option>${opts.map((o) => `<option>${esc(o)}</option>`).join('')}<option value="__custom">something else…</option></select>`;
    if (e.label) return `<span class="ok">✓ ${esc(e.label)}</span> <button class="btn btn-xs ut-unname" title="Forget this name">✕</button>`;
    if (e.suggest) {
      return `<span class="amber" title="Looks like the one you named on ${esc(fmtWhen(e.suggest.like))}">${esc(e.suggest.label)}?</span>
        <button class="btn btn-xs ut-name-yes" data-l="${esc(e.suggest.label)}">YES</button> ${sel}`;
    }
    return sel;
  },

  async nameEvent(i, label) {
    const e = this.shownEvents?.[i];
    if (!e) return;
    await post('/api/utility/label', { kind: e.kind, start: e.start, label, features: e.features });
    toast(label ? `Named "${label}". Similar ${e.kind === 'gas' ? 'burns' : 'loads'} will be suggested as ${label}.` : 'Name removed.', 'ok');
    this.data.home = null;
    await Promise.all([this.loadHome(), this.loadBreakdown()]);
  },

  onChange(e) {
    const s = e.target.closest('select.ut-name');
    if (!s || !s.value) return;
    let label = s.value;
    if (label === '__custom') {
      label = (prompt('What was it?') || '').trim();
      if (!label) { s.value = ''; return; }
    }
    this.nameEvent(+s.closest('tr').dataset.i, label);
  },

  renderDaily() {
    const rows = this.data.home?.daily || [];
    const el = $('.ut-daily', this.root);
    if (!rows.length) { el.innerHTML = '<div class="empty small">No whole days yet.</div>'; return; }
    const cell = (v, d) => v === null || v === undefined ? '<td class="num dim">—</td>' : `<td class="num">${fmtVal(v, d)}</td>`;
    const priced = COMS.filter((c) => this.unitPrice(c) !== null && this.data.home?.mine?.[c]);
    const anyPrice = priced.length > 0;
    const dayCost = (r) => {
      if (priced.some((c) => r[c] === null || r[c] === undefined)) return '<td class="num dim">—</td>';
      return `<td class="num">${money(priced.reduce((sum, c) => sum + this.cost(c, r[c]), 0))}</td>`;
    };
    const pcell = (v, h) => v === null || v === undefined ? '<td class="num dim">—</td>' :
      h ? `<td class="num" title="Only ${fmtVal(h, 0)} h of this day were heard">${fmtVal(v, 0)}<span class="dim">*</span></td>` : `<td class="num">${fmtVal(v, 0)}</td>`;
    el.innerHTML = `<table class="grid-table"><thead><tr><th>DAY</th><th class="num">kWh</th><th class="num">GAS ft³</th><th class="num" title="Gas the furnace burned">· FURNACE</th><th class="num" title="Water heater, stove, pilots">· OTHER</th><th class="num">WATER gal</th><th class="num">FURNACE h</th><th class="num">CYCLES</th><th class="num">OUTSIDE °F</th>${anyPrice ? '<th class="num" title="Electric + gas + water at your marginal rates (no fixed charges or taxes)">COST</th>' : ''}</tr></thead><tbody>` +
      rows.map((r) => `<tr><td class="nowrap">${esc(new Date(r.start * 1000).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' }))}</td>
        ${cell(r.electric, 1)}${cell(r.gas, 0)}${pcell(r.gas_furnace, r.gas_partial_h)}${pcell(r.gas_other, r.gas_partial_h)}${cell(r.water, 0)}${cell(r.furnace_h, 1)}${cell(r.cycles, 0)}${cell(r.outdoor_f, 0)}${anyPrice ? dayCost(r) : ''}</tr>`).join('') +
      `</tbody></table><div class="dim ut-small">A dash means the radio missed too much of that day to total it; * means only part of the day was heard. Furnace hours come from Home Assistant.</div>`;
  },

  /* ---------- where it goes ---------- */

  bars(parts, color, unit, digits, com) {
    const max = Math.max(...parts.map((p) => p.v), 1e-9);
    return `<div class="ut-bars">${parts.map((p) => `
      <div class="ut-bar-row" title="${esc(p.name)}: ${fmtVal(p.v, digits)} ${esc(unit)}${p.share !== undefined ? ' (' + Math.round(p.share * 100) + '%)' : ''}">
        <div class="ut-bar-name">${esc(p.name)}</div>
        <div class="ut-bar-track"><div class="ut-bar" style="width:${Math.max(0.5, (p.v / max) * 100)}%;background:${color};opacity:${p.dim ? 0.45 : 1}"></div></div>
        <div class="ut-bar-v">${fmtVal(p.v, digits)} <span class="dim">${esc(unit)}</span>${com ? this.costNote(com, p.v) : ''}</div>
        <div class="ut-bar-s dim">${p.share !== undefined ? Math.round(p.share * 100) + '%' : ''}</div>
      </div>`).join('')}</div>`;
  },

  renderBreakdown() {
    const bd = this.data.bd;
    const el = $('.ut-bd', this.root);
    if (!bd) return;
    const cols = [];
    const es = bd.electric;
    if (es) {
      const parts = es.parts.map((p) => ({ name: p.name, v: p.kwh, share: p.share, dim: /other|unlabelled/.test(p.name) }));
      cols.push(`<div class="ut-bd-col" style="--c:${UCOLOR.electric}">
        <div class="ut-ident-h">${ICON.electric} ELECTRIC <span class="dim">· ${fmtVal(es.total, 1)} kWh over the ${fmtVal(es.hours, 0)} h of 5-minute data heard${this.cost('electric', es.total) !== null ? ` · ${money(this.cost('electric', es.total))}` : ''}</span></div>
        ${this.bars(parts, UCOLOR.electric, 'kWh', 1, 'electric')}
        <div class="dim ut-small">Always on: ${fmtVal(es.always_on_kw * 1000, 0)} W, the quietest the house gets (fridge and freezer on average, standby, network gear).
          The blower is exact: Home Assistant's run time × its measured step. Big loads are anything ≥ 1 kW above the always-on level for 10 min or more: name them in <b>What happened</b>, and look-alikes get the same name.</div>
      </div>`);
    }
    const g = bd.gas;
    if (g?.split) {
      const sp = g.split;
      const parts = [{ name: 'furnace', v: sp.furnace, share: sp.furnace / sp.total },
        { name: 'water heater & other', v: sp.other, share: sp.other / sp.total, dim: true }];
      const m = g.model;
      cols.push(`<div class="ut-bd-col" style="--c:${UCOLOR.gas}">
        <div class="ut-ident-h">${ICON.gas} GAS <span class="dim">· ${fmtVal(sp.total, 0)} ft³ over ${fmtVal(sp.hours, 0)} h (${fmtVal(sp.total / sp.hours * 24, 0)} ft³/day${this.cost('gas', sp.total) !== null ? `, ${money(this.cost('gas', sp.total / sp.hours * 24))}/day` : ''})</span></div>
        ${this.bars(parts, UCOLOR.gas, 'ft³', 0, 'gas')}
        <div class="dim ut-small">The furnace burns <b>${fmtVal(m.rate_ft3h, 0)} ft³/h</b> once lit (about ${fmtVal(m.rate_ft3h * this.gasFactor(), 0)}k BTU/h${this.data.ov?.prices?.gas_factor_assumed !== false ? ' at sea-level gas; less at altitude' : " at your bill's heat content"}${this.cost('gas', m.rate_ft3h) !== null ? `, ${money(this.cost('gas', m.rate_ft3h))} per hour of burning` : ''}),
          fitted from ${fmtInt(m.pairs)} pairs of readings, lighting ${m.ignition_s} s after each heat call. It ran ${fmtVal(sp.burn_hours, 1)} h in this window.
          The steady background is ${fmtVal(m.base_ft3h, 1)} ft³/h (a pilot light is about 0.4–0.8).
          ${g.events} burn${g.events === 1 ? '' : 's'} the furnace doesn't explain (${fmtVal(g.event_ft3, 0)} ft³) are listed under <b>What happened → GAS</b>.</div>
      </div>`);
    } else if (g?.model) {
      cols.push(`<div class="ut-bd-col" style="--c:${UCOLOR.gas}"><div class="ut-ident-h">${ICON.gas} GAS</div><div class="empty small">Not enough readings in this window yet.</div></div>`);
    }
    el.innerHTML = `<div class="ut-bd-grid">${cols.join('') || '<div class="empty small">Needs your meters identified and some hours of meter focus.</div>'}</div>
      ${this.priceEditor()}
      <details class="ut-limits"><summary class="dim">What can't be split, and why</summary><ul class="ut-outliers">
        <li>Loads under ~150 W (a fridge's compressor, TVs, computers, lights): the electric meter counts 10 Wh, so a 5-minute interval only shows power in 120 W steps. They stay in <i>always on</i> and <i>other</i>.</li>
        <li>Similar big loads at the same time (oven, dryer element, space heater are all 3–5 kW of plain heating): told apart only by length, on/off pattern and the names you give.</li>
        <li>Gas energy: meters count cubic feet; BTU and therms need the conversion factor on the gas bill (it changes with altitude).</li>
        <li>Gaps: any time the radio is busy with something else, the meters go unheard. Totals across a gap are still exact, but events inside it are lost.</li>
      </ul></details>`;
  },

  priceEditor() {
    const pr = this.data.ov?.prices;
    if (!pr) return '';
    const r = pr.rates || {};
    const set = PRICE_FIELDS.filter(([k]) => r[k]).length;
    return `<details class="ut-limits ut-prices" ${this.pricesOpen ? 'open' : ''}><summary class="dim">Prices
        ${set ? `<span class="dim">· ${set} of ${PRICE_FIELDS.length} set</span>` : '· <span class="amber">not set: add your rates to see costs</span>'}</summary>
      <div class="ut-price-grid">${PRICE_FIELDS.map(([k, label, unit, help]) => `
        <label title="${esc(help)}"><span>${esc(label)}</span>
          <input type="number" step="any" min="0" class="ut-price" data-k="${k}" value="${r[k] ?? ''}" placeholder="${k === 'gas_btu_factor' ? '1.037' : ''}">
          <span class="dim">${esc(unit)}</span></label>`).join('')}
        <button class="btn btn-xs ut-price-save">SAVE</button></div>
      <div class="dim ut-small">Costs use these as marginal rates: what one more kWh, ft³ or gallon costs. Fixed monthly charges and taxes aren't included, so a bill will be higher.
        ${pr.gas_factor_assumed ? "Gas heat content isn't set, so gas costs assume sea-level gas (1.037 Dth/Mcf). Copy the factor from your bill for exact figures." : ''}</div>
    </details>`;
  },

  async savePrices() {
    const body = {};
    for (const i of $$('.ut-price', this.root)) body[i.dataset.k] = i.value.trim() === '' ? null : +i.value;
    try {
      this.data.ov = await patch('/api/utility', { prices: body });
    } catch { return; }
    this.pricesOpen = true;
    toast('Prices saved.', 'ok');
    this.renderHome(); this.renderBreakdown();
  },

  /* ---------- identification ---------- */

  renderIdent() {
    const ov = this.data.ov;
    const el = $('.ut-ident', this.root);
    const idf = ov?.identify;
    if (!idf?.available) {
      el.innerHTML = `<div class="empty small">${esc(idf?.reason || 'Loading…')}</div>`;
      return;
    }
    const mine = ov.mine || {};
    el.innerHTML = `<div class="dim ut-small">Compared ${fmtInt(idf.cycles)} furnace cycles from Home Assistant (${esc(fmtWhen(idf.start))} to ${esc(fmtWhen(idf.end))}) with every meter's usage.</div>
      <div class="ut-ident-grid">${COMS.map((c) => this.identCol(c, idf.by[c] || [], idf.best?.[c], mine[c])).join('')}</div>`;
  },

  identCol(c, list, best, mine) {
    const how = {
      electric: 'Each time our furnace blower starts, does this meter step up compared with the 10 minutes either side? Score = how consistently (t).',
      gas: 'Does this meter turn while the furnace burns and stop when it stops? Score = correlation (1 = perfect).',
      water: 'No direct signal: compared with our gas meter\'s non-furnace burns (a gas water heater fires after hot water is drawn). The tap test is more reliable.',
    }[c];
    const conf = best ? { high: '<span class="ok">clear match</span>', possible: '<span class="amber">possible match</span>', unclear: '<span class="dim">no clear match</span>' }[best.confidence] : '<span class="dim">no data</span>';
    const extra = (x) => {
      if (x.furnace_btuh) return `≈${fmtVal(x.furnace_btuh / 1000, 0)}k BTU/h`;
      if (x.blower_w !== undefined) return `step ${fmtVal(x.blower_w, 0)} W`;
      if (x.lag_min !== undefined) return `gas +${x.lag_min} min`;
      return '';
    };
    const rows = list.slice(0, 5).map((x) => {
      const isMine = mine?.serial === x.serial;
      return `<tr class="${isMine ? 'sel' : ''}"><td>#${x.serial}</td><td class="num">${fmtVal(x.score, x.metric === 't' ? 1 : 2)}</td><td class="dim">${esc(extra(x))}</td>
        <td>${isMine && mine.confirmed ? '<span class="ok">✓ yours</span>' :
          `<button class="btn btn-xs ut-mine" data-c="${c}" data-s="${x.serial}">${isMine ? 'CONFIRM' : 'MINE'}</button>`}</td></tr>`;
    }).join('');
    return `<div class="ut-ident-col" style="--c:${UCOLOR[c]}">
      <div class="ut-ident-h">${ICON[c]} ${NAME[c].toUpperCase()} · ${conf}</div>
      <div class="dim ut-small">${esc(how)}</div>
      ${rows ? `<table class="grid-table"><thead><tr><th>METER</th><th class="num">SCORE</th><th></th><th></th></tr></thead><tbody>${rows}</tbody></table>` : '<div class="empty small">No candidates yet.</div>'}
      ${mine?.confirmed ? `<button class="btn btn-xs ut-unmine" data-c="${c}">FORGET MY ${NAME[c].toUpperCase()} METER</button>` : ''}
    </div>`;
  },

  renderTest() {
    const ov = this.data.ov;
    const el = $('.ut-test', this.root);
    const tests = ov?.tests || [];
    const running = tests.find((t) => !t.end);
    const coms = ['water', 'electric', 'gas'];
    let html = `<div class="ut-test-row">
      ${running ? `<span class="amber">● Test running (${esc(running.commodity)}) since ${esc(fmtWhen(running.start, false))}</span>
        <button class="btn btn-xs btn-amber ut-test-stop">■ STOP TEST</button>` : `
        <span class="dim">Use something at a known time, and the meter that jumps is yours.</span>
        <select class="ut-test-com">${coms.map((c) => `<option value="${c}">${NAME[c]}</option>`).join('')}</select>
        <button class="btn btn-xs btn-primary ut-test-start">▶ START TEST</button>`}
      ${tests.length ? '<button class="btn btn-xs ut-test-clear">CLEAR</button>' : ''}
    </div>
    <div class="dim ut-small">Water: open a tap or the hose fully for 2–3 minutes, then stop the test. Electric: run a big load (oven, dryer, kettle + microwave) for 10 minutes. Results settle a few minutes after you stop.</div>`;
    for (const t of tests.slice(0, 4)) {
      const unit = DAY_UNIT[t.commodity];
      html += `<div class="ut-test-res"><div><b>${esc(NAME[t.commodity])}</b> test ${esc(fmtWhen(t.start))}${t.end ? ' – ' + esc(fmtWhen(t.end, false)) : ''}
        ${t.pending ? '<span class="amber">· waiting for the meters to report…</span>' : t.winner ? `<span class="ok">· meter #${t.winner} jumped</span>` : '<span class="dim">· no clear winner</span>'}</div>
        ${t.ranked.length ? `<table class="grid-table"><thead><tr><th>METER</th><th class="num">USED</th><th class="num">USUAL</th><th class="num">EXTRA</th><th></th></tr></thead><tbody>` +
          t.ranked.slice(0, 4).map((r) => `<tr><td>#${r.serial}</td><td class="num">${fmtVal(r.used)} ${unit}</td><td class="num">${fmtVal(r.expected)}</td><td class="num">${fmtVal(r.excess)}</td>
          <td>${!t.pending && t.winner === r.serial ? `<button class="btn btn-xs ut-mine" data-c="${t.commodity}" data-s="${r.serial}">MINE</button>` : ''}</td></tr>`).join('') + '</tbody></table>' : ''}
      </div>`;
    }
    el.innerHTML = html;
  },

  /* ---------- neighbourhood ---------- */

  renderHood() {
    const nb = this.data.hood;
    const el = $('.ut-hood', this.root);
    if (!nb) return;
    const parts = [];
    for (const c of COMS) {
      const g = nb.by[c];
      if (!g) continue;
      const st = g.stats;
      const mine = g.meters.find((m) => m.mine);
      const verdict = mine ? (mine.pct >= 75 ? 'more than most' : mine.pct <= 25 ? 'less than most' : 'about typical') : null;
      parts.push(`<div class="ut-hood-sec" style="--c:${UCOLOR[c]}">
        <div class="ut-hood-h">${ICON[c]} ${NAME[c].toUpperCase()} <span class="dim">· ${st.n} meters · median ${fmtVal(st.median, 0)} ${esc(st.unit)}/day · middle half ${fmtVal(st.p25, 0)}–${fmtVal(st.p75, 0)}</span></div>
        ${mine ? `<div class="ut-hood-you">You: <b>${fmtVal(mine.per_day, 0)} ${esc(st.unit)}/day</b>${mine.estimated ? ' (estimated)' : ''}, more than ${fmtVal(mine.pct, 0)}% of the neighbourhood: <b>${verdict}</b>.
          ${c === 'electric' && mine.base_kw !== undefined && st.base_kw_median ? ` Always-on load ${fmtVal(mine.base_kw, 2)} kW vs a typical ${fmtVal(st.base_kw_median, 2)} kW.` : ''}</div>` : ''}
        <div class="ut-strip" data-c="${c}"></div>
        ${c === 'electric' && st.hour_kw_median ? `<div class="ut-sub">BY HOUR OF DAY <span class="dim">· average power</span></div><div class="ut-profile"></div>` : ''}
        ${g.outliers.length ? `<div class="ut-sub">STANDS OUT</div><ul class="ut-outliers">${g.outliers.slice(0, 8).map((o) =>
          `<li>${o.mine ? '<b>Your meter</b>' : 'Meter #' + o.serial}: ${o.why.map(esc).join('; ')}</li>`).join('')}</ul>` : ''}
      </div>`);
    }
    const heat = nb.heating;
    if (heat) {
      parts.push(`<div class="ut-hood-sec" style="--c:${UCOLOR.gas}"><div class="ut-hood-h">🔥 HEATING EFFICIENCY <span class="dim">· gas burned per heating degree-day (65 °F base, outdoor temperature from Home Assistant)</span></div>
        ${heat.ready ? `<table class="grid-table"><thead><tr><th>METER</th><th class="num">ft³ PER DEGREE-DAY</th><th class="num">BASE ft³/DAY</th><th class="num">DAYS</th></tr></thead><tbody>${
          heat.meters.map((m) => `<tr class="${m.mine ? 'sel' : ''}"><td>${m.mine ? 'You' : '#' + m.serial}</td><td class="num">${fmtVal(m.ft3_per_hdd, 1)}</td><td class="num">${fmtVal(m.base_ft3_day, 0)}</td><td class="num">${m.days}</td></tr>`).join('')}</tbody></table>
          <div class="dim ut-small">Lower is a tighter or smaller house (or a cooler thermostat). The base is gas not used for heating: water heater, stove, dryer.</div>`
          : `<div class="empty small">${esc(heat.reason || '')}</div>`}</div>`);
    }
    el.innerHTML = parts.join('') || '<div class="empty small">Not enough data yet.</div>';
    for (const s of $$('.ut-strip', el)) {
      const c = s.dataset.c, g = nb.by[c];
      strip(s, { rows: g.meters.map((m) => ({ serial: m.serial, value: m.per_day, mine: m.mine, estimated: m.estimated })),
        unit: g.stats.unit, color: UCOLOR[c], median: g.stats.median, label: `${NAME[c]} use per day, one dot per meter` });
    }
    const pe = $('.ut-profile', el);
    if (pe) {
      const g = nb.by.electric;
      const mine = g.meters.find((m) => m.mine);
      profile(pe, { ours: mine?.hour_kw, median: g.stats.hour_kw_median, color: UCOLOR.electric });
    }
  },

  /* ---------- all meters ---------- */

  renderTable() {
    const ov = this.data.ov;
    if (!ov) return;
    $('.ut-all-n', this.root).textContent = '· ' + ov.meters.length;
    $('.ut-table', this.root).innerHTML = `<table class="grid-table"><thead><tr><th>METER</th><th>TYPE</th><th>MESSAGES</th><th class="num">HEARD</th><th>LAST</th><th class="num">SIGNAL dB</th><th>UNIT</th><th>FLAGS</th><th></th></tr></thead><tbody>` +
      ov.meters.map((m) => `<tr class="${m.mine ? 'sel' : ''}"><td>#${m.serial}${m.mine ? ' <span class="ok">· yours</span>' : ''}</td>
        <td><span class="uc-sw" style="background:${UCOLOR[m.commodity] || UCOLOR.neutral}"></span>${esc(m.commodity || '?')}</td>
        <td class="dim">${esc(m.types.join(' '))}${m.intervals ? ' · 5-min' : ''}</td><td class="num">${fmtInt(m.heard)}</td><td>${ago(m.last * 1000)}</td>
        <td class="num">${m.rssi === null ? '—' : fmtVal(m.rssi, 1)}</td>
        <td class="dim">${fmtVal(m.scale, m.scale < 0.1 ? 2 : 1)} ${esc(m.unit)}/count</td>
        <td>${m.flags ? Object.entries(m.flags).filter(([, v]) => v).map(([k, v]) => `<span class="kv"><span class="k">${esc(k)}</span><span class="v">${esc(v)}</span></span>`).join(' ') : ''}</td>
        <td><button class="btn btn-xs ut-unit" data-s="${m.serial}" data-u="${esc(m.unit)}" data-v="${m.scale}" title="Set how much one count of this meter is">UNIT</button></td></tr>`).join('') +
      `</tbody></table><div class="dim ut-small">Units are assumed from the neighbourhood (electric 10 Wh, gas 1 ft³, Neptune water 0.1 gal per count). Compare a meter's dial with its reading to check.</div>`;
  },

  /* ---------- actions ---------- */

  async onClick(e) {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.classList.contains('ut-focus')) {
      await roamFocus('meters');
      toast('Meter focus engaged: rtl_433 on 915 MHz, continuously. Readings arrive within a minute.', 'ok');
    } else if (b.classList.contains('ut-mine')) {
      await patch('/api/utility', { mine: { [b.dataset.c]: +b.dataset.s } });
      toast(`Meter #${b.dataset.s} is now your ${NAME[b.dataset.c].toLowerCase()} meter.`, 'ok');
      this.loadAll();
    } else if (b.classList.contains('ut-unmine')) {
      await patch('/api/utility', { mine: { [b.dataset.c]: null } });
      this.loadAll();
    } else if (b.classList.contains('ut-test-start')) {
      const com = $('.ut-test-com', this.root).value;
      await post('/api/utility/test', { action: 'start', commodity: com });
      toast(com === 'water' ? 'Test started: open a tap fully now, for 2–3 minutes, then press STOP.' :
        'Test started: switch on a big load now, for about 10 minutes, then press STOP.', 'ok');
      this.loadOverview();
    } else if (b.classList.contains('ut-test-stop')) {
      await post('/api/utility/test', { action: 'stop' });
      toast('Test stopped. Results settle over the next few minutes as the meters report.', 'ok');
      this.loadOverview();
    } else if (b.classList.contains('ut-test-clear')) {
      await post('/api/utility/test', { action: 'clear' });
      this.loadOverview();
    } else if (b.classList.contains('ut-price-save')) {
      this.savePrices();
    } else if (b.classList.contains('ut-name-yes')) {
      this.nameEvent(+b.closest('tr').dataset.i, b.dataset.l);
    } else if (b.classList.contains('ut-unname')) {
      this.nameEvent(+b.closest('tr').dataset.i, null);
    } else if (b.classList.contains('ut-unit')) {
      const v = prompt(`How many ${b.dataset.u} is one count of meter #${b.dataset.s}? (now ${b.dataset.v}; empty = default)`, b.dataset.v);
      if (v === null) return;
      await patch('/api/utility', { units: { [b.dataset.s]: v.trim() === '' ? null : Number(v) } });
      this.loadAll();
    }
  },
};

export default view;
