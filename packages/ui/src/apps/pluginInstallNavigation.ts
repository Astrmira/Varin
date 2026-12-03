import React from 'react';
import { parseMcpMarketplaceLink, parsePluginInstallLink, publishPluginInstallIntent, type VarinDesktopBridge } from '@varin/application-client';
import { useUIStore } from '@/stores/useUIStore';
import { openMarketplace } from '@/components/sections/extensions/marketplace-navigation';

export function openPluginInstallLink(raw: string): boolean {
  const mcp = parseMcpMarketplaceLink(raw);
  if (mcp) { openMarketplace(mcp); return true; }
  const intent = parsePluginInstallLink(raw);
  if (!intent) return false;
  publishPluginInstallIntent(intent);
  useUIStore.getState().setSettingsPage('extensions');
  useUIStore.getState().setSettingsDialogOpen(true);
  return true;
}

/** Accept navigation on this Surface; the plugin page resolves against its actual Application Host. */
export function usePluginInstallLinks(enabled: boolean, open = openPluginInstallLink): void {
  // Conversation routing can normalize the address while the Host is still loading.
  const [entryUrl] = React.useState(() => typeof window === 'undefined' ? undefined : window.location.href);
  const browserLinkConsumed = React.useRef(false);
  React.useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    if (!browserLinkConsumed.current && entryUrl && open(entryUrl)) {
      const url = new URL(window.location.href);
      url.searchParams.delete('varin-plugin');
      url.searchParams.delete('varin-mcp');
      url.searchParams.delete('extensionId');
      if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
    }
    browserLinkConsumed.current = true;
    const bridge = (window as unknown as { __VARIN_DESKTOP__?: Partial<VarinDesktopBridge> }).__VARIN_DESKTOP__;
    let disposed = false;
    let remove: (() => void) | undefined;
    if (bridge?.listen) {
      void bridge.listen('varin:plugin-install-link', event => { open(event.payload.url); }).then(cleanup => {
        if (disposed) cleanup(); else remove = cleanup;
      }).catch(() => { /* The public Web entry remains available if the native bridge has gone away. */ });
    }
    return () => { disposed = true; remove?.(); };
  }, [enabled, open, entryUrl]);
}
