import React from 'react';
import { createExternalAgentsHttpAPI, getRuntimeEndpointGeneration, type ExternalConnectionInfo, type ThreadIdentity } from '@varin/application-client';

export function useBoundHarnessConnection(identity: ThreadIdentity, host: number, bound: boolean, canConnect: boolean) {
  const { runtime, threadId, branchId } = identity;
  const scope = JSON.stringify([host, threadId, branchId]);
  const api = React.useMemo(() => createExternalAgentsHttpAPI(host), [host]);
  const [view, setView] = React.useState<{ scope: string; info?: ExternalConnectionInfo; unavailable?: boolean }>();
  const [pending, setPending] = React.useState<string>();
  const request = React.useRef<AbortController | undefined>(undefined);
  const wakeOnFirstState = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    if (!bound) return;
    const controller = new AbortController();
    void api.observe(threadId, event => {
      if (controller.signal.aborted || host !== getRuntimeEndpointGeneration()) return;
      if (event.kind === 'connection') setView({ scope, info: event.info });
      if (event.kind === 'unavailable') setView(previous => ({ scope, unavailable: true,
        info: previous?.scope === scope ? previous.info : undefined }));
    }, controller.signal, branchId);
    return () => {
      controller.abort();
      request.current?.abort();
      request.current = undefined;
      wakeOnFirstState.current = undefined;
      setPending(previous => previous === scope ? undefined : previous);
    };
  }, [api, bound, branchId, host, scope, threadId]);
  const current = view?.scope === scope ? view : undefined;
  const status = current?.info?.state.status;
  const unavailable = Boolean(current?.unavailable);
  const connect = React.useCallback((wake: boolean, methodId?: string) => {
    if (!canConnect || request.current || unavailable) return;
    if (wake && status !== 'sleeping' && status !== 'disconnected') return;
    const controller = new AbortController();
    request.current = controller;
    setPending(scope);
    void api.connectBound({ runtime, threadId, branchId }, wake, controller.signal, methodId)
      .catch(() => {}) // The Host publishes the result on the connection stream.
      .finally(() => {
        if (request.current === controller) {
          request.current = undefined;
          setPending(undefined);
        }
      });
  }, [api, branchId, canConnect, runtime, scope, status, threadId, unavailable]);
  React.useEffect(() => {
    if (wakeOnFirstState.current !== scope || status === undefined) return;
    wakeOnFirstState.current = undefined;
    connect(true);
  }, [scope, status, connect]);
  return { info: current?.info, unavailable, busy: pending === scope,
    reconnect: () => connect(false), authenticate: (methodId: string) => connect(false, methodId),
    rollback: () => {
      const program = current?.info?.program;
      return program ? api.installations({ action: 'rollback', id: program.configurationId }, undefined, program.resourceOwner) : Promise.resolve();
    },
    cancelUpdate: () => {
      const waiting = current?.info?.state.waitingForUpdate;
      return waiting ? api.installations({ action: 'cancel', id: waiting.configurationId, operationId: waiting.operationId },
        undefined, current?.info?.program?.resourceOwner ?? { kind: 'local' }) : Promise.resolve();
    },
    wake: () => {
      if (status === undefined && canConnect && !unavailable) wakeOnFirstState.current = scope;
      else connect(true);
    } };
}
