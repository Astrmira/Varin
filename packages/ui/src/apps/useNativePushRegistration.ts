import React from 'react';
import { getRuntimeEndpointGeneration, getRuntimeKey } from '@varin/application-client';

import { getRegisteredRuntimeAPIs } from '@/lib/runtime-api/registry';
import { getClientPlatform } from '@/lib/platform';
import { useThreadStore } from '@/stores/useThreadStore';
import { useUIStore } from '@/stores/useUIStore';
import { threadDeepLinkHostKey } from './threadDeepLinkNavigation';
import { readMobileSecret, removeMobileSecret, writeMobileSecret } from './mobileSecureStorage';

/**
 * Registers the native push token with the connected server so the app can
 * receive remote push even when suspended/closed. Delivery goes through the central relay
 * (server posts generic text → relay signs+sends) — see
 * `packages/web/application-host/lib/notifications/APNS.md`.
 *
 * Lazy-imports `@capacitor/push-notifications` (only present in the Capacitor shell),
 * mirroring the other `@capacitor/*` integrations in MobileApp. On `registration` the
 * device token is sent to the server via `apis.push.registerApnsToken`; tapping a push
 * deep-links to its session. Pass `enabled = isNativeMobileApp && isConnected`; the hook
 * additionally gates on the `nativeNotificationsEnabled` setting and re-registers when
 * the connection (and thus the active server endpoint) changes.
 */
// iOS uses APNs and Android builds with Firebase configured use FCM.
// The relay routes each token based on its platform.
// APNs environment of this build. Xcode/dev-signed installs get sandbox device tokens,
// TestFlight/App Store installs get production ones; the native iOS shell reports which via
// a global injected in SceneDelegate (see packages/mobile/ios/App/App/AppDelegate.swift).
// Undefined when the global is absent (Android, or a shell predating the injection) — the
// server then defaults to production, matching released builds.
const getApnsEnvironment = (): 'sandbox' | 'production' | undefined => {
  if (typeof window === 'undefined') return undefined;
  const env = (window as typeof window & { __VARIN_APNS_ENV__?: string }).__VARIN_APNS_ENV__;
  if (env === 'development') return 'sandbox';
  if (env === 'production') return 'production';
  return undefined;
};

const isNativePushPlatform = (): boolean => {
  if (typeof window === 'undefined') return false;
  const capacitor = (window as typeof window & { Capacitor?: { getPlatform?: () => string } }).Capacitor;
  const platform = capacitor?.getPlatform?.();
  return platform === 'ios' || platform === 'android';
};

const isNativePushAvailable = async (): Promise<boolean> => {
  if (getClientPlatform() === 'ios') return true;
  const { registerPlugin } = await import('@capacitor/core');
  const support = registerPlugin<{
    getAvailability(): Promise<{ available: boolean }>;
  }>('NativePushSupport');
  // The Android plugin is installed even when no default Firebase app exists.
  // Calling its register method in that state can terminate the native process.
  return (await support.getAvailability()).available;
};

const pending = new Map<string, Promise<void>>();

function updateRegistration(key: string, work: (tokens: Set<string>) => Promise<void>) {
  const update = (pending.get(key) ?? Promise.resolve()).then(async () => {
    const stored = await readMobileSecret('push', key);
    if (stored === undefined) return;
    const tokens: unknown = stored === null ? [] : JSON.parse(stored);
    if (!Array.isArray(tokens) || !tokens.every(token => typeof token === 'string')) return;
    await work(new Set<string>(tokens));
  }).catch(() => undefined).finally(() => {
    if (pending.get(key) === update) pending.delete(key);
  });
  pending.set(key, update);
}

