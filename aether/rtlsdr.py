"""Minimal ctypes binding to librtlsdr, for fast hop-and-read sweeping."""

import ctypes
import ctypes.util

import numpy as np

_lib = None


def lib():
    global _lib
    if _lib is None:
        name = ctypes.util.find_library("rtlsdr") or "librtlsdr.so.0"
        L = ctypes.CDLL(name)
        dev_p = ctypes.c_void_p
        L.rtlsdr_open.argtypes = [ctypes.POINTER(dev_p), ctypes.c_uint32]
        L.rtlsdr_close.argtypes = [dev_p]
        L.rtlsdr_set_center_freq.argtypes = [dev_p, ctypes.c_uint32]
        L.rtlsdr_set_sample_rate.argtypes = [dev_p, ctypes.c_uint32]
        L.rtlsdr_set_tuner_gain_mode.argtypes = [dev_p, ctypes.c_int]
        L.rtlsdr_set_tuner_gain.argtypes = [dev_p, ctypes.c_int]
        L.rtlsdr_set_freq_correction.argtypes = [dev_p, ctypes.c_int]
        L.rtlsdr_reset_buffer.argtypes = [dev_p]
        L.rtlsdr_read_sync.argtypes = [dev_p, ctypes.c_void_p, ctypes.c_int, ctypes.POINTER(ctypes.c_int)]
        _lib = L
    return _lib


class RtlSdrError(RuntimeError):
    pass


class RtlSdr:
    def __init__(self, index=0, rate=2_400_000, gain=None, ppm=0):
        self.L = lib()
        self.dev = ctypes.c_void_p()
        r = self.L.rtlsdr_open(ctypes.byref(self.dev), index)
        if r < 0:
            raise RtlSdrError(f"cannot open the SDR (error {r}); is another program using it?")
        self._check(self.L.rtlsdr_set_sample_rate(self.dev, int(rate)), "set sample rate")
        if ppm:
            self.L.rtlsdr_set_freq_correction(self.dev, int(ppm))
        if gain in (None, "", "auto"):
            self.L.rtlsdr_set_tuner_gain_mode(self.dev, 0)
        else:
            self.L.rtlsdr_set_tuner_gain_mode(self.dev, 1)
            self.L.rtlsdr_set_tuner_gain(self.dev, int(round(float(gain) * 10)))
        self._check(self.L.rtlsdr_reset_buffer(self.dev), "reset buffer")
        self.rate = int(rate)

    def _check(self, r, what):
        if r < 0:
            raise RtlSdrError(f"{what} failed ({r})")

    def tune(self, freq_hz):
        self._check(self.L.rtlsdr_set_center_freq(self.dev, int(freq_hz)), f"tune {freq_hz}")

    def read_bytes(self, nbytes: int) -> bytes:
        buf = ctypes.create_string_buffer(nbytes)
        n = ctypes.c_int(0)
        self._check(self.L.rtlsdr_read_sync(self.dev, buf, nbytes, ctypes.byref(n)), "read")
        return buf.raw[: n.value]

    def read_iq(self, nsamples: int, flush_bytes: int = 16384) -> np.ndarray:
        """Read nsamples of complex baseband, discarding flush_bytes of stale samples first."""
        if flush_bytes:
            self.read_bytes(flush_bytes)
        raw = self.read_bytes(2 * nsamples)
        a = np.frombuffer(raw, dtype=np.uint8).astype(np.float32)
        a = (a - 127.4) / 128.0
        return a.view(np.complex64)

    def close(self):
        if self.dev:
            self.L.rtlsdr_close(self.dev)
            self.dev = ctypes.c_void_p()
