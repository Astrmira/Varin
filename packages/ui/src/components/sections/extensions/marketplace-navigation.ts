import { create } from 'zustand';
import { getRuntimeEndpointGeneration } from '@varin/application-client';
import { useUIStore } from '@/stores/useUIStore';
import { requestSettingsNavigation } from '@/lib/settings/drafts';

export const useMarketplaceTarget = create<{ target?: { host: number; mcp?: string; manage?: boolean } }>(() => ({}));

export function openMarketplace(mcp?: string, manage = false) {
  const host = getRuntimeEndpointGeneration();
  requestSettingsNavigation(() => {
    if (host !== getRuntimeEndpointGeneration()) return;
    useMarketplaceTarget.setState({ target: { host, mcp, manage } });
    const ui = useUIStore.getState();
    ui.setSettingsPage('extensions');
    ui.setSettingsDialogOpen(true);
  });
}
