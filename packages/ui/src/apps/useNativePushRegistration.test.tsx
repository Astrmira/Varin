import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, expect, it, vi } from 'vitest';
import { useNativePushRegistration } from './useNativePushRegistration';

const mock = vi.hoisted(() => ({
  getAvailability: vi.fn(),
  checkPermissions: vi.fn(async () => ({ receive: 'granted' })),
  requestPermissions: vi.fn(),
  addListener: vi.fn(async () => ({ remove: vi.fn() })),
  register: vi.fn(async () => {}),
  state: { hostKey: 'connected', nativeNotificationsEnabled: true },
  apis: vi.fn(),
  secrets: new Map<string, string>(),
}));

vi.mock('@capacitor/core', () => ({
  registerPlugin: () => ({ getAvailability: mock.getAvailability }),
}));
vi.mock('@capacitor/push-notifications', () => ({ PushNotifications: mock }));
vi.mock('@aparajita/capacitor-secure-storage', () => ({ SecureStorage: {
  internalGetItem: async ({ prefixedKey }: { prefixedKey: string }) => ({ data: mock.secrets.get(prefixedKey) }),
  internalSetItem: async ({ prefixedKey, data }: { prefixedKey: string; data: string }) => { mock.secrets.set(prefixedKey, data); },
  internalRemoveItem: async ({ prefixedKey }: { prefixedKey: string }) => ({ success: mock.secrets.delete(prefixedKey) }),
} }));
vi.mock('@/lib/runtime-api/registry', () => ({ getRegisteredRuntimeAPIs: mock.apis }));
vi.mock('@/stores/useThreadStore', () => ({
  useThreadStore: Object.assign((select: (state: { hostKey: string }) => unknown) => select(mock.state), { getState: () => mock.state }),
}));
vi.mock('@/stores/useUIStore', () => ({
  useUIStore: (select: (state: { nativeNotificationsEnabled: boolean }) => unknown) =>
    select(mock.state),
}));

function ConnectedPhone() {
  useNativePushRegistration({ enabled: true });
  return null;
}

afterEach(() => {
  mock.state.hostKey = 'connected';
  mock.state.nativeNotificationsEnabled = true;
  mock.apis.mockReset();
  mock.secrets.clear();
  vi.unstubAllGlobals();
});

it.each([
  { platform: 'android', available: false, registers: false },
  { platform: 'android', available: true, registers: true },
  { platform: 'ios', available: false, registers: true },
])('registers push on $platform with availability $available only when supported', async ({ platform, available, registers }) => {
  vi.clearAllMocks();
  mock.getAvailability.mockResolvedValue({ available });
  const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'Capacitor', {
    configurable: true,
    value: { getPlatform: () => platform, isNativePlatform: () => true },
  });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const root = createRoot(document.getElementById('root')!);
  try {
    await act(async () => root.render(<ConnectedPhone />));
    await vi.dynamicImportSettled();
    expect(mock.getAvailability).toHaveBeenCalledTimes(platform === 'android' ? 1 : 0);
    expect(mock.checkPermissions).toHaveBeenCalledTimes(registers ? 1 : 0);
    expect(mock.register).toHaveBeenCalledTimes(registers ? 1 : 0);
    expect(mock.requestPermissions).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('retains an unconfirmed registration across remount and revokes it through the original Host', async () => {
  const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'Capacitor', { configurable: true, value: { getPlatform: () => 'ios', isNativePlatform: () => true } });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const registered = vi.fn(async () => { throw new Error('response lost'); });
  const withdrawn = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true });
  mock.apis.mockReturnValue({ push: { registerApnsToken: registered, unregisterApnsToken: withdrawn } });
  mock.addListener.mockClear();
  let root = createRoot(document.getElementById('root')!);
  try {
    await act(async () => root.render(<ConnectedPhone />));
    await vi.dynamicImportSettled();
    const listeners = mock.addListener.mock.calls as unknown as [string, (token: { value: string }) => void][];
    await act(async () => listeners.find(([event]) => event === 'registration')![1]({ value: 'original-token' }));
    expect(registered).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
    root = createRoot(document.getElementById('root')!);

    mock.state.hostKey = 'another-host';
    mock.state.nativeNotificationsEnabled = false;
    await act(async () => root.render(<ConnectedPhone />));
    expect(withdrawn).not.toHaveBeenCalled();

    mock.state.hostKey = 'connected';
    await act(async () => root.render(<ConnectedPhone />));
    expect(withdrawn).toHaveBeenCalledExactlyOnceWith({ token: 'original-token' });
    expect(mock.secrets.size).toBe(1);
    await act(async () => { window.dispatchEvent(new window.Event('online')); });
    expect(withdrawn).toHaveBeenCalledTimes(2);
    expect(mock.secrets.size).toBe(0);
  } finally {
    await act(async () => root.unmount());
  }
});
