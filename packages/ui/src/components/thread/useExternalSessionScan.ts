import React from 'react';
import { getRuntimeEndpointGeneration, type ExternalAgentConfiguration, type ExternalAgentsAPI, type ExternalNativeSession, type ExternalNativeSessionScan } from '@varin/application-client';
import type { SourceResourceOwner } from '@varin/protocol';

export type ScannedAgent = Pick<ExternalAgentConfiguration, 'id' | 'name' | 'harness' | 'profileId'>;
export type ScannedSession = { agent: ScannedAgent; session: ExternalNativeSession };
export type AgentScan = { scanning: boolean; result?: ExternalNativeSessionScan; error?: string | undefined };
type RunningScan = { controller: AbortController; joined: Map<string, string> };

export function useExternalSessionScan(api: ExternalAgentsAPI, host: number, owner: SourceResourceOwner | undefined, open: boolean, preferred?: string) {
  const [directory, setDirectory] = React.useState<{ agents: ScannedAgent[]; error?: string }>();
  const [attempt, setAttempt] = React.useState(0);
  const [scans, setScans] = React.useState<Record<string, AgentScan>>({});
  const active = React.useRef(new Map<string, RunningScan>());

  React.useEffect(() => {
    setScans({});
    if (!open) return;
    const controller = new AbortController(), { signal } = controller;
    const running = active.current;
    setDirectory(undefined);
    void api.settings(signal, owner, true).then(settings => {
      if (signal.aborted || host !== getRuntimeEndpointGeneration()) return;
      const installed = settings.discoveredAgentIds && new Set(settings.discoveredAgentIds);
      const agents = settings.agents.filter(agent => agent.enabled && agent.availability !== 'disabled'
        && (agent.id === preferred || agent.availability !== 'auto' || !installed || installed.has(agent.id)));
      setDirectory({ agents });
    }, error => {
      if (!signal.aborted && host === getRuntimeEndpointGeneration()) setDirectory({ agents: [], error: message(error) });
    });
    return () => {
      controller.abort();
      for (const scan of running.values()) scan.controller.abort();
      running.clear();
    };
  }, [api, host, owner, open, preferred, attempt]);

  const scan = (agents: ScannedAgent[]) => {
    for (const agent of agents) {
      if (!open || active.current.has(agent.id)) continue;
      const controller = new AbortController(), { signal } = controller;
      const task: RunningScan = { controller, joined: new Map() };
      active.current.set(agent.id, task);
      const current = () => active.current.get(agent.id) === task && host === getRuntimeEndpointGeneration();
      setScans(old => ({ ...old, [agent.id]: { ...old[agent.id], scanning: true } }));
      const settle = (result: Partial<AgentScan>) => {
        if (!current()) return;
        active.current.delete(agent.id);
        setScans(old => ({ ...old, [agent.id]: { ...old[agent.id], ...result, scanning: false } }));
      };
      void api.scanNativeSessions({ configurationId: agent.id, ...(owner ? { resourceOwner: owner } : {}) }, signal)
        .then(result => settle({ result: applyJoins(result, task.joined), error: undefined }), error => settle({ error: message(error) }));
    }
  };
  const cancel = (agents: ScannedAgent[]) => {
    for (const { id } of agents) {
      const task = active.current.get(id);
      if (!task) continue;
      active.current.delete(id);
      task.controller.abort();
      setScans(old => ({ ...old, [id]: { ...old[id], scanning: false } }));
    }
  };
  const markJoined = (id: string, reference: string, conversationId: string) => {
    active.current.get(id)?.joined.set(reference, conversationId);
    setScans(old => {
      const state = old[id];
      if (!state?.result) return old;
      return { ...old, [id]: { ...state, result: applyJoins(state.result, new Map([[reference, conversationId]])) } };
    });
  };
  return { directory, scans, scan, cancel, markJoined, retryDirectory: () => setAttempt(value => value + 1) };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function applyJoins(result: ExternalNativeSessionScan, joined: ReadonlyMap<string, string>): ExternalNativeSessionScan {
  if (!joined.size) return result;
  return { ...result, sessions: result.sessions.map(session => {
    const conversationId = joined.get(session.reference);
    if (!conversationId) return session;
    const { previouslyDeleted: _deleted, ...rest } = session;
    return { ...rest, conversationId };
  }) };
}
