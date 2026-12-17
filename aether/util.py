"""Small helpers: timestamps, human summaries, US band plan lookup."""

from datetime import datetime, timezone


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def epoch_to_iso(epoch: float) -> str:
    return datetime.fromtimestamp(epoch, timezone.utc).astimezone().isoformat(timespec="seconds")


def clock_hm(hour: int, minute: int, hour12: bool = False) -> str:
    """Time of day for people: "15:04", or "3:04 PM" with the hour12 setting."""
    if hour12:
        return f"{hour % 12 or 12}:{minute:02d} {'AM' if hour < 12 else 'PM'}"
    return f"{hour:02d}:{minute:02d}"


# ---------------------------------------------------------------- summaries

_ISM_SKIP = {
    "time", "model", "id", "channel", "mic", "mod", "freq", "freq1", "freq2",
    "rssi", "snr", "noise", "protocol", "subtype", "message_type", "sequence_num",
    "test", "battery_ok", "raw_msg", "rows", "codes", "len", "data",
}


def _fmt_num(v):
    if isinstance(v, float):
        return f"{v:.1f}".rstrip("0").rstrip(".") if abs(v) < 1e5 else f"{v:.0f}"
    return str(v)


def ism_summary(d: dict) -> str:
    parts = []
    if "temperature_C" in d:
        parts.append(f"{d['temperature_C']:.1f}°C")
    elif "temperature_F" in d:
        parts.append(f"{d['temperature_F']:.1f}°F")
    if "humidity" in d:
        parts.append(f"{_fmt_num(d['humidity'])}% RH")
    for k, unit in (
        ("wind_avg_km_h", " km/h wind"), ("wind_avg_m_s", " m/s wind"), ("wind_avg_mi_h", " mph wind"),
        ("wind_dir_deg", "° dir"), ("rain_mm", " mm rain"), ("rain_in", " in rain"),
        ("pressure_hPa", " hPa"), ("pressure_kPa", " kPa"), ("pressure_PSI", " psi"),
        ("light_lux", " lux"), ("uv", " UV"), ("moisture", "% soil"),
    ):
        if k in d and len(parts) < 5:
            parts.append(f"{_fmt_num(d[k])}{unit}")
    for k in ("state", "event", "cmd", "button", "alarm", "tamper", "code", "contact_open", "motion"):
        if k in d and len(parts) < 5:
            parts.append(f"{k} {d[k]}")
    if not parts:  # generic fallback: first few interesting fields
        for k, v in d.items():
            if k in _ISM_SKIP or isinstance(v, (dict, list)):
                continue
            parts.append(f"{k} {_fmt_num(v)}")
            if len(parts) >= 4:
                break
    if "battery_ok" in d:
        parts.append("battery ok" if d["battery_ok"] else "BATTERY LOW")
    return " · ".join(parts) or "signal decoded"


ERT_TYPES = {
    4: "electric", 5: "electric", 7: "electric", 8: "electric",
    2: "gas", 9: "gas", 12: "gas", 11: "water", 13: "water", 156: "water", 171: "water",
}


# ---------------------------------------------------------------- band plan

# Band guide (US-centric). category: broadcast, aviation, weather, amateur, public, devices,
# cellular, satellite, other. demod/bandwidth = suggested listening setup ("off" = digital/encrypted).
def _b(lo_mhz, hi_mhz, label, category, description, demod="off", bw=12_500, mission=None):
    return {"lo_hz": int(lo_mhz * 1e6), "hi_hz": int(hi_mhz * 1e6), "label": label, "category": category,
            "description": description, "demod": demod, "bandwidth_hz": bw, "mission": mission}


