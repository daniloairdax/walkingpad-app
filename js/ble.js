// Web Bluetooth helpers: UUID normalisation, byte formatting, and the GATT
// probe behind the Explore tab.

import { log } from './log.js';

export const hasWebBluetooth = () =>
  typeof navigator !== 'undefined' && !!navigator.bluetooth;

const BASE_SUFFIX = '-0000-1000-8000-00805f9b34fb';

/** Accepts 180d, 0x180d, or a full UUID; returns a full lowercase UUID. */
export function fullUuid(input) {
  const raw = String(input).trim().toLowerCase().replace(/^0x/, '');
  if (!raw) return null;
  if (/^[0-9a-f]{4}$/.test(raw)) return '0000' + raw + BASE_SUFFIX;
  if (/^[0-9a-f]{8}$/.test(raw)) return raw + BASE_SUFFIX;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw)) return raw;
  return null;
}

/** Collapses a Bluetooth-SIG base UUID to its 16-bit short form. */
export function shortUuid(uuid) {
  const u = String(uuid).toLowerCase();
  if (u.startsWith('0000') && u.endsWith(BASE_SUFFIX)) return u.slice(4, 8);
  return u;
}

const KNOWN = {
  '1800': 'Generic Access',
  '1801': 'Generic Attribute',
  '180a': 'Device Information',
  '180d': 'Heart Rate',
  '180f': 'Battery',
  '1816': 'Cycling Speed and Cadence',
  '1818': 'Cycling Power',
  '181a': 'Environmental Sensing',
  '1826': 'Fitness Machine (FTMS)',
  '183e': 'Physical Activity Monitor',
  '2a19': 'Battery Level',
  '2a37': 'Heart Rate Measurement',
  '2a38': 'Body Sensor Location',
  '2acc': 'Fitness Machine Feature',
  '2acd': 'Treadmill Data',
  '2ad9': 'Fitness Machine Control Point',
  '2ada': 'Fitness Machine Status',
  'fe00': 'KingSmith WalkingPad (vendor)',
  'fe01': 'WalkingPad notify (vendor)',
  'fe02': 'WalkingPad write (vendor)',
  'fee0': 'Huami/Xiaomi main (vendor)',
  'fee1': 'Huami/Xiaomi auth (vendor)',
  'fee7': 'Xiaomi (vendor)',
  'ffe0': 'Generic vendor serial',
  'fff0': 'Generic vendor serial',
};

export function describeUuid(uuid) {
  const short = shortUuid(uuid);
  return KNOWN[short] ? short + ' - ' + KNOWN[short] : short;
}

export const hex = (buffer) =>
  [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, '0')).join(' ');

/** Service UUIDs worth probing blind. Order is cosmetic only. */
export const DEFAULT_CANDIDATES = [
  '1800', '1801', '180a', '180d', '180f',
  '1816', '1818', '181a', '1826', '183e',
  'fe00', 'fee0', 'fee1', 'fee7',
  'ffe0', 'ffe5', 'fff0', 'ff00', 'fe59',
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
];

export function parseCandidates(text) {
  const uuids = new Set();
  const invalid = [];
  for (const token of String(text).split(/[\s,;]+/).filter(Boolean)) {
    const full = fullUuid(token);
    if (full) uuids.add(full);
    else invalid.push(token);
  }
  return { uuids: [...uuids], invalid };
}

const flagsOf = (chr) =>
  Object.entries({
    read: chr.properties.read,
    write: chr.properties.write,
    writeNR: chr.properties.writeWithoutResponse,
    notify: chr.properties.notify,
    indicate: chr.properties.indicate,
  })
    .filter((pair) => pair[1])
    .map((pair) => pair[0]);

/**
 * Connects to a device and walks every service the platform will surface.
 * Returns plain data; the caller owns all rendering.
 */
export async function probeDevice(device, options = {}) {
  const listenMs = options.listenMs || 0;
  const onPacket = options.onPacket;

  log('probe', 'connecting to "' + (device.name || '(unnamed)') + '" id=' + device.id);
  const server = await device.gatt.connect();

  let services = [];
  try {
    services = await server.getPrimaryServices();
  } catch (err) {
    log('probe', 'getPrimaryServices failed', err);
  }
  log('probe', services.length + ' service(s) visible');

  const subscriptions = [];
  const found = [];

  for (const service of services) {
    const entry = { uuid: service.uuid, label: describeUuid(service.uuid), characteristics: [] };
    found.push(entry);
    log('probe', 'service ' + entry.label + ' (' + service.uuid + ')');

    let chars = [];
    try {
      chars = await service.getCharacteristics();
    } catch (err) {
      entry.error = String(err.message || err);
      log('probe', '  characteristics failed', err);
      continue;
    }

    for (const chr of chars) {
      const info = { uuid: chr.uuid, label: describeUuid(chr.uuid), flags: flagsOf(chr) };
      entry.characteristics.push(info);

      if (chr.properties.read) {
        try {
          info.value = hex((await chr.readValue()).buffer);
        } catch (err) {
          info.readError = String(err.message || err);
        }
      }
      log('probe', '  char ' + info.label + ' [' + (info.flags.join(',') || 'none') + ']' +
        (info.value ? ' = ' + info.value : '') +
        (info.readError ? ' read-error: ' + info.readError : ''));

      if (listenMs > 0 && (chr.properties.notify || chr.properties.indicate)) {
        try {
          const handler = (event) => {
            const bytes = hex(event.target.value.buffer);
            log('notify', shortUuid(chr.uuid) + ' <- ' + bytes);
            if (onPacket) onPacket(chr.uuid, bytes);
          };
          chr.addEventListener('characteristicvaluechanged', handler);
          await chr.startNotifications();
          subscriptions.push({ chr, handler });
          info.subscribed = true;
        } catch (err) {
          info.notifyError = String(err.message || err);
          log('probe', '  subscribe failed on ' + shortUuid(chr.uuid), err);
        }
      }
    }
  }

  if (subscriptions.length) {
    log('probe', 'listening ' + listenMs + 'ms on ' + subscriptions.length + ' characteristic(s)');
    await new Promise((resolve) => setTimeout(resolve, listenMs));
    for (const sub of subscriptions) {
      try { await sub.chr.stopNotifications(); } catch { /* best effort */ }
      sub.chr.removeEventListener('characteristicvaluechanged', sub.handler);
    }
    log('probe', 'listening finished');
  }

  return { name: device.name || '(unnamed)', id: device.id, services: found };
}
