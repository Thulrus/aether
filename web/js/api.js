// REST helpers. Failures raise a toast containing the response body, then throw.
import { toast } from './widgets/toast.js';
import { emit } from './bus.js';

export async function api(path, { method = 'GET', body, quiet = false } = {}) {
  let r;
  try {
    r = await fetch(path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    if (!quiet) toast(`${method} ${path}: network error (${e.message})`, 'error');
    throw e;
  }
  const txt = await r.text();
  let data = null;
  try { data = txt ? JSON.parse(txt) : null; } catch { data = txt; }
  if (!r.ok) {
    let msg = txt;
    if (data && typeof data === 'object' && 'detail' in data) {
      msg = typeof data.detail === 'string' ? data.detail : JSON.stringify(data.detail);
    }
    if (!quiet) toast(`${method} ${path} → ${r.status}: ${msg || r.statusText}`, 'error');
    const err = new Error(msg || r.statusText);
    err.status = r.status;
    throw err;
  }
  return data;
}

export const get = (p, o) => api(p, o);
export const post = (p, body, o = {}) => api(p, { ...o, method: 'POST', body: body ?? {} });
export const put = (p, body, o = {}) => api(p, { ...o, method: 'PUT', body });
export const patch = (p, body, o = {}) => api(p, { ...o, method: 'PATCH', body });
export const del = (p, o = {}) => api(p, { ...o, method: 'DELETE' });

/** Endpoints that return Status: push the fresh status into the app immediately. */
async function withStatus(promise) {
  const st = await promise;
  if (st && typeof st === 'object' && 'mission' in st) emit('status', st);
  return st;
}

export const startMission = (type, params = {}) => withStatus(post('/api/mission', { type, params }));
export const stopMission = () => withStatus(post('/api/mission/stop'));
export const tune = (params, o) => withStatus(post('/api/tune', params, o));
export const record = (on) => withStatus(post('/api/record', { on }));
export const roamStart = () => withStatus(post('/api/roam/start'));
export const roamStop = () => withStatus(post('/api/roam/stop'));
export const roamFocus = (focus, minutes = null) => withStatus(post('/api/roam/focus', { focus, minutes }));

export function qs(obj) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== '') p.set(k, v);
  }
  const s = p.toString();
  return s ? '?' + s : '';
}
