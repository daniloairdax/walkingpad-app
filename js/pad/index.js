// Treadmill connection.
//
// The WP901F exposes standard FTMS (0x1826) and grants control, so that is
// the only protocol implemented. It also exposes a FitShow vendor channel on
// fff0, but everything we need is available through the standard profile, and
// a second control path with reverse-engineered bytes would be a liability
// rather than a feature.

import { log } from '../log.js?v=b23-big-controls';
import { connectAndDiscover } from '../ble.js?v=b23-big-controls';
import { FtmsTreadmill, FTMS_SERVICE } from './ftms.js?v=b23-big-controls';

const BATTERY_SERVICE = '0000180f-0000-1000-8000-00805f9b34fb';
const DEVICE_INFO_SERVICE = '0000180a-0000-1000-8000-00805f9b34fb';

const OPTIONAL_SERVICES = [FTMS_SERVICE, BATTERY_SERVICE, DEVICE_INFO_SERVICE];

// A pad only appears in the chooser if it matches a filter, so the FitShow
// name prefix is included alongside the service: not every pad puts its
// service UUIDs in the advertisement packet.
const FILTERS = [
  { services: [FTMS_SERVICE] },
  { namePrefix: 'FS-' },
  { namePrefix: 'WP' },
];

/**
 * Opens the device chooser and returns an attached, ready driver.
 * @param {{ anyDevice?: boolean }} options  anyDevice lists every nearby
 *   device, for a pad that advertises neither the service nor a known prefix.
 */
export async function connectPad(options = {}) {
  const request = options.anyDevice
    ? { acceptAllDevices: true, optionalServices: OPTIONAL_SERVICES }
    : { filters: FILTERS, optionalServices: OPTIONAL_SERVICES };

  const device = await navigator.bluetooth.requestDevice(request);
  log('pad', 'selected "' + (device.name || '(unnamed)') + '"');

  const discovered = await connectAndDiscover(device);
  const server = discovered.server;
  const services = discovered.uuids;
  log('pad', 'services: ' + (services.join(', ') || 'none visible'));

  if (!services.includes(FTMS_SERVICE)) {
    if (device.gatt.connected) device.gatt.disconnect();
    throw new Error(
      '"' + (device.name || 'this device') + '" does not expose the standard ' +
      'Fitness Machine Service. Services seen: ' + (services.join(', ') || 'none') +
      '. Use the Explore tab and send the log.'
    );
  }

  const driver = new FtmsTreadmill(device, server);
  await driver.attach({ monitorOnly: options.monitorOnly });
  return driver;
}
