import { waitWithSignal } from "../cancellation.js";
import type { KnowledgeRecallItem, KnowledgeRecallMaterial } from "./recall-material.js";
import type { Knowledge, KnowledgeScope, KnowledgeStore, RecallResult } from "./store.js";
import type { BotRecallContext, BotRecallWork } from "../memory/bot-recall-context.js";
import type { ConversationMemorySettings } from "../memory/memory-organization-runtime.js";
import type { MemoryRecallAssociation, MemoryRecallSource } from "./vectors/index.js";
import { threadScopeId } from "./owner-scope.js";

interface RecallRequest {
  threadId: string;
  branchId?: string;
  turn?: string;
  scopeId: string;
  query: string;
  latest?: string;
  work?: BotRecallWork[];
  knownMaterial?: Record<string, string>;
  settings?: ConversationMemorySettings;
  signal?: AbortSignal;
}
export interface KnowledgeContextRuntimeOptions {
  getStore(workspaceId: string): Promise<KnowledgeStore | null>;
  getUserStore?: () => Promise<KnowledgeStore | null>;
  getThreadStore?: (threadId: string) => Promise<KnowledgeStore | null>;
  goalForThread?: (threadId: string) => Promise<string | undefined>;
  settings?: (threadId: string) => Promise<ConversationMemorySettings>;
  recallContextForThread?: (input: { threadId: string; query: string; work?: readonly BotRecallWork[]; signal?: AbortSignal }) => Promise<BotRecallContext>;
  recallForThread?: (input: { workspaceId: string; sources: MemoryRecallSource[]; threadId: string; branchId: string; input: string;
    views: string[]; known: ReadonlySet<string>; associated?: MemoryRecallAssociation; signal?: AbortSignal }) => Promise<RecallResult[]>;
}
const toItem = (id: number, row: Pick<Knowledge, "scope" | "content" | "trigger" | "source" | "memory">): KnowledgeRecallItem => ({
  id, scope: row.scope, title: row.content, trigger: row.trigger,
  ...(row.source ? { sourceKind: row.source.kind } : {}),
  ...(row.memory ? { memory: row.memory, formedMonth: new Date(row.memory.formedAt).toISOString().slice(0, 7),
    ...(row.memory.revisedAt === undefined ? {} : { revisedMonth: new Date(row.memory.revisedAt).toISOString().slice(0, 7) }) } : {}),
});

