#!/usr/bin/env python3
"""Test the network path to an rtl_tcp server: does the IQ stream arrive complete and on time?

  tools/rtl_tcp_probe.py HOST [-p 1234] [--freq 915e6] [--rate 2.4e6] [--gain 40] [--seconds 300]
  tools/rtl_tcp_probe.py HOST --retune 433.92e6,440e6    # how many stale bytes follow a retune

Stream mode reads for --seconds and reports the bytes received against the expected 2 x rate per
second (per 10 s window too), the longest gap between reads, and the mean power. With --agent, it also
reads the radio agent's buffer-overrun (ll+) count before and after.

Retune mode switches between two frequencies with different power (e.g. a strong FM station and an empty
channel, at a fixed gain) and times how long the old frequency's samples keep arriving after each
command: that is what the band survey must throw away (aether/missions/sweep.py REMOTE_*).
Exit code 1 if fewer than 99.5 % of the expected bytes arrived. Needs numpy.
"""

import argparse
import json
import socket
import struct
import sys
import time
import urllib.request

import numpy as np


def connect(host, port):
    s = socket.create_connection((host, port), timeout=5)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4 << 20)
    hdr = b""
    while len(hdr) < 12:
        c = s.recv(12 - len(hdr))
        if not c:
            sys.exit("rtl_tcp closed during the handshake (another client connected?)")
        hdr += c
    if hdr[:4] != b"RTL0":
        sys.exit(f"not rtl_tcp: {hdr!r}")
    s.settimeout(3)
    return s, struct.unpack(">I", hdr[4:8])[0]


def cmd(s, c, v):
    s.sendall(struct.pack(">BI", c, int(v) & 0xFFFFFFFF))


def setup(s, a, freq):
    cmd(s, 2, a.rate)
    cmd(s, 5, a.ppm)
    cmd(s, 8, 0)
    if a.gain is None:
        cmd(s, 3, 0)
    else:
        cmd(s, 3, 1)
        cmd(s, 4, round(a.gain * 10))
    cmd(s, 1, freq)


def agent_ll(a):
    if not a.agent:
        return None
    try:
        with urllib.request.urlopen(f"http://{a.host}:{a.agent}/health", timeout=4) as r:
            h = json.load(r)
        return h["rtl_tcp"]["ll_plus"]
    except Exception:  # noqa: BLE001
        return None


def power_db(raw):
    x = np.frombuffer(raw, np.uint8).astype(np.float32) - 127.4
    return 10 * np.log10(np.mean(x * x) + 1e-9)


def stream(a):
    s, tuner = connect(a.host, a.port)
    setup(s, a, a.freq)
    ll0 = agent_ll(a)
    time.sleep(0.2)
    s.setblocking(False)  # discard what was buffered before the settings took effect
    try:
        while s.recv(1 << 20):
            pass
    except BlockingIOError:
        pass
    s.setblocking(True)
    s.settimeout(3)
    t0 = last = time.monotonic()
    total, gap_max, windows, wbytes, wstart = 0, 0.0, [], 0, t0
    pw = []
    while True:
        now = time.monotonic()
        if now - t0 >= a.seconds:
            break
        try:
            d = s.recv(1 << 18)
        except socket.timeout:
            d = None
        now = time.monotonic()
        if d == b"":
            print("rtl_tcp closed the connection")
            break
        if d:
            total += len(d)
            wbytes += len(d)
            gap_max = max(gap_max, now - last)
            last = now
            if len(pw) < 100000 and len(d) >= 4096:
                pw.append(power_db(d[:4096]))
        if now - wstart >= 10:
            windows.append(wbytes / (now - wstart) / (2 * a.rate))
            wbytes, wstart = 0, now
    dur = time.monotonic() - t0
    s.close()
    ll1 = agent_ll(a)
    expected = 2 * a.rate * dur
    pct = 100 * total / expected
    res = {"host": a.host, "freq": a.freq, "rate": a.rate, "seconds": round(dur, 1), "bytes": total,
           "expected": int(expected), "percent": round(pct, 2), "mb_s": round(total / dur / 1e6, 3),
           "worst_10s_percent": round(100 * min(windows), 2) if windows else None,
           "longest_gap_ms": round(gap_max * 1000), "mean_power_db": round(float(np.mean(pw)), 1) if pw else None,
           "tuner": tuner, "ll_plus_before": ll0, "ll_plus_after": ll1, "ok": pct >= 99.5}
    if a.json:
        print(json.dumps(res))
    else:
        print(f"{a.host}:{a.port} at {a.freq / 1e6:g} MHz, {a.rate / 1e6:g} Msps for {dur:.0f} s")
        print(f"  received {total / 1e6:.1f} MB of {expected / 1e6:.1f} MB expected: {pct:.2f} % "
              f"({res['mb_s']} MB/s); worst 10 s window {res['worst_10s_percent']} %")
        print(f"  longest gap between reads {res['longest_gap_ms']} ms; mean power {res['mean_power_db']} dB")
        if ll0 is not None:
            print(f"  agent ll+ count {ll0} -> {ll1}")
        print(f"probe: {'OK' if res['ok'] else 'FAIL'} ({pct:.2f} % of the expected bytes)")
    return res["ok"]


