"""What is this thing? Turns raw decodes into a human description of the emitter.

- rtl_433 protocol numbers → the decoder's own device description (parsed from `rtl_433 -R help`)
- categories (weather station, tire sensor, security sensor…) with plain explanations
- a glossary of data fields (units and meaning)
- aircraft: US ICAO address → N-number, callsign prefix → airline, address block → country
- utility meters: ERT type → commodity and likely units
- APRS: station type from direwolf's description
"""

import json
import re
import subprocess

from .config import DATA_DIR, tool

# ---------------------------------------------------------------- categories

CATEGORIES = {
    "weather_station": ("Weather station", "🌦",
        "An outdoor multi-sensor (wind, rain, temperature, humidity) feeding an indoor display. "
        "Usually reports every 15–60 s; strong signals are probably on a neighbouring roof or pole."),
    "thermometer": ("Thermometer / hygrometer", "🌡",
        "A small battery temperature (and often humidity) sensor for a wireless display. "
        "Typical in gardens, garages, greenhouses and freezers. Reports every 30–120 s."),
    "rain": ("Rain gauge", "☔", "A tipping-bucket rain gauge. Rain values are usually a running total."),
    "lightning": ("Lightning detector", "⚡", "Counts lightning strikes and estimates their distance."),
    "leak": ("Water-leak sensor", "💧", "Sits on the floor near a water heater or washer and alarms when wet."),
    "fridge": ("Fridge / freezer thermometer", "🧊", "Watches a refrigerator or freezer temperature."),
    "pool": ("Pool / spa thermometer", "🏊", "A floating thermometer in a pool or hot tub."),
    "soil": ("Soil / plant sensor", "🌱", "Soil moisture and temperature for gardens and lawns."),
    "tpms": ("Tire-pressure sensor (TPMS)", "🚗",
        "Every car built since ~2008 has one inside each wheel. They transmit while the car is moving, "
        "so most are passing traffic; one heard again and again is likely a car parked nearby. "
        "Four with similar IDs/timing are usually the same car."),
    "security": ("Security sensor", "🛡",
        "Door/window contact, motion detector or smoke alarm from a wireless alarm system. "
        "Supervisory check-ins every 60–90 min; events when something opens or trips."),
    "remote": ("Remote / button", "🎛",
        "Key fobs, garage and gate openers, doorbells, light switches and other push-button remotes. "
        "Only transmit when pressed."),
    "doorbell": ("Wireless doorbell", "🔔", "Transmits when someone presses the bell."),
    "energy": ("Energy monitor", "🔌", "A clamp or meter-reader reporting live electricity use."),
    "tank": ("Tank level monitor", "🛢", "Ultrasonic oil or propane tank level sensor."),
    "thermostat": ("Thermostat / heating", "🔥", "Heating controller or radiator valve."),
    "utility_meter": ("Utility meter (ERT)", "ϟ",
        "Itron-style ERT module on an electric, gas or water meter, broadcasting its register reading "
        "so a drive-by truck or fixed network can read it."),
    "aircraft": ("Aircraft", "✈", "A plane's Mode S / ADS-B transponder, heard on 1090 MHz."),
    "aprs_mobile": ("APRS mobile station", "🚙", "A ham radio operator's vehicle tracker beaconing its position."),
    "aprs_fixed": ("APRS fixed station", "🏠", "A ham radio operator's home station."),
    "aprs_infra": ("APRS digipeater / iGate", "📡",
        "Relay infrastructure: repeats packets (digipeater) and/or forwards them to the internet (iGate)."),
    "aprs_object": ("Ham repeater listing", "📻",
                    "An APRS 'object': a digipeater broadcasting the details of a local voice repeater "
                    "(frequency, offset, tone) so travelling hams can find it."),
    "aprs_weather": ("APRS weather station", "🌦", "A ham-run weather station sharing its readings over APRS."),
    "aprs_other": ("APRS station", "✦", "An amateur radio packet station."),
    "other": ("Other device", "◈", "A device rtl_433 can decode, without a more specific category."),
}

# keyword rules over (model + protocol description), first match wins
_RULES = [
    (r"tpms|tire|tyre", "tpms"),
    (r"lightning", "lightning"),
    (r"leak|water detect|flood", "leak"),
    (r"pool|spa\b", "pool"),
    (r"soil|moisture|plant", "soil"),
    (r"refrigerator|freezer|fridge|\b515\b|\b986\b", "fridge"),
    (r"doorbell|door bell|chime", "doorbell"),
    (r"smoke|security|contact|motion|alarm|pir\b|door|window|interlogix|honeywell|dsc\b|ge-security|"
     r"visonic|chuango|2gig|simplisafe", "security"),
    (r"remote|switch|button|key ?fob|keyless|garage|gate|transmitter|ev1527|x10|nexa|klikaan|"
     r"intertechno|somfy|blind", "remote"),
    (r"efergy|currentcost|current cost|energy|power|watt|emontx|owl|smart ?meter", "energy"),
    (r"tank|oil|propane|watchman|beckett", "tank"),
    (r"thermostat|radiator|heating|danfoss", "thermostat"),
    (r"rain gauge|\brain\b", "rain"),
    (r"weather station|5n1|5-in-1|3n1|atlas|wind|anemometer|ws-?\d|wh1080|wh3080|wh24|wh65|ws90", "weather_station"),
    (r"temp|thermo|hygro|humidity", "thermometer"),
]


def _rule_category(text: str) -> str | None:
    t = text.lower()
    for pat, cat in _RULES:
        if re.search(pat, t):
            return cat
    return None


def _field_category(d: dict) -> str | None:
    keys = set(d)
    if keys & {"pressure_kPa", "pressure_PSI", "pressure_bar"} and "temperature_C" in keys or \
            ("pressure_kPa" in keys and "id" in keys and "humidity" not in keys):
        return "tpms"
    if keys & {"wind_avg_km_h", "wind_avg_m_s", "wind_avg_mi_h", "wind_dir_deg"}:
        return "weather_station"
    if keys & {"rain_mm", "rain_in"}:
        return "rain"
    if keys & {"strike_count", "storm_dist"}:
        return "lightning"
    if keys & {"contact_open", "reed_open", "motion", "alarm", "tamper", "smoke"}:
        return "security"
    if keys & {"cmd", "button", "code", "buttons"}:
        return "remote"
    if keys & {"power_W", "current_A", "energy_kWh"}:
        return "energy"
    if keys & {"moisture"}:
        return "soil"
    if keys & {"temperature_C", "temperature_F", "humidity"}:
        return "thermometer"
    return None


