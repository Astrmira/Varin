import React from 'react';
import type { ThreadsAPI } from '@varin/application-client';
import { bindThreadStore, useThreadStore } from '@/stores/useThreadStore';
import { subscribeVarinEvents } from '@/lib/varinEvents';
export function useThreadCatalogBootstrap(api: ThreadsAPI | undefined) {
  React.useEffect(() => {
    if (!api) { useThreadStore.setState({ catalogLoaded: false, catalogError: 'Conversation service unavailable' }); return; }
    const unbind = bindThreadStore(api);
    const unsubscribe = subscribeVarinEvents(event => {
      if (event.type === 'bot-changed' && event.deleted) void useThreadStore.getState().loadCatalog().catch(() => {});
    });
    return () => { unsubscribe(); unbind(); };
  }, [api]);
}