export function createKnowledgeContextRuntime(options: KnowledgeContextRuntimeOptions) {
  const turns = new Map<string, { key: string; material: KnowledgeRecallItem[] }>();
  type Changes = Pick<KnowledgeRecallMaterial, "knowledgeInvalidations" | "knowledgeCorrections">;
  const checked = new Map<string, { key: string; changes: Changes }>();
  async function knowledgeForThread(request: RecallRequest): Promise<KnowledgeRecallMaterial> {
    request.signal?.throwIfAborted();
    const wait = <T>(work: Promise<T>) => waitWithSignal(work, request.signal);
    const settings = request.settings ?? (await wait(Promise.resolve(options.settings?.(request.threadId)))) ?? { recallShared: true, writeShared: true };
    const [store, user, session] = await wait(Promise.all([
      options.getStore(request.scopeId), settings.recallShared ? options.getUserStore?.() : null, options.getThreadStore?.(request.threadId),
    ]));
    if (!store) throw new Error("Bot knowledge owner is unavailable");
    const sources: MemoryRecallSource[] = [];
    if (settings.recallShared) sources.push({ authority: store, scope: "bot", scopeId: request.scopeId });
    if (user) sources.push({ authority: user, scope: "user", scopeId: "user" });
    if (session && (!settings.recallShared || !settings.writeShared)) sources.push({ authority: session, scope: "session", scopeId: threadScopeId(request.threadId) });
    const known = Object.keys(request.knownMaterial ?? {}).flatMap(key => {
      const match = /^knowledge:(bot|user|session|workspace):(\d+)$/.exec(key);
      return match ? [{ scope: match[1] as KnowledgeScope, id: Number(match[2]) }] : [];
    });
    const knownKeys = new Set(known.map(row => `${row.scope}:${row.id}`));
    const perScope = new Map(sources.map(source => [source.scope, source.authority]));
    const branchId = request.branchId ?? request.threadId;
    const revision = JSON.stringify([request.scopeId, [...knownKeys],
      sources.map(source => [source.scopeId, source.authority.knowledgeRevision?.()])]);
    let observed = checked.get(branchId);
    if (observed?.key !== revision) {
      const invalidations: NonNullable<KnowledgeRecallMaterial["knowledgeInvalidations"]> = [];
      const corrections: NonNullable<KnowledgeRecallMaterial["knowledgeCorrections"]> = [];
      const changes = await wait(Promise.all(known.map(async ref => {
        const owner = perScope.get(ref.scope);
        const current = await owner?.getKnowledge(ref.id);
        if (current?.status === "accepted" && current.invalidAt === undefined) return null;
        const chain = await owner?.getSupersedeChain(ref.id, ref.scope);
        const replacements = (chain?.chain ?? []).filter(row => row.id !== ref.id && row.status === "accepted" && row.invalidAt === undefined);
        return { ref, replacements };
      })));
      for (const change of changes) {
        if (!change) continue;
        invalidations.push(change.ref);
        for (const row of change.replacements) corrections.push({ ...toItem(row.id, row), scope: row.scope, supersedes: change.ref.id });
      }
      observed = { key: revision, changes: {
        ...(invalidations.length ? { knowledgeInvalidations: invalidations } : {}),
        ...(corrections.length ? { knowledgeCorrections: corrections } : {}),
      } };
      checked.set(branchId, observed);
    }
    const key = JSON.stringify([request.turn ?? request.query, settings]);
    let selected = turns.get(branchId);
    const fromCache = selected?.key === key;
    if (selected?.key !== key) {
      const query = request.query.trim();
      let recalled: RecallResult[] = [];
      if (query && sources.length) {
        const [goal, associated] = await wait(Promise.all([
          options.goalForThread?.(request.threadId),
          options.recallContextForThread?.({ threadId: request.threadId, query,
            ...(request.work ? { work: request.work } : {}), ...(request.signal ? { signal: request.signal } : {}) }),
        ]));
        recalled = options.recallForThread ? await wait(options.recallForThread({
          workspaceId: request.scopeId, sources, threadId: request.threadId, branchId,
          input: request.latest ?? query, views: [query, ...(goal ? [goal] : []), ...(associated?.views ?? [])], known: knownKeys,
          ...(associated ? { associated: associated.associated } : {}), ...(request.signal ? { signal: request.signal } : {}),
        })) : await wait(store.recall(query, 5));
      }
      selected = { key, material: recalled.filter(result => result.node.type === "knowledge")
        .map(result => toItem(result.node.id, result.node.payload as unknown as Knowledge)) };
      turns.set(branchId, selected);
    }
    const removed = new Set(observed.changes.knowledgeInvalidations?.map(row => `${row.scope}:${row.id}`));
    const unsent = selected.material.filter(row => !removed.has(`${row.scope}:${row.id}`) && !knownKeys.has(`${row.scope}:${row.id}`));
    const knowledge = fromCache ? (await wait(Promise.all(unsent.map(async row => {
      const current = row.scope ? await perScope.get(row.scope)?.getKnowledge(row.id) : undefined;
      return current?.status === "accepted" && current.invalidAt === undefined && current.content === row.title ? row : null;
    })))).filter((row): row is KnowledgeRecallItem => row !== null) : unsent;
    return { knowledge, ...observed.changes };
  }
  return { knowledgeForThread, dispose: async () => { turns.clear(); checked.clear(); } };
}
