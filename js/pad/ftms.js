// Fitness Machine Service (0x1826) treadmill driver.
//
// VERIFIED against a WP901F (advertising as FS-976E8E) on 2026-11-29: the pad
// exposes 0x1826, grants control, and acknowledged request-control, start,
// set-target-speed and stop. Feature bits read back as c4 56 00 00 0f 00 00 00.
//
// This is the Bluetooth SIG standard profile, so every byte here comes from
// the published FTMS spec rather than from reverse engineering.

import { log } from '../log.js?v=b23-big-controls';

export const FTMS_SERVICE = '00001826-0000-1000-8000-00805f9b34fb';
const MACHINE_FEATURE = '00002acc-0000-1000-8000-00805f9b34fb';
const TREADMILL_DATA = '00002acd-0000-1000-8000-00805f9b34fb';
const SPEED_RANGE = '00002ad4-0000-1000-8000-00805f9b34fb';
const CONTROL_POINT = '00002ad9-0000-1000-8000-00805f9b34fb';
const MACHINE_STATUS = '00002ada-0000-1000-8000-00805f9b34fb';

const OP_REQUEST_CONTROL = 0x00;
const OP_SET_TARGET_SPEED = 0x02;
const OP_START_RESUME = 0x07;
const OP_STOP_PAUSE = 0x08;
const RESPONSE_CODE = 0x80;

const RESULT_TEXT = {
  0x01: 'success',
  0x02: 'opcode not supported',
  0x03: 'invalid parameter',
  0x04: 'operation failed',
  0x05: 'control not permitted',
};

const STATUS_TEXT = {
  0x01: 'reset',
  0x02: 'stopped or paused by the user',
  0x03: 'stopped by safety key',
  0x04: 'started or resumed by the user',
  0x05: 'target speed changed',
  0x06: 'target incline changed',
  0x07: 'target resistance changed',
  0x08: 'target power changed',
  0x09: 'target heart rate changed',
  0x0d: 'targeted distance changed',
  0x0e: 'targeted training time changed',
  0xff: 'control permission lost',
};

// Fitness Machine Feature, first uint32.
const MACHINE_FEATURE_BITS = [
  'average speed', 'cadence', 'total distance', 'inclination',
  'elevation gain', 'pace', 'step count', 'resistance level',
  'stride count', 'expended energy', 'heart rate', 'metabolic equivalent',
  'elapsed time', 'remaining time', 'power measurement', 'force on belt',
  'user data retention',
];

// Target Setting Features, second uint32.
const TARGET_FEATURE_BITS = [
  'set speed', 'set inclination', 'set resistance', 'set power',
  'set heart rate', 'set step target', 'set stride target', 'set distance target',
  'set training time',
];

// Used only until the pad reports its own range.
export const FALLBACK_SPEED_RANGE = { min: 0.5, max: 6.0, step: 0.1 };

const namesFor = (bits, labels) =>
  labels.filter((_, index) => (bits & (1 << index)) !== 0);

/** Decodes the 8-byte Fitness Machine Feature value into capability names. */
export function decodeFeatures(view) {
  const machine = view.getUint32(0, true);
  const target = view.getUint32(4, true);
  return {
    machine: namesFor(machine, MACHINE_FEATURE_BITS),
    target: namesFor(target, TARGET_FEATURE_BITS),
    canSetSpeed: (target & 0x01) !== 0,
    reportsHeartRate: (machine & (1 << 10)) !== 0,
    reportsDistance: (machine & (1 << 2)) !== 0,
    reportsElapsedTime: (machine & (1 << 12)) !== 0,
  };
}

/** Decodes 0x2AD4 Supported Speed Range; all three fields are 0.01 km/h. */
export function decodeSpeedRange(view) {
  return {
    min: view.getUint16(0, true) / 100,
    max: view.getUint16(2, true) / 100,
    step: Math.max(view.getUint16(4, true) / 100, 0.1),
  };
}

