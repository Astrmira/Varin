import React from 'react';
import { openExternalConversationFromNavigation } from '@/lib/agent-runtime/threadNavigation';

/** Web Push opens a same-Host URL. Wait for the authenticated application shell. */
export function useExternalNotificationLink(ready: boolean): void {
  React.useEffect(() => {
    if (!ready) return;
    const url = new URL(window.location.href);
    const id = url.searchParams.get('external');
    if (!id) return;
    url.searchParams.delete('external');
    window.history.replaceState(window.history.state, '', url);
    void openExternalConversationFromNavigation(id).catch(error => console.warn('[Varin] Could not open external conversation', error));
  }, [ready]);
}
