import type { DesktopNotificationDelivery } from '@varin/application-client';
import { canUseElectronDesktopIPC, invokeDesktop } from '@/lib/desktop';
import { commitDevicePreferences, useUIStore } from '@/stores/useUIStore';
import { applyAuthoritativeSettings } from '@/lib/settingsApplication';

export async function readNotificationDelivery(): Promise<DesktopNotificationDelivery> {
  if (canUseElectronDesktopIPC()) {
    const current = await invokeDesktop('desktop_get_notification_delivery');
    if (current) return current;
  }
  const { nativeNotificationsEnabled, notificationMode } = useUIStore.getState();
  return { nativeNotificationsEnabled, notificationMode };
}

export async function updateNotificationDelivery(patch: Partial<DesktopNotificationDelivery>): Promise<void> {
  if (canUseElectronDesktopIPC()) {
    const saved = await invokeDesktop('desktop_set_notification_delivery', patch);
    if (!saved) throw new Error('Desktop notification settings are unavailable');
    applyAuthoritativeSettings(() => useUIStore.setState(saved));
  } else {
    commitDevicePreferences(patch);
  }
}