/**
 * Parses a 0x2ACD Treadmill Data value. Field order is fixed by the spec and
 * each flag bit gates a known field width, so the whole record is walked even
 * when only some fields are wanted.
 *
 * Note bit 0 has inverted sense: 0 means Instantaneous Speed IS present.
 */
export function parseTreadmillData(view) {
  const flags = view.getUint16(0, true);
  let offset = 2;
  const out = {};

  const u8 = () => { const v = view.getUint8(offset); offset += 1; return v; };
  const u16 = () => { const v = view.getUint16(offset, true); offset += 2; return v; };
  const s16 = () => { const v = view.getInt16(offset, true); offset += 2; return v; };
  const u24 = () => {
    const v = view.getUint8(offset) | (view.getUint8(offset + 1) << 8) |
      (view.getUint8(offset + 2) << 16);
    offset += 3;
    return v;
  };

  // A short or malformed record must yield the fields that did parse, not
  // take down the notification handler.
  try {
    if ((flags & 0x0001) === 0) out.speedKmh = u16() / 100;
    if (flags & 0x0002) out.avgSpeedKmh = u16() / 100;
    if (flags & 0x0004) out.distanceM = u24();
    if (flags & 0x0008) { out.inclinationPct = s16() / 10; out.rampAngleDeg = s16() / 10; }
    if (flags & 0x0010) { out.elevationUpM = u16() / 10; out.elevationDownM = u16() / 10; }
    if (flags & 0x0020) out.paceKmPerMin = u8() / 10;
    if (flags & 0x0040) out.avgPaceKmPerMin = u8() / 10;
    if (flags & 0x0080) {
      // 0xffff / 0xff are the spec's "data not available" sentinels. This pad
      // sends them for the per-hour and per-minute fields on every packet.
      const total = u16();
      const perHour = u16();
      const perMin = u8();
      if (total !== 0xffff) out.energyKcal = total;
      if (perHour !== 0xffff) out.energyPerHour = perHour;
      if (perMin !== 0xff) out.energyPerMin = perMin;
    }
    if (flags & 0x0100) out.heartRate = u8();
    if (flags & 0x0200) out.metabolicEquivalent = u8() / 10;
    if (flags & 0x0400) out.elapsedSec = u16();
    if (flags & 0x0800) out.remainingSec = u16();
    if (flags & 0x1000) { out.forceOnBeltN = s16(); out.powerW = s16(); }
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    out.truncated = true;
  }

  return out;
}

