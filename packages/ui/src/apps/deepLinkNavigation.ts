import React from 'react';
import { getRuntimeKey, getRuntimeEndpointGeneration, publishPluginInstallIntent } from '@varin/application-client';
import { followThreadDeepLink, parseThreadDeepLinkHostKey, threadDeepLinkHostKey } from './threadDeepLinkNavigation';

import { connectMobileDeepLinkHost } from './mobileConnections';
import { isCapacitorApp } from '@/lib/platform';
import {
  openThreadFromNavigation,
  openExternalConversationFromNavigation,
  startThreadFromNavigation,
} from '@/lib/agent-runtime/threadNavigation';
import { useThreadStore } from '@/stores/useThreadStore';
import { useUIStore } from '@/stores/useUIStore';
import { openMarketplace } from '@/components/sections/extensions/marketplace-navigation';

import { buildDeepLink, parseDeepLink, type DeepLinkIntent, type SessionsFilter, type ViewTarget } from './deepLinks';

/**
 * Navigation layer for {@link DeepLinkIntent}s — the only place that knows how to *apply* a
 * deep link. Producers (notification taps, widget `widgetURL`, Live Activities) feed intents
 * in via {@link useDeepLinkSource}; the surfaces that can satisfy them register imperative
 * handlers via {@link useDeepLinkHandlers}. Session/new-session navigation goes straight to
 * the session store (always available), so those resolve even before the shell has mounted.
 *
 * Intents that arrive before the app is ready (cold launch from a tap/widget) or before their
 * handler is registered are stashed in a module-level holder that survives the connect flow
 * and runtime reconnect, then applied as soon as the app becomes ready / the handler
 * appears. Only the most recent intent is kept (newest wins) — a burst of taps shouldn't queue.
 */

export interface DeepLinkHandlers {
  /** Open the sessions sheet, optionally pre-filtered (filter support is best-effort for now). */
  openSessions?: (filter?: SessionsFilter) => void;
  /** Open a non-session surface (files / mcp / instances / update). */
  openView?: (target: ViewTarget) => void;
  /** Open the Changes surface, optionally jumping straight to a file diff. */
  openChanges?: (options?: { path?: string; staged?: boolean }) => void;
  /** Open Settings, optionally at a specific section. */
  openSettings?: (section?: string) => void;
}

let handlers: DeepLinkHandlers = {};
let ready = false;
let pending: DeepLinkIntent | null = null;
let navigationSequence = 0;

const execute = (intent: DeepLinkIntent): boolean => {
  switch (intent.type) {
    case 'mcp-marketplace':
      openMarketplace(intent.id);
      return true;
    case 'plugin-install':
      publishPluginInstallIntent(intent);
      if (handlers.openSettings) handlers.openSettings('extensions');
      else {
        const ui = useUIStore.getState();
        ui.setSettingsPage('extensions');
        ui.setSettingsDialogOpen(true);
      }
      return true;
    case 'external':
    case 'thread': {
      const sequence = navigationSequence;
      void followThreadDeepLink(intent, {
        currentHostKey: () => useThreadStore.getState().hostKey,
        currentRuntimeKey: getRuntimeKey,
        endpointGeneration: getRuntimeEndpointGeneration,
        isCurrent: () => sequence === navigationSequence,
        connectHost: connectMobileDeepLinkHost,
        loadCatalog: () => useThreadStore.getState().loadCatalog(),
        openThread: openThreadFromNavigation,
        openExternal: openExternalConversationFromNavigation,
        openInstances: () => {
          if (sequence !== navigationSequence) return;
          pending = intent;
          handlers.openView?.('instances');
        },
      }).catch(error => console.warn('[Varin] failed to open deep-linked Thread:', error));
      return true;
    }

    case 'new-thread':
      void startThreadFromNavigation({
        directory: intent.directory ?? null,
      }).catch((error) => console.warn('[Varin] failed to start deep-linked Thread draft:', error));
      return true;

    case 'sessions':
      if (!handlers.openSessions) return false;
      handlers.openSessions(intent.filter);
      return true;

    case 'status':
      // The session status panel is store-backed (useUIStore.mobileSessionPanelOpen),
      // so it opens without a shell handler — like session/new-session.
      useUIStore.getState().setMobileSessionPanelOpen(true);
      return true;

    case 'view':
      if (!handlers.openView) return false;
      handlers.openView(intent.target);
      return true;

    case 'changes':
      if (!handlers.openChanges) return false;
      handlers.openChanges({ path: intent.path, staged: intent.staged });
      return true;

    case 'settings':
      if (!handlers.openSettings) return false;
      handlers.openSettings(intent.section);
      return true;
  }
};

