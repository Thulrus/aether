"""Canned missions for the quick-launch grid."""


def _spec(center, demod="off", bw=12_500, offset=0, rate=2_400_000):
    return {"center_hz": center, "demod": demod, "bandwidth_hz": bw, "offset_hz": offset, "rate": rate}


PRESETS = [
    {"name": "Weather sensors & remotes 433.92", "group": "Devices", "type": "ism",
     "params": {"freq_mhz": 433.92}},
    {"name": "Car fobs & tire sensors 315", "group": "Devices", "type": "ism",
     "params": {"freq_mhz": 315.0}},
    {"name": "915 MHz ISM devices", "group": "Devices", "type": "ism", "params": {"freq_mhz": 915.0}},
    {"name": "Device hopper 433 / 315 / 915", "group": "Devices", "type": "ism",
     "params": {"hop": [433.92, 315.0, 915.0], "hop_s": 45, "rate": 1000000}},
    {"name": "Smart meters (ERT)", "group": "Devices", "type": "meters", "params": {}},
    {"name": "Aircraft ADS-B 1090", "group": "Sky", "type": "adsb", "params": {}},
    {"name": "APRS packet 144.39", "group": "Sky", "type": "aprs", "params": {}},
    {"name": "Survey 88–1000 MHz", "group": "Survey", "type": "sweep",
     "params": {"start_mhz": 88, "stop_mhz": 1000, "bin_khz": 50, "passes": 0}},
    {"name": "Full survey 24–1766 MHz", "group": "Survey", "type": "sweep",
     "params": {"start_mhz": 24, "stop_mhz": 1766, "bin_khz": 100, "passes": 0}},
    {"name": "ISM 902–928 activity", "group": "Survey", "type": "sweep",
     "params": {"start_mhz": 902, "stop_mhz": 928, "bin_khz": 10, "passes": 0}},
    {"name": "Probe top hotspots", "group": "Survey", "type": "investigate",
     "params": {"top_n": 5, "dwell_s": 30}},
    {"name": "Spectrum 433.92", "group": "Listen", "type": "spectrum", "params": _spec(433_920_000)},
    {"name": "NOAA Weather 162.55", "group": "Listen", "type": "spectrum",
     "params": _spec(162_000_000, "nfm", 12_500, 550_000)},
    {"name": "FM broadcast 98.1", "group": "Listen", "type": "spectrum",
     "params": _spec(98_100_000, "wfm", 200_000, 0)},
    {"name": "Airband 121.5 (AM)", "group": "Listen", "type": "spectrum",
     "params": _spec(121_000_000, "am", 10_000, 500_000)},
    {"name": "2m amateur 146.52", "group": "Listen", "type": "spectrum",
     "params": _spec(146_000_000, "nfm", 12_500, 520_000)},
    {"name": "FRS/GMRS 462.56", "group": "Listen", "type": "spectrum",
     "params": _spec(462_600_000, "nfm", 12_500, -37_500)},
    {"name": "915 ISM waterfall", "group": "Listen", "type": "spectrum",
     "params": _spec(915_000_000, rate=2_400_000)},
]
