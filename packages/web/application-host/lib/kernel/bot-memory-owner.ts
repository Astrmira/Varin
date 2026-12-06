import type { KnowledgeRecallMaterial, KnowledgeRecallItem } from "../knowledge/recall-material.js";
import type { AgentRuntimeClient } from "./agent-runtime-client.js";
import type { ContextPreparer } from "./thread-context.js";
import type { MemoryResult, MemoryToolOwner } from "./memory-owner.js";
import type { BotHistory } from "../memory/bot-history.js";
import type { BotRecallWork } from "../memory/bot-recall-context.js";
import type { ConversationMemorySettings } from "../memory/memory-organization-runtime.js";
import type { MemoryOwner, MemoryService } from "../memory/memory-service.js";
import { KnowledgeMutationError, type Knowledge, type KnowledgeCreateIfAbsentResult, type KnowledgeMutationReceipt, type RecallResult } from "../knowledge/store.js";
import { botScopeId } from "../knowledge/owner-scope.js";
import { memoryExpected } from "../memory/memory-revision.js";

type Scoped = { id: number; scope: "bot" | "user" | "session" };
interface BotKnowledgeState {
  botId: string;
  threadId: string;
  items: KnowledgeRecallItem[];
  invalidations: Scoped[];
  corrections: NonNullable<KnowledgeRecallMaterial["knowledgeCorrections"]>;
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
  id: row.id, scope: row.scope, text: row.content, trigger: row.trigger, origin: row.memory?.origin ?? "model",
  formedAt: row.memory?.formedAt ?? row.createdAt, revisedAt: row.memory?.revisedAt,
  state: row.invalidAt === undefined ? "active" : "archived", paragraphs: row.source?.paragraphs ?? [],
  previous: row.source?.predecessors?.map(item => item.id) ?? [],
});
const remembered = (receipt: KnowledgeMutationReceipt | null) =>
  receipt?.action === "remember" ? (receipt.result as KnowledgeCreateIfAbsentResult | null)?.knowledge : undefined;
const revised = (receipt: KnowledgeMutationReceipt) => {
  if (receipt.action !== "correct" || !Array.isArray(receipt.result)) return [];
  const ids = new Set(receipt.result.map(row => row.id));
  return receipt.changes.filter(row => ids.has(row.id));
};

