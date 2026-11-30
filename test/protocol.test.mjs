// Protocol unit checks.
//
// The FTMS cases marked CAPTURED use byte strings recorded from a real
// WP901F (FS-976E8E, FitShow FS-BT-C1 module, firmware 1.3.8) on 2026-11-29.
// Those are regression tests against hardware, not against my assumptions.

import {
  parseTreadmillData, decodeFeatures, decodeSpeedRange,
} from '../js/pad/ftms.js';
import { parseMeasurement, HeartRateMonitor } from '../js/heartrate.js';
import { canonicalUuid } from '../js/ble.js';
import { readFileSync, readdirSync } from 'node:fs';
import { findRefs, stampText, declaredBuild } from '../tools/versioning.mjs';
import { maxHeartRate, fatBurnZone, decideZoneSpeed, PACER } from '../js/hrzone.js';
import {
  newWalk, applyTelemetry, walkTotals, addHeartRate, summarizeWalk, isWorthSaving,
  parseActiveWalk, parseHistory, addToHistory, weekStart, weekSummary, recordsFor, RESUME_MAX_AGE_MS,
} from '../js/session.js';

let failures = 0;
const check = (name, actual, expected) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) console.log(`      expected ${e}\n      actual   ${a}`);
};

const view = (bytes) => new DataView(new Uint8Array(bytes).buffer);

