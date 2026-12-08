import { sleep } from './util.js';
import { WilinkPad, WILINK_SERVICE } from './wilink.js';
import { FtmsPad, FTMS_SERVICE, FTMS_NAME_PREFIXES } from './ftms.js';

export const OPTIONAL_SERVICES = [WILINK_SERVICE, FTMS_SERVICE, 0x180a];

export class UnsupportedDeviceError extends Error {}

export const bluetoothAvailable = () => typeof navigator !== 'undefined' && !!navigator.bluetooth;

export async function requestDevice({ showAll = false } = {}) {
  const options = showAll
    ? { acceptAllDevices: true, optionalServices: OPTIONAL_SERVICES }
    : {
        // Many pads don't put their service UUID in the advertisement, so match on name too.
        filters: [
          { namePrefix: 'WalkingPad' },
          { namePrefix: 'KS-' },
          { namePrefix: 'ZP-' },
          { services: [WILINK_SERVICE] },
          { services: [FTMS_SERVICE] },
        ],
        optionalServices: OPTIONAL_SERVICES,
      };
  return navigator.bluetooth.requestDevice(options);
}

/**
 * Connect to the GATT server and pick the matching protocol driver.
 * KingSmith firmware sometimes drops the first connection after a previous
 * session, so retry a few times. The returned pad is not initialised yet:
 * attach listeners, then call pad.init().
 */
export async function openPad(device, { attempts = 3, retryDelayMs = 1500, driverOpts = {} } = {}) {
  const ftmsFirst = FTMS_NAME_PREFIXES.some((p) => (device.name || '').startsWith(p));
  const drivers = ftmsFirst ? [FtmsPad, WilinkPad] : [WilinkPad, FtmsPad];
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      const server = await device.gatt.connect();
      for (const Driver of drivers) {
        let service;
        try {
          service = await server.getPrimaryService(Driver.SERVICE);
        } catch {
          continue;
        }
        return await Driver.open(device, service, driverOpts);
      }
      throw new UnsupportedDeviceError(
        `${device.name || 'This device'} has neither the WiLink (0xFE00) nor the FTMS (0x1826) service.`,
      );
    } catch (e) {
      try {
        device.gatt.disconnect();
      } catch {
        /* ignore */
      }
      if (e instanceof UnsupportedDeviceError) throw e;
      lastErr = e;
      if (i < attempts) await sleep(retryDelayMs * i);
    }
  }
  throw lastErr;
}
