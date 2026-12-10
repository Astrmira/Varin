import React from 'react';
import { createStore, useStore } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import { createExternalAgentsHttpAPI, getActiveHostSession, getHostSessionResource, getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged, type ExternalConnectionInfo, type ExternalContextUsage, type ThreadIdentity } from '@varin/application-client';
import { shareSnapshot } from '@/lib/agent-runtime/structural-sharing';
import { contextUsageKey } from '@/stores/useThreadContextUsageStore';

type ConnectionView = { info?: ExternalConnectionInfo; unavailable?: boolean; contextUsage?: ExternalContextUsage };
const boundConnections = Symbol('bound harness connections');
const getBoundConnections = () => getHostSessionResource(boundConnections, () => ({
  views: createStore<Record<string, ConnectionView>>(() => ({})),
  streams: new Map<string, { users: number; controller: AbortController }>(),
}));

function useBoundConnectionStore() {
  React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getActiveHostSession, getActiveHostSession);
  return getBoundConnections().views;
}

export function useBoundHarnessContextUsage(identity?: ThreadIdentity | null) {
  const key = identity ? contextUsageKey(identity) : undefined;
  return useStore(useBoundConnectionStore(), views => key ? views[key]?.contextUsage : undefined);
}

function observeBoundConnection(api: ReturnType<typeof createExternalAgentsHttpAPI>, host: number, threadId: string, branchId: string) {
  const key = contextUsageKey({ runtime: 'agent', threadId, branchId });
  const { views, streams } = getBoundConnections();
  let stream = streams.get(key);
  if (!stream) {
    const controller = new AbortController();
    stream = { users: 0, controller };
    streams.set(key, stream);
    void api.observe(threadId, event => {
      if (controller.signal.aborted || host !== getRuntimeEndpointGeneration()) return;
      if (event.kind === 'connection') {
        const { contextUsage, ...info } = event.info;
        views.setState(state => ({ [key]: {
          info: shareSnapshot(state[key]?.info, info),
          contextUsage: info.state.status === 'connected' ? shareSnapshot(state[key]?.contextUsage, contextUsage) : undefined,
        } }));
      }
      if (event.kind === 'unavailable') views.setState(state => ({ [key]: { info: state[key]?.info, unavailable: true } }));
    }, controller.signal, branchId);
  }
  stream.users++;
  return () => {
    if (--stream.users > 0) return;
    stream.controller.abort();
    streams.delete(key);
    views.setState(state => {
      const next = { ...state };
      delete next[key];
      return next;
    }, true);
  };
}

export function useBoundHarnessConnection(identity: ThreadIdentity, host: number, bound: boolean, canConnect: boolean) {
  const { runtime, threadId, branchId } = identity;
  const scope = JSON.stringify([host, threadId, branchId]);
  const api = React.useMemo(() => createExternalAgentsHttpAPI(host), [host]);
  const { info, unavailable } = useStore(useBoundConnectionStore(), useShallow(views => {
    const view = bound ? views[contextUsageKey(identity)] : undefined;
    return { info: view?.info, unavailable: Boolean(view?.unavailable) };
  }));
  const [pending, setPending] = React.useState<string>();
  const request = React.useRef<AbortController | undefined>(undefined);
  const wakeOnFirstState = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    if (!bound || host !== getRuntimeEndpointGeneration()) return;
    const release = observeBoundConnection(api, host, threadId, branchId);
    return () => {
      release();
      request.current?.abort();
      request.current = undefined;
      wakeOnFirstState.current = undefined;
      setPending(previous => previous === scope ? undefined : previous);
    };
  }, [api, bound, branchId, host, scope, threadId]);
  const status = info?.state.status;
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
  return { info, unavailable, busy: pending === scope,
    reconnect: () => connect(false), authenticate: (methodId: string) => connect(false, methodId),
    rollback: () => {
      const program = info?.program;
      return program ? api.installations({ action: 'rollback', id: program.configurationId }, undefined, program.resourceOwner) : Promise.resolve();
    },
    cancelUpdate: () => {
      const waiting = info?.state.waitingForUpdate;
      return waiting ? api.installations({ action: 'cancel', id: waiting.configurationId, operationId: waiting.operationId },
        undefined, info?.program?.resourceOwner ?? { kind: 'local' }) : Promise.resolve();
    },
    wake: () => {
      if (status === undefined && canConnect && !unavailable) wakeOnFirstState.current = scope;
      else connect(true);
    } };
}
