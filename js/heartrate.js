// Standard Bluetooth Heart Rate Service (0x180D) client.
//
// This is a SIG-standard profile, so it works with any compliant strap. A
// Xiaomi / Mi Band only appears here while its heart-rate broadcast mode is
// enabled in Zepp Life; otherwise its HR data stays behind Huami's
// proprietary authenticated service (fee0/fee1) and is not reachable here.

import { log } from './log.js';

export const HR_SERVICE = '0000180d-0000-1000-8000-00805f9b34fb';
const HR_MEASUREMENT = '00002a37-0000-1000-8000-00805f9b34fb';
const BATTERY_SERVICE = '0000180f-0000-1000-8000-00805f9b34fb';
const BATTERY_LEVEL = '00002a19-0000-1000-8000-00805f9b34fb';

const CONTACT_STATES = {
  0: 'contact not supported',
  1: 'contact not supported',
  2: 'poor contact',
  3: 'good contact',
};

/** Parses a 0x2A37 Heart Rate Measurement value per the SIG specification. */
export function parseMeasurement(view) {
  const flags = view.getUint8(0);
  let offset = 1;

  const wide = (flags & 0x01) !== 0;
  const bpm = wide ? view.getUint16(offset, true) : view.getUint8(offset);
  offset += wide ? 2 : 1;

  const result = { bpm, contact: CONTACT_STATES[(flags >> 1) & 0x03], rr: [] };

  if ((flags & 0x08) !== 0) {
    result.energyKJ = view.getUint16(offset, true);
    offset += 2;
  }
  if ((flags & 0x10) !== 0) {
    while (offset + 1 < view.byteLength) {
      // RR interval is expressed in 1/1024 s units.
      result.rr.push(Math.round((view.getUint16(offset, true) / 1024) * 1000));
      offset += 2;
    }
  }
  return result;
}

export class HeartRateMonitor {
  constructor() {
    this.device = null;
    this.measureChar = null;
    this.onMeasurement = null;
    this.onDisconnect = null;
    this._onValue = (event) => {
      const reading = parseMeasurement(event.target.value);
      log('hr', reading.bpm + ' bpm' +
        (reading.contact ? ' (' + reading.contact + ')' : '') +
        (reading.rr.length ? ' rr=' + reading.rr.join(',') + 'ms' : ''));
      if (this.onMeasurement) this.onMeasurement(reading);
    };
    this._onGattLost = () => {
      log('hr', 'GATT connection lost');
      this._reset();
      if (this.onDisconnect) this.onDisconnect();
    };
  }

  get connected() {
    return !!(this.device && this.device.gatt && this.device.gatt.connected);
  }

  /**
   * @param {{ anyDevice?: boolean }} options  anyDevice lists every nearby
   *   device. A band only advertises 0x180D while its heart-rate broadcast
   *   mode is on, so the filtered chooser is empty far more often than users
   *   expect - and an empty chooser looks identical to a flat battery.
   */
  async connect(options = {}) {
    this.device = await navigator.bluetooth.requestDevice(options.anyDevice
      ? { acceptAllDevices: true, optionalServices: [HR_SERVICE, BATTERY_SERVICE] }
      : { filters: [{ services: [HR_SERVICE] }], optionalServices: [HR_SERVICE, BATTERY_SERVICE] });
    log('hr', 'selected "' + (this.device.name || '(unnamed)') + '"');

    this.device.addEventListener('gattserverdisconnected', this._onGattLost);
    const server = await this.device.gatt.connect();

    let service;
    try {
      service = await server.getPrimaryService(HR_SERVICE);
    } catch {
      let seen = [];
      try {
        seen = (await server.getPrimaryServices()).map((svc) => svc.uuid);
      } catch { /* enumeration is itself optional */ }
      log('hr', 'no 0x180D on this device; services: ' + (seen.join(', ') || 'none visible'));
      if (this.device.gatt.connected) this.device.gatt.disconnect();
      throw new Error(
        '"' + (this.device.name || 'That device') + '" is not exposing the standard ' +
        'Heart Rate Service (0x180D). If it is a fitness band, look for a ' +
        'heart-rate broadcast setting in its own app (Zepp Life, or Mi Fitness on ' +
        'newer Xiaomi models) and turn that on first. Some bands never expose it ' +
        'at all. Use the Explore tab to see what this device does expose.'
      );
    }

    this.measureChar = await service.getCharacteristic(HR_MEASUREMENT);
    this.measureChar.addEventListener('characteristicvaluechanged', this._onValue);
    await this.measureChar.startNotifications();
    log('hr', 'connected, notifications active');

    this.readBattery(server).catch(() => { /* optional */ });
    return this.device.name || '(unnamed)';
  }

  async readBattery(server) {
    const service = await server.getPrimaryService(BATTERY_SERVICE);
    const chr = await service.getCharacteristic(BATTERY_LEVEL);
    const level = (await chr.readValue()).getUint8(0);
    log('hr', 'battery ' + level + '%');
    return level;
  }

  async disconnect() {
    if (!this.device) return;
    this.device.removeEventListener('gattserverdisconnected', this._onGattLost);
    if (this.measureChar) {
      try { await this.measureChar.stopNotifications(); } catch { /* best effort */ }
      this.measureChar.removeEventListener('characteristicvaluechanged', this._onValue);
    }
    if (this.device.gatt && this.device.gatt.connected) this.device.gatt.disconnect();
    log('hr', 'disconnected');
    this._reset();
  }

  _reset() {
    this.device = null;
    this.measureChar = null;
  }
}
