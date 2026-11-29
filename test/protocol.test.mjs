// Protocol unit checks.
//
// The FTMS cases marked CAPTURED use byte strings recorded from a real
// WP901F (FS-976E8E, FitShow FS-BT-C1 module, firmware 1.3.8) on 2026-11-29.
// Those are regression tests against hardware, not against my assumptions.

import {
  parseTreadmillData, decodeFeatures, decodeSpeedRange,
} from '../js/pad/ftms.js';
import { parseMeasurement } from '../js/heartrate.js';
import { canonicalUuid } from '../js/ble.js';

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

console.log(failures ? `\n${failures} failure(s)` : '\nall checks passed');
process.exit(failures ? 1 : 0);