export function createBotMemoryOwner(options: {
  runtime: AgentRuntimeClient;
  history: BotHistory;
  memory: MemoryService;
  prepareContext: ContextPreparer;
  settings?(threadId: string): Promise<ConversationMemorySettings>;
  logRecall?(input: {
    botId: string; branchId: string; runId: string; inputId: string; entries: Array<Pick<KnowledgeRecallItem, "id" | "scope" | "memory">>;
  }, fromTool?: boolean): Promise<void> | void;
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
    let dispatched = false;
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
        const historyKey = JSON.stringify([run.id, query.recallInputHint]);
        const cached = recent.get(run.branch_id);
        const history = query.recallInputHint !== undefined && cached?.key === historyKey ? cached.history : await options.history.recent(identity, signal);
        recent.set(run.branch_id, { key: historyKey, history });
        const work: BotRecallWork[] = [];
        const messages = history.flatMap(item => {
          if (item.text && item.work) work.push(item.work);
          return item.text ? [{ id: item.span.id, role: item.role, text: item.text }] : [];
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
          void options.logRecall?.({ botId, branchId: run.branch_id, runId: run.id, inputId: input.id, entries: [...items.values()] });
        }
        const redactedThrough = isolated && !prior.isolated
          ? (await options.runtime.historyPage({ branchId: run.branch_id, limit: 1 }, signal)).head ?? undefined : prior.redactedThrough;
        const botKnowledge: BotKnowledgeState = { botId, threadId: run.thread_id, items: [...items.values()],
          invalidations: [...invalidations.values()], corrections: [...corrections.values()],
          ...(redactedThrough ? { redactedThrough } : {}), ...(isolated ? { isolated: true, recallTurn } : {}),
          ...(compactedThrough ? { compactedThrough } : {}),
        };
        const revision = Number(previous.revision ?? 0) + Number(canonical(botKnowledge) !== canonical(prior));
        signal.throwIfAborted();
        return { status: "ready", context, state: { revision, memories: [], noteRevisions: {}, botKnowledge } };
      }
      const args = object(query.arguments);
      const bot: MemoryOwner = { scope: "bot", ownerId: botId };
      const user: MemoryOwner = { scope: "user", ownerId: null };
      const session: MemoryOwner = { scope: "session", ownerId: run.thread_id };
      const sharedOwner = args.scope === "user" ? user : bot;
      const write = ["remember", "revise", "archive", "forget"].includes(String(args.action));
      const owner: MemoryOwner = args.action === "remember"
        ? !settings.writeShared ? session : sharedOwner
        : args.scope === "user" ? user : args.scope === "bot" ? bot : args.scope === "session" || !settings.recallShared || write && !settings.writeShared ? session : bot;
      const originFor = (destination: MemoryOwner) => ({
        id: query.origin!, intent: canonical({ botId, threadId: run.thread_id, owner: destination, arguments: query.receiptArguments ?? args }),
      });
      const logWritten = async (items: Knowledge[]) => {
        const inputId = items[0]?.source?.paragraphs?.[0]?.firstId;
        if (inputId) await options.logRecall?.({ botId, branchId: run.branch_id, runId: run.id, inputId, entries: items }, true);
      };
      const toolSource = async () => ({
        kind: "memory-tool", threadId: run.thread_id, runId: run.id,
        paragraphs: [await options.history.currentRunParagraph(identity, run.id, signal)],
      });
      if (args.action === "remember" && query.origin) {
        const [localReceipt, sharedReceipt] = await Promise.all([
          options.memory.mutationReceipt(session, originFor(session)),
          query.action === "receipt" || settings.writeShared
            ? options.memory.mutationReceipt(sharedOwner, originFor(sharedOwner)) : null,
        ]);
        let localItem = remembered(localReceipt);
        let sharedItem = remembered(sharedReceipt);
        const pendingShared = localReceipt?.sharedCopyRequired === true && !sharedReceipt;
        const logCopies = () => logWritten([sharedItem, localItem].filter((item): item is Knowledge => item !== undefined));
        const prior = sharedReceipt ?? localReceipt;
        if (query.action === "receipt" || prior && !pendingShared) {
          await logCopies();
          return pendingShared ? { status: "unknown", message: "The conversation copy was saved. The shared copy is unconfirmed." }
            : { status: "ready", memoryReceipt: prior };
        }
        if (pendingShared && (!settings.writeShared || !localItem)) {
          await logCopies();
          return { status: "unknown", message: "The conversation copy was committed. The shared copy remains unconfirmed." };
        }
        const source = localItem?.source ?? await toolSource();
        signal.throwIfAborted();
        const patch = { content: String(args.text), source, ...(typeof args.trigger === "string" ? { trigger: args.trigger } : {}) };
        dispatched = true;
        try {
          if (!localItem && (!settings.recallShared || !settings.writeShared)) {
            const local = await options.memory.remember(session, {
              ...patch, ...(settings.writeShared ? { sharedEvidence: true as const } : {}),
            }, originFor(session));
            localItem = local.item;
          }
          if (settings.writeShared) {
            signal.throwIfAborted();
            sharedItem = (await options.memory.remember(sharedOwner, { ...patch, source: localItem?.source ?? source },
              originFor(sharedOwner))).item;
          }
        } catch (error) {
          if (!localItem) throw error;
          await logCopies();
          return { status: "unknown", message: "The conversation copy was saved. The shared copy is unconfirmed." };
        }
        await logCopies();
        return { status: "ready", item: modelMemory(sharedItem ?? localItem!),
          ...(sharedItem && localItem ? { sessionCopy: modelMemory(localItem) } : {}) };
      }
      if (query.action === "receipt") {
        if (!query.origin) return invalid("Memory receipt requires the original Operation");
        for (const destination of [owner, ...[bot, user, session].filter(candidate => candidate !== owner)]) {
          const memoryReceipt = await options.memory.mutationReceipt(destination, originFor(destination));
          if (memoryReceipt) {
            await logWritten(revised(memoryReceipt));
            return { status: "ready", memoryReceipt };
          }
        }
        return { status: "ready", memoryReceipt: null };
      }
      if (owner.scope === "session" && settings.recallShared && settings.writeShared)
        return invalid("This conversation currently uses shared memory");
      if (owner.scope !== "session" && (write ? !settings.writeShared : !settings.recallShared))
        return invalid("This conversation does not permit that memory scope");
      if (args.action === "get") {
        if (!Number.isSafeInteger(args.id) || Number(args.id) < 1) return invalid("Memory ID is required");
        const { item, chain } = await options.memory.get(owner, Number(args.id));
        const history = (chain?.chain ?? []).filter(row => row.id !== item.id).map(modelMemory);
        return { status: "ready", item: modelMemory(item), history };
      }
      if (args.action === "list") {
        const limit = typeof args.limit === "number" ? args.limit : 30;
        let cursor: [string, number] | undefined;
        if (typeof args.cursor === "string") {
          try {
            const value = JSON.parse(args.cursor);
            if (!Array.isArray(value) || value.length !== 2 || !["bot", "user", "session"].includes(value[0])
                || !Number.isSafeInteger(value[1]) || value[1] < 1) return invalid("Use the cursor returned by memory list");
            cursor = [value[0], value[1]];
          } catch { return invalid("Use the cursor returned by memory list"); }
        }
        const owners = args.scope !== undefined || !settings.recallShared ? [owner] :
          settings.writeShared ? [bot, user] : [bot, session, user];
        const rows: Knowledge[] = [];
        for (const destination of owners) {
          if (cursor && destination.scope < cursor[0]) continue;
          const beforeId = cursor && destination.scope === cursor[0] ? cursor[1] : undefined;
          rows.push(...await options.memory.listPage(destination, limit + 1 - rows.length, beforeId));
          if (rows.length > limit) break;
        }
        const items = rows.slice(0, limit);
        const last = items.at(-1);
        return { status: "ready", items: items.map(modelMemory),
          nextCursor: rows.length > limit && last ? JSON.stringify([last.scope, last.id]) : null };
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
      if (!write || !query.origin) return invalid("Memory writes require the original Operation");
      const origin = originFor(owner);
      const prior = await options.memory.mutationReceipt(owner, origin);
      if (prior) {
        await logWritten(revised(prior));
        return { status: "ready", memoryReceipt: prior };
      }
      const ids = args.action === "revise" && Array.isArray(args.revisions) ? args.revisions.map(row => Number(object(row).id)) :
        [Number(args.id)];
      const rows = await Promise.all(ids.map(async id => {
        if (!Number.isSafeInteger(id) || id < 1) return invalid("Specify a current memory ID");
        const { item, chain } = await options.memory.get(owner, id);
        const current = chain?.successors.at(-1);
        if (current) return invalid("Memory " + id + " was replaced. Use current ID " + current.id + ": " + current.content);
        return item;
      }));
      const source = args.action === "revise" ? await toolSource() : undefined;
      signal.throwIfAborted();
      try {
        dispatched = true;
        if (args.action === "revise") {
          const patches = (args.revisions as unknown[]).map((revision, index) => {
            const row = object(revision), previous = rows[index]!;
            return { id: previous.id, expected: memoryExpected(previous), content: String(row.text),
              ...(typeof row.trigger === "string" ? { trigger: row.trigger } : {}), source: source! };
          });
          const changes = await options.memory.revise(owner, patches, origin);
          const items = await Promise.all(changes.map(async change => (await options.memory.get(owner, change.id)).item));
          await logWritten(items);
          return { status: "ready", revisions: changes.map((change, index) => ({
            previous: modelMemory(change.previous), item: modelMemory(items[index]!),
          })) };
        }
        const previous = rows[0]!;
        if (args.action === "forget")
          return { status: "ready", forgottenIds: await options.memory.forget(owner, previous.id, memoryExpected(previous), origin) };
        await options.memory.archive(owner, previous.id, memoryExpected(previous), origin);
        return { status: "ready", archivedId: previous.id, text: previous.content };
      } catch (error) {
        if (error instanceof KnowledgeMutationError && error.code === "conflict") {
          for (const id of ids) {
            const latest = (await options.memory.get(owner, id)).chain?.successors.at(-1);
            if (latest) return invalid("Memory " + id + " was replaced. Use current ID " + latest.id + ": " + latest.content);
          }
        }
        throw error;
      }
    } catch (error) {
      return { status: error instanceof KnowledgeMutationError ? "rejected" : "unknown",
        ...(query.action === "tool" && !dispatched ? { mutationNotStarted: true } : {}),
        message: error instanceof Error ? error.message : "Bot memory result is unconfirmed" };
    }
  };
}
