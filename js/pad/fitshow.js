// FitShow treadmill driver (WP901F and other FS-xxxxxx pads).
//
// PROVENANCE AND CONFIDENCE
// FitShow is a Chinese white-label treadmill platform; pads advertise as
// "FS-<mac tail>" and ship a QR code pointing at fitshow.com. The protocol is
// not published. What is encoded here:
//
//   HIGH confidence  - transport: service fff0, write fff2, notify fff1.
//   MEDIUM           - framing: 02 <len> <cmd> <data...> <xor> 03.
//   LOW              - the command numbers themselves.
//
// So this driver is deliberately listen-first. It decodes and logs every
// inbound frame with its checksum verdict, which is what lets the command
// table be corrected from real traffic instead of guessed at twice. Control
// commands are marked experimental and are reported as such to the UI.

import { log } from '../log.js';

export const FITSHOW_SERVICE = '0000fff0-0000-1000-8000-00805f9b34fb';
const CHAR_NOTIFY = '0000fff1-0000-1000-8000-00805f9b34fb';
const CHAR_WRITE = '0000fff2-0000-1000-8000-00805f9b34fb';

const HEADER = 0x02;
const FOOTER = 0x03;

// Logging labels only. A wrong guess here mislabels a log line; it never
// changes a byte that is sent.
const CMD_LABELS = {
  0x20: 'startup/login',
  0x21: 'control',
  0x22: 'status',
  0x23: 'config',
  0x24: 'sport-data',
  0x25: 'device-info',
};

const CMD_CONTROL = 0x21;
const CTL_START = 0x02;
const CTL_STOP = 0x03;
const CTL_SPEED = 0x04;

export const SPEED_MIN = 0.5;
export const SPEED_MAX = 6.0;

const toHex = (bytes) =>
  [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ');

/** XOR of the length byte through the last data byte. */
const checksum = (bytes) => bytes.reduce((acc, b) => acc ^ b, 0);

/**
 * Builds 02 <len> <cmd> <data...> <xor> 03.
 * `len` counts the command byte plus its data.
 */
export function buildFitshowFrame(cmd, data = []) {
  const middle = [data.length + 1, cmd, ...data];
  return new Uint8Array([HEADER, ...middle, checksum(middle), FOOTER]);
}

/**
 * Decodes an inbound frame without discarding malformed input: a checksum
 * mismatch is reported, not swallowed, because a mismatch across every real
 * frame is the signal that the assumed convention is wrong.
 */
export function decodeFitshowFrame(bytes) {
  if (bytes.length < 5) return { ok: false, reason: 'too short', raw: toHex(bytes) };
  if (bytes[0] !== HEADER) return { ok: false, reason: 'bad header', raw: toHex(bytes) };
  if (bytes[bytes.length - 1] !== FOOTER) {
    return { ok: false, reason: 'bad footer', raw: toHex(bytes) };
  }

  const middle = [...bytes.slice(1, bytes.length - 2)];
  const stated = bytes[bytes.length - 2];
  const computed = checksum(middle);

  return {
    ok: true,
    length: bytes[1],
    cmd: bytes[2],
    cmdLabel: CMD_LABELS[bytes[2]] || 'unknown',
    data: [...bytes.slice(3, bytes.length - 2)],
    checksumOk: stated === computed,
    checksumStated: stated,
    checksumComputed: computed,
    raw: toHex(bytes),
  };
}

export class FitshowTreadmill {
  constructor(device, server) {
    this.id = 'fitshow';
    this.label = 'FitShow (fff0)';
    this.verified = false;
    this.device = device;
    this.server = server;
    this.writeChar = null;
    this.notifyChar = null;
    this.onStatus = null;
    this.onDisconnect = null;
    this.onFrame = null;
    this._onValue = (event) => this._handleFrame(event);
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
    const service = await this.server.getPrimaryService(FITSHOW_SERVICE);

    this.notifyChar = await service.getCharacteristic(CHAR_NOTIFY);
    this.notifyChar.addEventListener('characteristicvaluechanged', this._onValue);
    await this.notifyChar.startNotifications();

    this.writeChar = await service.getCharacteristic(CHAR_WRITE);

    log('pad', 'FitShow transport ready (control commands are EXPERIMENTAL)');
    log('pad', 'press buttons on the pad or its remote now - inbound frames are logged');
  }

  async _send(label, bytes) {
    if (!this.writeChar) throw new Error('pad not connected');
    log('pad', 'tx ' + label + ' -> ' + toHex(bytes) + ' [experimental]');
    if (this.writeChar.writeValueWithResponse) {
      await this.writeChar.writeValueWithResponse(bytes);
    } else {
      await this.writeChar.writeValue(bytes);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  start() { return this._send('start', buildFitshowFrame(CMD_CONTROL, [CTL_START])); }
  stop() { return this._send('stop', buildFitshowFrame(CMD_CONTROL, [CTL_STOP])); }

  setSpeed(kmh) {
    const clamped = Math.min(SPEED_MAX, Math.max(SPEED_MIN, kmh));
    const tenths = Math.round(clamped * 10);
    return this._send('speed=' + clamped.toFixed(1),
      buildFitshowFrame(CMD_CONTROL, [CTL_SPEED, tenths]));
  }

  requestStatus() {
    return this._send('status?', buildFitshowFrame(0x22, []));
  }

  async disconnect() {
    if (!this.device) return;
    this.device.removeEventListener('gattserverdisconnected', this._onGattLost);
    if (this.notifyChar) {
      try { await this.notifyChar.stopNotifications(); } catch { /* best effort */ }
      this.notifyChar.removeEventListener('characteristicvaluechanged', this._onValue);
    }
    if (this.device.gatt && this.device.gatt.connected) this.device.gatt.disconnect();
    log('pad', 'disconnected');
  }

  _handleFrame(event) {
    const bytes = new Uint8Array(event.target.value.buffer);
    const frame = decodeFitshowFrame(bytes);

    if (!frame.ok) {
      log('pad', 'rx ' + frame.raw + ' (' + frame.reason + ')');
    } else {
      log('pad', 'rx ' + frame.raw +
        ' | cmd 0x' + frame.cmd.toString(16) + ' ' + frame.cmdLabel +
        ' | len ' + frame.length +
        ' | data [' + frame.data.map((b) => b.toString(16).padStart(2, '0')).join(' ') + ']' +
        ' | xor ' + (frame.checksumOk ? 'ok' : 'MISMATCH stated=' +
          frame.checksumStated.toString(16) + ' computed=' + frame.checksumComputed.toString(16)));
    }

    if (this.onFrame) this.onFrame(frame);
    // Telemetry field offsets are not established yet, so no status is
    // reported rather than reporting invented numbers.
  }
}
