import crypto from 'node:crypto';
import fsPromises from 'node:fs/promises';
import http2 from 'node:http2';
import { createMobileDeviceStore } from '../mobile/device-store.js';
import { createMobilePairingRuntime } from '../mobile/pairing-runtime.js';
import { createMobilePushRuntime } from '../mobile/push-runtime.js';
import { createApnsRuntime } from './apns-runtime.js';
import { createPushRuntime } from './push-runtime.js';

type Settings = Pick<Parameters<typeof createPushRuntime>[0], 'readSettingsFromDisk' | 'updateSettingsOnDisk'>;

/** Reopen persisted registrations for this Host, with fresh visibility and delivery state. */
export function createHostNotificationChannels(options: Settings & {
  webSubscriptions: string;
  apnsTokens: string;
  mobileDevices: string;
}): {
  web: ReturnType<typeof createPushRuntime>;
  apns: ReturnType<typeof createApnsRuntime>;
  mobileDeviceStore: ReturnType<typeof createMobileDeviceStore>;
  mobilePairingRuntime: ReturnType<typeof createMobilePairingRuntime>;
  mobilePushRuntime: ReturnType<typeof createMobilePushRuntime>;
} {
  const settings = { readSettingsFromDisk: options.readSettingsFromDisk, updateSettingsOnDisk: options.updateSettingsOnDisk };
  const web = createPushRuntime({ ...settings, PUSH_SUBSCRIPTIONS_FILE_PATH: options.webSubscriptions });
  const apns = createApnsRuntime({ ...settings, crypto, fsPromises, http2, APNS_TOKENS_FILE_PATH: options.apnsTokens });
  const mobileDeviceStore = createMobileDeviceStore({ crypto, mobileDevicesFilePath: options.mobileDevices });
  const mobilePairingRuntime = createMobilePairingRuntime({ crypto, deviceStore: mobileDeviceStore });
  const mobilePushRuntime = createMobilePushRuntime({ deviceStore: mobileDeviceStore });
  return { web, apns, mobileDeviceStore, mobilePairingRuntime, mobilePushRuntime };
}
