#!/usr/bin/env python3
"""A stand-in rtl_tcp server, for testing AETHER's remote-radio path without a dongle.

It speaks the rtl_tcp protocol: sends the 12-byte RTL0 header, logs every command it receives, and
streams unsigned 8-bit IQ in real time at the sample rate the client asked for. The samples come from a
.cu8 file (looped) or are synthetic: noise plus a tone at a fixed RF frequency, so retuning moves the
tone the way a real signal would.

  tools/fake_rtl_tcp.py --port 12345                                   # noise + tone at 433.95 MHz
  tools/fake_rtl_tcp.py --port 12345 --file meter.cu8 --once           # serve a recording once, then hang up
  tools/fake_rtl_tcp.py --port 12345 --retune-ms 50 --log cmds.txt     # simulate a slow tuner, log commands

One client at a time, like rtl_tcp. Stops after --sessions clients if given. It prints rtl_tcp's own
status lines on stdout ("listening...", "client accepted! ...", "all threads dead..") so the radio agent
can supervise it; SIGUSR1 prints the libusb -9 wedge lines, and --fail-start exits like a missing dongle.
"""

import argparse
import signal
import socket
import struct
import sys
import threading
import time

import numpy as np

NAMES = {1: "freq", 2: "rate", 3: "gain_mode", 4: "gain", 5: "ppm", 6: "if_gain", 7: "test_mode", 8: "agc",
         9: "direct_sampling", 10: "offset_tuning", 11: "rtl_xtal", 12: "tuner_xtal", 13: "gain_by_index",
         14: "bias_tee"}
CHUNK = 16384  # samples per send


class State:
    def __init__(self, freq, rate):
        self.freq, self.rate = freq, rate
        self.pending_freq = None  # (apply_at, freq): a retune still settling
        self.lock = threading.Lock()


def say(msg):
    """rtl_tcp's own stdout messages."""
    print(msg, flush=True)


def log(msg, logf):
    line = f"{time.strftime('%H:%M:%S')} {msg}"
    print(line, file=sys.stderr, flush=True)
    if logf:
        logf.write(line + "\n")
        logf.flush()


def read_commands(conn, st: State, args, logf, done: threading.Event):
    buf = b""
    while not done.is_set():
        try:
            data = conn.recv(1024)
        except OSError:
            break
        if not data:
            break
        buf += data
        while len(buf) >= 5:
            cmd, val = struct.unpack(">BI", buf[:5])
            buf = buf[5:]
            sval = val - (1 << 32) if val & 0x80000000 else val
            log(f"cmd {NAMES.get(cmd, cmd)} {sval}", logf)
            with st.lock:
                if cmd == 1:
                    if args.retune_ms:
                        st.pending_freq = (time.monotonic() + args.retune_ms / 1000, val)
                    else:
                        st.freq = val
                elif cmd == 2 and val:
                    st.rate = val
    done.set()


def serve(conn, peer, args, logf, src):
    st = State(args.freq, args.rate)
    conn.sendall(b"RTL0" + struct.pack(">II", 5, 29))  # R820T, 29 gain steps
    done = threading.Event()
    threading.Thread(target=read_commands, args=(conn, st, args, logf, done), daemon=True).start()
    rng = np.random.default_rng(1)
    phase = 0.0
    pos = 0
    sent = 0
    t0 = time.monotonic()
    noise = (rng.normal(0, args.noise, 2 * CHUNK * 8)).astype(np.float32)
    while not done.is_set():
        with st.lock:
            if st.pending_freq and time.monotonic() >= st.pending_freq[0]:
                st.freq, st.pending_freq = st.pending_freq[1], None
            freq, rate = st.freq, st.rate
        if src is not None:
            if pos >= len(src):
                if args.once:
                    log("end of file", logf)
                    break
                pos = 0
            raw = src[pos:pos + 2 * CHUNK]
            pos += len(raw)
        else:
            k = rng.integers(0, 7) * 2 * CHUNK
            iq = noise[k:k + 2 * CHUNK].copy()
            f_off = args.tone_hz - freq
            if abs(f_off) < rate / 2:
                n = np.arange(CHUNK)
                w = 2 * np.pi * f_off / rate
                tone = args.tone_amp * np.exp(1j * (phase + w * n))
                phase = (phase + w * CHUNK) % (2 * np.pi)
                iq[0::2] += tone.real.astype(np.float32)
                iq[1::2] += tone.imag.astype(np.float32)
            raw = np.clip(iq * 127.5 + 127.5, 0, 255).astype(np.uint8).tobytes()
        try:
            conn.sendall(raw)
        except OSError:
            break
        sent += len(raw) // 2
        ahead = sent / rate - (time.monotonic() - t0)  # pace to real time
        if ahead > 0:
            time.sleep(ahead)
        elif ahead < -1.0:  # rate changed or we fell behind: re-anchor
            t0, sent = time.monotonic(), 0
    done.set()
    try:
        conn.close()
    except OSError:
        pass
    log(f"client {peer[0]} gone", logf)
    say("all threads dead..")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("-a", "--address", default="127.0.0.1")
    ap.add_argument("-p", "--port", type=int, default=1234)
    ap.add_argument("--file", help="serve this .cu8 recording instead of noise + tone")
    ap.add_argument("--once", action="store_true", help="hang up at the end of --file instead of looping")
    ap.add_argument("--freq", type=float, default=100e6, help="starting tuning (Hz)")
    ap.add_argument("--rate", type=int, default=2_048_000, help="starting sample rate")
    ap.add_argument("--tone-hz", type=float, default=433.95e6, help="RF frequency of the synthetic tone")
    ap.add_argument("--tone-amp", type=float, default=0.3)
    ap.add_argument("--noise", type=float, default=0.05)
    ap.add_argument("--retune-ms", type=float, default=0, help="delay before a new frequency takes effect")
    ap.add_argument("--sessions", type=int, default=0, help="exit after this many clients (0: never)")
    ap.add_argument("--log", help="also append the log to this file")
    ap.add_argument("-n", type=int, help="ignored (rtl_tcp's buffer count)")
    ap.add_argument("--fail-start", action="store_true", help="exit at once like rtl_tcp with no dongle")
    args = ap.parse_args()
    if args.fail_start:
        say("No supported devices found.")
        sys.exit(1)
    signal.signal(signal.SIGUSR1, lambda *_: [say("rtlsdr_demod_write_reg failed with -9") for _ in range(3)])
    src = None
    if args.file:
        src = open(args.file, "rb").read()
        src = src[: len(src) - len(src) % 2]
    logf = open(args.log, "a") if args.log else None
    srv = socket.socket()
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind((args.address, args.port))
    srv.listen(1)
    log(f"listening on {args.address}:{args.port} ({args.file or 'noise + tone'})", logf)
    n = 0
    while True:
        say("listening...")
        conn, peer = srv.accept()
        say(f"client accepted! {peer[0]} {peer[1]}")
        conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        n += 1
        log(f"client accepted {peer[0]}:{peer[1]}", logf)
        serve(conn, peer, args, logf, src)
        if args.sessions and n >= args.sessions:
            break


if __name__ == "__main__":
    main()
