import { SecureStorage } from '@aparajita/capacitor-secure-storage';
import { isCapacitorApp } from '@/lib/platform';

// Call the native bridge directly. The high-level plugin wrapper lazy-loads a
// platform module that can stall inside the mobile webview.
const nativeSecure = SecureStorage as unknown as {
  internalSetItem(options: { prefixedKey: string; data: string; sync: boolean; access: number }): Promise<void>;
  internalGetItem(options: { prefixedKey: string; sync: boolean }): Promise<{ data: string | null }>;
  internalRemoveItem(options: { prefixedKey: string; sync: boolean }): Promise<{ success: boolean }>;
};

const secureKey = (scope: 'token' | 'push', key: string) => `varin.mobile.${scope}.${encodeURIComponent(key)}`;
type Scope = Parameters<typeof secureKey>[0];
const KEYCHAIN_ACCESS_WHEN_UNLOCKED = 0;

async function bounded<T>(run: () => Promise<T>, fallback: T): Promise<T> {
  if (!isCapacitorApp()) return fallback;
  let timeout: number | undefined;
  try {
    return await Promise.race([
      run().catch(() => fallback),
      new Promise<T>(resolve => { timeout = window.setTimeout(() => resolve(fallback), 3000); }),
    ]);
  } finally {
    if (timeout !== undefined) window.clearTimeout(timeout);
  }
}

/** Null means absent; undefined means the native store could not be read. */
export const readMobileSecret = (scope: Scope, key: string) => bounded<string | null | undefined>(async () =>
  (await nativeSecure.internalGetItem({ prefixedKey: secureKey(scope, key), sync: false })).data ?? null, undefined);

export const writeMobileSecret = (scope: Scope, key: string, data: string) => bounded(async () => {
  await nativeSecure.internalSetItem({ prefixedKey: secureKey(scope, key), data, sync: false, access: KEYCHAIN_ACCESS_WHEN_UNLOCKED });
  return true;
}, false);

export const removeMobileSecret = (scope: Scope, key: string) => bounded(async () =>
  (await nativeSecure.internalRemoveItem({ prefixedKey: secureKey(scope, key), sync: false })).success, false);