# ---------------------------------------------------------------- rtl_433 protocol list

_PROTOCOLS: dict[int, str] | None = None
_PROTO_CACHE = DATA_DIR / "rtl433_protocols.json"


def rtl433_protocols() -> dict[int, str]:
    global _PROTOCOLS
    if _PROTOCOLS is not None:
        return _PROTOCOLS
    try:
        _PROTOCOLS = {int(k): v for k, v in json.loads(_PROTO_CACHE.read_text()).items()}
        return _PROTOCOLS
    except (OSError, ValueError):
        pass
    out = {}
    exe = tool("rtl_433")
    if exe:
        try:
            text = subprocess.run([exe, "-R", "help"], capture_output=True, text=True, timeout=10)
            for line in (text.stdout + text.stderr).splitlines():
                m = re.match(r"\s*\[(\d+)\]\*?\s+(.+)$", line)
                if m:
                    out[int(m[1])] = m[2].strip()
            _PROTO_CACHE.write_text(json.dumps(out, indent=0))
        except (OSError, subprocess.SubprocessError):
            pass
    _PROTOCOLS = out
    return out


# ---------------------------------------------------------------- fields glossary

FIELDS = {
    "temperature_C": ("Temperature", "°C", "Air or probe temperature."),
    "temperature_F": ("Temperature", "°F", "Air or probe temperature."),
    "temperature_1_C": ("Probe 1 temperature", "°C", None),
    "temperature_2_C": ("Probe 2 temperature", "°C", None),
    "humidity": ("Relative humidity", "%", "Moisture in the air relative to saturation."),
    "wind_avg_km_h": ("Wind speed (avg)", "km/h", "Average over the sensor's sample window."),
    "wind_avg_m_s": ("Wind speed (avg)", "m/s", None),
    "wind_avg_mi_h": ("Wind speed (avg)", "mph", None),
    "wind_max_km_h": ("Wind gust", "km/h", None),
    "wind_max_m_s": ("Wind gust", "m/s", None),
    "wind_dir_deg": ("Wind direction", "°", "Direction the wind blows FROM (0° = north, 90° = east)."),
    "rain_mm": ("Rain total", "mm", "Running total since the sensor's batteries were installed; "
                "the difference between readings is the rainfall."),
    "rain_in": ("Rain total", "in", "Running total since the sensor's batteries were installed; "
                "the difference between readings is the rainfall."),
    "rain_rate_mm_h": ("Rain rate", "mm/h", None),
    "pressure_hPa": ("Air pressure", "hPa", "Barometric pressure."),
    "pressure_kPa": ("Pressure", "kPa", "For tire sensors: tire pressure (~220–250 kPa ≈ 32–36 psi for cars)."),
    "pressure_PSI": ("Pressure", "psi", None),
    "light_lux": ("Light", "lux", "Sunlight intensity; drops to ~0 at night."),
    "uv": ("UV index", "", None),
    "uvi": ("UV index", "", None),
    "moisture": ("Soil moisture", "%", None),
    "battery_ok": ("Battery", "", "1/true = OK, 0/false = low battery."),
    "battery_V": ("Battery voltage", "V", None),
    "battery_mV": ("Battery voltage", "mV", None),
    "channel": ("Channel", "", "Selector switch on the sensor (A/B/C or 1–3) so several can share a display."),
    "id": ("Device ID", "", "Usually random at battery change, so a sensor may reappear with a new ID."),
    "rssi": ("Signal strength", "dB", "Relative level in rtl_433's scale; closer to 0 = stronger."),
    "snr": ("Signal-to-noise", "dB", "How far above the noise floor; >20 dB is strong/near."),
    "TamperCounters": ("Tamper counters", "", "Counters for tamper / removal events; nonzero values are common."),
    "Tamper": ("Tamper flags", "", "Bit flags the meter sets for tamper/reverse-flow/outage events; a nonzero value is common and not alarming on its own."),
    "Consumption": ("Register reading", "", "The number on the meter dial."),
    "ConsumptionIntervalCount": ("Interval counter", "", "Increments each time the meter closes a usage interval."),
    "PowerOutageFlags": ("Outage flags", "", "Recent power-outage history bits (electric meters)."),
    "LastConsumptionCount": ("Last reading", "", "Register value at the end of the most recent interval."),
    "LeakDetected": ("Leak flag", "", "Neptune water meters flag continuous flow (a possible leak)."),
    "BackFlow": ("Back-flow flag", "", "Water flowing backwards through the meter."),
    "flags": ("Flags", "", "Sensor status bits (e.g. learning mode, motion, low battery)."),
    "noise": ("Noise floor", "dB", None),
    "freq": ("Frequency", "MHz", "Measured carrier. Small offsets from nominal (e.g. 433.95 vs 433.92) are normal."),
    "mic": ("Integrity check", "", "How the decode was verified (CRC, checksum, parity)."),
    "mod": ("Modulation", "", "ASK = on/off keyed, FSK = frequency shift keyed."),
    "sequence_num": ("Sequence", "", "Repeat counter: devices send each message 2–3 times."),
    "message_type": ("Message type", "", "Multi-sensor devices rotate between message types."),
    "state": ("State", "", None),
    "cmd": ("Command", "", "Which button or action."),
    "button": ("Button", "", None),
    "code": ("Code", "", "Raw transmitter code."),
    "power_W": ("Power", "W", "Instantaneous electricity use."),
    "energy_kWh": ("Energy", "kWh", None),
    "current_A": ("Current", "A", None),
    "strike_count": ("Lightning strikes", "", "Running count."),
    "storm_dist": ("Storm distance", "km", None),
    # meters (rtlamr)
    "Consumption": ("Meter reading", "", "The meter's register value (see the units note)."),
    "LastConsumptionCount": ("Meter reading", "", "The meter's register value."),
    "TamperPhy": ("Physical tamper flags", "", None),
    "TamperEnc": ("Encoder tamper flags", "", None),
    # aircraft
    "altitude_ft": ("Altitude", "ft", "Pressure altitude."),
    "speed_kt": ("Ground speed", "kt", None),
    "heading": ("Track", "°", "Direction of travel over the ground."),
    "vrate_fpm": ("Vertical rate", "ft/min", "Positive = climbing."),
    "squawk": ("Squawk", "", "ATC transponder code; 1200 = VFR, 7500/7600/7700 = emergencies."),
}


