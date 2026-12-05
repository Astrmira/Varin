import type { KnowledgeRecallMaterial, KnowledgeRecallItem } from "../knowledge/recall-material.js";
import type { MemorySourceSpan } from "@varin/protocol";
import type { AgentRuntimeClient } from "./agent-runtime-client.js";
import type { ContextPreparer } from "./thread-context.js";
import type { MemoryResult, MemoryToolOwner } from "./memory-owner.js";
import type { BotHistory } from "../memory/bot-history.js";
import type { BotRecallWork } from "../memory/bot-recall-context.js";
import type { ConversationMemorySettings } from "../memory/memory-organization-runtime.js";
import type { MemoryOwner, MemoryService } from "../memory/memory-service.js";
import { KnowledgeMutationError, type Knowledge, type RecallResult } from "../knowledge/store.js";
import { botScopeId } from "../knowledge/owner-scope.js";
import { uncoveredSourceSpans } from "../memory/memory-sources.js";

type Scoped = { id: number; scope: "bot" | "user" | "session" };
interface BotKnowledgeState {
  botId: string;
  threadId: string;
  items: KnowledgeRecallItem[];
  invalidations: Scoped[];
  corrections: NonNullable<KnowledgeRecallMaterial["knowledgeCorrections"]>;
  exclusions: Array<{ id: number; scope: string; sources: MemorySourceSpan[]; messageIds?: string[] }>;
  redactedThrough?: string;
  isolated?: boolean;
  recallTurn?: string;
  compactedThrough?: string;
}
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const canonical = (value: unknown): string => JSON.stringify(value, (_key, part: unknown) =>
  part && typeof part === "object" && !Array.isArray(part) ? Object.fromEntries(Object.entries(part).sort(([left], [right]) => left.localeCompare(right))) : part);
const key = (item: { scope?: string | undefined; id: number }) => `knowledge:${item.scope}:${item.id}`;
const invalid = (message: string): never => { throw new KnowledgeMutationError("invalid", message); };
const modelMemory = (row: Knowledge) => ({
  id: row.id, scope: row.scope, text: row.content, origin: row.memory?.origin ?? "model",
  formedAt: row.memory?.formedAt ?? row.createdAt, revisedAt: row.memory?.revisedAt,
  state: row.invalidAt === undefined ? "active" : "archived", paragraphs: row.source?.paragraphs ?? [],
  previous: row.source?.predecessors?.map(item => item.id) ?? [],
});