def retune(a):
    f1, f2 = (float(x) for x in a.retune.split(","))
    s, _ = connect(a.host, a.port)
    setup(s, a, f1)
    block = 8192  # bytes per power measurement (1.7 ms at 2.4 Msps)
    bps = 2 * a.rate

    def read_blocks(seconds):
        out, buf, end = [], b"", time.monotonic() + seconds
        while time.monotonic() < end:
            buf += s.recv(1 << 18)
            while len(buf) >= block:
                out.append(power_db(buf[:block]))
                buf = buf[block:]
        return np.array(out)

    read_blocks(1.0)
    lv = {}
    for f in (f1, f2):
        cmd(s, 1, f)
        lv[f] = float(np.median(read_blocks(1.0)[-200:]))
    if abs(lv[f1] - lv[f2]) < 3:
        sys.exit(f"the two frequencies differ by only {abs(lv[f1] - lv[f2]):.1f} dB; pick a stronger signal")
    print(f"levels: {f1 / 1e6:g} MHz {lv[f1]:.1f} dB, {f2 / 1e6:g} MHz {lv[f2]:.1f} dB")
    stale = []
    cur = f2
    for _ in range(a.trials):
        new = f1 if cur == f2 else f2
        cmd(s, 1, new)
        p = read_blocks(0.5)
        mid = (lv[f1] + lv[f2]) / 2
        newer = (p > mid) if lv[new] > lv[cur] else (p < mid)
        # stale = blocks before the level settles at the new frequency for good
        k = len(p)
        for i in range(len(p)):
            if newer[i:i + 20].all():
                k = i
                break
        stale.append(k * block)
        cur = new
    s.close()
    st = np.array(stale)
    print(f"stale bytes after a retune over {a.trials} retunes: median {np.median(st) / 1024:.0f} KiB, "
          f"95th percentile {np.percentile(st, 95) / 1024:.0f} KiB, max {st.max() / 1024:.0f} KiB "
          f"({st.max() / bps * 1000:.0f} ms of samples at {a.rate / 1e6:g} Msps)")
    print("set the survey's settle_ms + flush_kb to cover the max, with some margin")
    return True


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("host")
    ap.add_argument("-p", "--port", type=int, default=1234)
    ap.add_argument("--freq", type=float, default=915e6)
    ap.add_argument("--rate", type=float, default=2.4e6)
    ap.add_argument("--gain", type=float, default=None, help="dB; default auto")
    ap.add_argument("--ppm", type=int, default=0)
    ap.add_argument("--seconds", type=float, default=30)
    ap.add_argument("--agent", type=int, default=None, help="radio agent port, to read its ll+ count")
    ap.add_argument("--retune", help="F1,F2 in Hz: measure stale samples after a retune")
    ap.add_argument("--trials", type=int, default=40)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    a.freq, a.rate = int(a.freq), int(a.rate)
    ok = retune(a) if a.retune else stream(a)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