_METER_GLOSS = {
    "commodity": ("Measures", "", "What the meter meters, decoded from the ERT type number."),
    "reading": ("Register reading", "", "The number on the meter's dial, in the utility's units. Compare two readings hours apart to see consumption."),
    "msg_type": ("Message format", "", "SCM = basic reading · SCM+ = newer basic reading · IDM = reading plus recent usage intervals · R900 = Neptune water meter."),
    "ert_type": ("ERT type", "", "Device class number; its low 4 bits say electric, gas or water."),
    "serial": ("Meter serial", "", "The ERT module's ID, usually printed on the meter's faceplate."),
    "decoder": ("Decoded by", "", "rtlamr or rtl_433: both decode meters; AETHER merges them by serial."),
    "suspect": ("Warning", "", None),
}
_METER_NOISE = {"DifferentialConsumptionIntervals", "LastConsumptionCount", "PacketTypeID", "PacketLength", "TransmitTimeOffset", "MeterIdCRC", "SerialNumberCRC",
                "ModuleProgrammingState", "AsynchronousCounters", "ApplicationVersion", "Time", "Offset", "Length", "FrameSync", "PacketCRC", "ProtocolID", "EndpointType",
                "EndpointID", "Consumption", "Type", "ID", "ERTSerialNumber", "ERTType", "id", "mic",
                "ChecksumVal", "time", "meter", "MeterType", "Preamble", "PacketTypeID", "PacketLength"}


def describe_fields(d: dict) -> list[dict]:
    out = []
    if isinstance(d.get("meter"), dict):  # utility meter: lead with the normalized view
        m = dict(d["meter"], decoder=d.get("decoder"))
        for k in ("commodity", "reading", "suspect", "msg_type", "serial", "ert_type", "decoder"):
            if m.get(k) is not None:
                label, unit, desc = _METER_GLOSS[k]
                out.append({"key": k, "label": label, "value": m[k], "unit": unit, "description": desc})
        d = {k: v for k, v in d.items() if k not in _METER_NOISE and k not in ("reading", "decoder")}
        if isinstance(d.get("Message"), dict):
            d["Message"] = {k: v for k, v in d["Message"].items() if k not in _METER_NOISE}
    flat = dict(d)
    if isinstance(d.get("Message"), dict):
        flat.update(d["Message"])
    for k, v in flat.items():
        if isinstance(v, (dict, list)) or k in ("time", "Message", "raw", "model", "protocol"):
            continue
        label, unit, desc = FIELDS.get(k, (k.replace("_", " "), "", None))
        out.append({"key": k, "label": label, "value": v, "unit": unit, "description": desc})
    return out


# ---------------------------------------------------------------- aircraft

_CHARSET = "ABCDEFGHJKLMNPQRSTUVWXYZ"  # no I or O
_DIGITS = "0123456789"
_SUFFIX = 1 + len(_CHARSET) * (1 + len(_CHARSET))  # 601
_B4 = 1 + len(_CHARSET) + len(_DIGITS)  # 35
_B3 = len(_DIGITS) * _B4 + _SUFFIX  # 951
_B2 = len(_DIGITS) * _B3 + _SUFFIX  # 10111
_B1 = len(_DIGITS) * _B2 + _SUFFIX  # 101711


