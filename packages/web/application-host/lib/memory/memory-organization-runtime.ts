import type { ModelSelection } from "@varin/protocol";
import type { AgentRuntimeClient } from "../kernel/agent-runtime-client.js";
import { botScopeId, threadScopeId } from "../knowledge/owner-scope.js";
import { KnowledgeMutationError, type Knowledge, type KnowledgeStore, type MemoryRecallLog } from "../knowledge/store.js";
import type { KnowledgeRecallItem } from "../knowledge/recall-material.js";
import type { KnowledgeVectorRuntime, MemoryRecallSource } from "../knowledge/vectors/index.js";
import { MemoryInferenceError, type MemoryInference } from "./memory-inference.js";
import type { BotHistory } from "./bot-history.js";
import type { ConversationMemorySettings, ConversationMemoryPolicy, MemoryTarget } from "./bot-memory-metadata.js";
import { findParagraphWork, finishParagraphWork, memoryTokens, organizeParagraph, paragraphCapacity, type DestinationScope, type ParagraphInput } from "./organize-paragraph.js";
import { memoryExpected } from "./memory-revision.js";
import { memoryOwnerScopeId, type MemoryOwner } from "./memory-service.js";
import { memoryCandidates, memoryKey } from "./memory-candidates.js";

export type { ConversationMemorySettings } from "./bot-memory-metadata.js";
const HISTORY_BATCH = 32;
type Config = { selection: ModelSelection | null; bot: boolean; user: boolean };
function destinations(settings: ConversationMemorySettings, config: Config): DestinationScope[] {
  const result: DestinationScope[] = [];
  if (settings.writeShared && config.bot) result.push("bot");
  if (settings.writeShared && config.user) result.push("user");
  if ((!settings.writeShared || !settings.recallShared) && (config.bot || config.user))
    result.push("session");
  return result;
}
const idFor = (target: MemoryTarget, scope: DestinationScope) => scope === "bot" ? botScopeId(target.botId)
  : scope === "user" ? "user" : threadScopeId(target.threadId);

function organizationViews(messages: ParagraphInput["messages"]) {
  const views: string[] = [];
  let parts: string[] = [];
  let tokens = 0;
  for (const message of messages) {
    const length = memoryTokens(message.text);
    if (parts.length && tokens + length > 192) {
      views.push(parts.join("\n"));
      parts = [];
      tokens = 0;
    }
    parts.push(message.text);
    tokens += length;
  }
  if (parts.length) views.push(parts.join("\n"));
  return views;
}

