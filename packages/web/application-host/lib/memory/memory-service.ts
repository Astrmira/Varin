import type {
  Knowledge,
  KnowledgeExpectedRevision,
  KnowledgeMutationOrigin,
  KnowledgeScope,
  KnowledgeSource,
  KnowledgeStatus,
  KnowledgeStore,
  KnowledgeSupersedeChain,
  MemoryNature,
  NodeId,
  RecallResult,
} from "../knowledge/store.js";
import { KnowledgeMutationError } from "../knowledge/store.js";
import { recallSources, type KnowledgeVectorRuntime, type MemoryRecallAssociation } from "../knowledge/vectors/index.js";
import { botScopeId, threadScopeId } from "../knowledge/owner-scope.js";
import type { MemorySourceExcerpt, MemorySourceSpan } from "@varin/protocol";
import { sourceRevision } from "./memory-sources.js";

/**
 * Unified memory domain (BC1). One service backs every writer — the user's
 * explicit remember action, an agent's memory tools, the Bot's own recording,
 * and the background organizer (BC2). Accepted/suggested describes effective
 * recall eligibility, not durability or user authority. Every successful write
 * awaits the storage receipt; nature and provenance describe the claim.
 */

/** The store-level owner a memory row belongs to. */
export interface MemoryOwner {
  scope: KnowledgeScope;
  /**
   * `workspace` → workspace authority id, `bot` → bot id, `session` → native Thread
   * id, `user` → null (the single user store).
   */
  ownerId: string | null;
}

export const memoryOwnerScopeId = (owner: MemoryOwner): string | null => {
  switch (owner.scope) {
    case "bot": return owner.ownerId ? botScopeId(owner.ownerId) : null;
    case "session": return owner.ownerId ? threadScopeId(owner.ownerId) : null;
    case "workspace": return owner.ownerId;
    case "user": return null;
  }
};

export interface MemoryServiceDeps {
  /**
   * Resolve the owning store for a scope id (`workspaceId`, `bot:<id>`,
   * `thread:<threadId>`). Return null when the store cannot be opened.
   */
  storeForScopeId(scopeId: string): Promise<KnowledgeStore | null>;
  /** The single user store. */
  userStore(): Promise<KnowledgeStore | null>;
  /** Existing native current-Thread memory; reads never create an empty store. */
  threadStoreIfPresent?(threadId: string): Promise<KnowledgeStore | null>;
  ownerForThread(threadId: string): Promise<MemoryOwner>;
  /**
   * Hybrid vector runtime shared with automatic recall (BC3). Resolved lazily —
   * the service is created before the runtime is ready, and a direct search
   * must remain useful with text retrieval alone.
   */
  vectors?(): KnowledgeVectorRuntime | null;
  /** Original native work and follow-up association. */
  associationForThread?(threadId: string): Promise<MemoryRecallAssociation | undefined>;
  /** Rust verifies the source's original Bot binding and selected ancestry before reading bytes. */
  readHistorySource?(botId: string, span: Extract<MemorySourceSpan, { kind: 'history-item' }>): Promise<string>;
  recordForgetting?(owner: MemoryOwner, id: NodeId, texts: string[]): Promise<void>;
  onChanged?(owner: MemoryOwner, ids: readonly NodeId[]): void;
  onError?(error: unknown): void;
}

export interface MemoryRecordInput {
  content: string;
  trigger?: string;
  nature?: MemoryNature;
  source?: KnowledgeSource;
  /** A copy also written to shared memory by this Bot tool operation. */
  sharedEvidence?: true;
  /** `accepted` persists immediately; `suggested` is a reviewable proposal. */
  commit?: KnowledgeStatus;
  expectedRevision?: string;
  /** Existing memory in the same scope this row refines (supplements edge). */
  supplements?: NodeId;
}

export interface MemoryRecordResult {
  created: boolean;
  duplicate: boolean;
  item: Knowledge;
}

export class MemoryOwnerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MemoryOwnerUnavailableError";
  }
}

