"""Adaptive mask of the dongle's own spurs (interference that sits at a fixed *baseband* offset).

Through rtl_tcp this dongle shows narrow "signals" at the same offset from the center whatever it is
tuned to. The pattern drifts between sessions (probably interference from the host), so nothing is
persisted. Two sources feed the mask:

- learning: frames from several *different* tunings; a bin whose median excess over the frame median
  is high is a spur (a real station lands in a different bin at each tuning)
- confirmation: the scanner's shift test (retune 150 kHz; a spur moves with the tuning, a station
  doesn't). Confirmed spurs are masked for 30 minutes.

The mask is used for detection only (scanner, survey hotspots). The waterfall still shows everything.
"""

import threading
import time
from collections import deque

import numpy as np

MIN_DISTINCT = 5
SPUR_DB = 4.0
CONFIRMED_TTL_S = 1800


class SpurMask:
    def __init__(self, store=None, n=2048, rate=2_400_000, path="tcp"):
        self.n = n
        self.rate = rate
        self.path = path
        self.learned = np.zeros(n, dtype=bool)
        self.confirmed: dict[int, float] = {}  # bin -> expiry epoch
        self.samples: deque = deque(maxlen=24)
        self._last_center = None
        self._since = 0
        self.lock = threading.Lock()

    @property
    def mask(self) -> np.ndarray:
        m = self.learned.copy()
        now = time.time()
        for i, exp in list(self.confirmed.items()):
            if exp < now:
                del self.confirmed[i]
            else:
                m[i] = True
        return m

    def observe(self, center_hz: float, db: np.ndarray):
        """Feed one frame (FFT dB, len n) taken at center_hz."""
        if len(db) != self.n:
            return
        if self._last_center is not None and abs(center_hz - self._last_center) < 200_000:
            return  # only distinct tunings teach us anything
        self._last_center = center_hz
        with self.lock:
            self.samples.append((db - np.median(db)).astype(np.float32))
            self._since += 1
            if len(self.samples) >= MIN_DISTINCT and self._since >= 3:
                self._since = 0
                med = np.median(np.stack(self.samples), axis=0)
                m = med > SPUR_DB
                self.learned = m | np.roll(m, 1) | np.roll(m, -1)  # spurs smear into neighbours

    def add_spur(self, offset_hz: float, width_bins=3):
        i = int(round((offset_hz / self.rate + 0.5) * self.n))
        exp = time.time() + CONFIRMED_TTL_S
        with self.lock:
            for j in range(i - width_bins, i + width_bins + 1):
                if 0 <= j < self.n:
                    self.confirmed[j] = exp

    def clean(self, db: np.ndarray) -> np.ndarray:
        """Copy of db with spur bins replaced by the frame median (for detection only)."""
        m = self.mask
        if len(db) != self.n or not m.any():
            return db
        out = db.copy()
        out[m] = np.median(db)
        return out

    def offsets_khz(self):
        return [round(((i / self.n) - 0.5) * self.rate / 1e3, 1) for i in np.flatnonzero(self.mask)]
