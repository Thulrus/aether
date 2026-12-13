import { esc, fmtMHz, fmtTime, kindBadge, rssiBar } from '../util.js';

/** One intercept line (used by OPS feed and LOG). */
export function eventRowHtml(ev, { flash = false } = {}) {
  const who = ev.model || ev.device_key || '';
  return `<div class="ev-row ${flash ? 'flash' : ''}" data-id="${ev.id}" ${ev.device_key ? `data-key="${esc(ev.device_key)}"` : ''}>
    <span class="ev-time">${fmtTime(ev.ts)}</span>
    ${kindBadge(ev.kind)}
    <span class="ev-model" title="${esc(ev.device_key || '')}">${esc(who)}</span>
    <span class="ev-freq">${ev.freq_hz ? fmtMHz(ev.freq_hz) : '—'}</span>
    <span class="ev-rssi">${rssiBar(ev.rssi)}</span>
    <span class="ev-sum" title="${esc(ev.summary)}">${esc(ev.summary)}</span>
  </div>`;
}

export const EVENT_HEAD = `<div class="ev-row ev-head">
  <span class="ev-time">TIME</span><span class="badge-col">KIND</span><span class="ev-model">SOURCE</span>
  <span class="ev-freq">MHz</span><span class="ev-rssi">RSSI dB</span><span class="ev-sum">INTERCEPT</span></div>`;