export function createMemoryService(deps: MemoryServiceDeps) {
  let writes = Promise.resolve();
  const withMutation = <T>(write: () => Promise<T>) => {
    const pending = writes.then(write);
    writes = pending.then(() => undefined, () => undefined);
    return pending;
  };
  const notify = (owner: MemoryOwner, ids: readonly NodeId[]) => {
    try { deps.onChanged?.(owner, ids); } catch (error) { deps.onError?.(error); }
  };

  const storeFor = async (owner: MemoryOwner): Promise<KnowledgeStore> => {
    const store = owner.scope === "user"
      ? await deps.userStore()
      : await (async () => {
        const scopeId = memoryOwnerScopeId(owner);
        return scopeId ? deps.storeForScopeId(scopeId) : null;
      })();
    if (!store) {
      throw new MemoryOwnerUnavailableError(
        `Memory store is unavailable for ${owner.scope}${owner.ownerId ? ` "${owner.ownerId}"` : ""}`,
      );
    }
    return store;
  };

  const requireRow = async (store: KnowledgeStore, owner: MemoryOwner, id: NodeId): Promise<Knowledge> => {
    const item = await store.getKnowledge(id);
    if (!item || item.scope !== owner.scope) {
      throw new KnowledgeMutationError("not-found", `Memory not found in ${owner.scope}: ${id}`);
    }
    return item;
  };

  const readSource = async (owner: MemoryOwner, id: NodeId, callerBotId?: string): Promise<MemorySourceExcerpt[]> => {
    // Authorization is the memory owner lookup. Only its persisted ranges are
    // readable; callers cannot substitute another Thread or request its history.
    const item = await requireRow(await storeFor(owner), owner, id);
    if (item.historyCleared) throw new KnowledgeMutationError('not-found', 'Memory source is no longer available');
    return Promise.all((item.source?.spans ?? []).map(async (span: MemorySourceSpan): Promise<MemorySourceExcerpt> => {
      let text: string | undefined;
      try {
        if (span.kind === 'history-item') {
          // A shared user row is not authority to cross another Bot's history boundary.
          const botId = callerBotId ?? (owner.scope === 'bot' ? owner.ownerId : null);
          if (botId && deps.readHistorySource) text = await deps.readHistorySource(botId, span);

        }
      } catch { return { span, status: "unavailable" }; }
      if (text === undefined) return { span, status: "unavailable" };
      if (sourceRevision(text) !== span.revision || span.end > text.length) return { span, status: "changed" };
      return { span, status: "available", text: text.slice(span.start, span.end) };
    }));
  };

  /**
   * Persist one memory row. Direct user/agent statements default to
   * `accepted` — the per-row review tray is no longer the gate for something
   * a caller explicitly asked to remember. Automatic source retries respect
   * forgetting; a new explicit instruction can intentionally remember it again.
   */
  const remember = async (owner: MemoryOwner, input: MemoryRecordInput, origin?: KnowledgeMutationOrigin): Promise<MemoryRecordResult> => withMutation(async () => {
    const store = await storeFor(owner);
    const content = input.content.trim();
    if (!content) throw new KnowledgeMutationError("invalid", "Memory content is required");
    const source = input.source;
    const at = Date.now();
    const result = await store.createKnowledgeIfAbsent({
      scope: owner.scope,
      status: input.commit ?? "accepted",
      content,
      trigger: input.trigger?.trim() ?? "",
      ...(owner.scope === "workspace" && input.nature ? { nature: input.nature } : {}),
      ...(owner.scope !== "workspace" ? { memory: {
        origin: source?.kind === "user-extracted" || source?.kind === "user-correction" ? "user" as const : "model" as const,
        formedAt: at,
        ...(input.sharedEvidence ? { sharedEvidence: true as const } : {}),
      } } : {}),
      ...(source ? { source } : {}),
      ...(input.supplements !== undefined ? { supplements: input.supplements } : {}),
    }, { allowDuplicate: input.source?.kind === "memory-tool", explicit: input.source?.kind !== "memory-organizer", ...(origin ? { origin } : {}), ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}) });
    if (result.created) notify(owner, [result.knowledge.id]);
    return { created: result.created, duplicate: result.duplicate, item: result.knowledge };
  });

  type Revision = { id: NodeId; content: string; trigger?: string; nature?: MemoryNature;
    source?: KnowledgeSource; expected?: KnowledgeExpectedRevision; allowArchived?: boolean; restored?: boolean; expectedConflict?: number };

  const revise = (owner: MemoryOwner, patches: Revision[], origin?: KnowledgeMutationOrigin) => withMutation(async () => {
    const store = await storeFor(owner);
    const at = Date.now();
    const inputs = await Promise.all(patches.map(async ({ id, content, trigger, nature, source, restored, ...conditions }) => {
      const previous = await store.getKnowledge(id);
      const input = {
        scope: owner.scope, status: "accepted" as const, content, trigger: trigger?.trim() ?? previous?.trigger ?? "",
        ...(owner.scope === "workspace" && nature ? { nature } : {}),
        ...(previous && owner.scope !== "workspace" ? { memory: {
          origin: source?.kind === "user-correction" ? "user" as const : "model" as const,
          formedAt: previous.memory?.formedAt ?? previous.createdAt, revisedAt: at,
          ...(restored ? { restoredAt: at, restoreCount: 1 } : {}),
          ...(source?.kind === "memory-tool" && previous.memory?.sharedEvidence ? { sharedEvidence: true as const } : {}),
        } } : {}),
        ...(source ? { source } : {}),
      };
      return { id, input, ...conditions };
    }));
    const result = await store.reviseKnowledge(inputs, owner.scope, origin);
    notify(owner, result.flatMap(row => [row.id, row.previous.id]));
    return result;
  });
  const correct = async (owner: MemoryOwner, id: NodeId, patch: Omit<Revision, "id">, origin?: KnowledgeMutationOrigin) =>
    (await revise(owner, [{ id, ...patch }], origin))[0]!;

  const forget = (owner: MemoryOwner, id: NodeId, expected?: KnowledgeExpectedRevision, origin?: KnowledgeMutationOrigin) =>
    withMutation(async () => {
      const store = await storeFor(owner);
      const prior = origin && await store.readKnowledgeMutation(origin);
      if (prior?.action === "forget") return (prior.result as { ids: NodeId[] } | null)?.ids ?? [];
      const item = await requireRow(store, owner, id);
      const chain = await store.getSupersedeChain(id, owner.scope);
      if (chain?.successors.length || expected && (item.content !== expected.content || item.trigger !== expected.trigger
          || expected.status !== undefined && item.status !== expected.status
          || expected.invalidAt !== undefined && (item.invalidAt ?? null) !== expected.invalidAt))
        throw new KnowledgeMutationError("conflict", "This understanding is no longer current");
      const texts = [...new Set((chain?.chain ?? [item]).map(row => row.content).filter(Boolean))];
      if (texts.length) await deps.recordForgetting?.(owner, id, texts);
      const ids = await store.forgetKnowledge(id, owner.scope, expected, origin);
      notify(owner, ids);
      return ids;
    });

  const get = async (
    owner: MemoryOwner,
    id: NodeId,
  ): Promise<{ item: Knowledge; chain: KnowledgeSupersedeChain | null }> => {
    const store = await storeFor(owner);
    const item = await requireRow(store, owner, id);
    return { item, chain: await store.getSupersedeChain(id, owner.scope) };
  };

  const list = async (
    owner: MemoryOwner,
    filter?: { status?: KnowledgeStatus; activeOnly?: boolean; latestOnly?: boolean },
  ): Promise<Knowledge[]> => {
    const store = await storeFor(owner);
    return store.listKnowledge({ scope: owner.scope, ...(filter ?? {}) });
  };

  const search = async (
    owner: MemoryOwner,
    query: string,
    k = 8,
    context?: { threadId?: string; includeShared?: boolean },
  ): Promise<RecallResult[]> => {
    const store = await storeFor(owner);
    const scopeId = memoryOwnerScopeId(owner) ?? owner.scope;
    const associated = context?.threadId ? await deps.associationForThread?.(context.threadId) : undefined;
    const vectors = deps.vectors?.() ?? undefined;
    const sources = [{ authority: store, scope: owner.scope, scopeId }];
    if (context?.includeShared && owner.scope !== "user") {
      const userStore = await deps.userStore();
      if (!userStore) throw new MemoryOwnerUnavailableError("User memory store is unavailable");
      sources.push({ authority: userStore, scope: "user", scopeId: "user" });
    }
    if (context?.includeShared && context.threadId && owner.scope !== 'session') {
      const threadStore = await deps.threadStoreIfPresent?.(context.threadId);
      if (threadStore) sources.push({ authority: threadStore, scope: 'session', scopeId: threadScopeId(context.threadId) });
    }
    // Active default-scope lookup and automatic Zone 2 recall now use the
    // same sources and selection service. Explicit scope searches stay narrow.
    const { results } = await recallSources({
      sources,
      query,
      k,
      ...(vectors ? { vectors } : {}),
      workspaceId: scopeId,
      ...(associated ? { associated } : {}),
    });
    return results;
  };

  return {
    clearHistory: async (owner: MemoryOwner, ids: readonly number[]) => {
      const store = await storeFor(owner);
      const result = await store.clearKnowledgeHistory(owner.scope, ids);
      if (result.cleared) await store.compact();
      return result;
    },
    remember,
    correct,
    revise,
    forget,
    withMutation,
    restore: (owner: MemoryOwner, id: NodeId, expected?: KnowledgeExpectedRevision) => withMutation(async () => {
      const item = await (await storeFor(owner)).restoreKnowledge(id, owner.scope, expected);
      notify(owner, [id]);
      return item;
    }),
    archive: async (owner: MemoryOwner, id: NodeId, expected?: KnowledgeExpectedRevision, origin?: KnowledgeMutationOrigin, conflictAt?: number) => withMutation(async () => {
      const store = await storeFor(owner);
      await store.retireKnowledge(id, owner.scope, expected, origin, conflictAt);
      notify(owner, [id]);
    }),
    get,
    list,
    listPage: async (owner: MemoryOwner, limit: number, beforeId?: NodeId) =>
      (await storeFor(owner)).pageActiveKnowledge(owner.scope, limit, beforeId),
    search,
    readSource,
    organizations: async (owner: MemoryOwner) => (await storeFor(owner)).listMemoryOrganizations(),
    conflicts: async (owner: MemoryOwner) => (await storeFor(owner)).listMemoryConflicts(),
    async resolveConflict(owner: MemoryOwner, item: Knowledge, at: number, action: 'accept' | 'keep') {
      const store = await storeFor(owner);
      if (action === 'keep') { await store.dismissMemoryConflict(item.id, at); return; }
      const conflict = (await store.listMemoryConflicts()).find(row => row.id === item.id && row.at === at);
      if (!conflict) throw new KnowledgeMutationError('conflict', 'This memory conflict changed');
      const expected = { content: item.content, trigger: item.trigger, status: item.status, invalidAt: item.invalidAt ?? null };
      if (conflict.proposal) await correct(owner, item.id, { content: conflict.proposal.text, trigger: conflict.proposal.trigger,
        source: { kind: 'user-correction', paragraphs: [conflict.paragraph] }, expected, expectedConflict: at });
      else {
        await withMutation(() => store.retireKnowledge(item.id, owner.scope, expected, undefined, at));
        notify(owner, [item.id]);
      }
    },
    revision: async (owner: MemoryOwner) => (await storeFor(owner)).knowledgeRevision(),
    ownerForThread: deps.ownerForThread,
    async mutationReceipt(owner: MemoryOwner, origin: KnowledgeMutationOrigin) {
      const store = owner.scope === "session" && owner.ownerId && deps.threadStoreIfPresent
        ? await deps.threadStoreIfPresent(owner.ownerId) : await storeFor(owner);
      return await store?.readKnowledgeMutation(origin) ?? null;
    },
  };
}

export type MemoryService = ReturnType<typeof createMemoryService>;
