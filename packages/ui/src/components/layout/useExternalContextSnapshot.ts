import { getRuntimeEndpointGeneration, type ExternalContextUsage } from '@varin/application-client';
import { useBoundHarnessContextUsage } from '@/components/thread/useBoundHarnessConnection';
import { useShallow } from 'zustand/react/shallow';
import { useExternalAgentStore, type ExternalContextSnapshot } from '@/stores/useExternalAgentStore';
import { useThreadDraftStore } from '@/stores/useThreadDraftStore';
import { useThreadStore } from '@/stores/useThreadStore';
import { contextUsageKey, useThreadContextUsageStore } from '@/stores/useThreadContextUsageStore';

export type MeasuredExternalContext = Pick<ExternalContextSnapshot, 'contextUsageSource'> & {
  contextUsage: ExternalContextUsage;
  turns?: ExternalContextSnapshot['turns'];
};

export function useExternalContextSnapshot() {
  const identity = useThreadStore(state => state.selectedIdentity);
  const draftKey = useThreadStore(state => state.selectedDraftKey);
  const draft = useThreadDraftStore(state => draftKey ? state.drafts[draftKey] : undefined);
  const host = getRuntimeEndpointGeneration();
  const id = !identity && draft?.harnessId && draft.externalConversationHost === host
    ? draft.externalConversationId : undefined;
  const draftSnapshot = useExternalAgentStore(useShallow(state => {
    const value = state.host === host && id ? state.snapshots[id] : undefined;
    if (!value?.contextUsage) return undefined;
    const { contextUsage, contextUsageSource, turns } = value;
    return { contextUsage, contextUsageSource, turns };
  }));
  const live = useBoundHarnessContextUsage(identity);
  const recorded = useThreadContextUsageStore(state => identity
    ? state.views[contextUsageKey(identity)]?.inspection?.harnessContextUsage : undefined);
  const snapshot: MeasuredExternalContext | undefined = live ? { contextUsage: live }
    : recorded ? { contextUsage: recorded, contextUsageSource: 'recorded' } : draftSnapshot;
  return { id, snapshot, key: identity ? contextUsageKey(identity) : id };
}
