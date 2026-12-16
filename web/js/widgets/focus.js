// FOCUS: Roam narrowed to one subject (cars, weather, …) until further notice or for a while.
import { esc, fmtDuration } from '../util.js';
import { state, loadRoam } from '../store.js';
import { roamFocus, roamStart, roamStop } from '../api.js';
import { toast } from './toast.js';

export const FOCUS_DURATIONS = [[0, 'until further notice'], [30, 'for 30 min'], [60, 'for 1 hour'], [120, 'for 2 hours'],
  [240, 'for 4 hours'], [480, 'for 8 hours'], [720, 'for 12 hours']];

let chosenMinutes = 0;  // remembered across re-renders

/** "until further notice" or "1h 20m left, then Roam" for an active focus. */
export function focusRemaining(f, nowMs = Date.now()) {
  if (!f) return '';
  if (!f.until) return 'until further notice';
  return `${fmtDuration(Math.max(0, f.until - nowMs / 1000))} left, then the full Roam playlist`;
}

/** Buttons for every focus plus the duration choice. `active` is the running focus (or null). */
export function focusPickerHtml(active) {
  const list = state.roamCfg?.focuses || [];
  if (!list.length) { loadRoam(); return '<div class="dim small">loading…</div>'; }
  return `<div class="focus-pick">
      ${list.map((f) => `<button class="focus-btn ${active?.id === f.id ? 'on' : ''}" data-focus="${esc(f.id)}" title="${esc(f.blurb)}">
        <span class="fi">${esc(f.icon)}</span>${esc(f.name)}</button>`).join('')}
    </div>
    <div class="focus-opts">
      <select class="focus-dur" title="How long to stay focused">${FOCUS_DURATIONS.map(([m, l]) => `<option value="${m}" ${m === chosenMinutes ? 'selected' : ''}>${l}</option>`).join('')}</select>
      ${active ? `<button class="btn btn-xs focus-back" title="Leave the focus and run the full Roam playlist">⟳ BACK TO ROAM</button>
        <button class="btn btn-xs btn-danger focus-end" title="Stop listening altogether">■ END FOCUS</button>` : ''}
    </div>`;
}

/** Wire a container that holds focusPickerHtml(); `after` runs once an action has been sent. */
export function bindFocusPicker(root, after = () => {}) {
  root.addEventListener('change', (e) => {
    if (e.target.classList.contains('focus-dur')) chosenMinutes = Number(e.target.value) || 0;
  });
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('.focus-btn, .focus-back, .focus-end');
    if (!b || !root.contains(b)) return;
    try {
      if (b.dataset.focus) {
        const f = (state.roamCfg?.focuses || []).find((x) => x.id === b.dataset.focus);
        await roamFocus(b.dataset.focus, chosenMinutes || null);
        const dur = FOCUS_DURATIONS.find(([m]) => m === chosenMinutes)?.[1] || '';
        toast(`Focused on ${f?.name || b.dataset.focus} ${dur}${chosenMinutes ? ', then back to the full Roam playlist' : ''}.`, 'info', 6000);
      } else if (b.classList.contains('focus-back')) {
        await roamStart(); toast('Back to the full Roam playlist.');
      } else {
        await roamStop(); toast('Focus ended. Radio idle.');
      }
    } catch { /* api toasts */ }
    after();
  });
}