const flush = (): void => {
  if (!ready || !pending) return;
  const intent = pending;
  // Drop the stash before executing; if the handler isn't registered yet, execute() returns
  // false and we re-stash so a later registerDeepLinkHandlers() flush can retry it.
  pending = null;
  if (!execute(intent)) {
    pending = intent;
  }
};

/** Apply an intent now if possible, otherwise stash it until the app is ready / a handler appears. */
export const applyDeepLinkIntent = (intent: DeepLinkIntent): void => {
  navigationSequence += 1;
  pending = intent;
  flush();
};

/** Convenience: parse a raw `varin://…` URL and apply it. No-op for unrecognised URLs. */
export const applyDeepLinkUrl = (raw: string | null | undefined): boolean => {
  const intent = parseDeepLink(raw);
  if (!intent) return false;
  applyDeepLinkIntent(intent);
  return true;
};

export function resumeThreadLinkForActiveHost(): void {
  if ((pending?.type === 'thread' || pending?.type === 'external') && parseThreadDeepLinkHostKey(pending.hostKey)?.runtimeKey === getRuntimeKey()) flush();
}

const setReady = (value: boolean): void => {
  ready = value;
  flush();
};

/**
 * Register the surfaces that can satisfy shell-scoped intents (sessions/settings/views/changes).
 * Call from the component that owns those panels; the handlers are torn down on unmount.
 * Registering also flushes any pending intent that was waiting for these handlers.
 */
export const useDeepLinkHandlers = (next: DeepLinkHandlers): void => {
  React.useEffect(() => {
    handlers = next;
    flush();
    return () => {
      if (handlers === next) {
        handlers = {};
      }
    };
  }, [next]);
};

/**
 * Single native entry point for deep links. Subscribes to both the custom URL scheme
 * (`App.appUrlOpen` — widgets, Live Activities, external links) and notification taps
 * (`pushNotificationActionPerformed`), normalising each into a {@link DeepLinkIntent}.
 * Both listeners are registered UNCONDITIONALLY so a cold-launch tap/open isn't lost while
 * the app is still connecting; intents stash until `ready` (connected + initialized).
 */
export const useDeepLinkSource = (options: { ready: boolean; onConnectionLink?: (url: string) => void }): void => {
  const { ready: isReady, onConnectionLink } = options;

  React.useEffect(() => {
    setReady(isReady);
  }, [isReady]);

  React.useEffect(() => {
    if (!isCapacitorApp()) return;
    let disposed = false;
    const cleanup: Array<() => void> = [];

    void import('@capacitor/app')
      .then(async ({ App }) => {
        if (disposed) return;
        let lastPairingLink: string | undefined;
        const accept = (url?: string) => {
          if (url && /^varin:\/\/connect[?/]/i.test(url)) {
            if (lastPairingLink !== url) {
              lastPairingLink = url;
              onConnectionLink?.(url);
            }
          } else applyDeepLinkUrl(url);
        };
        const handle = await App.addListener('appUrlOpen', event => accept(event?.url));
        if (disposed) {
          void handle.remove();
          return;
        }
        cleanup.push(() => void handle.remove());
        const launch = await App.getLaunchUrl();
        if (!disposed && launch?.url && (/^varin:\/\/connect[?/]/i.test(launch.url)
          || parseDeepLink(launch.url)?.type === 'mcp-marketplace')) accept(launch.url);
      })
      .catch(() => undefined);

    void import('@capacitor/push-notifications')
      .then(async ({ PushNotifications }) => {
        if (disposed) return;
        const handle = await PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
          const data = action?.notification?.data as Record<string, unknown> | undefined;
          const url = typeof data?.url === 'string' ? data.url : undefined;
          if (url && applyDeepLinkUrl(url)) return;
          if (typeof data?.externalConversationId === 'string') {
            const hostKey = typeof data.hostKey === 'string' ? data.hostKey : threadDeepLinkHostKey(useThreadStore.getState().hostKey);
            applyDeepLinkIntent({ type: 'external', id: data.externalConversationId, hostKey });
            return;
          }
          if (typeof data?.threadId === 'string' && typeof data?.branchId === 'string' && typeof data?.hostKey === 'string') {
            applyDeepLinkIntent({ type: 'thread', threadId: data.threadId, branchId: data.branchId, hostKey: data.hostKey });
          }
        });
        if (disposed) {
          void handle.remove();
          return;
        }
        cleanup.push(() => void handle.remove());
      })
      .catch(() => undefined);

    return () => {
      disposed = true;
      cleanup.forEach((remove) => remove());
    };
  }, [onConnectionLink]);
};

// Re-export so producers (notifications, future widgets) have one import for the whole vocabulary.
export { buildDeepLink, parseDeepLink };
export type { DeepLinkIntent, SessionsFilter, ViewTarget };
