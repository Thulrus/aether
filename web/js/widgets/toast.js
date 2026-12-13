import { esc } from '../util.js';

let host;

/**
 * toast(msg, level, ms, {onClick, tag}) — onClick makes the toast actionable (it still closes on click).
 */
export function toast(msg, level = 'info', ms, opts = {}) {
  if (!host) {
    host = document.createElement('div');
    host.className = 'toasts';
    document.body.appendChild(host);
  }
  const el = document.createElement('div');
  el.className = 'toast t-' + level;
  const tag = opts.tag || (level === 'error' ? 'ERR' : level === 'warn' ? 'WARN' : level === 'new' ? 'NEW' : 'OK');
  el.innerHTML = `<span class="toast-tag">${esc(tag)}</span><span class="toast-msg">${esc(msg)}</span>${opts.onClick ? '<span class="toast-go">→</span>' : ''}`;
  if (opts.onClick) el.classList.add('t-action');
  el.addEventListener('click', () => { el.remove(); opts.onClick?.(); });
  host.appendChild(el);
  while (host.children.length > 6) host.firstChild.remove();
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 400);
  }, ms ?? (level === 'error' ? 9000 : 3500));
}
