// Station settings modal (lat/lon/name/ppm).
import { $, esc, frag } from '../util.js';
import { get, put } from '../api.js';
import { state } from '../store.js';
import { emit } from '../bus.js';
import { toast } from '../widgets/toast.js';

export function openModal(title, bodyHtml, { wide = false } = {}) {
  const root = $('#modal-root');
  const m = frag(`
    <div class="modal-back">
      <div class="modal ${wide ? 'modal-wide' : ''}">
        <div class="modal-head"><span>${esc(title)}</span><button class="icon-btn m-close" title="Close">✕</button></div>
        <div class="modal-body">${bodyHtml}</div>
      </div>
    </div>`);
  const close = () => { m.remove(); document.removeEventListener('aether-escape', close); };
  m.addEventListener('mousedown', (e) => { if (e.target === m) close(); });
  m.querySelector('.m-close').addEventListener('click', close);
  document.addEventListener('aether-escape', close);
  root.appendChild(m);
  return { el: m, close };
}

export async function openSettings() {
  let s = state.settings;
  try { s = await get('/api/settings'); } catch { /* toast shown */ }
  s = s || { lat: null, lon: null, station_name: '', ppm: 0 };
  let cam = {};
  try { cam = await get('/api/camera', { quiet: true }) || {}; } catch { /* older server */ }
  const camState = !cam.configured ? 'not set up'
    : cam.ok ? `linked · ${cam.events} car detections copied` : cam.ok === false ? `error: ${cam.error}` : 'connecting…';
  const { el, close } = openModal('STATION SETTINGS', `
    <form class="form-grid settings-form">
      <label>STATION NAME<input name="station_name" value="${esc(s.station_name ?? '')}" placeholder="e.g. NIGHTOWL"></label>
      <label>LATITUDE<input name="lat" type="number" step="any" value="${s.lat ?? ''}" placeholder="decimal degrees"></label>
      <label>LONGITUDE<input name="lon" type="number" step="any" value="${s.lon ?? ''}" placeholder="decimal degrees"></label>
      <label>PPM CORRECTION<input name="ppm" type="number" step="1" value="${s.ppm ?? 0}"></label>
      <div class="form-note">Station location is used to decode aircraft positions and to center the map.
        It stays on this machine.</div>
      <label class="mini-check"><input name="online_lookup" type="checkbox" ${s.online_lookup === false ? '' : 'checked'}>
        LOOK UP FLIGHTS ONLINE</label>
      <div class="form-note">Sends heard callsigns and aircraft hex codes (never your location) to adsbdb.com
        to fetch the scheduled route, aircraft type, registration and photo. Results are cached locally.</div>
      <label>TIME FORMAT<select name="hour12">
        <option value="0" ${s.hour12 ? '' : 'selected'}>24-hour (15:04)</option>
        <option value="1" ${s.hour12 ? 'selected' : ''}>12-hour (3:04 PM)</option>
      </select></label>
      <div class="form-sep">FRIGATE (CAMERA PHOTOS FOR VEHICLES)</div>
      <label>FRIGATE URL<input name="cam_url" value="${esc(cam.url || '')}" placeholder="https://frigate.local:8971"></label>
      <label>USER<input name="cam_user" value="${esc(cam.user || '')}" placeholder="a viewer login" autocomplete="off"></label>
      <label>PASSWORD<input name="cam_password" type="password" value="" placeholder="${cam.configured ? 'unchanged' : ''}" autocomplete="new-password"></label>
      <div class="form-note">AETHER reads Frigate's car detections and matches them to tire-sensor timing, to show a
        photo of each car. Status: <b>${esc(camState)}</b>. Clear the URL to turn it off.</div>
      <div class="form-actions">
        <button type="button" class="btn geo">⌖ USE BROWSER LOCATION</button>
        <span class="grow"></span>
        <button type="submit" class="btn btn-primary">SAVE</button>
      </div>
    </form>`);
  const form = el.querySelector('form');
  el.querySelector('.geo').addEventListener('click', () => {
    if (!navigator.geolocation) { toast('Geolocation unavailable in this browser', 'warn'); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => {
        form.lat.value = p.coords.latitude.toFixed(5);
        form.lon.value = p.coords.longitude.toFixed(5);
      },
      (e) => toast('Geolocation failed: ' + e.message, 'warn'),
      { timeout: 10000 });
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const num = (v) => (v === '' ? null : Number(v));
    const body = {
      station_name: form.station_name.value.trim(),
      lat: num(form.lat.value),
      lon: num(form.lon.value),
      ppm: Number(form.ppm.value || 0) | 0,
      online_lookup: form.online_lookup.checked,
      hour12: form.hour12.value === '1',
    };
    const camBody = { url: form.cam_url.value.trim() || null, user: form.cam_user.value.trim() };
    if (form.cam_password.value) camBody.password = form.cam_password.value;
    const camChanged = camBody.url !== (cam.url || null) || camBody.user !== (cam.user || '') || camBody.password;
    try {
      if (camChanged) await put('/api/camera', camBody);
      state.settings = await put('/api/settings', body);
      emit('settings', state.settings);
      toast('Settings saved');
      close();
    } catch { /* toast shown */ }
  });
}
