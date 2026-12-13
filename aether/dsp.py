"""DSP: FFT power spectrum and NFM/WFM/AM demodulation of complex baseband.

Pipeline (rate R, a multiple of 240 kHz):
  IQ @ R --mix(-offset)--> --FIR+decimate R/240k--> IF @ 240 kHz
     --[channel FIR (nfm/am)]--> discriminator | envelope
     --FIR+decimate 5--> audio @ 48 kHz --[de-emphasis]--> int16
"""

import numpy as np
from scipy import signal

IF_RATE = 240_000
AUDIO_RATE = 48_000
FFT_N = 2048
SUPPORTED_RATES = (960_000, 1_200_000, 1_440_000, 1_920_000, 2_400_000)


def coerce_rate(rate) -> int:
    try:
        rate = int(rate)
    except (TypeError, ValueError):
        return 2_400_000
    return min(SUPPORTED_RATES, key=lambda r: abs(r - rate))


class Decimator:
    """Stateful FIR low-pass + decimation (polyphase via upfirdn).

    Input chunk lengths must be multiples of `down` for seamless output.
    """

    def __init__(self, cutoff_hz, fs, down, taps_per_phase=12, dtype=np.complex64):
        ntaps = down * taps_per_phase + 1
        cutoff = min(float(cutoff_hz), fs / 2 * 0.98)
        self.h = signal.firwin(ntaps, cutoff, fs=fs).astype(np.float32)
        self.down = down
        self.dtype = dtype
        self.hist = np.zeros(ntaps - 1, dtype=dtype)
        self.skip = (ntaps - 1) // down

    def __call__(self, x: np.ndarray) -> np.ndarray:
        buf = np.concatenate([self.hist, x.astype(self.dtype, copy=False)])
        self.hist = buf[-(len(self.h) - 1):]
        y = signal.upfirdn(self.h, buf, down=self.down)
        n = len(x) // self.down
        return y[self.skip:self.skip + n].astype(self.dtype, copy=False)


class Demodulator:
    def __init__(self, mode: str, rate: int, offset_hz: float, bandwidth_hz: float):
        self.mode = mode
        self.rate = rate
        self.offset = float(offset_hz)
        bw = float(bandwidth_hz or (200_000 if mode == "wfm" else 12_500))
        self.bw = bw
        d1 = rate // IF_RATE
        stage1_cut = 100_000 if mode == "wfm" else min(100_000, max(bw * 0.75, 15_000))
        self.stage1 = Decimator(stage1_cut, rate, d1, taps_per_phase=10)
        self.chan = Decimator(bw / 2, IF_RATE, 1, taps_per_phase=96) if mode in ("nfm", "am") else None
        audio_cut = 15_000 if mode == "wfm" else min(max(bw / 2, 3_000), 8_000)
        self.stage2 = Decimator(audio_cut, IF_RATE, IF_RATE // AUDIO_RATE, taps_per_phase=16,
                                dtype=np.float32)
        self.phase = 0.0
        self.prev = np.complex64(0)
        tau = 75e-6
        alpha = 1 - np.exp(-1 / (AUDIO_RATE * tau))
        self.de_b, self.de_a = [alpha], [1, -(1 - alpha)]
        self.de_zi = np.zeros(1)
        # DC blocker (~60 Hz high-pass): removes the offset a mistuned FM carrier produces
        r = 0.992
        self.dcb_b, self.dcb_a = [1, -1], [1, -r]
        self.dcb_zi = np.zeros(1)
        self.dc = 0.0
        self.agc = 0.05
        # Discriminator output (rad/sample) for full deviation → scale to ~0.5 FS
        if mode == "wfm":
            self.fm_scale = 0.5 / (2 * np.pi * 75_000 / IF_RATE)
        else:
            self.fm_scale = 0.6 / (2 * np.pi * min(5_000, bw / 2.5) / IF_RATE)

    def process(self, x: np.ndarray) -> np.ndarray:
        """complex64 @ rate -> float32 audio @ 48 kHz in [-1, 1]."""
        n = len(x)
        w = -2 * np.pi * self.offset / self.rate
        if self.offset:
            lo = np.exp(1j * (self.phase + w * np.arange(n))).astype(np.complex64)
            x = x * lo
            self.phase = (self.phase + w * n) % (2 * np.pi)
        y = self.stage1(x)
        if self.chan is not None:
            y = self.chan(y)
        if self.mode in ("nfm", "wfm"):
            z = np.concatenate([[self.prev], y])
            self.prev = y[-1]
            dem = np.angle(z[1:] * np.conj(z[:-1])).astype(np.float32)
            a = self.stage2(dem)
            a, self.de_zi = signal.lfilter(self.de_b, self.de_a, a, zi=self.de_zi)
            a, self.dcb_zi = signal.lfilter(self.dcb_b, self.dcb_a, a, zi=self.dcb_zi)
            a = a * self.fm_scale
        else:  # AM envelope with DC removal and slow AGC
            env = np.abs(y).astype(np.float32)
            a = self.stage2(env)
            self.dc = 0.95 * self.dc + 0.05 * float(np.mean(a))
            a = a - self.dc
            rms = float(np.sqrt(np.mean(a * a))) + 1e-9
            self.agc = 0.9 * self.agc + 0.1 * rms
            a = a * (0.15 / self.agc)
        return np.clip(a, -1, 1).astype(np.float32)


class Spectrum:
    """Averaged, windowed FFT power spectrum in dB (lowest frequency first)."""

    def __init__(self, n=FFT_N, max_segments=24):
        self.n = n
        self.max_segments = max_segments
        self.win = signal.windows.blackmanharris(n).astype(np.float32)
        self.norm = float(self.win.sum() ** 2)

    def __call__(self, x: np.ndarray) -> np.ndarray:
        k = len(x) // self.n
        if k == 0:
            return np.full(self.n, -120, dtype=np.float32)
        segs = x[: k * self.n].reshape(k, self.n)
        if k > self.max_segments:
            segs = segs[np.linspace(0, k - 1, self.max_segments).astype(int)]
        p = np.mean(np.abs(np.fft.fft(segs * self.win, axis=1)) ** 2, axis=0) / self.norm
        p = np.fft.fftshift(p)
        # Hide the DC spike of the RTL2832 at the very center bin
        c = self.n // 2
        p[c] = (p[c - 2] + p[c + 2]) / 2
        p[c - 1] = p[c - 2]
        p[c + 1] = p[c + 2]
        return (10 * np.log10(p + 1e-20)).astype(np.float32)


def u8_to_complex(buf: bytes) -> np.ndarray:
    a = np.frombuffer(buf, dtype=np.uint8).astype(np.float32)
    a = (a - 127.4) / 128.0
    return a.view(np.complex64)