export const useNativePushRegistration = (options: { enabled: boolean }): void => {
  const { enabled } = options;
  const hostKey = useThreadStore(state => state.hostKey);
  const nativeNotificationsEnabled = useUIStore((state) => state.nativeNotificationsEnabled);
  const generation = getRuntimeEndpointGeneration();
  const registrationKey = JSON.stringify([getRuntimeKey(), hostKey]);

  React.useEffect(() => {
    if (!enabled || !nativeNotificationsEnabled || !isNativePushPlatform()) {
      return;
    }

    let disposed = false;
    const isCurrent = () => !disposed && generation === getRuntimeEndpointGeneration() && hostKey === useThreadStore.getState().hostKey;
    const cleanup: Array<() => void> = [];

    void import('@capacitor/push-notifications')
      .then(async ({ PushNotifications }) => {
        if (disposed) return;
        const available = await isNativePushAvailable();
        if (!available || disposed) return;

        let permission = await PushNotifications.checkPermissions().catch(() => null);
        if (permission?.receive !== 'granted') {
          permission = await PushNotifications.requestPermissions().catch(() => null);
        }
        if (permission?.receive !== 'granted') {
          return;
        }

        const listen = async (handle: Promise<{ remove(): Promise<void> }>) => {
          const listener = await handle;
          if (disposed) await listener.remove();
          else cleanup.push(() => void listener.remove());
        };
        await listen(PushNotifications.addListener('registration', (token) => {
          if (!isCurrent()) return;
          updateRegistration(registrationKey, async tokens => {
            if (!isCurrent()) return;
            if (!tokens.has(token.value)) {
              // Record the intent before POST. The Host may accept it even if
              // the mobile connection drops before the response comes back.
              tokens.add(token.value);
              if (!await writeMobileSecret('push', registrationKey, JSON.stringify([...tokens]))) return;
            }
            if (!isCurrent()) return;
            await getRegisteredRuntimeAPIs()?.push?.registerApnsToken?.({
              token: token.value,
              hostKey: threadDeepLinkHostKey(hostKey),
              platform: getClientPlatform(),
              environment: getApnsEnvironment(),
            });
          });
        }));

        if (!isCurrent()) return;
        await listen(PushNotifications.addListener('registrationError', (error) => {
          console.warn('[Push] APNs registration error:', error);
        }));

        // Note: notification-tap handling lives in the deep-link layer (`useDeepLinkSource`
        // in deepLinkNavigation), registered unconditionally so cold-launch taps aren't lost
        // while disconnected.

        if (isCurrent()) await PushNotifications.register();
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      cleanup.forEach((remove) => remove());
    };
  }, [enabled, nativeNotificationsEnabled, hostKey, generation, registrationKey]);

  // Reconcile on the original connection after an offline preference change,
  // a cold launch, or when the connection becomes reachable again.
  React.useEffect(() => {
    if (!enabled || nativeNotificationsEnabled || !isNativePushPlatform()) return;
    let disposed = false;
    const isCurrent = () => !disposed && generation === getRuntimeEndpointGeneration() && hostKey === useThreadStore.getState().hostKey;
    const reconcile = () => updateRegistration(registrationKey, async tokens => {
      if (!isCurrent() || !tokens.size) return;
      const initialSize = tokens.size;
      for (const token of tokens) {
        if (!isCurrent()) break;
        const removed = await getRegisteredRuntimeAPIs()?.push?.unregisterApnsToken?.({ token }).catch(() => null);
        if (removed?.ok) tokens.delete(token);
      }
      if (tokens.size === initialSize) return;
      if (tokens.size) await writeMobileSecret('push', registrationKey, JSON.stringify([...tokens]));
      else await removeMobileSecret('push', registrationKey);
    });
    const foreground = () => { if (document.visibilityState === 'visible') reconcile(); };
    reconcile();
    window.addEventListener('online', reconcile);
    document.addEventListener('visibilitychange', foreground);
    return () => {
      disposed = true;
      window.removeEventListener('online', reconcile);
      document.removeEventListener('visibilitychange', foreground);
    };
  }, [enabled, nativeNotificationsEnabled, hostKey, generation, registrationKey]);
};
