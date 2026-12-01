import React from 'react';
import { subscribeRuntimeEndpointChanged } from '@varin/application-client';
import {
  VARIN_BUILTIN_IDE_WORKBENCH_EXTENSION_ID,
  VARIN_CORE_SERVICE_VERSION,
  VARIN_WORKBENCH_LAYOUT_SERVICE_ID,
} from '@varin/extension-contract';
import { useVarinExtensionCatalog } from '@/lib/extensions/catalog-store';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { getIdeWorkbenchLayoutSession } from './ide-layout-session';

export const useIdeWorkbenchLayout = (workspaceId: string | undefined) => {
  const catalog = useVarinExtensionCatalog();
  const { extensions } = useRuntimeAPIs();
  const session = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getIdeWorkbenchLayoutSession, getIdeWorkbenchLayoutSession);
  const activeProvider = catalog.snapshot?.services.providers.find((item) => (
    item.status === 'active'
    && item.extensionId === VARIN_BUILTIN_IDE_WORKBENCH_EXTENSION_ID
    && item.descriptor.id === VARIN_WORKBENCH_LAYOUT_SERVICE_ID
    && item.descriptor.version === VARIN_CORE_SERVICE_VERSION
  ));
  const providerSignature = activeProvider
    ? `${catalog.snapshot?.catalog.hostId ?? ''}\0${activeProvider.providerId}\0${activeProvider.generation}`
    : '';
  const state = React.useSyncExternalStore(
    session.subscribe,
    () => session.peek(workspaceId),
    () => undefined,
  );
  React.useEffect(() => {
    if (!workspaceId) return;
    session.setProvider(
      workspaceId,
      activeProvider && extensions ? { id: activeProvider.providerId, signature: providerSignature, api: extensions } : null,
      Boolean(catalog.snapshot?.services),
    );
  }, [activeProvider, catalog.snapshot?.services, extensions, providerSignature, session, workspaceId]);
  return { state, session };
};