BAND_GUIDE = [
    _b(26.965, 27.405, "CB radio", "public",
       "Citizens Band: truckers and hobbyists, AM voice on 40 channels (ch 19 = 27.185 MHz).", "am", 10_000),
    _b(28.0, 29.7, "10m amateur", "amateur", "Ham HF band. Mostly SSB and CW; FM repeaters near 29.6 MHz.", "nfm"),
    _b(50.0, 54.0, "6m amateur", "amateur", "The 'magic band': ham contacts, FM simplex at 52.525 MHz.", "nfm"),
    _b(54.0, 88.0, "VHF-lo TV / public safety", "broadcast",
       "Digital TV (ATSC, not listenable) and some low-band public safety radio.", "off", 200_000),
    _b(88.0, 108.0, "FM broadcast", "broadcast",
       "Commercial FM radio stations, wideband FM with music and talk. Easy to hear.", "wfm", 200_000),
    _b(108.0, 118.0, "Aviation navigation (VOR/ILS)", "aviation",
       "Navigation beacons for aircraft. VORs send a slow Morse ID and steady tones.", "am", 10_000),
    _b(118.0, 137.0, "Airband voice (AM)", "aviation",
       "Pilots and air traffic control, in AM. Bursty: try your nearest airport's tower or ATIS frequency.",
       "am", 8_330),
    _b(137.0, 138.0, "Weather satellites (NOAA/Meteor)", "satellite",
       "Polar-orbiting weather satellites: APT/LRPT image signals during passes (~15 min, a few per day).",
       "wfm", 40_000),
    _b(144.0, 148.0, "2m amateur", "amateur",
       "The busiest ham band: FM repeaters (145–148), simplex at 146.52, and APRS packets at 144.39.", "nfm"),
    _b(150.8, 156.0, "VHF business / public safety", "public",
       "Businesses, utilities, some fire/EMS dispatch; many are digital or encrypted now.", "nfm"),
    _b(156.0, 162.025, "Marine VHF / rail", "public",
       "Ship-to-ship and harbor radio (ch 16 = 156.8 MHz) and railroad radio around 160–161.5 MHz.", "nfm"),
    _b(162.4, 162.5501, "NOAA weather radio", "weather",
       "Continuous computer-voice weather forecasts and alerts, 24/7. A great first signal to try.", "nfm"),
    _b(162.5501, 174.0, "VHF federal / business", "public", "Federal agencies and business radio. Often digital.", "nfm"),
    _b(174.0, 216.0, "VHF TV", "broadcast", "Digital TV channels 7–13 (ATSC); you'll see flat 6 MHz blocks.",
       "off", 200_000),
    _b(216.0, 225.0, "1.25m amateur", "amateur", "Quieter ham band with some FM repeaters.", "nfm"),
    _b(225.0, 400.0, "Military aviation UHF", "aviation",
       "Military air traffic (AM voice) and satellite links. Mostly quiet away from bases.", "am", 10_000),
    _b(300.0, 320.0, "315 MHz devices (car fobs, TPMS)", "devices",
       "Car key fobs, garage remotes and tire pressure sensors (US). Short bursts; decode with Device Sniffer.",
       "off", 200_000, "ism"),
    _b(400.0, 420.0, "Federal / radiosondes", "other",
       "Weather balloons (radiosondes, 400–406 MHz) launched twice a day, plus federal radio.", "nfm"),
    _b(420.0, 450.0, "70cm amateur", "amateur", "Ham UHF: FM repeaters (442–450), simplex 446.0, digital voice.", "nfm"),
    _b(433.05, 434.79, "433 MHz ISM (sensors, remotes)", "devices",
       "Weather stations, thermometers, doorbells, remotes. Bursts every 30–60 s; decode with Device Sniffer.",
       "off", 200_000, "ism"),
    _b(450.0, 462.5375, "UHF business / public safety", "public",
       "Business radio, schools, security, some public safety. Plenty of analog FM to find.", "nfm"),
    _b(462.5375, 462.7375, "FRS / GMRS", "public",
       "Walkie-talkies: families, events, hunters. FRS ch 1 = 462.5625 MHz.", "nfm"),
    _b(462.7375, 467.5375, "UHF business / public safety", "public",
       "Business radio, utilities, schools, security. Analog FM and digital (DMR/NXDN).", "nfm"),
    _b(467.5375, 467.7375, "FRS / GMRS (handheld side)", "public",
       "FRS channels 8–14 and GMRS repeater inputs.", "nfm"),
    _b(467.7375, 470.0, "UHF business", "public", "Business and itinerant radio.", "nfm"),
    _b(470.0, 608.0, "UHF TV", "broadcast", "Digital TV channels 14–36; flat 6 MHz wide blocks.", "off", 200_000),
    _b(608.0, 698.0, "600 MHz cellular", "cellular", "LTE/5G (digital, encrypted). Wide constant blocks.", "off", 200_000),
    _b(698.0, 806.0, "700 MHz cellular / FirstNet", "cellular",
       "LTE cellular and public safety broadband (digital).", "off", 200_000),
    _b(806.0, 824.0, "800 MHz trunked radio", "public",
       "Trunked public safety and business radio. Steady control channels plus digital (P25) voice.", "off"),
    _b(824.0, 849.0, "Cellular uplink (850)", "cellular", "Phones transmitting to towers (digital).", "off", 200_000),
    _b(849.0, 869.0, "800 MHz trunked radio", "public", "Trunked public safety and business radio.", "off"),
    _b(869.0, 894.0, "Cellular downlink (850)", "cellular", "Cell towers transmitting (LTE, digital).", "off", 200_000),
    _b(896.0, 902.0, "900 MHz business", "public", "Business and railroad data radio.", "nfm"),
    _b(902.0, 928.0, "915 MHz ISM (meters, sensors, LoRa)", "devices",
       "Smart meters, LoRa, cordless phones, sensors. Lots of short hopping bursts; try Utility Meters.",
       "off", 200_000, "meters"),
    _b(928.0, 940.0, "Paging / fixed links", "other",
       "Pager transmitters and point-to-point data links (constant carriers).", "off"),
    _b(1089.0, 1091.0, "ADS-B / Mode S (aircraft)", "aviation",
       "Aircraft transponder replies: short digital pulses, decoded by Aircraft Tracker.", "off", 2_000_000, "adsb"),
    _b(1240.0, 1300.0, "23cm amateur", "amateur", "Ham microwave band: ATV, repeaters, beacons.", "nfm"),
    _b(1525.0, 1559.0, "L-band satellite (Inmarsat)", "satellite",
       "Satellite downlinks (Inmarsat). Needs a dedicated antenna.", "off", 50_000),
    _b(1559.0, 1610.0, "GNSS (GPS/Galileo)", "satellite",
       "Navigation satellites, buried under the noise floor; you won't see them here.", "off"),
]

