// Tiny pub/sub used to fan out WebSocket messages and app-level events.
const handlers = new Map();

export function on(type, fn) {
  if (!handlers.has(type)) handlers.set(type, new Set());
  handlers.get(type).add(fn);
  return () => handlers.get(type).delete(fn);
}

export function emit(type, data) {
  const set = handlers.get(type);
  if (!set) return;
  for (const fn of set) {
    try { fn(data); } catch (e) { console.error('bus handler', type, e); }
  }
}
