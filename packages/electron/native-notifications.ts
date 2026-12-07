import { Notification } from 'electron';
import type { DesktopNotificationDelivery } from '@varin/application-client/desktop';
import type { RendererRuntimeConfig } from './electron-runtime.js';
import { recordOf } from './runtime-types.js';
import { runtimeTargetKey, type ThreadWindowIdentity } from './thread-window-target.js';

const normalizeNotificationInput = (raw: unknown): Record<string, unknown> => {
  if (!raw || typeof raw !== 'object') return {};
  const value = recordOf(raw);
  // UI IPC path wraps in { payload: {...} }; sidecar stdout path is flat.
  if (value.payload && typeof value.payload === 'object') {
    return { ...value, ...recordOf(value.payload) };
  }
  return value;
};

export function createDesktopNotifications({ foregroundFocused, focusForeground, focusThread, focusExternal }: {
  foregroundFocused(): boolean;
  focusForeground(): void;
  focusThread(target: ThreadWindowIdentity, runtime: Partial<RendererRuntimeConfig>): Promise<unknown>;
  focusExternal?(id: string, runtime: Partial<RendererRuntimeConfig>): Promise<unknown>;
}) {
  // Keep references to live notifications so they aren't garbage-collected
  // before the OS fires click/close. On macOS, losing the JS reference causes
  // click events to silently stop firing after ~1 min.
  // See https://blog.bloomca.me/2025/02/22/electron-mac-notifications
  const activeNotifications = new Set<Notification>();
  const nativeNotificationClaims = new Map<string, number>();
  const NATIVE_NOTIFICATION_DEDUPE_TTL_MS = 5000;

  const getNativeNotificationClaimKey = (payload: Record<string, unknown>): string => {
    const tag = typeof payload?.tag === 'string' ? payload.tag.trim() : '';
    if (tag) return tag;
    return [payload?.threadId, payload?.branchId, payload?.kind, payload?.title, payload?.body]
      .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
      .map((value) => value.trim())
      .join('|');
  };

  const claimNativeNotification = (key: string): boolean => {
    const now = Date.now();
    for (const [claimKey, claimedAt] of nativeNotificationClaims) {
      if (now - claimedAt > NATIVE_NOTIFICATION_DEDUPE_TTL_MS) {
        nativeNotificationClaims.delete(claimKey);
      }
    }

    const claimedAt = nativeNotificationClaims.get(key);
    if (claimedAt !== undefined && now - claimedAt < NATIVE_NOTIFICATION_DEDUPE_TTL_MS) {
      return false;
    }

    nativeNotificationClaims.set(key, now);
    return true;
  };

  return (
    rawInput: unknown, runtimeConfig: Partial<RendererRuntimeConfig> = {}, delivery?: DesktopNotificationDelivery,
  ): boolean => {
    const payload = normalizeNotificationInput(rawInput);
    if (delivery?.nativeNotificationsEnabled === false) return false;
    const requireHidden = Boolean(payload.requireHidden ?? payload.require_hidden) || delivery?.notificationMode === 'hidden-only';

    if (requireHidden && foregroundFocused()) {
      return false;
    }

    if (!Notification.isSupported()) {
      return false;
    }

    if (!claimNativeNotification(JSON.stringify([runtimeTargetKey(runtimeConfig), getNativeNotificationClaimKey(payload)]))) {
      return false;
    }

    const title = typeof payload.title === 'string' && payload.title.trim()
      ? payload.title.trim()
      : 'Varin';
    const body = typeof payload.body === 'string' ? payload.body : '';
    const threadId = typeof payload.threadId === 'string' && payload.threadId.trim()
      ? payload.threadId.trim()
      : null;
    const branchId = typeof payload.branchId === 'string' ? payload.branchId.trim() : '';
    const directory = typeof payload.directory === 'string' && payload.directory.trim()
      ? payload.directory.trim()
      : null;

    const notification = new Notification({
      title,
      body,
      silent: false,
      ...(process.platform === 'darwin' ? { sound: 'Glass' } : {}),
    });

    activeNotifications.add(notification);
    const release = () => { activeNotifications.delete(notification); };

    notification.on('click', () => {
      if (typeof payload.externalConversationId === 'string' && focusExternal) void focusExternal(payload.externalConversationId, runtimeConfig);
      else if (threadId && branchId) void focusThread({ threadId, branchId, directory }, runtimeConfig);
      else focusForeground();
      release();
    });
    notification.on('close', release);
    notification.on('failed', release);

    notification.show();
    return true;
  };
}
