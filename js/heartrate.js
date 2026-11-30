// Standard Bluetooth Heart Rate Service (0x180D) client.
//
// This is a SIG-standard profile, so it works with any compliant strap or
// band. Fitness bands typically expose it only while a heart-rate broadcast
// or sharing mode is switched on in their own app (Mi Fitness for current
// Xiaomi bands, Zepp Life for older Mi Bands); otherwise their heart rate stays
// behind a proprietary authenticated service that is not reachable here.

import { log } from './log.js?v=b23-big-controls';
import { connectAndDiscover, shortUuid } from './ble.js?v=b23-big-controls';

export const HR_SERVICE = '0000180d-0000-1000-8000-00805f9b34fb';
const HR_MEASUREMENT = '00002a37-0000-1000-8000-00805f9b34fb';
const BATTERY_SERVICE = '0000180f-0000-1000-8000-00805f9b34fb';
const BATTERY_LEVEL = '00002a19-0000-1000-8000-00805f9b34fb';
// A band notifies about once a second; logging each reading would flood the
// log during a walk, so readings are summarised this often instead.
const HR_LOG_EVERY_MS = 5000;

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
    this._logWindow = { count: 0, min: Infinity, max: -Infinity, at: 0, contact: undefined };
    this._onValue = (event) => {
      const reading = parseMeasurement(event.target.value);
      // Summarised every few seconds; logged at once when sensor contact
      // changes or a value is implausible, since those explain odd pacing.
      const w = this._logWindow;
      const now = Date.now();
      w.count += 1;
      w.min = Math.min(w.min, reading.bpm);
      w.max = Math.max(w.max, reading.bpm);
      const odd = reading.bpm < 40 || reading.bpm > 220;
      if (odd || reading.contact !== w.contact || now - w.at >= HR_LOG_EVERY_MS) {
        log('hr', reading.bpm + ' bpm' +
          (w.count > 1 ? ' (' + w.count + ' readings, ' + w.min + '-' + w.max + ')' : '') +
          (reading.contact ? ', ' + reading.contact : '') +
          (reading.rr.length ? ', rr ' + reading.rr.join('/') + ' ms' : '') +
          (odd ? ', IMPLAUSIBLE' : ''));
        this._logWindow = { count: 0, min: Infinity, max: -Infinity, at: now, contact: reading.contact };
      }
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
    // Held locally until the session is fully up. The disconnect handler
    // clears this.device, so attaching it before the handshake finished let a
    // band that dropped mid-handshake null the device the handshake was still
    // using, and the user saw a TypeError instead of the real cause.
    const device = await navigator.bluetooth.requestDevice(options.anyDevice
      ? { acceptAllDevices: true, optionalServices: [HR_SERVICE, BATTERY_SERVICE] }
      : { filters: [{ services: [HR_SERVICE] }], optionalServices: [HR_SERVICE, BATTERY_SERVICE] });
    log('hr', 'selected "' + (device.name || '(unnamed)') + '"');

    const { server, uuids } = await connectAndDiscover(device);

    if (!uuids.includes(HR_SERVICE)) {
      log('hr', 'no 0x180D on this device; services: ' +
        (uuids.map(shortUuid).join(', ') || 'none visible'));
      if (device.gatt.connected) device.gatt.disconnect();
      throw new Error(
        '"' + (device.name || 'That device') + '" is not exposing the standard ' +
        'Heart Rate Service (0x180D). If it is a fitness band, turn on its ' +
        'heart-rate broadcast or sharing setting in its own app (Mi Fitness for ' +
        'current Xiaomi bands, Zepp Life for older Mi Bands) first. Some bands ' +
        'never expose it at all. Use the Explore tab to see what it does expose.'
      );
    }

    let measureChar = null;
    try {
      const service = await server.getPrimaryService(HR_SERVICE);
      measureChar = await service.getCharacteristic(HR_MEASUREMENT);
      measureChar.addEventListener('characteristicvaluechanged', this._onValue);
      await measureChar.startNotifications();
    } catch (err) {
      if (measureChar) measureChar.removeEventListener('characteristicvaluechanged', this._onValue);
      if (device.gatt.connected) device.gatt.disconnect();
      throw err;
    }

    device.addEventListener('gattserverdisconnected', this._onGattLost);
    if (!device.gatt.connected) {
      // Dropped after subscribing but before the listener existed: the event
      // has already fired, so report it as a failed connect, not a session.
      device.removeEventListener('gattserverdisconnected', this._onGattLost);
      measureChar.removeEventListener('characteristicvaluechanged', this._onValue);
      throw new Error('"' + (device.name || 'device') + '" dropped the link while subscribing.');
    }

    this.device = device;
    this.measureChar = measureChar;
    log('hr', 'connected, notifications active');

    this.readBattery(server).catch(() => { /* optional */ });
    return device.name || '(unnamed)';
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
