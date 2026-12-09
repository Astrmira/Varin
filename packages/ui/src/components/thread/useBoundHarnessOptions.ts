import React from 'react';
import { getRuntimeEndpointGeneration, ThreadRequestError, type ExternalAgentCapabilities, type ThreadIdentity, type ThreadsAPI } from '@varin/application-client';

export function useBoundHarnessOptions(api: ThreadsAPI, identity: ThreadIdentity, host: number, enabled: boolean,
  configurationId: string | undefined, stored?: ExternalAgentCapabilities) {
  const { runtime, threadId, branchId } = identity;
  const scope = JSON.stringify([host, threadId, branchId, configurationId]);
  const [refresh, setRefresh] = React.useState<{ scope: string }>();
  const [result, setResult] = React.useState<{ scope: string; options?: Awaited<ReturnType<ThreadsAPI['harnessOptions']>>; error?: string }>();
  const request = refresh?.scope === scope ? refresh : undefined;
  const hasStored = Boolean(stored);
  React.useEffect(() => {
    if (!enabled || hasStored && !request) return;
    const controller = new AbortController(), { signal } = controller;
    const current = () => !signal.aborted && host === getRuntimeEndpointGeneration();
    const target = { runtime, threadId, branchId };
    async function load() {
      const initial = await api.harnessOptions(target, Boolean(request), signal);
      if (!current()) return;
      setResult({ scope, options: initial });
      if (initial.source === 'cache' && !request) {
        const session = await api.harnessOptions(target, true, signal);
        if (current()) setResult({ scope, options: session });
      }
    }
    void load().catch(failure => {
      if (current()) setResult(previous => ({ scope, ...(previous?.scope === scope ? { options: previous.options } : {}),
        error: failure instanceof ThreadRequestError ? failure.detail ?? failure.message : String(failure) }));
    });
    return () => controller.abort();
  }, [api, runtime, threadId, branchId, host, scope, enabled, hasStored, request]);
  const observed = result?.scope === scope ? result : undefined;
  const capabilities = request ? observed?.options?.capabilities ?? stored : stored ?? observed?.options?.capabilities;
  return {
    capabilities,
    source: capabilities && (capabilities === stored || observed?.options?.source === 'session' ? 'live' as const : 'cached' as const),
    error: observed?.error,
    retry: enabled ? () => setRefresh({ scope }) : undefined,
    onInteract: (kind: 'focus' | 'input' | 'menu') => {
      if (enabled && kind === 'menu' && stored && !stored.current && !request) setRefresh({ scope });
    },
  };
}
