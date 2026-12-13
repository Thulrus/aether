"""Thread-safe fan-out from worker threads to asyncio WebSocket clients."""

import asyncio
import json
import threading
from collections import deque


def _json_default(o):
    if isinstance(o, (set, tuple)):
        return list(o)
    if isinstance(o, bytes):
        return o.hex()
    return str(o)


def dumps(obj) -> str:
    return json.dumps(obj, default=_json_default, separators=(",", ":"))


class Hub:
    """One channel. Subscribers each get an asyncio.Queue.

    publish() may be called from any thread. When a subscriber's queue is
    full, the oldest item is dropped so slow clients never block the radio.
    """

    def __init__(self, maxsize: int = 1000):
        self.maxsize = maxsize
        self.loop: asyncio.AbstractEventLoop | None = None
        self._subs: set[asyncio.Queue] = set()
        self._lock = threading.Lock()

    def attach(self, loop: asyncio.AbstractEventLoop):
        self.loop = loop

    @property
    def has_subscribers(self) -> bool:
        return bool(self._subs)

    def subscribe(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue(maxsize=self.maxsize)
        with self._lock:
            self._subs.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue):
        with self._lock:
            self._subs.discard(q)

    def publish(self, item):
        loop = self.loop
        if loop is None or not self._subs or loop.is_closed():
            return
        try:
            loop.call_soon_threadsafe(self._fan, item)
        except RuntimeError:
            pass

    def _fan(self, item):
        with self._lock:
            subs = list(self._subs)
        for q in subs:
            if q.full():
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            try:
                q.put_nowait(item)
            except asyncio.QueueFull:
                pass


class Bus:
    """The three live channels plus a short log history."""

    def __init__(self):
        self.live = Hub(maxsize=2000)  # JSON text {"t":..,"d":..}
        self.spectrum = Hub(maxsize=4)  # binary FFT frames, latest wins
        self.audio = Hub(maxsize=60)  # binary PCM chunks (~3 s)
        self.recent_logs: deque = deque(maxlen=300)

    def attach(self, loop):
        for h in (self.live, self.spectrum, self.audio):
            h.attach(loop)

    def emit(self, t: str, d):
        self.live.publish(dumps({"t": t, "d": d}))
