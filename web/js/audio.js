// Streams int16 LE mono 48 kHz PCM from /ws/audio into an AudioContext with a jitter buffer.
import { ReconnectingWS } from './ws.js';
import { emit } from './bus.js';

const RATE = 48000;
const TARGET_LAT = 0.2;   // seconds of jitter buffer
const MAX_LAT = 0.8;      // drop & resync beyond this

class AudioPlayer {
  constructor() {
    this.ctx = null;
    this.gain = null;
    this.analyser = null;
    this.ws = null;
    this.nextTime = 0;
    this.enabled = false;
    this.muted = false;
    this.level = 0;        // recent RMS 0..1
    this.lastChunkAt = 0;
    this.volume = 1;
  }

  async enable() {
    if (!this.ctx) {
      try {
        this.ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' });
      } catch {
        this.ctx = new AudioContext();
      }
      this.gain = this.ctx.createGain();
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.gain.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
    }
    await this.ctx.resume();
    this._applyGain();
    if (!this.ws) {
      this.ws = new ReconnectingWS('/ws/audio', {
        binary: true,
        onMessage: (buf) => this._onChunk(buf),
      });
    }
    this.enabled = true;
    emit('audio-state', this.state());
  }

  disable() {
    if (this.ws) { this.ws.close(); this.ws = null; }
    if (this.ctx) this.ctx.suspend();
    this.enabled = false;
    emit('audio-state', this.state());
  }

  toggleMute() {
    this.muted = !this.muted;
    this._applyGain();
    emit('audio-state', this.state());
  }

  setVolume(v) {
    this.volume = v;
    this._applyGain();
  }

  _applyGain() {
    if (this.gain) this.gain.gain.value = this.muted ? 0 : this.volume;
  }

  state() {
    return { enabled: this.enabled, muted: this.muted, flowing: Date.now() - this.lastChunkAt < 500 };
  }

  _onChunk(buf) {
    if (!this.ctx || !this.enabled) return;
    const n = buf.byteLength >> 1;
    if (!n) return;
    const pcm = new Int16Array(buf, 0, n);
    const ab = this.ctx.createBuffer(1, n, RATE);
    const ch = ab.getChannelData(0);
    let sum = 0;
    for (let i = 0; i < n; i++) { const v = pcm[i] / 32768; ch[i] = v; sum += v * v; }
    this.level = Math.sqrt(sum / n);
    const wasFlowing = Date.now() - this.lastChunkAt < 500;
    this.lastChunkAt = Date.now();
    if (!wasFlowing) emit('audio-state', this.state());

    const now = this.ctx.currentTime;
    if (this.nextTime < now + 0.02 || this.nextTime > now + MAX_LAT) {
      this.nextTime = now + TARGET_LAT;
    }
    const src = this.ctx.createBufferSource();
    src.buffer = ab;
    src.connect(this.gain);
    src.start(this.nextTime);
    this.nextTime += ab.duration;
  }
}

export const audio = new AudioPlayer();
