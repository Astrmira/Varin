import { useSyncExternalStore } from 'react';
import { createStore, useStore } from 'zustand';
import { getActiveHostSession, getHostSessionResource, subscribeRuntimeEndpointChanged } from '@varin/application-client';
import type { ThreadContextInspection, ThreadIdentity, ThreadSnapshot } from '@varin/application-client';
import type { ModelContextComposition, ModelSessionConfiguration } from '@varin/protocol';
import { contextJobPhase, latestContextJob, type ContextPhase } from '@/lib/contextPresentation';

export interface ThreadContextUsage {
  totalTokens: number;
  percentage: number;
  contextLimit: number;
  outputLimit?: number;
  estimated: boolean;
}

export interface ThreadContextMeasurement {
  totalTokens: number;
  percentage?: number;
  contextLimit?: number;
  composition?: ModelContextComposition;
  estimated: boolean;
  replaced: boolean;
}

export const contextUsageKey = (identity: ThreadIdentity) => JSON.stringify([identity.threadId, identity.branchId]);

/** Initial configuration lives on the Run; selections only record later model changes. */
export function threadContextModel(snapshot: ThreadSnapshot): Partial<ModelSessionConfiguration> | undefined {
  const run = snapshot.activeRun ?? snapshot.thread.branches.find(branch => branch.branch_id === snapshot.identity.branchId)?.latest_run;
  const configuration = snapshot.modelSelection.active?.configuration ?? run?.configuration;
  return configuration && typeof configuration === 'object' ? configuration as Partial<ModelSessionConfiguration> : undefined;
}

/** Project the Catalog's latest request for both the header and the context panel. */
export function projectThreadContextUsage(snapshot: ThreadSnapshot, inspection?: ThreadContextInspection): {
  measurement?: ThreadContextMeasurement;
  usage: ThreadContextUsage | null;
} {
  const request = inspection?.contextRequest ?? inspection?.latestRequest;
  if (snapshot.thread.harness || !request) return { usage: null };
  const model = threadContextModel(snapshot);
  if (!model || request.modelId !== model.model || request.providerFamily !== model.providerFamily) return { usage: null };
  const composition = request.context;
  const totalTokens = request.contextTokens ?? composition?.totalTokens;
  if (totalTokens === undefined || !Number.isFinite(totalTokens) || totalTokens < 0) return { usage: null };
  const capacity = model.contextWindowTokens ?? snapshot.context.policy?.capacityTokens;
  const contextLimit = capacity != null && Number.isFinite(capacity) && capacity > 0 ? capacity : undefined;
  const percentage = contextLimit === undefined ? undefined : totalTokens / contextLimit * 100;
  const estimated = request.contextTokens == null;
  const replaced = !inspection?.contextRequest;
  return {
    measurement: { totalTokens, percentage, contextLimit, composition, estimated, replaced },
    usage: !replaced && contextLimit !== undefined && percentage !== undefined
      ? { totalTokens, percentage, contextLimit, estimated, outputLimit: model.maxOutputTokens ?? undefined } : null,
  };
}

interface ContextUsageState {
  views: Record<string, { cursor: number; head: string | null; usage: ThreadContextUsage | null; measurement?: ThreadContextMeasurement; inspection?: ThreadContextInspection; error?: string; phase?: ContextPhase; jobRunId?: string }>;
  observe: (snapshot: ThreadSnapshot, inspection?: ThreadContextInspection, error?: string) => void;
}

/** Shared header/sidebar projection. Full-branch facts arrive independently of message bodies. */
const createContextUsageStore = () => createStore<ContextUsageState>()(set => ({
  views: {},
  observe: (snapshot, inspection, error) => set(state => {
    const key = contextUsageKey(snapshot.identity);
    const previous = state.views[key];
    if (previous && previous.cursor > snapshot.eventCursor) return state;
    if (inspection?.checkpointId !== undefined && inspection.checkpointId !== (snapshot.context.checkpoint?.id ?? null)) return state;
    if (!inspection && error && previous?.head === snapshot.historyPage.head
      && previous.inspection?.checkpointId === (snapshot.context.checkpoint?.id ?? null)) inspection = previous.inspection;
    const { usage, measurement } = projectThreadContextUsage(snapshot, inspection);
    const unchanged = JSON.stringify(previous?.usage) === JSON.stringify(usage);
    const latest = latestContextJob(snapshot);
    return { views: { ...state.views, [key]: { cursor: snapshot.eventCursor, head: snapshot.historyPage.head,
      usage: unchanged ? previous!.usage : usage, measurement, inspection, error, phase: latest ? contextJobPhase(latest, snapshot) : undefined, jobRunId: latest?.run.id } } };
  }),
}));

const contextUsage = Symbol('thread context usage');
export const getThreadContextUsageStore = () => getHostSessionResource(contextUsage, createContextUsageStore);
export const useThreadContextUsageStore = Object.assign(function useContextUsage<T>(selector: (state: ContextUsageState) => T): T {
  useSyncExternalStore(subscribeRuntimeEndpointChanged, getActiveHostSession, getActiveHostSession);
  return useStore(getThreadContextUsageStore(), selector);
}, {
  getState: () => getThreadContextUsageStore().getState(),
  setState: (state: Partial<ContextUsageState>) => getThreadContextUsageStore().setState(state),
});