console.log();
console.log('-- UUID normalisation across implementations --');
// REGRESSION: Chrome reports full lowercase UUIDs; Bluefy on iOS reports the
// short uppercase form. Comparing raw strings made the pad's own FTMS service
// read as missing on iPhone while working fine on desktop.
const FTMS = '00001826-0000-1000-8000-00805f9b34fb';
check('chrome full form', canonicalUuid(FTMS), FTMS);
check('bluefy short uppercase form', canonicalUuid('1826'), FTMS);
check('short lowercase form', canonicalUuid('1826'), FTMS);
check('uppercase full form', canonicalUuid(FTMS.toUpperCase()), FTMS);
check('the two platform forms agree', canonicalUuid('1826') === canonicalUuid(FTMS), true);
check('vendor service uppercase', canonicalUuid('FFF0'), '0000fff0-0000-1000-8000-00805f9b34fb');
check('device info uppercase', canonicalUuid('180A'), '0000180a-0000-1000-8000-00805f9b34fb');
// A 128-bit vendor UUID has no short form and must survive untouched.
check('128-bit vendor uuid', canonicalUuid('6E400001-B5A3-F393-E0A9-E50E24DCCA9E'),
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e');
const fromHex = (text) => view(text.trim().split(/\s+/).map((b) => parseInt(b, 16)));

console.log('\n-- CAPTURED: Fitness Machine Feature 0x2ACC --');
const features = decodeFeatures(fromHex('c4 56 00 00 0f 00 00 00'));
check('reports distance', features.reportsDistance, true);
check('reports heart rate', features.reportsHeartRate, true);
check('reports elapsed time', features.reportsElapsedTime, true);
check('accepts speed targets', features.canSetSpeed, true);
check('machine capabilities', features.machine, [
  'total distance', 'step count', 'resistance level',
  'expended energy', 'heart rate', 'elapsed time', 'power measurement',
]);
check('target capabilities', features.target, [
  'set speed', 'set inclination', 'set resistance', 'set power',
]);

console.log('\n-- CAPTURED: Supported Speed Range 0x2AD4 --');
const speed = decodeSpeedRange(fromHex('64 00 b0 04 0a 00'));
check('min speed', speed.min, 1);
check('max speed', speed.max, 12);
check('increment', speed.step, 0.1);

console.log('\n-- CAPTURED: Treadmill Data 0x2ACD, pad idle --');
// flags 0x058c = speed + distance + inclination + energy + heart rate + elapsed.
// The full 19-byte record must consume exactly, proving the field widths.
const idle = parseTreadmillData(
  fromHex('8c 05 00 00 00 00 00 00 00 00 00 00 00 ff ff ff 00 00 00'));
check('not truncated', idle.truncated, undefined);
check('speed', idle.speedKmh, 0);
check('distance', idle.distanceM, 0);
check('inclination', idle.inclinationPct, 0);
check('ramp angle', idle.rampAngleDeg, 0);
check('total energy', idle.energyKcal, 0);
check('energy per hour suppressed (0xffff)', idle.energyPerHour, undefined);
check('energy per minute suppressed (0xff)', idle.energyPerMin, undefined);
check('heart rate', idle.heartRate, 0);
check('elapsed', idle.elapsedSec, 0);

// Same record shape with the pad moving: offsets must not shift.
const moving = parseTreadmillData(
  fromHex('8c 05 2c 01 64 00 00 00 00 00 00 19 00 ff ff ff 50 1e 00'));
check('moving speed 3.00 km/h', moving.speedKmh, 3);
check('moving distance 100 m', moving.distanceM, 100);
check('moving energy 25 kcal', moving.energyKcal, 25);
check('moving heart rate 80', moving.heartRate, 80);
check('moving elapsed 30 s', moving.elapsedSec, 30);

console.log('\n-- FTMS edge cases (spec-derived) --');
// Bit 0 SET means speed is absent; the next field must not be misread as speed.
const noSpeed = parseTreadmillData(view([0x05, 0x00, 0xe8, 0x03, 0x00]));
check('omits absent speed', noSpeed.speedKmh, undefined);
check('reads distance after absent speed', noSpeed.distanceM, 1000);

// A truncated record must degrade to partial facts, not throw.
const short = parseTreadmillData(view([0x04, 0x04, 0x2c, 0x01, 0xe8]));
check('truncated flagged', short.truncated, true);
check('truncated keeps parsed speed', short.speedKmh, 3.0);

console.log('\n-- Heart Rate Measurement 0x2A37 (published spec) --');
check('8-bit bpm', parseMeasurement(view([0x00, 72])).bpm, 72);
check('16-bit bpm', parseMeasurement(view([0x01, 0x2c, 0x01])).bpm, 300);
check('contact state', parseMeasurement(view([0x06, 80])).contact, 'good contact');
check('rr in ms', parseMeasurement(view([0x10, 60, 0x00, 0x04, 0x00, 0x02])).rr, [1000, 500]);

const combined = parseMeasurement(view([0x19, 0x48, 0x00, 0xe8, 0x03, 0x00, 0x04]));
check('combined bpm', combined.bpm, 72);
check('combined energy', combined.energyKJ, 1000);
check('combined rr', combined.rr, [1000]);

console.log();
console.log('-- Heart-rate connect lifecycle (fake devices) --');

// A minimal stand-in for a Web Bluetooth device, enough to drive connect().
function fakeChar() {
  const listeners = new Set();
  return {
    addEventListener: (type, fn) => listeners.add(fn),
    removeEventListener: (type, fn) => listeners.delete(fn),
    async startNotifications() {},
    async stopNotifications() {},
    emit(bytes) {
      const value = new DataView(new Uint8Array(bytes).buffer);
      for (const fn of [...listeners]) fn({ target: { value } });
    },
    listenerCount: () => listeners.size,
  };
}

function fakeDevice({ services = [], dropDuringDiscovery = false }) {
  const listeners = new Set();
  const device = {
    name: 'Fake Band',
    id: 'fake',
    addEventListener: (type, fn) => listeners.add(fn),
    removeEventListener: (type, fn) => listeners.delete(fn),
    dropLink() {
      device.gatt.connected = false;
      for (const fn of [...listeners]) fn();
    },
    gatt: {
      connected: false,
      async connect() { device.gatt.connected = true; return server; },
      disconnect() { device.gatt.connected = false; },
    },
  };
  const server = {
    async getPrimaryServices() {
      if (dropDuringDiscovery) {
        device.dropLink();
        throw new Error('GATT Server is disconnected. Cannot retrieve services.');
      }
      return services;
    },
    async getPrimaryService(uuid) {
      const match = services.find((svc) => canonicalUuid(svc.uuid) === canonicalUuid(uuid));
      if (!match) throw new Error('No Services matching UUID found');
      return match;
    },
  };
  return device;
}

const useDevice = (device) => {
  globalThis.navigator = { bluetooth: { requestDevice: async () => device } };
};

// REGRESSION: a band that accepts the link and drops it during discovery used
// to null the device under the handshake and surface a TypeError.
{
  useDevice(fakeDevice({ dropDuringDiscovery: true }));
  const hrm = new HeartRateMonitor();
  let lost = 0;
  hrm.onDisconnect = () => { lost += 1; };
  let error = null;
  try { await hrm.connect({ anyDevice: true }); } catch (err) { error = err; }
  check('mid-handshake drop rejects', error instanceof Error, true);
  check('mid-handshake drop is not a crash', !!error && error.name !== 'TypeError', true);
  check('mid-handshake drop names the likely cause',
    !!error && /held by its own phone app/.test(error.message), true);
  check('no lost-session callback for a session never made', lost, 0);
  check('no half-connected state left behind', hrm.connected, false);
}

// Bluefy reports the service as "180D"; connect must still find it.
{
  const chr = fakeChar();
  const device = fakeDevice({
    services: [{ uuid: '180D', getCharacteristic: async () => chr }],
  });
  useDevice(device);
  const hrm = new HeartRateMonitor();
  const bpm = [];
  let lost = 0;
  hrm.onMeasurement = (reading) => bpm.push(reading.bpm);
  hrm.onDisconnect = () => { lost += 1; };
  await hrm.connect();
  check('connects when the service is reported in short form', hrm.connected, true);
  chr.emit([0x00, 72]);
  chr.emit([0x00, 75]);
  check('measurements reach the UI callback', bpm, [72, 75]);

  // Losing an established session is reported exactly once.
  device.dropLink();
  check('established session loss reported once', lost, 1);
  check('state cleared after session loss', hrm.connected, false);
}

// A device that connects fine but has no 0x180D is refused cleanly.
{
  const device = fakeDevice({ services: [{ uuid: '1800', getCharacteristic: async () => fakeChar() }] });
  useDevice(device);
  const hrm = new HeartRateMonitor();
  let error = null;
  try { await hrm.connect({ anyDevice: true }); } catch (err) { error = err; }
  check('missing 0x180D rejects with guidance', !!error && /broadcast or sharing/.test(error.message), true);
  check('missing 0x180D leaves the link closed', device.gatt.connected, false);
}

console.log();
console.log('-- Heart-rate zone maths --');
check('max HR, man of 35 (Tanaka)', maxHeartRate(35, 'male'), 184);
check('max HR, woman of 35 (Gulati)', maxHeartRate(35, 'female'), 175);
check('fat-burn zone, man of 35', fatBurnZone(35, 'male'), { max: 184, low: 110, high: 129 });
check('fat-burn zone, woman of 35', fatBurnZone(35, 'female'), { max: 175, low: 105, high: 123 });
check('fat-burn zone, man of 60', fatBurnZone(60, 'male'), { max: 166, low: 100, high: 116 });
// x.5 maxima (odd multiples of 5 for men) must round up on exact arithmetic.
check('max HR, man of 45 (176.5 rounds up)', maxHeartRate(45, 'male'), 177);
check('max HR, man of 55 (169.5 rounds up)', maxHeartRate(55, 'male'), 170);

console.log();
console.log('-- Heart-rate zone pacing decisions --');
// n readings one second apart, the newest at `now`.
const series = (bpms, now, extra = {}) =>
  bpms.map((bpm, i) => ({ at: now - (bpms.length - 1 - i) * 1000, bpm, ...extra }));
const NOW = 1_000_000;
const base = {
  now: NOW, lastChangeAt: -Infinity, target: 5.0, minSpeed: 1.0, maxSpeed: 12.0,
  low: 110, high: 129, beltRunning: true,
};
const ten = (bpm) => Array(10).fill(bpm);
const decide = (overrides) => decideZoneSpeed({ ...base, ...overrides });

check('belt stopped: never acts',
  decide({ beltRunning: false, readings: series(ten(150), NOW) }), { action: 'none', status: 'idle' });
check('no readings: pauses', decide({ readings: [] }), { action: 'none', status: 'paused' });
check('signal gone 9 s after high values: pauses',
  decide({ readings: series(ten(150), NOW - 9000) }).status, 'paused');
check('signal gone 9 s after LOW values: never speeds up',
  decide({ readings: series(ten(90), NOW - 9000) }).action, 'none');
check('in range: holds', decide({ readings: series(ten(120), NOW) }),
  { action: 'none', status: 'in-range', bpm: 120 });
check('zone edges count as in range',
  [decide({ readings: series(ten(110), NOW) }).status, decide({ readings: series(ten(129), NOW) }).status],
  ['in-range', 'in-range']);
// The median ignores a single glitch that would drag a 5 s mean out of the zone.
check('one spike cannot move the belt',
  decide({ readings: series([...Array(9).fill(120), 180], NOW) }).status, 'in-range');
check('heart rate uses only the last 5 s',
  decide({ readings: series([...Array(5).fill(150), ...Array(5).fill(120)], NOW) }).status, 'in-range');

// Above the zone: near (under 10 bpm over) and far.
check('just above: slows 0.3', decide({ readings: series(ten(132), NOW) }),
  { action: 'slow', status: 'slowing', bpm: 132, far: false, target: 4.7 });
check('far above: slows 0.5', decide({ readings: series(ten(140), NOW) }),
  { action: 'slow', status: 'slowing', bpm: 140, far: true, target: 4.5 });
check('just above inside 30 s: waits', decide({ lastChangeAt: NOW - 20000, readings: series(ten(132), NOW) }),
  { action: 'none', status: 'waiting', bpm: 132, waitMs: 10000, far: false });
check('far above after 20 s: slows again',
  decide({ lastChangeAt: NOW - 20000, readings: series(ten(140), NOW) }).action, 'slow');
check('slowing never goes below the pad minimum',
  decide({ target: 1.2, readings: series(ten(140), NOW) }).target, 1.0);
check('above at minimum: holds and reports it', decide({ target: 1.0, readings: series(ten(140), NOW) }),
  { action: 'none', status: 'at-floor', bpm: 140 });

// Below the zone: near and far.
check('just below: speeds up 0.2', decide({ readings: series(ten(105), NOW) }),
  { action: 'speed-up', status: 'speeding', bpm: 105, far: false, target: 5.2 });
check('far below: speeds up 0.5', decide({ readings: series(ten(95), NOW) }),
  { action: 'speed-up', status: 'speeding', bpm: 95, far: true, target: 5.5 });
check('far below after 20 s: speeds up again',
  decide({ lastChangeAt: NOW - 20000, readings: series(ten(95), NOW) }).action, 'speed-up');
check('just below inside 30 s: waits',
  decide({ lastChangeAt: NOW - 25000, readings: series(ten(105), NOW) }).waitMs, 5000);
check('speed-up stops exactly at 7.5', decide({ target: 7.4, readings: series(ten(95), NOW) }).target, 7.5);
check('at 7.5: holds, never higher', decide({ target: 7.5, readings: series(ten(95), NOW) }),
  { action: 'none', status: 'at-ceiling', bpm: 95, ceiling: 7.5 });
check('set above 7.5 by hand: never raised further',
  decide({ target: 8.0, readings: series(ten(95), NOW) }).action, 'none');
check('set above 7.5 by hand, HR just high: still slowed',
  decide({ target: 8.0, readings: series(ten(132), NOW) }).target, 7.7);
check('a pad maximum below 7.5 wins',
  decide({ maxSpeed: 6.0, target: 6.0, readings: series(ten(95), NOW) }).status, 'at-ceiling');

// Untrustworthy signals never move the belt.
check('poor contact: pauses even when low',
  decide({ readings: series(ten(90), NOW, { contact: 'poor contact' }) }).status, 'paused');
check('implausible readings are ignored', decide({ readings: series(ten(250), NOW) }).status, 'paused');
check('zeros from a slipping sensor never speed it up',
  decide({ readings: series(ten(0), NOW) }).action, 'none');
check('implausible values do not skew the reading',
  decide({ readings: series([...Array(8).fill(120), 250, 0], NOW) }),
  { action: 'none', status: 'in-range', bpm: 120 });

console.log();
console.log('-- Walk sessions --');
const T0 = new Date(2026, 10, 30, 8, 39).getTime(); // Monday 30 Nov 2026, local
{
  // Pad counters start at zero with the walk.
  const walk = newWalk(T0, { distKm: 0, timeSec: 0, kcal: 0 });
  applyTelemetry(walk, { distKm: 1.24, timeSec: 1268, kcal: 86 });
  check('totals follow the pad', walkTotals(walk), { distKm: 1.24, timeSec: 1268, kcal: 86 });
}
{
  // The pad kept counting from an earlier walk: only this walk's part counts.
  const walk = newWalk(T0, { distKm: 2.0, timeSec: 1500, kcal: 100 });
  applyTelemetry(walk, { distKm: 2.5, timeSec: 1800, kcal: 125 });
  check('earlier pad counts are not credited', walkTotals(walk), { distKm: 0.5, timeSec: 300, kcal: 25 });
}
{
  // The pad reset its counters mid-walk (Stop/Start, power cycle).
  const walk = newWalk(T0, { distKm: 0, timeSec: 0, kcal: 0 });
  applyTelemetry(walk, { distKm: 1.0, timeSec: 600, kcal: 40 });
  applyTelemetry(walk, { distKm: 0.1, timeSec: 60, kcal: 4 });
  check('a pad reset banks the earlier segment', walkTotals(walk), { distKm: 1.1, timeSec: 660, kcal: 44 });
  applyTelemetry(walk, { distKm: 0.3, timeSec: 180, kcal: 12 });
  check('counting continues after the reset', walkTotals(walk), { distKm: 1.3, timeSec: 780, kcal: 52 });
}
{
  // Pad resets at Start, its old counters still showing when the walk began.
  const walk = newWalk(T0, { distKm: 3.2, timeSec: 2400, kcal: 150 });
  applyTelemetry(walk, { distKm: 0, timeSec: 0, kcal: 0 });
  applyTelemetry(walk, { distKm: 0.2, timeSec: 120, kcal: 8 });
  check('a pad that resets at Start counts from zero', walkTotals(walk), { distKm: 0.2, timeSec: 120, kcal: 8 });
}
{
  // Missing fields leave the last known value alone.
  const walk = newWalk(T0, {});
  applyTelemetry(walk, { distKm: 0.5, timeSec: 300 });
  check('a missing energy field is not read as zero', walkTotals(walk).kcal, 0);
  applyTelemetry(walk, { kcal: 20 });
  check('energy arriving later is used', walkTotals(walk), { distKm: 0.5, timeSec: 300, kcal: 20 });
}

{
  const zone = { low: 110, high: 129 };
  const walk = newWalk(T0, {});
  addHeartRate(walk, 120, T0, zone);
  addHeartRate(walk, 120, T0 + 1000, zone);
  addHeartRate(walk, 140, T0 + 2000, zone);
  addHeartRate(walk, 140, T0 + 3000, zone);
  // 120 holds for two seconds, 140 for one: (120 + 120 + 140) / 3 = 126.7.
  check('average heart rate is time-weighted', Math.round(walk.hr.weightedSum / walk.hr.weightMs), 127);
  check('time in zone counts only in-zone seconds', walk.hr.zoneMs, 2000);
  check('maximum heart rate', walk.hr.max, 140);
  addHeartRate(walk, 125, T0 + 63000, zone);
  check('a long dropout credits at most 5 s', walk.hr.weightMs, 8000);
  addHeartRate(walk, 0, T0 + 64000, zone);
  addHeartRate(walk, 125, T0 + 90000, zone);
  check('an implausible reading breaks the series', walk.hr.weightMs, 8000);
}

{
  const zone = { low: 110, high: 129 };
  const walk = newWalk(T0, { distKm: 0, timeSec: 0, kcal: 0 });
  applyTelemetry(walk, { distKm: 2.64, timeSec: 1930, kcal: 160 });
  addHeartRate(walk, 118, T0, zone);
  addHeartRate(walk, 118, T0 + 4000, zone);
  const record = summarizeWalk(walk, T0 + 1930000, zone);
  check('summary record', record, {
    id: T0, startedAt: T0, endedAt: T0 + 1930000, durationSec: 1930, distKm: 2.64, kcal: 160,
    avgHr: 118, maxHr: 118, hrSec: 4, zoneSec: 4, zone: { low: 110, high: 129 }, profile: null,
  });
  check('a real walk is saved', isWorthSaving(record), true);
  check('a 30 s test is not saved', isWorthSaving({ ...record, durationSec: 30 }), false);
  const noBand = summarizeWalk(newWalk(T0, {}), T0 + 120000, null);
  check('without a band, heart-rate fields are null', [noBand.avgHr, noBand.maxHr, noBand.zoneSec], [null, null, null]);
  check('without pad time, duration falls back to the clock', noBand.durationSec, 120);
}

{
  const walk = newWalk(T0, { distKm: 1, timeSec: 600, kcal: 40 });
  walk.hr.lastAt = T0;
  const restored = parseActiveWalk(JSON.stringify(walk), T0 + 60000);
  check('a saved walk restores', walkTotals(restored.walk), walkTotals(walk));
  check('a recent walk is not stale', restored.stale, false);
  check('heart-rate weighting restarts after a reload', restored.walk.hr.lastAt, null);
  check('a walk older than 6 h is stale',
    parseActiveWalk(JSON.stringify(walk), T0 + RESUME_MAX_AGE_MS + 1).stale, true);
  check('corrupt storage is rejected', parseActiveWalk('{not json', T0).walk, null);
  check('a wrong shape is rejected', parseActiveWalk(JSON.stringify({ version: 1, startedAt: T0 }), T0).walk, null);
  check('negative counters are rejected',
    parseActiveWalk(JSON.stringify({ ...walk, base: { distKm: -1, timeSec: 0, kcal: 0 } }), T0).walk, null);
}

{
  const rec = (startedAt, km) => ({
    id: startedAt, startedAt, endedAt: startedAt + 600000, durationSec: 600, distKm: km, kcal: 40,
    avgHr: 118, maxHr: 125, hrSec: 600, zoneSec: 420, zone: { low: 110, high: 129 },
  });
  const good = [rec(T0, 1), rec(T0 - 86400000, 2)];
  const stored = JSON.stringify([good[1], { junk: true }, good[0], { ...rec(T0 + 1, 1), distKm: -3 }]);
  check('history keeps only valid records, newest first', parseHistory(stored).map((r) => r.id), [T0, T0 - 86400000]);
  check('unreadable history is empty, not an error', parseHistory('nope'), []);
  check('adding a record with a known id replaces it',
    addToHistory(good, { ...rec(T0, 1), distKm: 1.5 }).map((r) => r.distKm), [1.5, 2]);

  check('the week starts on Monday at local midnight', weekStart(T0), new Date(2026, 10, 30).getTime());
  check('Sunday belongs to the week before',
    weekStart(new Date(2026, 10, 29, 20, 0).getTime()), new Date(2026, 10, 23).getTime());
  const week = weekSummary([rec(T0, 1.25), rec(T0 + 3600000, 2), rec(T0 - 86400000, 5)], T0 + 7200000);
  check('a walk records its profile', summarizeWalk(newWalk(T0, {}, 'aleksandra'), T0 + 60000, null).profile,
    'aleksandra');
  const mixed = [{ ...rec(T0, 1), profile: 'danilo' }, { ...rec(T0 + 5, 2), profile: 'aleksandra' }, rec(T0 + 9, 3)];
  check('history filters by profile', recordsFor(mixed, 'aleksandra', 'danilo').map((r) => r.distKm), [2]);
  check('walks from before profiles belong to the default',
    recordsFor(mixed, 'danilo', 'danilo').map((r) => r.distKm).sort(), [1, 3]);
  check('the profile survives storage',
    parseHistory(JSON.stringify(mixed)).map((r) => r.profile || null), [null, 'aleksandra', 'danilo']);
  check('this week counts only walks since Monday', week, {
    walks: 2, distKm: 3.25, durationSec: 1200, kcal: 80, zoneSec: 840, hrSec: 1200,
  });
}

console.log();
console.log('-- Every URL carries the same build id --');
// REGRESSION: a deploy once left phones running a fresh app.js against an old
// cached js/session.js; the missing export stopped the app from starting.
{
  const root = new URL('../', import.meta.url);
  const read = (rel) => readFileSync(new URL(rel, root), 'utf8');
  const listJs = (rel) => readdirSync(new URL(rel, root), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listJs(rel + e.name + '/') : e.name.endsWith('.js') ? [rel + e.name] : []);
  const build = declaredBuild(read('app.js'));
  check('app.js declares a build id', typeof build === 'string' && build.length > 0, true);
  const bad = [];
  for (const file of ['app.js', ...listJs('js/')]) {
    for (const ref of findRefs(read(file), 'js')) {
      if (ref.version !== build) bad.push(file + ' -> ' + ref.spec + ' (' + (ref.version ?? 'no version') + ')');
    }
  }
  const page = findRefs(read('index.html'), 'html');
  for (const ref of page) if (ref.version !== build) bad.push('index.html -> ' + ref.spec + ' (' + (ref.version ?? 'no version') + ')');
  check('every import and entry point carries build ' + build, bad, []);
  check('the page loads both entry points', page.map((r) => r.spec).sort(), ['app.css', 'app.js']);

  const sample = "import { a } from './x.js';\nexport { b } from '../y.js?v=old';\nconst BUILD = 'old';";
  const stamped = stampText(sample, 'js', 'b9');
  check('stamping versions every import and the BUILD constant', stamped,
    "import { a } from './x.js?v=b9';\nexport { b } from '../y.js?v=b9';\nconst BUILD = 'b9';");
  check('stamping twice changes nothing', stampText(stamped, 'js', 'b9'), stamped);
  check('page entry points are stamped',
    stampText('<link href="app.css" /><script src="app.js?v=x">', 'html', 'b9'),
    '<link href="app.css?v=b9" /><script src="app.js?v=b9">');
}

console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