def _suffix(rem: int) -> str:
    if rem == 0:
        return ""
    c = _CHARSET[(rem - 1) // (len(_CHARSET) + 1)]
    r2 = (rem - 1) % (len(_CHARSET) + 1)
    return c if r2 == 0 else c + _CHARSET[r2 - 1]


def icao_to_n_number(icao: str) -> str | None:
    """US civil aircraft: the ICAO address encodes the N-number (A00001 = N1 … ADF7C7 = N99999)."""
    try:
        i = int(icao, 16) - 0xA00001
    except ValueError:
        return None
    if not 0 <= i < 915399:
        return None
    out = "N" + str(i // _B1 + 1)
    rem = i % _B1
    for bucket in (_B2, _B3):
        if rem < _SUFFIX:
            return out + _suffix(rem)
        rem -= _SUFFIX
        out += str(rem // bucket)
        rem %= bucket
    if rem < _SUFFIX:
        return out + _suffix(rem)
    rem -= _SUFFIX
    out += str(rem // _B4)
    rem %= _B4
    return out if rem == 0 else out + (_CHARSET + _DIGITS)[rem - 1]


_ICAO_BLOCKS = [  # (start, end, country)
    (0xA00000, 0xAFFFFF, "United States"), (0xC00000, 0xC3FFFF, "Canada"), (0x0D0000, 0x0D7FFF, "Mexico"),
    (0x400000, 0x43FFFF, "United Kingdom"), (0x3C0000, 0x3FFFFF, "Germany"), (0x380000, 0x3BFFFF, "France"),
    (0x300000, 0x33FFFF, "Italy"), (0x340000, 0x37FFFF, "Spain"), (0x480000, 0x487FFF, "Netherlands"),
    (0x4B0000, 0x4B7FFF, "Switzerland"), (0x440000, 0x447FFF, "Austria"), (0x4CA000, 0x4CAFFF, "Ireland"),
    (0x7C0000, 0x7FFFFF, "Australia"), (0x840000, 0x87FFFF, "Japan"), (0x780000, 0x7BFFFF, "China"),
    (0x710000, 0x717FFF, "Saudi Arabia"), (0x896000, 0x896FFF, "United Arab Emirates"),
    (0x06A000, 0x06A3FF, "Qatar"), (0xE40000, 0xE7FFFF, "Brazil"), (0x718000, 0x71FFFF, "South Korea"),
    (0x800000, 0x83FFFF, "India"), (0xC80000, 0xC87FFF, "New Zealand"), (0x500000, 0x5003FF, "Israel"),
    (0x4B8000, 0x4BFFFF, "Turkey"), (0x0C0000, 0x0C3FFF, "Colombia"), (0xE00000, 0xE3FFFF, "Argentina"),
]

AIRLINES = {
    "AAL": "American Airlines", "UAL": "United Airlines", "DAL": "Delta Air Lines", "SWA": "Southwest Airlines",
    "ASA": "Alaska Airlines", "JBU": "JetBlue", "FFT": "Frontier Airlines", "NKS": "Spirit Airlines",
    "SKW": "SkyWest Airlines", "ENY": "Envoy Air", "RPA": "Republic Airways", "EDV": "Endeavor Air",
    "ASH": "Mesa Airlines", "PDT": "Piedmont Airlines", "JIA": "PSA Airlines", "QXE": "Horizon Air",
    "AAY": "Allegiant Air", "SCX": "Sun Country Airlines", "HAL": "Hawaiian Airlines", "FDX": "FedEx",
    "UPS": "UPS Airlines", "GTI": "Atlas Air", "ABX": "ABX Air", "ATN": "Air Transport International",
    "CPZ": "Compass Airlines", "GJS": "GoJet Airlines", "AIP": "Alpine Air Express", "AMF": "Ameriflight",
    "EJA": "NetJets", "LXJ": "Flexjet", "XOJ": "XOJET", "TWY": "Solairus Aviation", "ACA": "Air Canada",
    "WJA": "WestJet", "BAW": "British Airways", "DLH": "Lufthansa", "AFR": "Air France", "KLM": "KLM",
    "AMX": "Aeroméxico", "VIV": "VivaAerobus", "VOI": "Volaris", "CMP": "Copa Airlines",
    "JAL": "Japan Airlines", "ANA": "All Nippon Airways", "KAL": "Korean Air", "CPA": "Cathay Pacific",
    "QFA": "Qantas", "UAE": "Emirates", "QTR": "Qatar Airways", "ICE": "Icelandair", "VXP": "Avelo Airlines",
    "MXY": "Breeze Airways", "RCH": "US Air Force (Air Mobility Command)", "CNV": "US Navy",
    "PAT": "US Army (priority air transport)", "CBP": "US Customs & Border Protection", "N": None,
}


def aircraft_profile(icao: str, callsign: str | None) -> dict:
    info = {"n_number": icao_to_n_number(icao), "country": None, "operator": None, "flight": None}
    try:
        v = int(icao, 16)
        for a, b, c in _ICAO_BLOCKS:
            if a <= v <= b:
                info["country"] = c
                break
    except ValueError:
        pass
    cs = (callsign or "").strip()
    m = re.match(r"^([A-Z]{3})(\d[0-9A-Z]*)$", cs)
    if m and AIRLINES.get(m[1]):
        info["operator"] = AIRLINES[m[1]]
        info["flight"] = f"{AIRLINES[m[1]]} flight {m[2]}"
    elif cs.startswith("N") and info["n_number"] and cs == info["n_number"]:
        info["operator"] = "Private / general aviation (flying under its tail number)"
    return info


# ---------------------------------------------------------------- meters

METER_UNITS = {
    "electric": "Electric meters usually report kWh on the register (some multiply by 10 or 100).",
    "gas": "Gas meters usually report cubic feet (often ×100 ft³ = CCF) on the register.",
    "water": "Water meters usually report gallons or cubic feet (often ×10).",
}

# ---------------------------------------------------------------- APRS


_APRS_POS = re.compile(r"(\d{2})(\d{2}\.\d{2})([NS])(.)(\d{3})(\d{2}\.\d{2})([EW])(.)")
_APRS_WX = re.compile(r"^(\d{3}|\.{3})/(\d{3}|\.{3})((?:[gtrpPhbLls]-?[\d.]+)*)")
_APRS_WX_TOK = re.compile(r"([gtrpPhbLls])(-?\d+)")


def aprs_weather(text: str) -> dict | None:
    """Decode APRS weather fields ('219/017g025t025r000p000P000h75b10248') into readable units."""
    m = _APRS_WX.match(text or "")
    if not m or not m[3]:
        return None
    wx = {}
    if m[1].isdigit():
        wx["wind_dir_deg"] = int(m[1])
    if m[2].isdigit():
        wx["wind_mph"] = int(m[2])
    for k, v in _APRS_WX_TOK.findall(m[3]):
        v = int(v)
        if k == "g": wx["gust_mph"] = v
        elif k == "t": wx["temp_F"] = v
        elif k == "r": wx["rain_1h_in"] = v / 100
        elif k == "p": wx["rain_24h_in"] = v / 100
        elif k == "P": wx["rain_since_midnight_in"] = v / 100
        elif k == "h": wx["humidity"] = 100 if v == 0 else v
        elif k == "b": wx["pressure_hPa"] = v / 10
        elif k in "Ll": wx["luminosity_wm2"] = v + (1000 if k == "l" else 0)
    return wx or None


def aprs_details(data: dict) -> dict:
    """Turn a direwolf packet (payload + its decoded description line) into plain fields."""
    desc = data.get("description") or ""
    if desc.startswith(("Didn't", "Invalid", "Warning")):
        desc = ""
    payload = data.get("payload") or ""
    parts = [x.strip() for x in desc.split(", ")] if desc else []
    out = {"packet_type": parts[0] if parts else None}
    if parts and parts[0].startswith(("Position", "Weather", "Item")):
        out["symbol"] = parts[1] if len(parts) > 1 else None
        out["equipment"] = parts[2] if len(parts) > 2 and "UNKNOWN" not in parts[2] else None
        if len(parts) > 3:
            out["station_info"] = ", ".join(parts[3:])
    elif parts and parts[0] == "MIC-E":
        out["packet_type"] = "Position (Mic-E, compressed by the radio)"
        out["symbol"] = parts[1] if len(parts) > 1 else None
        out["equipment"] = parts[2] if len(parts) > 2 and "UNKNOWN" not in parts[2] else None
        if len(parts) > 3 and not parts[3].startswith("Custom"):
            out["status"] = parts[3]
    elif parts and parts[0] == "Object":
        out["object_name"] = parts[1].strip('"') if len(parts) > 1 else None
        out["symbol"] = parts[2] if len(parts) > 2 else None
        out["equipment"] = parts[3] if len(parts) > 3 and "UNKNOWN" not in parts[3] else None
    elif parts and parts[0] == "Status Report":
        out["equipment"] = parts[1] if len(parts) > 1 and "UNKNOWN" not in parts[1] else None
    elif parts and parts[0].startswith("APRS Message"):
        out["packet_type"] = "Message"
        out["equipment"] = parts[-1] if len(parts) > 1 and not parts[-1].startswith(("from", "to", "number")) else None
    if out.get("symbol"):
        sym = out["symbol"].split("<=")[0].strip()
        low = sym.lower()
        if "igate" in low and "digi" in low:
            sym = "Digipeater + iGate"
        elif "digi" in low:
            sym = "Digipeater (relay)"
        elif "igate" in low:
            sym = "iGate (radio ↔ internet gateway)"
        out["symbol"] = sym
    comment = payload
    m = _APRS_POS.search(payload)
    if payload.startswith("}"):  # third-party: a packet from the internet re-broadcast on RF by this station
        out["relayed"] = payload[1:].split(">", 1)[0]
        out.pop("symbol", None)  # direwolf describes the inner packet, not this station
        out.pop("equipment", None)
        comment = ""
    elif payload[:1] in "'`\x1c\x1d" or out.get("symbol") == "MIC-E":
        comment = ""  # Mic-E: position packed into the destination field; the rest is binary
    elif payload[:1] == ">":
        comment = payload[1:]
    elif m:
        out["symbol_code"] = m[4] + m[8]
        comment = payload[m.end():]
    elif payload[:1] in "!=@/":
        body = payload[8:] if payload[:1] in "@/" else payload[1:]
        if len(body) >= 13 and not body[0].isdigit():  # compressed position: 13 bytes
            out["symbol_code"] = body[0] + body[9]
            comment = body[13:]
    comment = re.sub(r"<0x[0-9a-f]{2}>", " ", comment)
    wx = aprs_weather(comment)
    if wx:
        out["weather"] = wx
        comment = _APRS_WX.sub("", comment, count=1)
    alt = re.search(r"/A=(-?\d{6})", comment)
    if alt:
        out["altitude_ft"] = int(alt[1])
        comment = comment.replace(alt[0], "")
    comment = re.sub(r"(?i)phg\d{4}|<0x0d>|^\d{3}/\d{3}", "", comment)
    # digipeater path advertisements: W2,UTn  SSn-N  WIDEn-N  IDn-N
    comment = re.sub(r"\b(?:W\d|WIDE\d?(?:-\d)?|WIDEn-N|S+n-N|[A-Z]{2,3}n(?:-N)?)\b,?", "", comment)
    comment = re.sub(r"\s{2,}", " ", comment).strip(" /,")
    if wx and len(comment) <= 5:
        comment = ""  # trailing weather-software tag such as 'TU2k' or 'eMB3'
    if comment and len(comment) > 1 and not re.fullmatch(r"[\W\d]+", comment):
        out["comment"] = comment[:160]
    return {k: v for k, v in out.items() if v not in (None, "")}


def aprs_summary(callsign: str, det: dict) -> str:
    bits = [callsign]
    if det.get("object_name"):
        bits.append(f"object {det['object_name']}")
    if det.get("symbol"):
        bits.append(det["symbol"])
    elif det.get("packet_type"):
        bits.append(det["packet_type"])
    wx = det.get("weather")
    if wx:
        w = []
        if "temp_F" in wx: w.append(f"{wx['temp_F']}°F")
        if "wind_mph" in wx: w.append(f"wind {wx['wind_mph']} mph" + (f" from {wx['wind_dir_deg']}°" if "wind_dir_deg" in wx else ""))
        if "humidity" in wx: w.append(f"{wx['humidity']}% RH")
        if "pressure_hPa" in wx: w.append(f"{wx['pressure_hPa']:.1f} hPa")
        bits.append(" ".join(w))
    if det.get("comment"):
        bits.append(det["comment"][:70])
    if det.get("status"):
        bits.append(det["status"])
    if det.get("relayed"):
        bits.append(f"relaying {det['relayed']} from the internet")
    return " · ".join(bits)


def aprs_category(desc: str | None, payload: str = "", det: dict | None = None) -> str:
    t = (desc or "").lower()
    det = det or {}
    if det.get("relayed"):
        return "aprs_infra"
    if det.get("object_name") and (re.match(r"\d{3}\.\d", det["object_name"]) or "repeater" in t):
        return "aprs_object"
    if det.get("weather") or (det.get("symbol_code") or "").endswith("_"):
        return "aprs_weather"
    if "weather" in t or payload[:1] == "_":
        return "aprs_weather"
    if any(w in t for w in ("digipeater", "digi", "igate", "i-gate", "gateway", "repeater")):
        return "aprs_infra"
    if any(w in t for w in ("house", "home", "qth")):
        return "aprs_fixed"
    if any(w in t for w in ("car", "truck", "van", "jeep", "motorcycle", "rv", "bike", "suv", "bus",
                            "aircraft", "boat", "ship", "runner", "jogger", " ht ", "ht (", "handheld")):
        return "aprs_mobile"
    if any(w in t for w in ("house", "home", "station", "qth")):
        return "aprs_fixed"
    return "aprs_other"


# ---------------------------------------------------------------- the entry points


def classify(kind: str, model: str | None, data: dict) -> dict:
    """Short profile for a device: category, label, icon, title and description. Cheap enough for lists."""
    data = data or {}
    cat, title, proto_desc, extra = "other", model or kind, None, {}
    if kind == "ism":
        proto = data.get("protocol")
        if proto is not None:
            try:
                proto_desc = rtl433_protocols().get(int(proto))
            except (TypeError, ValueError):
                pass
        # Evidence order: the model name, then the fields actually sent, then the protocol family
        # description (which often lists every model in a family, e.g. Acurite's includes "lightning").
        cat = (_rule_category(model or "") or _field_category(data)
               or _rule_category(proto_desc or "") or "other")
        title = (model or "Unknown").replace("-", " ")
    elif kind == "meter":
        cat = "utility_meter"
        commodity = (data.get("meter") or {}).get("commodity") or next(
            (c for c in ("electric", "gas", "water") if c in (model or "").lower()), None)
        title = f"{commodity.title()} meter" if commodity else "Utility meter"
        extra["commodity"] = commodity
        extra["units_note"] = METER_UNITS.get(commodity)
    elif kind == "adsb":
        cat = "aircraft"
        icao = (data.get("icao") or "").upper()
        ap = aircraft_profile(icao, data.get("callsign"))
        extra.update(ap)
        title = ap["flight"] or data.get("callsign") or ap["n_number"] or f"Aircraft {icao}"
    elif kind == "aprs":
        det = aprs_details(data)
        cat = aprs_category(data.get("description"), data.get("payload") or "", det)
        title = data.get("callsign") or model or "APRS station"
        extra = {"aprs": det}
    label, icon, desc = CATEGORIES.get(cat, CATEGORIES["other"])
    return {"category": cat, "category_label": label, "icon": icon, "title": title,
            "description": desc, "protocol_desc": proto_desc, **extra}


def proximity(snr: float | None, kind: str) -> dict | None:
    """Rough guess from SNR (rtl_433/ism only; others report no level)."""
    if snr is None or kind != "ism":
        return None
    if snr >= 22:
        return {"level": "near", "label": "Very strong: probably on your property or next door"}
    if snr >= 14:
        return {"level": "mid", "label": "Moderate: likely within a house or two"}
    return {"level": "far", "label": "Weak: further down the street, or blocked by walls"}


# ---------------------------------------------------------------- utility meters (both decoders)

# rtl_433 model -> ERT message type
RTL433_METER_MODELS = {"ERT-SCM": "SCM", "SCMplus": "SCM+", "IDM": "IDM", "NETIDM": "NetIDM",
                       "Neptune-R900": "R900", "ERT-IDM": "IDM"}


def ert_commodity(ert_type) -> str | None:
    """ERT type → commodity, by its low 4 bits (same rule rtl_433 uses)."""
    try:
        t = int(ert_type, 16) if isinstance(ert_type, str) else int(ert_type)
    except (TypeError, ValueError):
        return None
    t &= 0x0F
    if t in (4, 5, 7, 8):
        return "electric"
    if t in (0, 1, 2, 9, 12):
        return "gas"
    if t in (3, 11, 13):
        return "water"
    return None


def normalize_meter(msg_type: str, m: dict) -> dict:
    """Common view of a meter message from rtlamr's Message dict or an rtl_433 record.

    -> {serial, commodity, reading, msg_type, intervals}
    """
    g = lambda *ks: next((m[k] for k in ks if m.get(k) is not None), None)  # noqa: E731
    if msg_type == "SCM":
        serial, ert, reading = g("ID", "id"), g("Type", "ert_type"), g("Consumption", "consumption_data")
    elif msg_type == "SCM+":
        serial, ert, reading = g("EndpointID", "id"), g("EndpointType"), g("Consumption")
    elif msg_type in ("IDM", "NetIDM"):
        serial, ert = g("ERTSerialNumber", "id"), g("ERTType")
        # NetIDM is the same packet read as a net-metering (solar) layout; its "reading" is only
        # meaningful for net meters, so don't treat it as the register value.
        reading = g("LastConsumptionCount") if msg_type == "IDM" else None
    elif msg_type == "R900":
        serial, ert, reading = g("ID", "id"), 11, g("Consumption", "consumption")
    else:
        serial, ert, reading = g("ID", "id"), None, g("Consumption", "consumption")
    commodity = ert_commodity(ert) if msg_type != "R900" else "water"
    mt = (m.get("MeterType") or "").lower()
    if mt in ("electric", "gas", "water"):
        commodity = mt
    intervals = m.get("DifferentialConsumptionIntervals") if msg_type == "IDM" else None
    suspect = None
    # Residential registers are at most 7–8 digits; a 9–10 digit IDM value (seen on ERT type 24 modules)
    # means the packet uses another layout (NetIDM-style) and the fields are misread.
    if isinstance(reading, (int, float)) and reading > 99_999_999:
        suspect = "Reading looks garbled: this module probably uses a different (net-metering) packet layout."
        reading, intervals = None, None
    return {"serial": serial, "commodity": commodity, "reading": reading, "msg_type": msg_type,
            "ert_type": ert, "intervals": intervals if isinstance(intervals, list) else None,
            "suspect": suspect}


def meter_summary(n: dict) -> str:
    what = f"{(n['commodity'] or 'utility').title()} meter #{n['serial']}"
    if n["reading"] is not None:
        what += f" · reading {n['reading']:,}"
    return what + f" · {n['msg_type']}"


# ---------------------------------------------------------------- tire sensors → vehicles

TPMS_MAKES = {
    "Toyota": "Toyota / Lexus (Denso sensor)",
    "PMV-107J": "Pacific PMV-107J: Toyota, Lexus, Subaru, Mazda",
    "Schrader": "Schrader: GM, Ford, Chrysler, Nissan and many others",
    "Schrader-EG53MA4": "Schrader EG53MA4: Chevrolet / GMC / Saab",
    "Schrader-SMD3MA4": "Schrader SMD3MA4: Subaru / Infiniti / Nissan / Renault",
    "Ford": "Ford / Lincoln", "Citroen": "Citroën / Peugeot", "Renault": "Renault / Dacia",
    "Hyundai-VDO": "Hyundai / Kia (VDO sensor)", "Hyundai-Elantra": "Hyundai Elantra", "Kia": "Kia",
    "BMW": "BMW / Mini", "Porsche": "Porsche", "Abarth-124Spider": "Fiat 124 / Abarth", "Jansite": "Jansite (aftermarket)",
    "Jansite-Solar": "Jansite solar (aftermarket)", "Truck": "Truck / trailer TPMS", "Steelmate": "Steelmate (aftermarket)",
    "Nissan": "Nissan", "Mazda": "Mazda", "Subaru": "Subaru", "Honda": "Honda / Acura", "Tesla": "Tesla",
}


def tire_psi(d: dict) -> float | None:
    if d.get("pressure_PSI") is not None:
        return round(float(d["pressure_PSI"]), 1)
    if d.get("pressure_kPa") is not None:
        return round(float(d["pressure_kPa"]) / 6.89476, 1)
    if d.get("pressure_bar") is not None:
        return round(float(d["pressure_bar"]) * 14.5038, 1)
    return None


def _hexid(v) -> int | None:
    try:
        return int(str(v), 16)
    except ValueError:
        return None


def group_vehicles(tpms_devices: list[dict], id_window=0x20000) -> list[dict]:
    """Cluster tire sensors into vehicles: same model and near-sequential IDs (sensors for one car
    come from one production batch). Input: Device dicts (kind ism, TPMS)."""
    by_model: dict[str, list] = {}
    for d in tpms_devices:
        by_model.setdefault(d["model"], []).append(d)
    vehicles = []
    for model, devs in by_model.items():
        devs.sort(key=lambda d: (_hexid(d["last_data"].get("id")) is None, _hexid(d["last_data"].get("id")) or 0))
        cluster: list = []
        for d in devs:
            hid = _hexid(d["last_data"].get("id"))
            prev = _hexid(cluster[-1]["last_data"].get("id")) if cluster else None
            if cluster and (hid is None or prev is None or hid - prev > id_window or len(cluster) >= 5):
                vehicles.append(_vehicle(model, cluster))
                cluster = []
            cluster.append(d)
        if cluster:
            vehicles.append(_vehicle(model, cluster))
    vehicles.sort(key=lambda v: v["last_seen"], reverse=True)
    return vehicles


def _vehicle(model: str, sensors: list[dict]) -> dict:
    tires = []
    for d in sensors:
        ld = d["last_data"]
        psi = tire_psi(ld)
        tires.append({"key": d["key"], "id": ld.get("id"), "psi": psi, "temperature_C": ld.get("temperature_C"),
                      "battery_ok": ld.get("battery_ok"), "last_seen": d["last_seen"], "count": d["count"],
                      "low": psi is not None and 5 < psi < 25})
    # a visit = a burst of transmissions; bursts more than 10 min apart are separate visits
    ep = sorted(e for d in sensors for e in d.get("_epochs") or [])
    sightings = (1 + sum(1 for a, b in zip(ep, ep[1:]) if b - a > 600)) if ep else 1
    return {"vehicle_id": f"{model}:{min(str(t['id']) for t in tires)}", "model": model,
            "make_hint": TPMS_MAKES.get(model, model), "tires": tires, "tires_heard": len(tires),
            "first_seen": min(d["first_seen"] for d in sensors), "last_seen": max(d["last_seen"] for d in sensors),
            "sightings": sightings, "low_tire": any(t["low"] for t in tires),
            "verdict": ("Heard repeatedly: probably parked or living nearby" if sightings >= 3
                        else "Heard twice: a neighbour, or a regular on this road" if sightings == 2
                        else "Heard once: probably passing traffic")}


# ---------------------------------------------------------------- what is on this frequency?
# US channel plans. Sweep bins are 25–100 kHz wide, so "exact" matches allow a few tens of kHz.

ATSC_PILOT_MHZ = 0.309441  # an ATSC 1.0 digital TV signal has a pilot carrier 309 kHz above its channel edge


def tv_channel(f_mhz: float):
    """RF channel number and lower edge (MHz) for a US TV frequency, or None."""
    if 54 <= f_mhz < 72:
        n = 2 + int((f_mhz - 54) // 6); return n, 54 + 6 * (n - 2)
    if 76 <= f_mhz < 88:
        n = 5 + int((f_mhz - 76) // 6); return n, 76 + 6 * (n - 5)
    if 174 <= f_mhz < 216:
        n = 7 + int((f_mhz - 174) // 6); return n, 174 + 6 * (n - 7)
    if 470 <= f_mhz < 608:
        n = 14 + int((f_mhz - 470) // 6); return n, 470 + 6 * (n - 14)
    return None


NOAA_WX = {162.550: 1, 162.400: 2, 162.475: 3, 162.425: 4, 162.450: 5, 162.500: 6, 162.525: 7}
MURS = {151.820: 1, 151.880: 2, 151.940: 3, 154.570: 4, 154.600: 5}
FRS = {**{round(462.5625 + 0.025 * i, 4): i + 1 for i in range(7)},
       **{round(467.5625 + 0.025 * i, 4): i + 8 for i in range(7)},
       **{round(462.5500 + 0.025 * i, 4): i + 15 for i in range(8)}}
CELL_BANDS = [  # (lo, hi, title, detail)
    (617, 652, "LTE/5G band 71 tower (600 MHz)", "T-Mobile's long-range 600 MHz layer: a cell tower's downlink."),
    (663, 698, "LTE/5G band 71 phones (600 MHz uplink)", "Phones transmitting to a band 71 tower."),
    (729, 746, "LTE band 12/17 tower (700 MHz)", "Lower-700 MHz LTE downlink (AT&T, T-Mobile, regional carriers)."),
    (746, 756, "LTE band 13 tower (Verizon 700 MHz)", "Verizon's 700 MHz LTE downlink."),
    (758, 768, "LTE band 14 tower (FirstNet)", "The public-safety LTE network run by AT&T."),
    (769, 775, "700 MHz public-safety narrowband", "State and local P25 radio systems (digital, often encrypted)."),
    (777, 787, "LTE band 13 phones (uplink)", "Phones talking to Verizon 700 MHz towers."),
    (788, 798, "LTE band 14 phones (uplink)", "FirstNet devices transmitting."),
    (799, 805, "700 MHz public-safety narrowband", "P25 mobile/portable side."),
    (869, 894, "Cellular 850 tower (band 5)", "Cell tower downlink: LTE/5G, digital."),
    (824, 849, "Cellular 850 phones (band 5 uplink)", "Phones transmitting to towers."),
]


def identify_freq(freq_hz: float, precise: bool = False) -> dict | None:
    """Best guess at what transmits on this frequency (US band plan + channel plans).
    precise=True when freq_hz came from a fine FFT (scanner), so narrow channel plans can be matched.
    Returns {title, detail, confidence: exact|likely|band} or None."""
    f = freq_hz / 1e6
    tol = 0.006 if precise else 0.04

    def hit(title, detail, conf="exact"):
        return {"title": title, "detail": detail, "confidence": conf}

    def near(table):
        k = min(table, key=lambda x: abs(x - f))
        return (k, table[k]) if abs(k - f) <= tol else (None, None)

    # broadcast FM: US stations sit on odd tenths 88.1–107.9
    if 87.9 <= f <= 108.0:
        st = round((f - 0.1) / 0.2) * 0.2 + 0.1
        if abs(st - f) <= 0.09:
            return hit(f"FM radio station {st:.1f}", "A broadcast FM station; tune with WFM to listen. HD Radio stations "
                       "also show digital sidebands ±130–200 kHz either side of the carrier.")
    # digital TV
    ch = tv_channel(f)
    if ch:
        n, edge = ch
        if abs(f - (edge + ATSC_PILOT_MHZ)) <= max(tol, 0.03):
            return hit(f"Digital TV station, RF channel {n}",
                       f"The ATSC pilot carrier of a TV broadcast occupying {edge:.0f}–{edge + 6:.0f} MHz. The channel "
                       "number on your TV (virtual channel) is usually different from the RF channel.")
        return hit(f"Inside TV channel {n} ({edge:.0f}–{edge + 6:.0f} MHz)",
                   "Part of a 6 MHz digital TV broadcast; it looks like a flat-topped block on the waterfall.", "likely")
    # NOAA weather radio, AIS, marine, rail, MURS
    k, wx = near(NOAA_WX)
    if wx:
        return hit(f"NOAA Weather Radio (WX{wx}, {k:.3f})", "Continuous National Weather Service broadcast: "
                   "forecasts and alerts in a synthesized voice. Tune with NFM.")
    for a, ch_ in ((161.975, "AIS 1"), (162.025, "AIS 2")):
        if abs(f - a) <= tol:
            return hit(f"Ship tracking ({ch_})", "AIS: ships broadcasting position and identity (9600 baud GMSK). "
                       "Only heard near navigable water.")
    if 156.0 <= f <= 157.45:
        if abs(f - 156.8) <= tol:
            return hit("Marine channel 16", "International distress and calling channel.")
        return hit("Marine VHF", "Boat and harbour voice radio (NFM).", "likely")
    if 159.81 <= f <= 161.565 + 0.0075:
        aar = round((f - 159.81) / 0.015) + 10
        return hit(f"Railroad radio (AAR ch. {aar})" if precise else "Railroad radio",
                   "Train crews, dispatchers and wayside detectors (NFM voice; some digital).", "likely")
    k, m = near(MURS)
    if m:
        return hit(f"MURS channel {m}", "License-free business/personal VHF radio (also wireless driveway alarms).")
    # aviation
    if 108 <= f < 118:
        return hit("Aviation navigation beacon", "VOR (en-route navigation) or ILS localizer: a constant AM tone with Morse ID.", "likely")
    if 118 <= f < 137:
        return hit("Air traffic / pilot voice", "AM voice: tower, approach, ATIS (looping weather recording) or pilots. "
                   "A constant signal here is usually an ATIS or AWOS broadcast.", "likely")
    if abs(f - 1090) <= 1:
        return hit("ADS-B / Mode S", "Aircraft transponders. Use the ADS-B mission to decode them.")
    if abs(f - 978) <= 0.5:
        return hit("UAT (978 MHz ADS-B)", "Small aircraft position reports and FIS-B weather uplinks.")
    # amateur radio
    if 144 <= f < 148:
        if abs(f - 144.39) <= tol:
            return hit("APRS (144.390)", "Ham packet beacons: positions, weather, messages. Use the APRS mission.")
        if abs(f - 146.52) <= tol:
            return hit("2m national simplex (146.520)", "Ham FM calling frequency.")
        if 145.1 <= f <= 145.5 or 146.61 <= f <= 147.39:
            return hit("2m ham repeater output", "An FM repeater on a hilltop; often has a periodic Morse or voice ID.", "likely")
        return hit("2m amateur radio", "Ham VHF band.", "band")
    if 420 <= f < 450:
        if 442 <= f <= 445 or 447 <= f <= 450:
            return hit("70cm ham repeater output", "UHF FM or digital-voice (DMR, P25, Fusion, D-STAR) repeater.", "likely")
        return hit("70cm amateur radio", "Ham UHF band.", "band")
    # FRS/GMRS (only meaningful at fine resolution)
    if precise:
        k, n = near(FRS)
        if n:
            return hit(f"FRS/GMRS channel {n}", "Family walkie-talkies; 15–22 also host GMRS repeaters.")
    # public safety / business trunking
    if 851 <= f < 869:
        return hit("800 MHz trunked radio site", "Police/fire/county trunked radio. A signal that never goes quiet is the "
                   "site's control channel; voice channels come and go.", "likely")
    if 806 <= f < 824:
        return hit("800 MHz radios (mobile side)", "Handhelds and vehicles talking to a trunked site.", "likely")
    for lo, hi, title, detail in CELL_BANDS:
        if lo <= f < hi:
            return hit(title, detail, "likely")
    if 929 <= f < 932:
        return hit("Paging transmitter", "Pager network. AETHER deliberately does not decode pagers: they carry personal and medical information.", "likely")
    if 932 <= f < 935 or 941 <= f < 944:
        return hit("Fixed point-to-point link", "Utility/telemetry links.", "likely")
    if 935 <= f < 940:
        return hit("900 MHz private broadband / SMR", "Utility private LTE (e.g. Anterix) or business trunking.", "likely")
    if 902 <= f < 928:
        if 911.5 <= f <= 921.5:
            return hit("915 MHz ISM: meters & sensors", "Frequency-hopping utility meters (ERT), LoRa, wireless sensors. "
                       "Use the Utility Meters mission.", "likely")
        return hit("915 MHz ISM", "Unlicensed devices: meters, LoRa, cordless gear.", "band")
    if 433.05 <= f <= 434.79:
        return hit("433 MHz ISM device", "Weather stations, remotes, sensors: run Device Sniffer on 433.92.", "likely")
    if 314 <= f <= 316:
        return hit("315 MHz device", "Car key fobs, tire sensors (TPMS), garage remotes.", "likely")
    if abs(f - 1575.42) <= 1.5:
        return hit("GPS L1", "Satellite navigation, below the noise floor; a visible bump means a strong local source.", "likely")
    if 225 <= f < 400 and not (300 <= f < 320):
        return hit("Military / federal UHF", "Military aviation and federal users. Often AM voice or encrypted digital.", "band")
    return None
