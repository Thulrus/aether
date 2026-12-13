// Band plan + points of interest for the spectrum explorer.
// Loads /api/bands and /api/poi (API-v2 §7); falls back to a built-in US list if the backend
// doesn't serve them yet.
import { get } from '../../api.js';

export const CATEGORIES = {
  broadcast: { name: 'Broadcast', color: '#c38bff' },
  aviation: { name: 'Aviation', color: '#2de2ff' },
  weather: { name: 'Weather', color: '#39ff9f' },
  amateur: { name: 'Amateur (ham)', color: '#ffd166' },
  public: { name: 'Public safety / business', color: '#ff8c42' },
  devices: { name: 'Devices / ISM', color: '#ff5fa2' },
  cellular: { name: 'Cellular', color: '#6d8a83' },
  satellite: { name: 'Satellite', color: '#7aa2ff' },
  other: { name: 'Other', color: '#4f6660' },
};
export const CATEGORY_ORDER = ['broadcast', 'aviation', 'weather', 'amateur', 'public', 'devices', 'cellular', 'satellite', 'other'];
export const catColor = (c) => (CATEGORIES[c] || CATEGORIES.other).color;
export const catName = (c) => (CATEGORIES[c] || CATEGORIES.other).name;

const M = 1e6;
const b = (lo, hi, label, category, description, demod = 'off', bandwidth_hz = 12500, mission) =>
  ({ lo_hz: lo * M, hi_hz: hi * M, label, category, description, demod, bandwidth_hz, ...(mission ? { mission } : {}) });

const FALLBACK_BANDS = [
  b(26.965, 27.405, 'CB radio', 'other', 'Citizens band truckers and hobbyists; AM voice.', 'am', 10000),
  b(28, 29.7, '10m amateur', 'amateur', 'Ham radio; mostly SSB/CW, some FM near 29.6 MHz.', 'nfm', 12500),
  b(50, 54, '6m amateur', 'amateur', 'Ham radio "magic band"; FM repeaters around 52–54 MHz.', 'nfm', 12500),
  b(88, 108, 'FM broadcast', 'broadcast', 'Commercial FM radio stations: music and talk.', 'wfm', 200000),
  b(108, 118, 'Aviation navigation', 'aviation', 'VOR/ILS beacons; morse identifiers and tones.', 'am', 10000),
  b(118, 137, 'Airband voice', 'aviation', 'Pilots and air traffic control; AM voice.', 'am', 10000),
  b(137, 138, 'Weather satellites', 'satellite', 'NOAA/Meteor satellite image downlinks during passes.', 'wfm', 40000),
  b(144, 148, '2m amateur', 'amateur', 'Ham radio voice on FM repeaters and simplex; APRS packets at 144.39.', 'nfm', 12500),
  b(150.8, 156, 'VHF public / business', 'public', 'Business, utilities and some public safety dispatch (often digital).', 'nfm', 12500),
  b(156, 162.025, 'Marine VHF / rail', 'public', 'Ship-to-ship (ch16 = 156.8) and railroad radio; FM voice.', 'nfm', 12500),
  b(162.4, 162.55, 'NOAA weather radio', 'weather', 'Continuous automated weather broadcasts, 24/7.', 'nfm', 12500),
  b(174, 216, 'VHF TV', 'broadcast', 'Digital TV (ATSC); wide flat-topped signals, nothing to hear.', 'off', 200000),
  b(225, 400, 'Military aviation', 'aviation', 'Military air-to-ground (AM); sparse.', 'am', 10000),
  b(300, 320, '315 MHz devices', 'devices', 'Car key fobs and tire-pressure sensors; short bursts. Use Device Sniffer.', 'off', 12500, 'ism'),
  b(420, 450, '70cm amateur', 'amateur', 'Ham radio FM repeaters and simplex.', 'nfm', 12500),
  b(433.05, 434.79, '433 MHz ISM', 'devices', 'Weather sensors, remotes, doorbells; short data bursts. Use Device Sniffer.', 'off', 12500, 'ism'),
  b(450, 462.5375, 'UHF public / business', 'public', 'Business, transit and public safety; FM or digital.', 'nfm', 12500),
  b(462.5375, 462.7375, 'FRS / GMRS', 'public', 'Walkie-talkies: families, hunters, events. FM voice.', 'nfm', 12500),
  b(462.7375, 467.5375, 'UHF business', 'public', 'Business radio, utilities, schools, security. Analog FM and digital.', 'nfm', 12500),
  b(467.5375, 467.7375, 'FRS / GMRS (handheld side)', 'public', 'FRS channels 8–14 and GMRS repeater inputs.', 'nfm', 12500),
  b(470, 608, 'UHF TV', 'broadcast', 'Digital TV stations; wide flat-topped blocks.', 'off', 200000),
  b(608, 698, '600 MHz cellular', 'cellular', 'LTE/5G phone traffic; encrypted digital.', 'off', 200000),
  b(698, 806, '700 MHz cellular / FirstNet', 'cellular', 'LTE cellular and public safety broadband; encrypted.', 'off', 200000),
  b(806, 824, '800 MHz trunked radio', 'public', 'Trunked public safety/business radio (often P25 digital).', 'nfm', 12500),
  b(824, 849, 'Cellular uplink', 'cellular', 'Phones talking to towers; encrypted digital.', 'off', 200000),
  b(851, 869, '800 MHz trunked radio', 'public', 'Trunked public safety/business radio (often P25 digital).', 'nfm', 12500),
  b(869, 894, 'Cellular downlink', 'cellular', 'Cell towers; constant wideband digital.', 'off', 200000),
  b(902, 928, '915 MHz ISM', 'devices', 'Smart meters, LoRa, sensors; hopping bursts. Try Utility Meters / Device Sniffer.', 'off', 12500, 'meters'),
  b(929, 932, 'Paging', 'other', 'Pager transmitters (POCSAG/FLEX); digital data bursts.', 'off', 12500),
  b(1089, 1091, 'ADS-B / Mode S', 'aviation', 'Aircraft transponder replies. Use Aircraft Tracker.', 'off', 12500, 'adsb'),
  b(1240, 1300, '23cm amateur', 'amateur', 'Ham radio microwave; ATV and FM.', 'nfm', 12500),
  b(1525, 1559, 'L-band satellite', 'satellite', 'Inmarsat downlinks; digital.', 'off', 12500),
  b(1559, 1610, 'GNSS', 'satellite', 'GPS/Galileo/GLONASS; below the noise floor.', 'off', 12500),
];

