import React from 'react';
import { getRuntimeEndpointGeneration, type ExternalAgentConfiguration, type ExternalAgentsAPI, type ExternalNativeHistorySelection, type ExternalNativeSessionScan } from '@varin/application-client';
import type { SourceResourceOwner } from '@varin/protocol';

export type ScannedAgent = Pick<ExternalAgentConfiguration, 'id' | 'name' | 'harness' | 'profileId'>;
export type AgentScan = { agent: ScannedAgent; status: 'pending' | 'scanning' | 'done' | 'failed' | 'cancelled'; result?: ExternalNativeSessionScan; error?: string };

export function useExternalSessionScan(api: ExternalAgentsAPI, host: number, owner: SourceResourceOwner | undefined, preferred: string | undefined, open: boolean) {
  const [agents, setAgents] = React.useState<AgentScan[]>([]);
  const [running, setRunning] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const active = React.useRef<AbortController | null>(null);
  const cancel = React.useCallback(() => {
    active.current?.abort();
    active.current = null;
    setRunning(false);
    setAgents(rows => rows.map(row => row.status === 'scanning' || row.status === 'pending' ? { ...row, status: 'cancelled' } : row));
  }, []);
  const scan = React.useCallback(async () => {
    if (active.current || host !== getRuntimeEndpointGeneration()) return;
    const controller = new AbortController(), { signal } = controller;
    const current = () => !signal.aborted && host === getRuntimeEndpointGeneration() && active.current === controller;
    active.current = controller;
    setRunning(true); setError(undefined); setAgents([]);
    try {
      const settings = await api.settings(signal, owner, true);
      if (!current()) return;
      const discovered = new Set(settings.discoveredAgentIds ?? []);
      const candidates = settings.agents.filter(agent => agent.enabled && agent.availability !== 'disabled' &&
        (agent.availability !== 'auto' || discovered.has(agent.id) || agent.id === preferred));
      candidates.sort((left, right) => Number(right.id === preferred) - Number(left.id === preferred));
      setAgents(candidates.map(agent => ({ agent, status: 'pending' })));
      const update = (id: string, next: Partial<Omit<AgentScan, 'agent'>>) => setAgents(rows => rows.map(row => row.agent.id === id ? { ...row, ...next } : row));
      for (const agent of candidates) {
        if (!current()) return;
        update(agent.id, { status: 'scanning' });
        try {
          const selection: ExternalNativeHistorySelection = { configurationId: agent.id, ...(owner ? { resourceOwner: owner } : {}) };
          const result = await api.scanNativeSessions(selection, signal);
          if (current()) update(agent.id, { status: 'done', result });
        } catch (failure) {
          if (current()) update(agent.id, { status: 'failed', error: failure instanceof Error ? failure.message : String(failure) });
        }
      }
    } catch (failure) {
      if (current()) setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      if (current()) { active.current = null; setRunning(false); }
    }
  }, [api, host, owner, preferred]);
  const updateSession = React.useCallback((id: string, reference: string, change: Partial<ExternalNativeSessionScan['sessions'][number]>) => {
    setAgents(rows => rows.map(row => row.agent.id === id && row.result ? { ...row, result: { ...row.result,
      sessions: row.result.sessions.map(session => session.reference === reference ? { ...session, ...change } : session) } } : row));
  }, []);
  React.useEffect(() => {
    if (open) void scan();
    return () => { active.current?.abort(); active.current = null; };
  }, [open, scan]);
  return { agents, running, error, scan, cancel, updateSession };
}
