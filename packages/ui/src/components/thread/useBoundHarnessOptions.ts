import React from 'react';
import { getRuntimeEndpointGeneration, ThreadRequestError, type ExternalAgentCapabilities, type ThreadIdentity, type ThreadsAPI } from '@varin/application-client';
import { useI18n } from '@/lib/i18n';

type RequestKind = 'catalogue' | 'models' | 'connect';
type Result = {
  scope: string;
  options?: Awaited<ReturnType<ThreadsAPI['harnessOptions']>>;
  pending?: RequestKind;
  error?: { kind: 'catalogue' | 'connect'; code?: string };
};

export function useBoundHarnessOptions(api: ThreadsAPI, identity: ThreadIdentity, host: number, enabled: boolean,
  configurationId: string | undefined, stored?: ExternalAgentCapabilities) {
  const { runtime, threadId, branchId } = identity;
  const { t } = useI18n();
  const scope = JSON.stringify([host, threadId, branchId, configurationId]);
  const [result, setResult] = React.useState<Result>();
  const request = React.useRef<AbortController | undefined>(undefined);
  const hasStored = Boolean(stored);
  const load = React.useCallback((kind: RequestKind) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    const current = () => !signal.aborted && host === getRuntimeEndpointGeneration();
    setResult(previous => ({ scope, options: previous?.scope === scope ? previous.options : undefined, pending: kind }));
    void api.harnessOptions({ runtime, threadId, branchId }, kind !== 'catalogue', signal).then(options => {
      if (current()) setResult({ scope, options });
    }).catch(failure => {
      if (!current()) return;
      const code = failure instanceof ThreadRequestError ? failure.code : undefined;
      const connectionFailed = kind === 'connect' || code === 'harness-resume-rejected' || code === 'harness-connection-failed';
      setResult(previous => ({ scope, options: previous?.scope === scope ? previous.options : undefined,
        error: { kind: connectionFailed ? 'connect' : 'catalogue', code } }));
    });
  }, [api, runtime, threadId, branchId, host, scope]);
  React.useEffect(() => {
    if (enabled && !hasStored) load('catalogue');
    return () => request.current?.abort();
  }, [enabled, hasStored, load]);
  const observed = result?.scope === scope ? result : undefined;
  const live = observed?.options?.source === 'session';
  const storedCurrent = Boolean(stored?.current);
  const capabilities = live && !storedCurrent ? observed.options?.capabilities ?? stored : stored ?? observed?.options?.capabilities;
  const connectionError = !storedCurrent && observed?.error?.kind === 'connect' ? observed.error : undefined;
  const offerConnection = enabled && (Boolean(connectionError) || observed?.pending === 'connect'
    || !storedCurrent && !live && (hasStored || !!observed && !observed.pending));
  return {
    capabilities,
    source: capabilities && (capabilities === stored || live ? 'live' as const : 'cached' as const),
    error: observed?.error?.kind === 'catalogue' ? t('external.optionsReadFailed') : undefined,
    retry: enabled && !observed?.pending ? () => load(live || hasStored ? 'models' : 'catalogue') : undefined,
    session: offerConnection ? {
      pending: observed?.pending === 'connect',
      error: connectionError && t(connectionError.code === 'harness-resume-rejected' ? 'external.resumeRejected' : 'external.originalConnectionFailed'),
      connect: () => load('connect'),
    } : undefined,
  };
}