const p = (name, mhz, demod, bandwidth_hz, category, description) =>
  ({ name, freq_hz: Math.round(mhz * M), demod, bandwidth_hz, category, description });

const FALLBACK_POI = [
  p('NOAA Weather 162.550', 162.55, 'nfm', 12500, 'weather', 'Automated weather broadcast, always on.'),
  p('NOAA Weather 162.400', 162.4, 'nfm', 12500, 'weather', 'Another NOAA channel; one of the seven is usually loud.'),
  p('FM radio 98.1', 98.1, 'wfm', 200000, 'broadcast', 'Pick any strong FM station; easy first listen.'),
  p('Airband 121.5 guard', 121.5, 'am', 10000, 'aviation', 'Aviation emergency channel; usually quiet.'),
  p('APRS 144.390', 144.39, 'nfm', 12500, 'amateur', 'Ham packet bursts that sound like modem chirps.'),
  p('2m calling 146.520', 146.52, 'nfm', 12500, 'amateur', 'National simplex calling frequency.'),
  p('Marine ch16 156.800', 156.8, 'nfm', 12500, 'public', 'Marine distress and calling.'),
  p('GMRS/FRS ch1 462.5625', 462.5625, 'nfm', 12500, 'public', 'Walkie-talkies; busy on weekends.'),
  p('433.92 device bursts', 433.92, 'off', 12500, 'devices', 'Watch sensor bursts flash across the waterfall.'),
  p('915 MHz ISM', 915, 'off', 12500, 'devices', 'Smart-meter hopping bursts sparkle here.'),
];

export const bands = { list: FALLBACK_BANDS, poi: FALLBACK_POI, fromServer: false, loaded: false };

export async function loadBands() {
  try {
    const l = await get('/api/bands', { quiet: true });
    if (Array.isArray(l) && l.length) { bands.list = l; bands.fromServer = true; }
  } catch { /* fallback */ }
  try {
    const l = await get('/api/poi', { quiet: true });
    if (Array.isArray(l) && l.length) bands.poi = l;
  } catch { /* fallback */ }
  bands.loaded = true;
  return bands;
}

/** Narrowest band containing f (Hz), or null. */
export function bandAt(f) {
  let best = null;
  for (const x of bands.list) {
    if (f >= x.lo_hz && f < x.hi_hz && (!best || x.hi_hz - x.lo_hz < best.hi_hz - best.lo_hz)) best = x;
  }
  return best;
}

/** Bands overlapping [lo, hi], widest first (so narrow ones draw on top). */
export function bandsIn(lo, hi) {
  return bands.list.filter((x) => x.hi_hz > lo && x.lo_hz < hi)
    .sort((a, c) => (c.hi_hz - c.lo_hz) - (a.hi_hz - a.lo_hz));
}
