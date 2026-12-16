"""rtl_tcp client: the network path to a dongle, local (spawned rtl_tcp) or on a radio host.

rtl_tcp serves one client at a time. On connect it sends a 12-byte header (`RTL0`, tuner type, gain
count), then streams unsigned 8-bit interleaved IQ for as long as the client stays. The client sends
5-byte commands: one opcode byte and a big-endian uint32 value.

The dongle keeps its settings between clients, so whoever connects next inherits the last client's
frequency, rate and gain unless it sets them again.
"""

import socket
import struct
import time

import numpy as np

# rtl_tcp command opcodes
CMD_FREQ, CMD_RATE, CMD_GAIN_MODE, CMD_GAIN, CMD_PPM, CMD_IF_GAIN, CMD_TEST_MODE, CMD_AGC = range(1, 9)
CMD_DIRECT_SAMPLING, CMD_OFFSET_TUNING, CMD_RTL_XTAL, CMD_TUNER_XTAL, CMD_GAIN_BY_INDEX, CMD_BIAS_TEE = range(9, 15)

TUNER_TYPES = {0: "unknown", 1: "E4000", 2: "FC0012", 3: "FC0013", 4: "FC2580", 5: "R820T", 6: "R828D"}


class RadioUnavailable(ConnectionError):
    """The rtl_tcp server can't be reached or didn't answer like rtl_tcp."""


def connect_rtl_tcp(port: int, host: str = "127.0.0.1", timeout=5.0) -> socket.socket:
    """Connect and read the RTL0 header. Returns the socket with a 2 s read timeout."""
    return RtlTcpClient(host, port).connect(timeout).sock


class RtlTcpClient:
    def __init__(self, host: str, port: int):
        self.host, self.port = host, int(port)
        self.sock: socket.socket | None = None
        self.tuner = None
        self.gain_count = None

    def __repr__(self):
        return f"rtl_tcp {self.host}:{self.port}"

    def connect(self, timeout=5.0) -> "RtlTcpClient":
        try:
            s = socket.create_connection((self.host, self.port), timeout=timeout)
        except OSError as e:
            raise RadioUnavailable(f"{self} not answering ({e.strerror or e})") from e
        s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 * 1024 * 1024)
        s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        header = b""
        try:
            while len(header) < 12:
                chunk = s.recv(12 - len(header))
                if not chunk:
                    break
                header += chunk
        except OSError as e:
            s.close()
            raise RadioUnavailable(f"{self} accepted but sent no header ({e}); is another client connected?") from e
        if len(header) < 12 or header[:4] != b"RTL0":
            s.close()
            raise RadioUnavailable(f"{self} closed during the handshake" if len(header) < 12
                                   else f"unexpected rtl_tcp header {header!r}")
        tuner, self.gain_count = struct.unpack(">II", header[4:12])
        self.tuner = TUNER_TYPES.get(tuner, f"type {tuner}")
        s.settimeout(2.0)
        self.sock = s
        return self

    # ------------------------------------------------------------ commands

    def send(self, cmd: int, value: int):
        if self.sock is None:
            raise RadioUnavailable(f"{self} is not connected")
        self.sock.sendall(struct.pack(">BI", cmd, int(value) & 0xFFFFFFFF))

    def set_freq(self, hz):
        self.send(CMD_FREQ, int(hz))

    def set_rate(self, rate):
        self.send(CMD_RATE, int(rate))

    def set_ppm(self, ppm):
        self.send(CMD_PPM, int(ppm))  # negative values wrap to uint32, as rtl_tcp expects

    def set_agc(self, on: bool):
        self.send(CMD_AGC, int(bool(on)))

    def set_gain(self, gain):
        """'auto' / None: tuner AGC. A number: manual tuner gain in dB."""
        if gain in (None, "", "auto"):
            self.send(CMD_GAIN_MODE, 0)
        else:
            self.send(CMD_GAIN_MODE, 1)
            self.send(CMD_GAIN, round(float(gain) * 10))

    def setup(self, freq=None, rate=None, gain="auto", ppm=0):
        """Set everything a fresh session needs; the dongle otherwise keeps the last client's settings."""
        if rate:
            self.set_rate(rate)
        self.set_ppm(ppm or 0)
        self.set_agc(False)
        self.set_gain(gain)
        if freq:
            self.set_freq(freq)

    # ------------------------------------------------------------ samples

    def recv(self, n=262144) -> bytes:
        """Up to n bytes; b'' when the server closed. Raises socket.timeout after 2 s of silence."""
        return self.sock.recv(n)

    def read_bytes(self, n: int, timeout=5.0) -> bytes:
        """Exactly n bytes (raises RadioUnavailable if the stream stops)."""
        buf = bytearray()
        deadline = time.monotonic() + timeout
        while len(buf) < n:
            try:
                chunk = self.sock.recv(min(n - len(buf), 1 << 20))
            except socket.timeout:
                chunk = None
            if chunk == b"":
                raise RadioUnavailable(f"{self} closed the stream")
            if chunk:
                buf += chunk
            if time.monotonic() > deadline:
                raise RadioUnavailable(f"{self} stopped sending samples")
        return bytes(buf)

    def drain(self, seconds=0.05) -> int:
        """Throw away whatever is already buffered (stale samples). Returns the bytes dropped."""
        dropped = 0
        self.sock.setblocking(False)
        try:
            end = time.monotonic() + seconds
            while time.monotonic() < end:
                try:
                    chunk = self.sock.recv(1 << 20)
                except BlockingIOError:
                    time.sleep(0.002)
                    continue
                if not chunk:
                    break
                dropped += len(chunk)
        finally:
            self.sock.settimeout(2.0)
        return dropped

    def close(self):
        s, self.sock = self.sock, None
        if s is not None:
            try:
                s.close()
            except OSError:
                pass


