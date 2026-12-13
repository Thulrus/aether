// LOG: full intercept log with paging + system log stream.
import { $, esc, fmtTime, debounce, KINDS, KIND_ICON, parseHash } from '../util.js';
import { on } from '../bus.js';
import { get, qs } from '../api.js';
import { state } from '../store.js';
import { eventRowHtml, EVENT_HEAD } from '../widgets/eventrow.js';

const PAGE = 200;

const view = {
  id: 'log', label: 'LOG', icon: '☰',
  kind: '', q: '',
  oldestId: null, loading: false, exhausted: false,
  visible: false,
  sysLevel: 'all',

  init(root) {
    this.root = root;
    root.innerHTML = `
      <div class="view-head"><h1>LOG</h1><span class="view-sub">every intercept, newest first</span></div>
      <div class="log-main">
        <div class="panel log-events">
          <div class="toolbar">
            <select class="lg-kind"><option value="">ALL KINDS</option>${KINDS.map((k) => `<option value="${k}">${KIND_ICON[k]} ${k.toUpperCase()}</option>`).join('')}</select>
            <input class="search lg-q" placeholder="search summary / model / key…">
            <span class="grow"></span>
            <span class="dim lg-count"></span>
          </div>
          <div class="ev-list log-scroll">${EVENT_HEAD}<div class="lg-rows"></div><div class="lg-more dim"></div></div>
        </div>
        <div class="panel log-sys">
          <div class="panel-title">SYSTEM
            <span class="grow"></span>
            <select class="sys-level"><option value="all">all</option><option value="warn">warn+</option><option value="error">error</option></select>
          </div>
          <div class="sys-rows"></div>
        </div>
      </div>`;

    $('.lg-kind', root).addEventListener('change', (e) => { this.kind = e.target.value; this.reload(); });
    $('.lg-q', root).addEventListener('input', debounce((e) => { this.q = e.target.value.trim(); this.reload(); }, 300));
    $('.sys-level', root).addEventListener('change', (e) => { this.sysLevel = e.target.value; this.renderSys(); });
    const sc = $('.log-scroll', root);
    sc.addEventListener('scroll', () => {
      if (sc.scrollTop + sc.clientHeight > sc.scrollHeight - 300) this.loadMore();
    });
    $('.lg-rows', root).addEventListener('click', (e) => {
      const row = e.target.closest('.ev-row[data-key]');
      if (row) location.hash = '#devices/' + encodeURIComponent(row.dataset.key);
    });

    on('event', (ev) => {
      if (!this.loadedOnce) return;
      if (this.kind && ev.kind !== this.kind) return;
      if (this.q) {
        const hay = `${ev.summary} ${ev.model} ${ev.device_key}`.toLowerCase();
        if (!hay.includes(this.q.toLowerCase())) return;
      }
      const rows = $('.lg-rows', this.root);
      rows.querySelector('.empty')?.remove();
      rows.insertAdjacentHTML('afterbegin', eventRowHtml(ev, { flash: this.visible }));
      this.count++;
      this.renderCount();
    });
    on('log', (l) => { if (this.visible) this.appendSys(l); });
  },

  show() {
    this.visible = true;
    if (!this.loadedOnce) this.reload();
    this.renderSys();
  },
  hide() { this.visible = false; },
  onRoute() {
    const k = parseHash().query.get('kind');
    if (k !== null && k !== this.kind && (k === '' || KINDS.includes(k))) {
      this.kind = k;
      $('.lg-kind', this.root).value = k;
      this.reload();
    }
  },

  async reload() {
    this.oldestId = null; this.exhausted = false; this.count = 0;
    $('.lg-rows', this.root).innerHTML = '';
    this.loadedOnce = true;
    await this.loadMore();
  },

  async loadMore() {
    if (this.loading || this.exhausted) return;
    this.loading = true;
    $('.lg-more', this.root).textContent = 'LOADING…';
    try {
      const list = (await get('/api/events' + qs({ limit: PAGE, before_id: this.oldestId, kind: this.kind, q: this.q }), { quiet: true })) || [];
      const rows = $('.lg-rows', this.root);
      rows.insertAdjacentHTML('beforeend', list.map((e) => eventRowHtml(e)).join(''));
      if (list.length) this.oldestId = list[list.length - 1].id;
      this.count += list.length;
      if (list.length < PAGE) this.exhausted = true;
      if (!this.count) rows.innerHTML = '<div class="empty">NO INTERCEPTS MATCH</div>';
    } catch { this.exhausted = false; }
    this.loading = false;
    $('.lg-more', this.root).textContent = this.exhausted ? (this.count ? '— END OF LOG —' : '') : 'scroll for more';
    this.renderCount();
  },

  renderCount() { $('.lg-count', this.root).textContent = `${this.count} loaded`; },

  levelOk(l) {
    if (this.sysLevel === 'all') return true;
    if (this.sysLevel === 'warn') return l.level === 'warn' || l.level === 'error';
    return l.level === 'error';
  },

  sysRow(l) {
    return `<div class="sys-row lv-${esc(l.level)}"><span class="ev-time">${fmtTime(l.ts)}</span><span class="lv">${esc((l.level || '').toUpperCase())}</span><span class="msg">${esc(l.msg)}</span></div>`;
  },

  renderSys() {
    const el = $('.sys-rows', this.root);
    const rows = state.logs.filter((l) => this.levelOk(l)).slice(-500).reverse();
    el.innerHTML = rows.length ? rows.map((l) => this.sysRow(l)).join('') : '<div class="empty small">No system messages since this page loaded.</div>';
  },

  appendSys(l) {
    if (!this.levelOk(l)) return;
    const el = $('.sys-rows', this.root);
    el.querySelector('.empty')?.remove();
    el.insertAdjacentHTML('afterbegin', this.sysRow(l));
    while (el.children.length > 500) el.lastElementChild.remove();
  },
};

export default view;
