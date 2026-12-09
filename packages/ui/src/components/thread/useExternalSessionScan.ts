import React from 'react';
import { getRuntimeEndpointGeneration, type ExternalAgentConfiguration, type ExternalAgentsAPI, type ExternalNativeHistorySelection, type ExternalNativeSessionScan } from '@varin/application-client';
import type { SourceResourceOwner } from '@varin/protocol';

export type ScannedAgent = Pick<ExternalAgentConfiguration, 'id' | 'name' | 'harness' | 'profileId'>;
export type AgentScan = { agent: ScannedAgent; status: 'pending' | 'scanning' | 'done' | 'failed' | 'cancelled'; result?: ExternalNativeSessionScan; error?: string };
type ScanState = { status: 'idle' | 'scanning' | 'done' | 'cancelled'; agents: AgentScan[]; error?: string };
const idle: ScanState = { status: 'idle', agents: [] };
const enabledAgents = (agents: ExternalAgentConfiguration[]) => agents.filter(agent => agent.enabled && agent.availability !== 'disabled');

export function useExternalSessionScan(api: ExternalAgentsAPI, host: number, owner: SourceResourceOwner | undefined, open: boolean) {
  const [directory, setDirectory] = React.useState<{ agents: ScannedAgent[]; error?: string }>();
  const [directoryAttempt, setDirectoryAttempt] = React.useState(0);
  const [state, setState] = React.useState<ScanState>(idle);
  const active = React.useRef<AbortController | null>(null);
  React.useEffect(() => {
    if (!open) return;
    const controller = new AbortController(), { signal } = controller;
    setDirectory(undefined);
    // Loading the picker's configuration is independent of program discovery and session listing.
    void api.settings(signal, owner).then(settings => {
      if (!signal.aborted && host === getRuntimeEndpointGeneration()) setDirectory({ agents: enabledAgents(settings.agents) });
    }, failure => {
      if (!signal.aborted && host === getRuntimeEndpointGeneration())
        setDirectory({ agents: [], error: failure instanceof Error ? failure.message : String(failure) });
    });
    return () => controller.abort();
  }, [api, host, owner, open, directoryAttempt]);
  const stop = React.useCallback(() => {
    active.current?.abort();
    active.current = null;
  }, []);
  React.useEffect(() => {
    if (open) setState(idle);
    return stop;
  }, [open, stop]);
  const cancel = () => {
    stop();
    setState(current => ({ status: 'cancelled', agents: current.agents.map(row =>
      row.status === 'scanning' || row.status === 'pending' ? { ...row, status: 'cancelled' } : row) }));
  };
  const scan = async (scope: ScannedAgent | 'all') => {
    if (!open || active.current || host !== getRuntimeEndpointGeneration()) return;
    const controller = new AbortController(), { signal } = controller;
    const current = () => !signal.aborted && host === getRuntimeEndpointGeneration() && active.current === controller;
    active.current = controller;
    setState({ status: 'scanning', agents: [] });
    try {
      let candidates: ScannedAgent[] = scope === 'all' ? [] : [scope];
      if (scope === 'all') {
        const settings = await api.settings(signal, owner, true);
        if (!current()) return;
        const discovered = new Set(settings.discoveredAgentIds ?? []);
        candidates = enabledAgents(settings.agents).filter(agent => agent.availability !== 'auto' || discovered.has(agent.id));
      }
      setState({ status: 'scanning', agents: candidates.map(agent => ({ agent, status: 'pending' })) });
      const update = (id: string, next: Partial<Omit<AgentScan, 'agent'>>) => setState(state => ({ ...state,
        agents: state.agents.map(row => row.agent.id === id ? { ...row, ...next } : row),
      }));
      await Promise.all(candidates.map(async agent => {
        if (!current()) return;
        update(agent.id, { status: 'scanning' });
        try {
          const selection: ExternalNativeHistorySelection = { configurationId: agent.id, ...(owner ? { resourceOwner: owner } : {}) };
          const result = await api.scanNativeSessions(selection, signal);
          if (current()) update(agent.id, { status: 'done', result });
        } catch (failure) {
          if (current()) update(agent.id, { status: 'failed', error: failure instanceof Error ? failure.message : String(failure) });
        }
      }));
    } catch (failure) {
      if (current()) setState(state => ({ ...state, error: failure instanceof Error ? failure.message : String(failure) }));
    } finally {
      if (current()) { active.current = null; setState(state => ({ ...state, status: 'done' })); }
    }
  };
  const updateSession = React.useCallback((id: string, reference: string, change: Partial<ExternalNativeSessionScan['sessions'][number]>) => {
    setState(state => ({ ...state, agents: state.agents.map(row => row.agent.id === id && row.result ? { ...row, result: { ...row.result,
      sessions: row.result.sessions.map(session => session.reference === reference ? { ...session, ...change } : session) } } : row) }));
  }, []);
  return { directory, retryDirectory: () => setDirectoryAttempt(attempt => attempt + 1), state, scan, cancel, reset: () => setState(idle), updateSession };
}