const hex = (buffer) =>
  [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join(' ');

// Telemetry arrives once a second; it is logged this often, plus at once
// when the speed changes or the pad's counters go backwards.
const DATA_LOG_EVERY_MS = 5000;

// The WP901F (FS-BT-C1, firmware 1.3.8) reports a tenth of the calories on its
// own display: 66 kcal on the pad arrives as 6, 92 as 9 (observed 2026-11-30).
// The display is the plausible figure, so the reported value is scaled up; it
// therefore moves in steps of 10 kcal.
const PAD_ENERGY_SCALE = 10;

export class FtmsTreadmill {
  constructor(device, server) {
    this.id = 'ftms';
    this.label = 'FTMS (standard)';
    this.verified = true;
    this.device = device;
    this.server = server;
    this.dataChar = null;
    this.controlChar = null;
    this.statusChar = null;
    this.hasControl = false;
    this.monitorOnly = false;
    this.features = null;
    this.speedRange = { ...FALLBACK_SPEED_RANGE };
    this.speedRangeKnown = false;
    this.onStatus = null;
    this.onDisconnect = null;
    this._onData = (event) => this._handleData(event);
    this._logged = { at: 0, speed: undefined, elapsed: undefined };
    this._onMachineStatus = (event) => this._handleMachineStatus(event);
    this._onControlResponse = (event) => this._handleControlResponse(event);
    this._onGattLost = () => {
      log('pad', 'GATT connection lost');
      if (this.onDisconnect) this.onDisconnect();
    };
  }

  get connected() {
    return !!(this.device && this.device.gatt && this.device.gatt.connected);
  }

  /**
   * @param {{ monitorOnly?: boolean }} options  monitorOnly subscribes to
   *   telemetry but never writes to the control point. The pad beeps on each
   *   accepted command, so not claiming control is one beep fewer when you
   *   only want to watch the numbers and drive from the pad's own remote.
   */
  async attach(options = {}) {
    this.monitorOnly = !!options.monitorOnly;
    this.device.addEventListener('gattserverdisconnected', this._onGattLost);
    const service = await this.server.getPrimaryService(FTMS_SERVICE);

    await this._readFeatures(service);
    await this._readSpeedRange(service);

    this.dataChar = await service.getCharacteristic(TREADMILL_DATA);
    this.dataChar.addEventListener('characteristicvaluechanged', this._onData);
    await this.dataChar.startNotifications();

    try {
      this.statusChar = await service.getCharacteristic(MACHINE_STATUS);
      this.statusChar.addEventListener('characteristicvaluechanged', this._onMachineStatus);
      await this.statusChar.startNotifications();
    } catch {
      log('pad', 'machine status unavailable (not fatal)');
    }

    if (this.monitorOnly) {
      log('pad', 'monitor-only: telemetry subscribed, control point untouched');
      this.controlChar = null;
      this.hasControl = false;
      return;
    }

    // Control is optional: a read-only pad still reports telemetry.
    try {
      this.controlChar = await service.getCharacteristic(CONTROL_POINT);
      this.controlChar.addEventListener('characteristicvaluechanged', this._onControlResponse);
      await this.controlChar.startNotifications();
      await this._write('request control', [OP_REQUEST_CONTROL]);
      this.hasControl = true;
    } catch (err) {
      log('pad', 'control point unavailable; telemetry only', err);
      this.controlChar = null;
    }

    log('pad', 'FTMS ready, control=' + this.hasControl);
  }

  async _readFeatures(service) {
    try {
      const value = await (await service.getCharacteristic(MACHINE_FEATURE)).readValue();
      log('pad', 'feature bits ' + hex(value.buffer));
      this.features = decodeFeatures(value);
      log('pad', 'pad reports: ' + this.features.machine.join(', '));
      log('pad', 'pad accepts: ' + this.features.target.join(', '));
    } catch {
      log('pad', 'feature characteristic unavailable (not fatal)');
    }
  }

  async _readSpeedRange(service) {
    try {
      const value = await (await service.getCharacteristic(SPEED_RANGE)).readValue();
      this.speedRange = decodeSpeedRange(value);
      this.speedRangeKnown = true;
      log('pad', 'speed range ' + this.speedRange.min + '-' + this.speedRange.max +
        ' km/h in steps of ' + this.speedRange.step);
    } catch {
      log('pad', 'speed range unavailable; using fallback ' +
        this.speedRange.min + '-' + this.speedRange.max + ' km/h');
    }
  }

  async _write(label, bytes) {
    if (!this.controlChar) throw new Error('this pad exposes no FTMS control point');
    const payload = new Uint8Array(bytes);
    log('pad', 'tx ' + label + ' -> ' + hex(payload.buffer));
    if (this.controlChar.writeValueWithResponse) {
      await this.controlChar.writeValueWithResponse(payload);
    } else {
      await this.controlChar.writeValue(payload);
    }
  }

  start() { return this._write('start/resume', [OP_START_RESUME]); }
  stop() { return this._write('stop', [OP_STOP_PAUSE, 0x01]); }

  /** Clamps to the pad's own advertised range rather than a hardcoded guess. */
  setSpeed(kmh) {
    const clamped = Math.min(this.speedRange.max, Math.max(this.speedRange.min, kmh));
    const hundredths = Math.round(clamped * 100);
    return this._write('speed=' + clamped.toFixed(1),
      [OP_SET_TARGET_SPEED, hundredths & 0xff, (hundredths >> 8) & 0xff]);
  }

  requestStatus() {
    // FTMS pushes telemetry unprompted; nothing to poll.
    return Promise.resolve();
  }

  async disconnect() {
    if (!this.device) return;
    this.device.removeEventListener('gattserverdisconnected', this._onGattLost);
    for (const chr of [this.dataChar, this.statusChar, this.controlChar]) {
      if (!chr) continue;
      try { await chr.stopNotifications(); } catch { /* best effort */ }
    }
    if (this.dataChar) this.dataChar.removeEventListener('characteristicvaluechanged', this._onData);
    if (this.statusChar) {
      this.statusChar.removeEventListener('characteristicvaluechanged', this._onMachineStatus);
    }
    if (this.controlChar) {
      this.controlChar.removeEventListener('characteristicvaluechanged', this._onControlResponse);
    }
    if (this.device.gatt && this.device.gatt.connected) this.device.gatt.disconnect();
    log('pad', 'disconnected');
  }

  _handleData(event) {
    const data = parseTreadmillData(event.target.value);

    // Logged as well as rendered: without this the log cannot show whether
    // telemetry ever arrived, only that commands were acknowledged.
    const parts = [];
    if (data.speedKmh !== undefined) parts.push(data.speedKmh.toFixed(2) + ' km/h');
    if (data.distanceM !== undefined) parts.push(data.distanceM + ' m');
    if (data.elapsedSec !== undefined) parts.push(data.elapsedSec + ' s');
    if (data.energyKcal !== undefined) {
      parts.push(data.energyKcal * PAD_ENERGY_SCALE + ' kcal (pad sent ' + data.energyKcal + ')');
    }
    if (data.heartRate !== undefined) parts.push(data.heartRate + ' bpm');
    if (data.truncated) parts.push('TRUNCATED');
    const now = Date.now();
    const seen = this._logged;
    const reset = data.elapsedSec !== undefined && seen.elapsed !== undefined && data.elapsedSec < seen.elapsed;
    if (reset || data.truncated || data.speedKmh !== seen.speed || now - seen.at >= DATA_LOG_EVERY_MS) {
      log('data', hex(event.target.value.buffer) + ' | ' + (parts.join(' · ') || 'no fields') +
        (reset ? ' | COUNTERS RESET' : ''));
      this._logged = { at: now, speed: data.speedKmh, elapsed: data.elapsedSec };
    }

    if (!this.onStatus) return;
    this.onStatus({
      running: data.speedKmh !== undefined ? data.speedKmh > 0 : undefined,
      speedKmh: data.speedKmh,
      distKm: data.distanceM !== undefined ? data.distanceM / 1000 : undefined,
      timeSec: data.elapsedSec,
      steps: undefined, // Treadmill Data has no step field; distance is the proxy.
      heartRate: data.heartRate,
      energyKcal: data.energyKcal === undefined ? undefined : data.energyKcal * PAD_ENERGY_SCALE,
      raw: data,
    });
  }

  _handleMachineStatus(event) {
    const bytes = new Uint8Array(event.target.value.buffer);
    const text = STATUS_TEXT[bytes[0]] || 'status 0x' + bytes[0].toString(16);
    log('pad', 'machine status ' + hex(bytes.buffer) + ' = ' + text);
  }

  _handleControlResponse(event) {
    const bytes = new Uint8Array(event.target.value.buffer);
    if (bytes[0] !== RESPONSE_CODE) return;
    const result = RESULT_TEXT[bytes[2]] || 'result 0x' + bytes[2].toString(16);
    log('pad', 'control response: opcode 0x' + bytes[1].toString(16) + ' -> ' + result);
  }
}
