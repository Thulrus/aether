// Auto-reconnecting WebSocket with exponential backoff.

export class ReconnectingWS {
  /**
   * @param {string} path e.g. '/ws/live'
   * @param {{binary?: boolean, onMessage: Function, onState?: Function}} opts
   */
  constructor(path, { binary = false, onMessage, onState } = {}) {
    this.path = path;
    this.binary = binary;
    this.onMessage = onMessage;
    this.onState = onState || (() => {});
    this.ws = null;
    this.closed = false;
    this.delay = 500;
    this.timer = null;
    this.connected = false;
    this._connect();
  }

  _url() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}${this.path}`;
  }

  _connect() {
    if (this.closed) return;
    let ws;
    try {
      ws = new WebSocket(this._url());
    } catch {
      this._schedule();
      return;
    }
    this.ws = ws;
    if (this.binary) ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      this.delay = 500;
      this.connected = true;
      this.onState(true);
    };
    ws.onmessage = (ev) => {
      if (this.binary) {
        if (ev.data instanceof ArrayBuffer) this.onMessage(ev.data);
        return;
      }
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      this.onMessage(msg);
    };
    ws.onclose = () => {
      const was = this.connected;
      this.connected = false;
      if (was) this.onState(false);
      this._schedule();
    };
    ws.onerror = () => { try { ws.close(); } catch { /* ignore */ } };
  }

  _schedule() {
    if (this.closed) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this._connect(), this.delay);
    this.delay = Math.min(this.delay * 1.7, 8000);
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    if (this.ws) {
      this.ws.onclose = null;
      try { this.ws.close(); } catch { /* ignore */ }
    }
    if (this.connected) { this.connected = false; this.onState(false); }
  }
}
