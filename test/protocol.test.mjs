// Unit checks for the pure protocol functions.
//
// IMPORTANT SCOPE NOTE: these verify that the encoders and decoders are
// internally consistent and match the published FTMS / Heart Rate specs.
// They CANNOT establish that a given pad accepts these frames. The FitShow
// command numbers in particular are unverified guesses; only real traffic
// from the pad can confirm them.

import { buildFrame, decodeStatus } from '../js/pad/kingsmith.js';
import { buildFitshowFrame, decodeFitshowFrame } from '../js/pad/fitshow.js';
import { parseTreadmillData } from '../js/pad/ftms.js';
import { parseMeasurement } from '../js/heartrate.js';

let failures = 0;
const check = (name, actual, expected) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  const ok = a === e;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (!ok) console.log(`      expected ${e}\n      actual   ${a}`);
};

const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ');
const view = (bytes) => new DataView(new Uint8Array(bytes).buffer);

console.log('\n-- KingSmith framing (community reference frames) --');
check('start belt', hex(buildFrame(0x04, [1])), 'f7 a2 04 01 a7 fd');
check('stop belt', hex(buildFrame(0x04, [0])), 'f7 a2 04 00 a6 fd');
check('speed 1.0 km/h', hex(buildFrame(0x01, [10])), 'f7 a2 01 0a ad fd');
check('mode manual', hex(buildFrame(0x02, [1])), 'f7 a2 02 01 a5 fd');
check('checksum stays one byte', hex(buildFrame(0x01, [0xff])), 'f7 a2 01 ff a2 fd');

const ks = decodeStatus(new Uint8Array([
  0xf7, 0xa2, 0x01, 35, 0x01, 0x00, 0x00, 125, 0x00, 0x00, 123, 0x00, 0x06, 0xa4,
]));
check('decoded speed', ks.speedKmh, 3.5);
check('decoded time', ks.timeSec, 125);
check('decoded distance', ks.distKm, 1.23);
check('decoded steps', ks.steps, 1700);
check('rejects foreign envelope', decodeStatus(new Uint8Array([1, 2, 3])), null);

console.log('\n-- FitShow framing (transport likely, commands NOT verified) --');
// 02 <len> <cmd> <data> <xor> 03; len counts cmd + data.
check('frame with one data byte', hex(buildFitshowFrame(0x21, [0x02])), '02 02 21 02 21 03');
check('frame with no data', hex(buildFitshowFrame(0x22, [])), '02 01 22 23 03');

const round = decodeFitshowFrame(buildFitshowFrame(0x21, [0x04, 0x14]));
check('round-trips cmd', round.cmd, 0x21);
check('round-trips data', round.data, [0x04, 0x14]);
check('round-trips checksum', round.checksumOk, true);

// A corrupted checksum must be reported, never silently accepted.
const bad = new Uint8Array([0x02, 0x02, 0x21, 0x02, 0xff, 0x03]);
check('flags checksum mismatch', decodeFitshowFrame(bad).checksumOk, false);
check('keeps raw bytes on mismatch', decodeFitshowFrame(bad).raw, '02 02 21 02 ff 03');
check('rejects bad header',
  decodeFitshowFrame(new Uint8Array([0x09, 0x02, 0x21, 0x02, 0x21, 0x03])).ok, false);
check('rejects bad footer',
  decodeFitshowFrame(new Uint8Array([0x02, 0x02, 0x21, 0x02, 0x21, 0x09])).ok, false);

console.log('\n-- FTMS Treadmill Data 0x2ACD (published spec) --');
// Flags 0x0000: bit 0 clear means Instantaneous Speed IS present.
check('speed only', parseTreadmillData(view([0x00, 0x00, 0x2c, 0x01])).speedKmh, 3.0);

// Flags 0x0404: bit 2 total distance + bit 10 elapsed time. Bit 0 is clear,
// so instantaneous speed leads the record.
const ftms = parseTreadmillData(view([
  0x04, 0x04,
  0x2c, 0x01,             // instantaneous speed 3.00 km/h (bit 0 clear)
  0xe8, 0x03, 0x00,       // total distance 1000 m
  0x3c, 0x00,             // elapsed 60 s
]));
check('ftms speed', ftms.speedKmh, 3.0);
check('ftms distance m', ftms.distanceM, 1000);
check('ftms elapsed', ftms.elapsedSec, 60);

// Bit 0 SET means speed is absent; the next field must not be misread as speed.
const noSpeed = parseTreadmillData(view([0x05, 0x00, 0xe8, 0x03, 0x00]));
check('omits absent speed', noSpeed.speedKmh, undefined);
check('reads distance after absent speed', noSpeed.distanceM, 1000);

// Heart rate sits after energy; a wrong offset here shows up as a wild bpm.
// Flags 0x0181: bit 0 set (no speed) + bit 7 energy + bit 8 heart rate.
const withHr = parseTreadmillData(view([
  0x81, 0x01,
  0x64, 0x00, 0x00, 0x00, 0x0a,  // energy: total 100, per hour 0, per min 10
  0x4b,                          // heart rate 75
]));
check('ftms energy', withHr.energyKcal, 100);
check('ftms heart rate', withHr.heartRate, 75);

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
