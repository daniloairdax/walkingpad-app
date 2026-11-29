// Fitness Machine Service (0x1826) treadmill driver.
//
// This is the Bluetooth SIG standard profile, fully specified in the FTMS
// spec. If the pad exposes it, this is the driver to use: no guessing, and
// control responses are acknowledged. Many FitShow-era pads expose FTMS
// alongside their vendor service.

import { log } from '../log.js';

export const FTMS_SERVICE = '00001826-0000-1000-8000-00805f9b34fb';
const TREADMILL_DATA = '00002acd-0000-1000-8000-00805f9b34fb';
const CONTROL_POINT = '00002ad9-0000-1000-8000-00805f9b34fb';
const MACHINE_STATUS = '00002ada-0000-1000-8000-00805f9b34fb';
const MACHINE_FEATURE = '00002acc-0000-1000-8000-00805f9b34fb';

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

export const SPEED_MIN = 0.5;
export const SPEED_MAX = 6.0;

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
    const v = view.getUint8(offset) | (view.getUint8(offset + 1) << 8) | (view.getUint8(offset + 2) << 16);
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
  if (flags & 0x0080) { out.energyKcal = u16(); out.energyPerHour = u16(); out.energyPerMin = u8(); }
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
    this.onStatus = null;
    this.onDisconnect = null;
    this._onData = (event) => this._handleData(event);
    this._onControlResponse = (event) => this._handleControlResponse(event);
    this._onGattLost = () => {
      log('pad', 'GATT connection lost');
      if (this.onDisconnect) this.onDisconnect();
    };
  }

  get connected() {
    return !!(this.device && this.device.gatt && this.device.gatt.connected);
  }

  async attach() {
    this.device.addEventListener('gattserverdisconnected', this._onGattLost);
    const service = await this.server.getPrimaryService(FTMS_SERVICE);

    try {
      const feature = await service.getCharacteristic(MACHINE_FEATURE);
      const bits = await feature.readValue();
      log('pad', 'FTMS feature bits ' +
        [...new Uint8Array(bits.buffer)].map((b) => b.toString(16).padStart(2, '0')).join(' '));
    } catch {
      log('pad', 'FTMS feature characteristic unavailable (not fatal)');
    }

    this.dataChar = await service.getCharacteristic(TREADMILL_DATA);
    this.dataChar.addEventListener('characteristicvaluechanged', this._onData);
    await this.dataChar.startNotifications();

    try {
      this.statusChar = await service.getCharacteristic(MACHINE_STATUS);
      this.statusChar.addEventListener('characteristicvaluechanged', (event) => {
        const bytes = [...new Uint8Array(event.target.value.buffer)];
        log('pad', 'machine status ' + bytes.map((b) => b.toString(16).padStart(2, '0')).join(' '));
      });
      await this.statusChar.startNotifications();
    } catch {
      log('pad', 'FTMS machine status unavailable (not fatal)');
    }

    // Control is optional: a read-only pad still reports telemetry.
    try {
      this.controlChar = await service.getCharacteristic(CONTROL_POINT);
      this.controlChar.addEventListener('characteristicvaluechanged', this._onControlResponse);
      await this.controlChar.startNotifications();
      await this._write('request control', [OP_REQUEST_CONTROL]);
      this.hasControl = true;
    } catch (err) {
      log('pad', 'FTMS control point unavailable; telemetry only', err);
      this.controlChar = null;
    }

    log('pad', 'FTMS ready, control=' + this.hasControl);
  }

  async _write(label, bytes) {
    if (!this.controlChar) throw new Error('this pad exposes no FTMS control point');
    const payload = new Uint8Array(bytes);
    log('pad', 'tx ' + label + ' -> ' +
      [...payload].map((b) => b.toString(16).padStart(2, '0')).join(' '));
    if (this.controlChar.writeValueWithResponse) {
      await this.controlChar.writeValueWithResponse(payload);
    } else {
      await this.controlChar.writeValue(payload);
    }
  }

  start() { return this._write('start/resume', [OP_START_RESUME]); }
  stop() { return this._write('stop', [OP_STOP_PAUSE, 0x01]); }

  setSpeed(kmh) {
    const clamped = Math.min(SPEED_MAX, Math.max(SPEED_MIN, kmh));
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
    if (this.controlChar) {
      this.controlChar.removeEventListener('characteristicvaluechanged', this._onControlResponse);
    }
    if (this.device.gatt && this.device.gatt.connected) this.device.gatt.disconnect();
    log('pad', 'disconnected');
  }

  _handleData(event) {
    const data = parseTreadmillData(event.target.value);
    if (!this.onStatus) return;
    this.onStatus({
      running: data.speedKmh !== undefined ? data.speedKmh > 0 : undefined,
      speedKmh: data.speedKmh,
      distKm: data.distanceM !== undefined ? data.distanceM / 1000 : undefined,
      timeSec: data.elapsedSec,
      steps: undefined, // FTMS treadmills report distance, not steps.
      heartRate: data.heartRate,
      raw: data,
    });
  }

  _handleControlResponse(event) {
    const bytes = new Uint8Array(event.target.value.buffer);
    if (bytes[0] !== RESPONSE_CODE) return;
    const result = RESULT_TEXT[bytes[2]] || 'result 0x' + bytes[2].toString(16);
    log('pad', 'control response: opcode 0x' + bytes[1].toString(16) + ' -> ' + result);
  }
}
