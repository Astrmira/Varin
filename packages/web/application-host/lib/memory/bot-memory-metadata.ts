import type { AgentRuntimeClient } from "../kernel/agent-runtime-client.js";
import { threadScopeId } from "../knowledge/owner-scope.js";
import type { KnowledgeStore } from "../knowledge/store.js";

export interface ConversationMemorySettings { recallShared: boolean; writeShared: boolean }
export interface ConversationMemoryPolicy {
  initial: ConversationMemorySettings;
  changes: Array<{ heads: Record<string, string>; settings: ConversationMemorySettings }>;
}
export type MemoryTarget = { threadId: string; branchId: string; head: string; botId: string };
export interface MemorySchedule {
  branches: Array<Omit<MemoryTarget, "head"> & { head: string | null; target: string | null; activityAt: number | null; principal: string | null }>;
  reviewedAt: number | null;
}

const defaults: ConversationMemorySettings = { recallShared: true, writeShared: true };
export const currentMemorySettings = (policy: ConversationMemoryPolicy) => policy.changes.at(-1)?.settings ?? policy.initial;

export function createBotMemoryMetadata(runtime: Pick<AgentRuntimeClient, "botMemoryPolicy">,
  savedStore: (id: string) => Promise<KnowledgeStore | null>) {
  async function readPolicy(threadId: string): Promise<ConversationMemoryPolicy> {
    const policy = await runtime.botMemoryPolicy({ threadId });
    if (policy) return policy;
    const store = await savedStore(threadScopeId(threadId));
    const old = await store?.getOrganizerProgress("conversation-memory-settings");
    if (!old?.sourceKey) return { initial: defaults, changes: [] };
    const { recallShared, writeShared, sharedBoundary } = JSON.parse(old.sourceKey) as ConversationMemorySettings & {
      sharedBoundary?: { heads: Array<{ branchId: string; head: string }> };
    };
    const settings = { recallShared, writeShared };
    // The prior format kept only a reopening fence. Anything before it is
    // treated as private when its original switch history is unknown.
    const imported = sharedBoundary?.heads.length ? {
      initial: { recallShared: false, writeShared: false },
      changes: [{ heads: Object.fromEntries(sharedBoundary.heads.map(row => [row.branchId, row.head])), settings }],
    } : { initial: settings, changes: [] };
    return (await runtime.botMemoryPolicy({ threadId, imported }))!;
  }
  return {
    readPolicy,
    read: async (threadId: string) => currentMemorySettings(await readPolicy(threadId)),
    async write(threadId: string, settings: ConversationMemorySettings) {
      await readPolicy(threadId);
      await runtime.botMemoryPolicy({ threadId, settings });
    },
  };
}