BANDS = [(b["lo_hz"], b["hi_hz"], b["label"]) for b in BAND_GUIDE]


def _p(name, mhz, demod, bw, category, description):
    return {"name": name, "freq_hz": int(round(mhz * 1e6)), "demod": demod, "bandwidth_hz": bw,
            "category": category, "description": description}


POINTS_OF_INTEREST = [
    _p("NOAA Weather 162.550", 162.550, "nfm", 12_500, "weather", "24/7 robot-voice forecast. Strongest first signal for most people."),
    _p("NOAA Weather 162.400", 162.400, "nfm", 12_500, "weather", "Another NOAA weather channel; one of the 7 is near you."),
    _p("NOAA Weather 162.475", 162.475, "nfm", 12_500, "weather", "NOAA weather channel 3."),
    _p("FM radio 98.1", 98.1, "wfm", 200_000, "broadcast", "Any FM station works. Look for the wide humps in 88–108 MHz."),
    _p("Air emergency 121.5", 121.5, "am", 8_330, "aviation", "International aviation distress frequency; usually quiet."),
    _p("Airband 118–137 (seek)", 125.0, "am", 8_330, "aviation", "Scan this band for pilots and tower; best near an airport."),
    _p("APRS 144.390", 144.390, "nfm", 12_500, "amateur", "Ham packet bursts that sound like modem chirps. Decode with Ham Beacons."),
    _p("2m calling 146.520", 146.520, "nfm", 12_500, "amateur", "National ham simplex calling frequency."),
    _p("Marine ch 16 156.800", 156.800, "nfm", 12_500, "public", "Marine distress and calling. Busy near water."),
    _p("Railroad 160–161.5", 160.800, "nfm", 12_500, "public", "AAR railroad channels; scan 160.2–161.6 MHz near tracks."),
    _p("GMRS/FRS ch 1 462.5625", 462.5625, "nfm", 12_500, "public", "Walkie-talkies; scan 462.55–462.725 MHz."),
    _p("433.92 sensors", 433.92, "off", 200_000, "devices", "Watch for the short bursts of weather sensors, then try Device Sniffer."),
    _p("915 ISM activity", 915.0, "off", 200_000, "devices", "Hopping bursts from smart meters and IoT devices."),
    _p("Weather satellites 137.1", 137.1, "wfm", 40_000, "satellite", "NOAA/Meteor pass overhead a few times a day."),
]


def band_label(freq_hz: float) -> str | None:
    """Most specific (narrowest) band containing freq."""
    best = None
    for lo, hi, label in BANDS:
        if lo <= freq_hz < hi and (best is None or hi - lo < best[0]):
            best = (hi - lo, label)
    return best[1] if best else None


# Bands where rtl_433 cannot possibly identify anything (broadcast / cellular / aircraft).
NO_PROBE_BANDS = (
    "FM broadcast", "VHF TV", "UHF TV", "Airband voice (AM)", "Aviation navigation (VOR/ILS)",
    "600 MHz cellular", "700 MHz cellular / FirstNet", "Cellular downlink (850)",
    "Cellular uplink (850)", "ADS-B / Mode S (aircraft)", "GNSS (GPS/Galileo)",
    "NOAA weather radio", "Paging / fixed links",
)
