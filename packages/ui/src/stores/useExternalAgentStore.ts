import React from 'react';
import { create } from 'zustand';
import {
  createExternalAgentsHttpAPI,
  getRuntimeEndpointGeneration,
  type ExternalAgentSettings,
  type ExternalConversationSnapshot,
} from '@varin/application-client';
import { useThreadStore } from './useThreadStore';

export type ExternalContextSnapshot = Pick<ExternalConversationSnapshot, 'contextUsage' | 'contextUsageSource' | 'turns'>;

export const useExternalAgentStore = create<{
  host: number;
  settings: ExternalAgentSettings | null;
  snapshots: Record<string, ExternalContextSnapshot & Pick<ExternalConversationSnapshot, 'observationEpoch' | 'observationRevision' | 'nativeActivity'> & { source?: object; plan?: ExternalConversationSnapshot['items'][number] }>;
  setSnapshot(snapshot: ExternalConversationSnapshot, host: number, source?: object): void;
  clearSnapshot(id: string, host: number, source?: object): void;
  error: string | null;
  refresh(): Promise<void>;
}>((set, get) => ({
  host: -1,
  settings: null,
  snapshots: {},
  error: null,
  setSnapshot(snapshot, host, source) {
    if (host !== getRuntimeEndpointGeneration() || host !== get().host) return;
    const id = snapshot.conversation.id, previous = get().snapshots[id];
    if (previous?.observationEpoch === snapshot.observationEpoch &&
        previous.observationRevision > snapshot.observationRevision) return;
    set(state => ({ snapshots: { ...state.snapshots, [id]: {
      contextUsage: snapshot.contextUsage, contextUsageSource: snapshot.contextUsageSource, turns: snapshot.turns, source,
      plan: snapshot.items.filter(item => item.kind === 'plan').at(-1), nativeActivity: snapshot.nativeActivity,
      observationEpoch: snapshot.observationEpoch, observationRevision: snapshot.observationRevision,
    } } }));
  },
  clearSnapshot(id, host, source) {
    if (host !== get().host || get().snapshots[id]?.source !== source) return;
    set(state => { const snapshots = { ...state.snapshots }; delete snapshots[id]; return { snapshots }; });
  },
  async refresh() {
    const generation = getRuntimeEndpointGeneration();
    if (generation !== get().host)
      set({ host: generation, settings: null, snapshots: {} });
    const api = createExternalAgentsHttpAPI(generation);
    try {
      const settings = await api.settings(undefined, { kind: 'local' });
      if (generation === getRuntimeEndpointGeneration())
        set({ settings, error: null });
    } catch (error) {
      if (generation === getRuntimeEndpointGeneration())
        set({ error: error instanceof Error ? error.message : String(error) });
    }
  },
}));
useThreadStore.subscribe((state, previous) => {
  if (state.hostKey !== previous.hostKey)
    useExternalAgentStore.setState({
      host: -1,
      settings: null,
      snapshots: {},
    });
});

/** One shared Host subscription, regardless of how many views need the directory. */
let users = 0;
let release: (() => void) | undefined;
let activeHost = -1;
function acquire() {
  const host = getRuntimeEndpointGeneration();
  if (!release || activeHost !== host) {
    release?.();
    activeHost = host;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let refreshing = false,
      dirty = false;
    const refresh = async () => {
      dirty = true;
      if (refreshing) return;
      refreshing = true;
      try {
        while (dirty && !controller.signal.aborted) {
          dirty = false;
          await useExternalAgentStore.getState().refresh();
        }
      } finally {
        refreshing = false;
      }
    };
    const observe = async () => {
      await refresh();
      if (controller.signal.aborted) return;
      try {
        await createExternalAgentsHttpAPI(host).observe(
          '*',
          (event) => {
            if (controller.signal.aborted || host !== getRuntimeEndpointGeneration()) return;
            if (event.kind === 'unavailable') useExternalAgentStore.setState({ error: event.message });
            else if (event.kind === 'refresh') void refresh();
          },
          controller.signal,
        );
      } catch {
        if (!controller.signal.aborted) timer = setTimeout(() => void observe(), 1500);
      }
    };
    void observe();
    release = () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }
  users++;
  return () => {
    if (--users === 0) {
      release?.();
      release = undefined;
    }
  };
}
export function useExternalAgents() {
  const host = useThreadStore((state) => state.hostKey);
  React.useEffect(acquire, [host]);
  return useExternalAgentStore((state) => state.host === getRuntimeEndpointGeneration() ? state.settings : null);
}
