import React from 'react';
import { getRuntimeEndpointGeneration, type ExternalAgentCapabilities, type ThreadIdentity, type ThreadsAPI } from '@varin/application-client';
import { useI18n } from '@/lib/i18n';

type Result = {
  scope: string;
  options?: Awaited<ReturnType<ThreadsAPI['harnessOptions']>>;
  pending?: boolean;
  error?: boolean;
};

export function useBoundHarnessOptions(api: ThreadsAPI, identity: ThreadIdentity, host: number, enabled: boolean,
  configurationId: string | undefined, stored?: ExternalAgentCapabilities) {
  const { runtime, threadId, branchId } = identity;
  const { t } = useI18n();
  const scope = JSON.stringify([host, threadId, branchId, configurationId]);
  const [result, setResult] = React.useState<Result>();
  const request = React.useRef<AbortController | undefined>(undefined);
  const hasStored = Boolean(stored);
  const load = React.useCallback((refresh: boolean) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const current = () => !signal.aborted && host === getRuntimeEndpointGeneration();
    setResult(previous => ({ scope, options: previous?.scope === scope ? previous.options : undefined, pending: true }));
    void api.harnessOptions({ runtime, threadId, branchId }, refresh, signal).then(options => {
      if (current()) setResult({ scope, options });
    }).catch(() => {
      if (!current()) return;
      setResult(previous => ({ scope, options: previous?.scope === scope ? previous.options : undefined,
        error: true }));
    });
  }, [api, runtime, threadId, branchId, host, scope]);
  React.useEffect(() => {
    if (enabled && !hasStored) load(false);
    return () => request.current?.abort();
  }, [enabled, hasStored, load]);
  const observed = result?.scope === scope ? result : undefined;
  const live = observed?.options?.source === 'session';
  const capabilities = stored ?? observed?.options?.capabilities;
  return {
    capabilities,
    source: capabilities && (capabilities === stored || live ? 'live' as const : 'cached' as const),
    error: !stored && observed?.error ? t('external.optionsReadFailed') : undefined,
    read: () => load(false),
    retry: enabled && !observed?.pending && (observed?.error || capabilities?.modelsRefresh)
      ? () => load(Boolean(capabilities?.modelsRefresh && (live || hasStored))) : undefined,
  };
}