def prime(host, port, gain="auto", ppm=0, freq=None, rate=None, timeout=5.0) -> str:
    """Connect once to set gain/ppm (and optionally freq/rate), then let go so a tool can connect.

    rtlamr and rtl_433 set frequency and rate themselves but not always gain mode, AGC or ppm, and the
    dongle would otherwise keep whatever the previous client left. Returns the tuner name.
    """
    c = RtlTcpClient(host, port).connect(timeout)
    try:
        c.setup(freq=freq, rate=rate, gain=gain, ppm=ppm)
        time.sleep(0.05)
        return c.tuner
    finally:
        c.close()
        time.sleep(0.3)  # rtl_tcp tears the session down before it accepts again


class RemoteRtlSdr:
    """The `aether.rtlsdr.RtlSdr` interface (tune / read_bytes / read_iq / close) over rtl_tcp.

    rtl_tcp streams continuously, so after a retune the socket still holds samples from the old
    frequency: the kernel buffer, rtl_tcp's queue and the in-flight USB transfers. `tune` drains what has
    already arrived, and `read_iq` then skips `flush_bytes` more before keeping any.
    """

    def __init__(self, host, port, rate=2_400_000, gain=None, ppm=0, flush_bytes=262144, settle_s=0.06):
        self.client = RtlTcpClient(host, port).connect()
        self.rate = int(rate)
        self.client.setup(rate=self.rate, gain=gain, ppm=ppm)
        # rtl_tcp reads the dongle in 256 KiB USB transfers (~55 ms at 2.4 Msps), so the transfer in flight
        # during a retune mixes old and new samples. tools/rtl_tcp_probe.py --retune measures how many to drop.
        self.flush_bytes = int(flush_bytes)
        self.settle_s = float(settle_s)
        self.dropped = 0

    def tune(self, freq_hz):
        self.client.set_freq(int(freq_hz))
        self.dropped += self.client.drain(self.settle_s)

    def read_bytes(self, nbytes: int) -> bytes:
        return self.client.read_bytes(nbytes)

    def read_iq(self, nsamples: int, flush_bytes: int | None = None) -> np.ndarray:
        fb = self.flush_bytes if flush_bytes is None else flush_bytes
        if fb:
            self.read_bytes(fb)
        raw = self.read_bytes(2 * nsamples)
        a = np.frombuffer(raw, dtype=np.uint8).astype(np.float32)
        a = (a - 127.4) / 128.0
        return a.view(np.complex64)

    def close(self):
        self.client.close()
