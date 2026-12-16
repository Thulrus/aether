"""Utility meter (ERT: SCM / SCM+ / IDM / R900) decoding with rtl_tcp + rtlamr."""

import json
import subprocess

from ..config import RTL_TCP_PORT_METERS, tool
from ..knowledge import meter_summary, normalize_meter
from ..rtltcp import RadioUnavailable, prime
from .base import Mission, gain_args


class MetersMission(Mission):
    type = "meters"
    defaults = {"msgtype": "all", "centerfreq_hz": 912_600_000, "gain": "auto"}

    def start(self):
        if not tool("rtlamr"):
            return self.fail("rtlamr not found (go install github.com/bemasher/rtlamr@latest)")
        host, port, local = self.endpoint(RTL_TCP_PORT_METERS)
        if local:
            self.spawn([tool("rtl_tcp"), "-a", "127.0.0.1", "-p", port, "-P", self.ppm,
                        *gain_args(self.params["gain"])], stdout=subprocess.DEVNULL, name="rtl_tcp")
        self.thread(self._run, host, port, local)

    def _run(self, host, port, local):
        if local and not self.wait_for_port(port):
            return self.fail("rtl_tcp did not start listening")
        if not local:  # rtlamr sets frequency and rate, but the gain mode and ppm stay as the last client left them
            try:
                prime(host, port, gain=self.params["gain"], ppm=self.ppm)
            except RadioUnavailable as e:
                return self.fail(str(e))
        p = self.spawn([tool("rtlamr"), f"-server={host}:{port}", f"-msgtype={self.params['msgtype']}",
                        "-format=json", "-unique=true",
                        f"-centerfreq={int(self.params['centerfreq_hz'])}"], name="rtlamr")
        self.set_running()
        self.log("listening for ERT meters around 912 MHz — note: mesh (AMI) networks are not decodable")
        for raw in iter(p.stdout.readline, b""):
            try:
                d = json.loads(raw)
            except json.JSONDecodeError:
                continue
            t, m = d.get("Type", "?"), d.get("Message", {})
            n = normalize_meter(t, m)
            if n["serial"] is None:
                continue
            data = {**d, "meter": n, "reading": n["reading"], "decoder": "rtlamr"}
            self.capture("meter", meter_summary(n), data, device_key=f"meter:{n['serial']}",
                         model=f"{(n['commodity'] or 'utility').title()} meter",
                         freq_hz=self.params["centerfreq_hz"])

    def headline(self):
        return f"Listening for utility meters near {self.params['centerfreq_hz'] / 1e6:.1f} MHz (rtlamr)"

    def waiting_text(self):
        return ("Waiting for meter broadcasts, which come every few seconds to minutes. "
                "Mesh (AMI) meters that hop the whole band can't be decoded.")

    def quiet_line(self, line):
        return "level=INFO" in line and ("Preambles" in line or "Protocols" in line or "GainCount" in line
                                         or "CenterFreq" in line or "SampleRate" in line)
