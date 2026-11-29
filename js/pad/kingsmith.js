// KingSmith WalkingPad driver (service fe00).
//
// PROVENANCE: frame layout and command numbers come from the community
// reverse-engineering of KingSmith A1/C1/C2/R1/R2 pads. Kept because the
// transport is cheap to support, but it is NOT the protocol a FitShow
// "FS-xxxxxx" pad speaks. The detector picks whichever service is present.

import { log } from '../log.js';

export const KINGSMITH_SERVICE = '0000fe00-0000-1000-8000-00805f9b34fb';
const CHAR_NOTIFY = '0000fe01-0000-1000-8000-00805f9b34fb';
const CHAR_WRITE = '0000fe02-0000-1000-8000-00805f9b34fb';

const HEADER = 0xf7;
const TYPE_REQUEST = 0xa2;
const FOOTER = 0xfd;

const CMD_SPEED = 0x01;
const CMD_MODE = 0x02;
const CMD_BELT = 0x04;

export const MODE = { AUTO: 0, MANUAL: 1, STANDBY: 2 };

export const SPEED_MIN = 0.5;
export const SPEED_MAX = 6.0;

/** Frame = f7 a2 <cmd> <params...> <checksum> fd, checksum = sum(body) & 0xff. */
export function buildFrame(cmd, params = []) {
  const body = [TYPE_REQUEST, cmd, ...params];
  const sum = body.reduce((acc, b) => (acc + b) & 0xff, 0);
  return new Uint8Array([HEADER, ...body, sum, FOOTER]);
}

const be24 = (bytes, offset) =>
  (bytes[offset] << 16) | (bytes[offset + 1] << 8) | bytes[offset + 2];

/** Best-effort status decode; returns null for frames outside the envelope. */
export function decodeStatus(bytes) {
  if (bytes.length < 14 || bytes[0] !== HEADER || bytes[1] !== TYPE_REQUEST) return null;
  return {
    beltState: bytes[2],
    speedRaw: bytes[3],
    speedKmh: bytes[3] / 10,
    mode: bytes[4],
    timeSec: be24(bytes, 5),
    distRaw: be24(bytes, 8),
    distKm: be24(bytes, 8) / 100,
    steps: be24(bytes, 11),
  };
}

export class KingsmithTreadmill {
  constructor(device, server) {
    this.id = 'kingsmith';
    this.label = 'KingSmith (fe00)';
    this.verified = false;
    this.device = device;
    this.server = server;
    this.writeChar = null;
    this.notifyChar = null;
    this.onStatus = null;
    this.onDisconnect = null;
    this._onFrame = (event) => this._handleFrame(event);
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
    const service = await this.server.getPrimaryService(KINGSMITH_SERVICE);

    this.writeChar = await service.getCharacteristic(CHAR_WRITE);
    this.notifyChar = await service.getCharacteristic(CHAR_NOTIFY);
    this.notifyChar.addEventListener('characteristicvaluechanged', this._onFrame);
    await this.notifyChar.startNotifications();

    // Manual mode is required before the belt accepts start/speed commands.
    await this.setMode(MODE.MANUAL);
    await this.requestStatus();
    log('pad', 'KingSmith ready');
  }

  async _send(label, bytes) {
    if (!this.writeChar) throw new Error('pad not connected');
    log('pad', 'tx ' + label + ' -> ' +
      [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' '));
    if (this.writeChar.writeValueWithResponse) {
      await this.writeChar.writeValueWithResponse(bytes);
    } else {
      await this.writeChar.writeValue(bytes);
    }
    // The pad drops commands sent back to back.
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  setMode(mode) { return this._send('mode=' + mode, buildFrame(CMD_MODE, [mode])); }
  start() { return this._send('belt=on', buildFrame(CMD_BELT, [1])); }
  stop() { return this._send('belt=off', buildFrame(CMD_BELT, [0])); }
  requestStatus() { return this._send('status?', buildFrame(0x00, [0])); }

  setSpeed(kmh) {
    const clamped = Math.min(SPEED_MAX, Math.max(SPEED_MIN, kmh));
    return this._send('speed=' + clamped.toFixed(1),
      buildFrame(CMD_SPEED, [Math.round(clamped * 10)]));
  }

  async disconnect() {
    if (!this.device) return;
    this.device.removeEventListener('gattserverdisconnected', this._onGattLost);
    if (this.notifyChar) {
      try { await this.notifyChar.stopNotifications(); } catch { /* best effort */ }
      this.notifyChar.removeEventListener('characteristicvaluechanged', this._onFrame);
    }
    if (this.device.gatt && this.device.gatt.connected) this.device.gatt.disconnect();
    log('pad', 'disconnected');
  }

  _handleFrame(event) {
    const bytes = new Uint8Array(event.target.value.buffer);
    const status = decodeStatus(bytes);
    log('pad', 'rx ' + [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(' ') +
      (status ? '' : ' (unrecognised envelope)'));
    if (status && this.onStatus) {
      this.onStatus({
        running: status.beltState !== 0,
        speedKmh: status.speedKmh,
        distKm: status.distKm,
        timeSec: status.timeSec,
        steps: status.steps,
        raw: status,
      });
    }
  }
}