export function createMemoryOrganizationRuntime(options: {
  runtime: AgentRuntimeClient;
  history: BotHistory;
  inference(): MemoryInference;
  store(id: string): Promise<KnowledgeStore | null>;
  savedStore(id: string): Promise<KnowledgeStore | null>;
  botIds(): Promise<string[]>;
  vectors(): KnowledgeVectorRuntime | null;
  withMutation<T>(write: () => Promise<T>): Promise<T>;
  policy(threadId: string): Promise<ConversationMemoryPolicy>;
  configuration(botId: string): Promise<Config>;
  onError(error: unknown): void;
}) {
  const controller = new AbortController();
  const signal = controller.signal;
  const logWrites = new Map<string, Promise<void>>();
  const active = new Set<Promise<unknown>>();
  const suspended = new Set<string>();
  let serial = Promise.resolve();
  let remove: (() => void) | undefined;
  let cursor: number | undefined;
  let notified = 0;
  let pumping: Promise<void> | undefined;
  const report = (error: unknown) => { if (!signal.aborted) options.onError(error); };
  const track = (work: Promise<unknown>) => {
    active.add(work);
    void work.then(() => active.delete(work), () => active.delete(work));
  };
  const exclusively = <T>(execute: () => Promise<T>) => {
    const work = serial.then(execute);
    serial = work.then(() => {}, () => {});
    return work;
  };

  async function openSources(target: MemoryTarget, scopes: DestinationScope[]): Promise<MemoryRecallSource[]> {
    return Promise.all(scopes.map(async scope => {
      const scopeId = idFor(target, scope);
      const authority = await options.store(scopeId);
      if (!authority) throw new Error("Memory organization store is unavailable");
      return { scope, scopeId, authority };
    }));
  }
  const sourceOptions = (target: MemoryTarget, sources: MemoryRecallSource[]) => ({
    sources, workspaceId: botScopeId(target.botId), vectors: options.vectors() ?? undefined, signal,
    associated: { threadIds: [target.threadId] },
  });
  async function pairsOf(target: MemoryTarget, sources: MemoryRecallSource[], rows: Knowledge[], enabled: boolean) {
    const vector = options.vectors();
    if (!vector || !enabled) return [];
    const aliases = new Map(rows.map((row, index) => [memoryKey(row), index + 1]));
    const neighbors = await Promise.all(rows.map(async row => {
      const scope = sources.find(source => source.scope === row.scope)!;
      const result = await vector.search({ ...scope, workspaceId: botScopeId(target.botId), query: row.content, limit: 4, field: "content", signal });
      return new Set(result.hits.flatMap(hit => {
        const match = aliases.get(memoryKey({ scope: row.scope, id: hit.knowledgeId }));
        return match === undefined ? [] : [match];
      }));
    }));
    const result: Array<[number, number]> = [];
    for (const [index, nearest] of neighbors.entries())
      for (const other of nearest) if (index + 1 < other && neighbors[other - 1]?.has(index + 1)) result.push([index + 1, other]);
    return result;
  }
  async function settle(target: MemoryTarget, workId: string) {
    for (const scope of ["bot", "user", "session"] as const)
      await (await options.savedStore(idFor(target, scope)))?.releaseOrganizationReceipt(workId);
    await finishParagraphWork(options.inference(), workId);
  }
  async function rejectParagraph(inference: MemoryInference, key: string) {
    for (const stage of [key, key + ":verify"]) {
      const work = await inference.find(stage);
      if (work && !work.consumed && !work.consumerFailed) await inference.reject(work);
    }
  }
  async function execute(target: MemoryTarget) {
    if (signal.aborted || suspended.has(target.botId)) return;
    const scopeId = botScopeId(target.botId);
    const config = await options.configuration(target.botId);
    const bot = await options.store(scopeId);
    if (!bot) return;
    await logWrites.get(target.branchId);
    const progress = () => bot.getOrganizerProgress(`history-cursor:${target.branchId}`);
    let cursor = await progress();
    if (cursor?.workId) await settle(target, cursor.workId);
    let after = cursor?.sourceKey ?? null;
    const logs = await bot.memoryRecallLog(target.branchId);
    if (after === target.head) return;
    const inference = options.inference();
    const history = await options.history.organizationReferences(target.branchId, target.head, after, await options.policy(target.threadId), signal);
    const positions = new Map(history.map(({ item }, index) => [item.id, index]));
    const reads = new Map<string, Awaited<ReturnType<BotHistory["readBatch"]>>[number]>();
    const hydrate = async (start: number, stop: number) => {
      const items = history.slice(start, stop).map(ref => ref.item);
      for (const item of items) reads.set(item.id, { id: item.id, text: "", role: item.source });
      for (const body of await options.history.readBatch(target.botId, target, target.head, items, signal))
        reads.set(body.id, body);
    };
    async function forgettingState() {
      const records = await bot!.memoryForgetting(target.branchId);
      return Promise.all(records.map(async record => {
        const source = await options.savedStore(record.storeId);
        const active = !(await source?.getKnowledge(record.memoryId));
        return { ...record, active, position: positions.get(record.throughId) ?? Infinity };
      }));
    }
    const forgottenAt = (rows: Awaited<ReturnType<typeof forgettingState>>, start: number) =>
      [...new Set(rows.filter(row => row.active && row.position >= start).flatMap(row => row.texts))];
    let start = 0;
    while (start < history.length) {
      signal.throwIfAborted();
      if (suspended.has(target.botId)) return;
      const forgetting = await forgettingState();
      const activeForgetting = forgetting.filter(row => row.active && row.position >= start);
      const found = await findParagraphWork(inference, scopeId, [target.branchId, after]);
      const selection = config.bot || config.user ? config.selection : null;
      if (!found.work && !selection) {
        await bot.clearMemoryRecallLog(logs.map(row => row.key));
        return;
      }
      for (const abandoned of found.rejected) {
        await rejectParagraph(inference, abandoned.slice("memory-work:".length));
        await settle(target, abandoned);
      }
      const nowForgotten = forgottenAt(forgetting, start);
      if (found.work && JSON.stringify(found.work.recipe.input.forgotten ?? []) !== JSON.stringify(nowForgotten)) {
        await rejectParagraph(inference, found.key);
        continue;
      }
      let plan = found.work?.recipe.input;
      let decision = found.work ? found.work.recipe.decisionStatus : await inference.describeDecision().catch(() => null);
      const bound = found.work?.recipe.binding ?? await inference.bind(selection!);
      let budget = paragraphCapacity(bound, decision);
      const position = plan ? positions.get(plan.paragraph.lastId) : undefined;
      let end = position === undefined ? start : position + 1;
      let skipped = false;
      if (plan && position === undefined) return; // A shorter trigger cannot overtake already frozen work.
      if (!plan) {
        const settings = history[start]!.settings;
        const scopes = destinations(settings, config);
        const forgotten = nowForgotten;
        const through = Math.min(history.length, ...activeForgetting.map(row => row.position + 1));
        let tokens = 0;
        const messages: ParagraphInput["messages"] = [];
        // Leave room for the working set. Its actual size is charged below.
        const retryScale = 2 ** Math.min(found.attempts, 8);
        const passageBudget = Math.max(1, Math.floor((budget.evidence - memoryTokens(JSON.stringify(forgotten))) * 0.66 / retryScale));
        while (end < through && history[end]!.settings === settings) {
          const id = history[end]!.item.id;
          if (!reads.has(id)) await hydrate(end, Math.min(history.length, end + HISTORY_BATCH));
          const body = reads.get(id)!;
          if (body.text) {
            const length = memoryTokens(JSON.stringify({ role: body.role, text: body.text })) + 4;
            if (length + tokens > passageBudget && end > start) break;
            if (length > budget.evidence && decision?.status === "ready") {
              const withoutDecision = paragraphCapacity(bound, null);
              if (length <= withoutDecision.evidence) { decision = null; budget = withoutDecision; }
            }
            if (length > budget.evidence) { skipped = true; end++; break; }
            tokens += length;
            messages.push(body);
          }
          end++;
        }
        if (end === start) throw new Error("Memory paragraph could not advance its source boundary");
        const sources = messages.length ? await openSources(target, scopes) : [];
        const paragraph = { threadId: target.threadId, branchId: target.branchId,
          firstId: history[start]!.item.id, lastId: history[end - 1]!.item.id };
        const remembered = new Map<string, Knowledge>();
        const inParagraph = (log: MemoryRecallLog) => {
          const index = positions.get(log.inputId);
          return index !== undefined && index >= start && index < end;
        };
        const canShareExistingEvidence = (row: Knowledge) =>
          row.scope !== "session" || !scopes.some(scope => scope !== "session") || row.memory?.sharedEvidence === true;
        const ids = [...new Map([...logs.filter(inParagraph).flatMap(log => log.rows), ...(cursor?.reconsider ?? [])]
          .map(row => [memoryKey(row), row])).values()];
        await Promise.all(ids.map(async id => {
          const source = sources.find(source => source.scope === id.scope);
          const row = await source?.authority.getKnowledge(id.id);
          if (row?.status === "accepted" && row.invalidAt === undefined && canShareExistingEvidence(row)) remembered.set(memoryKey(row), row);
        }));
        const recalled = sources.length ? await memoryCandidates({ ...sourceOptions(target, sources), views: organizationViews(messages), perPath: 4 }) : [];
        const candidates = new Map([...remembered, ...recalled.filter(row => !remembered.has(row.key) && canShareExistingEvidence(row.row)).map(row => [row.key, row.row] as const)]);
        const rows: Knowledge[] = [];
        let remaining = Math.floor(Math.max(0, budget.evidence - tokens - memoryTokens(JSON.stringify(forgotten))) / retryScale);
        for (const row of candidates.values()) {
          const cost = memoryTokens(JSON.stringify([row.content, row.trigger])) + 96;
          if (cost > remaining) continue;
          remaining -= cost;
          rows.push(row);
        }
        plan = { paragraph, messages, destinations: scopes, rows, ...(forgotten.length ? { forgotten } : {}),
          pairs: await pairsOf(target, sources, rows, decision?.status === "ready") };
      }
      const recallKeys = logs.filter(log => {
        const index = positions.get(log.inputId);
        return index !== undefined && index < end;
      }).map(log => log.key);
      const head = plan.paragraph.lastId;
      const forgettingKeys = forgetting.filter(row => row.position < end).map(row => row.key);
      if (!plan.messages.length || !plan.destinations.length) {
        if (skipped && plan.destinations.length) {
          // One HistoryItem can be larger than either model. Record the missed
          // inspection with its pointer and continue with subsequent originals.
          const [source] = await openSources(target, [plan.destinations[0]!]);
          if (source) {
            const change = { scope: plan.destinations[0]!, paragraph: plan.paragraph, inputs: [],
              archived: [], conflicts: [], outputs: [], rejected: 1, decision: "failed" as const };
            await source.authority.organizeMemory(change, { id: found.key, intent: JSON.stringify(change) });
            await bot.advanceMemoryCursor({ branchId: target.branchId, expected: after, head, workId: found.key, recallKeys, forgettingKeys });
            await source.authority.releaseOrganizationReceipt(found.key);
          }
        } else await bot.advanceMemoryCursor({ branchId: target.branchId, expected: after, head, recallKeys, forgettingKeys });
      } else {
        const sources = await openSources(target, plan.destinations);
        const binding = found.work?.recipe.binding ?? { ...bound, configuration: { ...bound.configuration, maxOutputTokens: budget.output } };
        const change = await organizeParagraph(inference, { scopeId, key: found.key, work: found.work, plan, binding, decision, signal,
          findDuplicates: async (text, scope) => (await memoryCandidates({
            ...sourceOptions(target, sources.filter(source => scope === "session" ? source.scope === "session" : source.scope !== "session")),
            views: [text], perPath: 4,
          })).map(row => row.row),
        }).catch(async error => {
          if ((error instanceof SyntaxError || error instanceof MemoryInferenceError && error.code === "memory-work-invalid-output")
            && (await inference.find(found.key))?.consumerFailed) return null;
          throw error;
        });
        if (!change) continue;
        signal.throwIfAborted();
        if (suspended.has(target.botId)) return;
        try {
          await options.withMutation(async () => {
            signal.throwIfAborted();
            if (suspended.has(target.botId)) throw new Error("Bot memory organization is suspended");
            const currentForgotten = forgottenAt(await forgettingState(), start);
            if (JSON.stringify(currentForgotten) !== JSON.stringify(plan.forgotten ?? []))
              throw new KnowledgeMutationError("conflict", "A forgetting record changed during organization");
            const commits = [];
            for (const source of sources) {
              const mutation = change.changes.get(source.scope as DestinationScope)!;
              if (!mutation) continue;
              const origin = { id: change.workId, intent: JSON.stringify(mutation) };
              const receipt = await source.authority.readKnowledgeMutation(origin);
              if (receipt) continue;
              for (const row of plan.rows.filter(row => row.scope === source.scope)) {
                const current = await source.authority.getKnowledge(row.id);
                if (!current || JSON.stringify(memoryExpected(current)) !== JSON.stringify(memoryExpected(row)))
                  throw new KnowledgeMutationError("conflict", "The organization working set changed");
              }
              commits.push({ source, mutation, origin });
            }
            for (const { source, mutation, origin } of commits) await source.authority.organizeMemory(mutation, origin);
            await bot.advanceMemoryCursor({ branchId: target.branchId, expected: after, head, workId: change.workId,
              reconsider: change.reconsider, recallKeys, forgettingKeys });
          });
          await settle(target, change.workId);
        } catch (error) {
          if (!(error instanceof KnowledgeMutationError) || error.code !== "conflict") throw error;
          await rejectParagraph(inference, found.key);
          continue;
        }
      }
      after = head;
      cursor = await progress();
      for (let index = start; index < end; index++) reads.delete(history[index]!.item.id);
      start = end;
    }
  }

  async function branchTarget(threadId: string, branchId: string, head?: string) {
    const thread = await options.runtime.thread(threadId, signal);
    const branch = thread.branches.find(branch => branch.branch_id === branchId);
    const selected = branch && (head ?? branch.head);
    return thread.bot_id && selected ? { botId: thread.bot_id, threadId, branchId, head: selected } : null;
  }
  function enqueue(target: MemoryTarget) {
    if (!signal.aborted && !suspended.has(target.botId))
      track(exclusively(() => execute(target)).catch(report));
  }

  async function readEvents() {
    cursor ??= (await options.runtime.status(signal)).eventCursor;
    while (cursor < notified) {
      const page = await options.runtime.events(cursor, 256, signal);
      if (!page.length) break;
      for (const event of page) {
        const payload = event.data as { through_id?: string } | null;
        if (event.thread_id && event.branch_id && event.kind === "context.published" && payload?.through_id) {
          const target = await branchTarget(event.thread_id, event.branch_id, payload.through_id).catch(error => {
            report(error);
            return null;
          });
          if (target) enqueue(target);
        }
        cursor = event.cursor;
      }
    }
  }
  const pump = () => {
    if (pumping || signal.aborted) return;
    const observed = notified;
    pumping = readEvents().catch(report).finally(() => {
      pumping = undefined;
      if (notified > observed && (cursor ?? 0) < notified) pump();
    });
  };

  async function recover(botId?: string) {
    for (const id of botId ? [botId] : await options.botIds()) {
      if (suspended.has(id)) continue;
      const scopeId = botScopeId(id);
      const store = await options.savedStore(scopeId);
      if (!store) continue;
      const inference = options.inference();
      const progress = await store.listOrganizerProgress();
      await inference.settleLegacyWork(scopeId, new Set(progress.filter(row => row.workId &&
        (row.status === "formed" || row.status === "reviewed-empty")).map(row => row.workId!)));
      const cursors = new Map(progress.map(row => [row.key, row]));
      for (const work of await inference.list<{ kind?: string; input?: ParagraphInput }>(scopeId)) {
        if (work.consumerFailed || work.recipe?.kind !== "paragraph-organization") continue;
        const paragraph = work.recipe.input?.paragraph;
        if (!paragraph) continue;
        const progress = cursors.get("history-cursor:" + paragraph.branchId);
        const target = { botId: id, threadId: paragraph.threadId, branchId: paragraph.branchId, head: paragraph.lastId };
        const found = await findParagraphWork(inference, scopeId, [paragraph.branchId, progress?.sourceKey ?? null]);
        if (found.work?.workId === work.workId || progress?.workId === work.workId) enqueue(target);
        else {
          // Older daily reviews used the same recipe with an unrelated work key.
          const key = work.workId.slice("memory-work:".length);
          await rejectParagraph(inference, key).then(() => settle(target, work.workId)).catch(report);
        }
      }
    }
  }
  return {
    async recordForgetting(owner: MemoryOwner, id: number, texts: string[]) {
      if (owner.scope === "workspace") return;
      const thread = owner.scope === "session" && owner.ownerId ? await options.runtime.thread(owner.ownerId, signal) : undefined;
      const botIds = owner.scope === "user" ? await options.botIds() :
        owner.scope === "bot" && owner.ownerId ? [owner.ownerId] : thread?.bot_id ? [thread.bot_id] : [];
      const storeId = memoryOwnerScopeId(owner) ?? "user";
      for (const botId of botIds) {
        const inventory = thread ? [thread] : (await options.runtime.botScope(botId, signal, true)).threads;
        const branches = inventory.filter(row => row.bot_id === botId)
          .flatMap(row => row.branches.flatMap(branch => branch.head ? [{ id: branch.branch_id, head: branch.head }] : []));
        if (!branches.length) continue;
        const store = await options.store(botScopeId(botId));
        if (!store) throw new Error("The Bot memory progress store is unavailable");
        for (const branch of branches) {
          const after = (await store.getOrganizerProgress("history-cursor:" + branch.id))?.sourceKey ?? null;
          if (after === branch.head) continue;
          await store.recordMemoryForgetting({ key: JSON.stringify([branch.id, storeId, id]), branchId: branch.id,
            throughId: branch.head, storeId, memoryId: id, texts });
        }
      }
    },
    start() {
      remove = options.runtime.onEvent(event => {
        if (event.stream !== "durable") return;
        notified = Math.max(notified, event.cursor);
        cursor ??= Math.max(0, event.cursor - 1);
        pump();
      });
      track(exclusively(() => recover()).catch(report));
    },
    log({ botId, branchId, runId, inputId, entries }: {
      botId: string; branchId: string; runId: string; inputId: string; entries: Array<Pick<KnowledgeRecallItem, "id" | "scope" | "memory">>;
    }, fromTool = false) {
      const rows = entries.flatMap(entry => entry.scope && entry.scope !== "workspace" ? [{ scope: entry.scope, id: entry.id,
        ...(entry.memory ? { revision: entry.memory.revisedAt ?? entry.memory.formedAt } : {}) }] : []);
      if (!rows.length) return;
      const write = (logWrites.get(branchId) ?? Promise.resolve()).then(async () => {
        signal.throwIfAborted();
        if (!fromTool) {
          const config = await options.configuration(botId);
          if (!config.selection || !(config.user || config.bot)) return;
        }
        const store = await options.store(botScopeId(botId));
        if (!store) throw new Error("The Bot memory progress store is unavailable");
        await store.recordMemoryRecall({ key: JSON.stringify([branchId, runId, inputId]), branchId, inputId, rows });
      });
      const settled = write.catch(report);
      logWrites.set(branchId, settled);
      void settled.then(() => { if (logWrites.get(branchId) === settled) logWrites.delete(branchId); });
      return write;
    },
    async suspend(scopeId: string, botId: string) {
      suspended.add(botId);
      await options.inference().suspendScope(scopeId);
    },
    resume(scopeId: string, botId: string) {
      suspended.delete(botId);
      options.inference().resumeScope(scopeId);
      track(exclusively(() => recover(botId)).catch(report));
    },
    async close() {
      remove?.();
      controller.abort();
      await Promise.allSettled([pumping, serial, ...active, ...logWrites.values()]);
    },
  };
}
