// Treadmill connection: one chooser, then protocol detection.
//
// Which protocol a pad speaks is a property of the pad, not of the user, so
// it is detected rather than configured. FTMS wins when present because it is
// the standard profile and acknowledges its commands; the vendor services are
// fallbacks.

import { log } from '../log.js';
import { FtmsTreadmill, FTMS_SERVICE } from './ftms.js';
import { FitshowTreadmill, FITSHOW_SERVICE } from './fitshow.js';
import { KingsmithTreadmill, KINGSMITH_SERVICE } from './kingsmith.js';

export { SPEED_MIN, SPEED_MAX } from './ftms.js';

const BATTERY_SERVICE = '0000180f-0000-1000-8000-00805f9b34fb';
const DEVICE_INFO_SERVICE = '0000180a-0000-1000-8000-00805f9b34fb';

// Ordered by preference: standard profile first, then vendor transports.
const DRIVERS = [
  { uuid: FTMS_SERVICE, Driver: FtmsTreadmill },
  { uuid: FITSHOW_SERVICE, Driver: FitshowTreadmill },
  { uuid: KINGSMITH_SERVICE, Driver: KingsmithTreadmill },
];

const PAD_SERVICES = DRIVERS.map((entry) => entry.uuid);

const OPTIONAL_SERVICES = [...PAD_SERVICES, BATTERY_SERVICE, DEVICE_INFO_SERVICE];

/**
 * A pad only appears in the chooser if it advertises a service we filter on,
 * so name prefixes are included too: FitShow pads advertise as "FS-xxxxxx"
 * and do not always put fff0 in the advertisement packet.
 */
const FILTERS = [
  ...PAD_SERVICES.map((uuid) => ({ services: [uuid] })),
  { namePrefix: 'FS-' },
  { namePrefix: 'WP' },
  { namePrefix: 'KS-' },
];

/**
 * Opens the device chooser and returns an attached driver.
 * @param {{ anyDevice?: boolean }} options  anyDevice lists every nearby
 *   device, for a pad that advertises neither a known service nor a known
 *   name prefix.
 */
export async function connectPad(options = {}) {
  const request = options.anyDevice
    ? { acceptAllDevices: true, optionalServices: OPTIONAL_SERVICES }
    : { filters: FILTERS, optionalServices: OPTIONAL_SERVICES };

  const device = await navigator.bluetooth.requestDevice(request);
  log('pad', 'selected "' + (device.name || '(unnamed)') + '" id=' + device.id);

  const server = await device.gatt.connect();

  let services = [];
  try {
    services = (await server.getPrimaryServices()).map((s) => s.uuid);
    log('pad', 'services: ' + (services.join(', ') || 'none visible'));
  } catch (err) {
    log('pad', 'could not enumerate services', err);
  }

  const match = DRIVERS.find((entry) => services.includes(entry.uuid));
  if (!match) {
    if (device.gatt.connected) device.gatt.disconnect();
    throw new Error(
      'No known treadmill service on "' + (device.name || 'this device') + '". ' +
      'Services seen: ' + (services.join(', ') || 'none') + '. ' +
      'Use the Explore tab and send the log.'
    );
  }

  const driver = new match.Driver(device, server);
  log('pad', 'using driver: ' + driver.label + (driver.verified ? '' : ' (unverified)'));
  await driver.attach();
  return driver;
}