export function createBotMemoryOwner(options: {
  runtime: AgentRuntimeClient;
  history: BotHistory;
  memory: MemoryService;
  prepareContext: ContextPreparer;
  settings?(threadId: string): Promise<ConversationMemorySettings>;
  logRecall?(input: { botId: string; branchId: string; runId: string; inputId: string; entries: KnowledgeRecallItem[] }): void;
  logCorrections?(scopeId: string, count: number): void;
  search?(input: { scopeId: string; threadId: string; branchId: string; query: string; scope?: string; k: number;
    settings: ConversationMemorySettings; signal: AbortSignal }): Promise<RecallResult[]>;
  knowledge(input: {
    threadId: string; branchId: string; scopeId: string; turn: string; latest: string; query: string;
    work?: BotRecallWork[]; settings: ConversationMemorySettings; knownMaterial: Record<string, string>; signal: AbortSignal;
  }): Promise<KnowledgeRecallMaterial>;
}): MemoryToolOwner {
  const recent = new Map<string, { key: string; history: Awaited<ReturnType<BotHistory["recent"]>> }>();
  const loggedTurns = new Map<string, string>();
  return async (query, signal): Promise<MemoryResult> => {
    try {
      const lookupSignal = query.action === "receipt" ? undefined : signal;
      const run = await options.runtime.run(query.runId, lookupSignal);
      const thread = await options.runtime.thread(run.thread_id, lookupSignal);
      const botId = thread.bot_id;
      if (!botId || query.scope.threadId !== run.thread_id || query.scope.botId !== botId)
        return invalid("Memory scope differs from the original Bot Run");
      const identity = { runtime: "agent" as const, threadId: run.thread_id, branchId: run.branch_id };
      const settings = await options.settings?.(run.thread_id) ?? { recallShared: true, writeShared: true };
      if (query.action === "synchronize") {
        const checkpoint = query.checkpoint;
        if (!checkpoint?.personalization || !options.prepareContext.refresh || checkpoint.personalization.mode !== "bot"
          || checkpoint.personalization.threadId !== run.thread_id) return invalid("Bot context is not admitted");
        const context = await options.prepareContext.refresh(checkpoint, signal);
        const previous = object(query.previousState);
        const prior = object(previous.botKnowledge) as unknown as Partial<BotKnowledgeState>;
        if (prior.botId && (prior.botId !== botId || prior.threadId !== run.thread_id)) return invalid("Retained memory belongs to another Bot");
        const compactedThrough = checkpoint.proposal?.through_id ?? undefined;
        const sameCompaction = compactedThrough === prior.compactedThrough;
        const retained = sameCompaction ? prior.items ?? [] : [];
        const owners: MemoryOwner[] = [{ scope: "bot", ownerId: botId }, { scope: "user", ownerId: null }, { scope: "session", ownerId: run.thread_id }];
        const exclusions = (await Promise.all(owners.map(async owner => (await options.memory.exclusions(owner)).map(row => ({
          id: row.id, scope: row.scope, sources: row.source?.spans ?? [],
          ...(row.source?.excludedItems ? { messageIds: row.source.excludedItems } : {}),
        }))))).flat();
        const historyKey = JSON.stringify([run.id, query.recallInputHint]);
        const cached = recent.get(run.branch_id);
        const history = query.recallInputHint !== undefined && cached?.key === historyKey ? cached.history : await options.history.recent(identity, signal);
        recent.set(run.branch_id, { key: historyKey, history });
        const work: BotRecallWork[] = [];
        const messages = history.flatMap(item => {
          if (exclusions.some(row => row.messageIds?.includes(item.originalId ?? item.span.id))) return [];
          const covered = exclusions.flatMap(row => row.sources).map(span => item.originalId === span.id
            ? { ...span, id: item.span.id, threadId: item.span.threadId } : span);
          const text = uncoveredSourceSpans(item.span, covered).map(span => item.text.slice(span.start, span.end)).join("\n");
          if (text && item.work) work.push(item.work);
          return text ? [{ id: item.span.id, role: item.role, text }] : [];
        });
        const input = messages.findLast(item => item.role !== "assistant");
        const reply = input && messages.findLast(item => item.role === "assistant" && messages.indexOf(item) < messages.indexOf(input));
        const short = input && [...input.text.trim()].length <= 8;
        const recallQuery = input ? [input.text, ...(short && reply ? [reply.text] : [])].join("\n") : "";
        const recallTurn = JSON.stringify([run.id, query.recallInputHint ?? input?.id]);
        const isolated = !settings.recallShared || (prior.isolated === true && prior.recallTurn === recallTurn);
        const turn = JSON.stringify([recallTurn, compactedThrough]);
        const material = await options.knowledge({
          threadId: run.thread_id, branchId: run.branch_id, scopeId: botScopeId(botId), latest: input?.text ?? "", query: recallQuery, turn,
          work, settings: { ...settings, recallShared: !isolated },
          knownMaterial: Object.fromEntries(retained.map(item => [key(item), JSON.stringify(item)])), signal,
        });
        const items = new Map(retained.map(item => [key(item), item]));
        const invalidations = new Map((sameCompaction ? prior.invalidations ?? [] : []).map(item => [key(item), item]));
        const corrections = new Map((sameCompaction ? prior.corrections ?? [] : []).map(item => [key(item), item]));
        for (const item of material.knowledgeInvalidations ?? []) {
          if (item.scope !== "bot" && item.scope !== "user" && item.scope !== "session") return invalid("Bot recall returned another owner scope");
          items.delete(key(item));
          corrections.delete(key(item));
          invalidations.set(key(item), { id: item.id, scope: item.scope });
        }
        const delivered = [...material.knowledge, ...(material.knowledgeCorrections ?? [])];
        for (const item of delivered) {
          if (item.scope !== "bot" && item.scope !== "user" && item.scope !== "session") return invalid("Bot recall returned another owner scope");
          items.set(key(item), item);
          invalidations.delete(key(item));
        }
        for (const item of material.knowledgeCorrections ?? []) corrections.set(key(item), item);
        if (material.knowledgeCorrections?.length) options.logCorrections?.(botScopeId(botId), material.knowledgeCorrections.length);
        if (input?.id && items.size && (loggedTurns.get(run.branch_id) !== turn || delivered.length)) {
          loggedTurns.set(run.branch_id, turn);
          options.logRecall?.({ botId, branchId: run.branch_id, runId: run.id, inputId: input.id, entries: [...items.values()] });
        }
        const changedExclusion = exclusions.some(row => !prior.exclusions?.some(old => canonical(old) === canonical(row)));
        const redactedThrough = changedExclusion || isolated && !prior.isolated
          ? (await options.runtime.historyPage({ branchId: run.branch_id, limit: 1 }, signal)).head ?? undefined : prior.redactedThrough;
        const botKnowledge: BotKnowledgeState = { botId, threadId: run.thread_id, items: [...items.values()],
          invalidations: [...invalidations.values()], corrections: [...corrections.values()], exclusions,
          ...(redactedThrough ? { redactedThrough } : {}), ...(isolated ? { isolated: true, recallTurn } : {}),
          ...(compactedThrough ? { compactedThrough } : {}),
        };
        const revision = Number(previous.revision ?? 0) + Number(canonical(botKnowledge) !== canonical(prior));
        signal.throwIfAborted();
        return { status: "ready", context, state: { revision, memories: [], noteRevisions: {}, botKnowledge } };
      }
      const args = object(query.arguments);
      if (args.scope !== undefined && args.scope !== "bot" && args.scope !== "user" && args.scope !== "session")
        return invalid("Unknown Bot memory scope");
      const owner: MemoryOwner = args.scope === "user" ? { scope: "user", ownerId: null }
        : args.scope === "session" || !settings.recallShared && args.scope === undefined ? { scope: "session", ownerId: run.thread_id }
          : { scope: "bot", ownerId: botId };
      if (query.action === "receipt") {
        if (!query.origin) return invalid("Memory receipt requires the original Operation");
        const original: MemoryOwner = args.scope === "user" ? { scope: "user", ownerId: null }
          : args.scope === "session" ? { scope: "session", ownerId: run.thread_id } : { scope: "bot", ownerId: botId };
        return { status: "ready", memoryReceipt: await options.memory.mutationReceipt(original, {
          id: query.origin, intent: canonical({ botId, threadId: run.thread_id, owner: original, arguments: args }),
        }) };
      }
      if (!settings.recallShared && owner.scope !== "session") return invalid("This conversation recalls its own memory only");
      if (settings.recallShared && settings.writeShared && owner.scope === "session")
        return invalid("This conversation currently uses shared memory");
      if (args.action === "get") {
        if (!Number.isSafeInteger(args.id) || Number(args.id) < 1) return invalid("Memory id is required");
        const result = await options.memory.get(owner, Number(args.id));
        if (result.item.forgottenAt !== undefined) return invalid("This memory has been forgotten");
        const history = result.chain?.chain.filter(row => row.id !== result.item.id && row.forgottenAt === undefined).map(modelMemory) ?? [];
        return { status: "ready", item: modelMemory(result.item), history };
      }
      if (args.action === "search") {
        const input = typeof args.query === "string" ? args.query.trim() : "";
        if (!input) return invalid("Specify what to look up in memory");
        const k = typeof args.k === "number" && Number.isSafeInteger(args.k) && args.k >= 1 ? args.k : 8;
        const results = options.search ? await options.search({ scopeId: botScopeId(botId), threadId: run.thread_id, branchId: run.branch_id,
          query: input, ...(typeof args.scope === "string" ? { scope: args.scope } : {}), settings, k, signal })
          : await options.memory.search(owner, input, k, { threadId: run.thread_id, includeShared: settings.recallShared && args.scope === undefined });
        return { status: "ready", results: results.map(result => modelMemory({ ...result.node.payload, id: result.node.id } as unknown as Knowledge)) };
      }
      return invalid("Bot memory supports search and get");
    } catch (error) {
      return { status: error instanceof KnowledgeMutationError ? "rejected" : "unknown",
        ...(query.action === "tool" ? { mutationNotStarted: true } : {}),
        message: error instanceof Error ? error.message : "Bot memory result is unconfirmed" };
    }
  };
}
