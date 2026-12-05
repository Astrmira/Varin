import type { ModelSelection } from "@varin/protocol";
import type { AgentRuntimeClient } from "../kernel/agent-runtime-client.js";
import { botScopeId, threadScopeId } from "../knowledge/owner-scope.js";
import type { Knowledge, KnowledgeStore, MemoryRecallLog } from "../knowledge/store.js";
import type { KnowledgeRecallItem } from "../knowledge/recall-material.js";
import type { KnowledgeVectorRuntime, MemoryRecallSource } from "../knowledge/vectors/index.js";
import type { MemoryInference } from "./memory-inference.js";
import type { BotHistory } from "./bot-history.js";
import { currentMemorySettings, type ConversationMemorySettings, type ConversationMemoryPolicy, type MemoryTarget } from "./bot-memory-metadata.js";
import { findParagraphWork, finishParagraphWork, memoryTokens, organizeParagraph, paragraphCapacity, type DestinationScope, type ParagraphInput } from "./organize-paragraph.js";
import { memoryCandidates, memoryKey } from "./memory-candidates.js";

export type { ConversationMemorySettings } from "./bot-memory-metadata.js";
const DAY = 24 * 60 * 60 * 1000;
const DAILY_REVIEW_BUDGET = 4;
const HISTORY_BATCH = 32;
type Destination = { scope: DestinationScope; id: string };
type Config = { selection: ModelSelection | null; bot: boolean; user: boolean };
type Job = { target: MemoryTarget; timer?: ReturnType<typeof setTimeout> | undefined };
type Activity = { target: MemoryTarget; principal: string; at: number };

function destinations(target: Pick<MemoryTarget, "threadId" | "botId">, settings: ConversationMemorySettings, config: Config): Destination[] {
  const result: Destination[] = [];
  if (settings.writeShared && config.bot) result.push({ scope: "bot", id: botScopeId(target.botId) });
  if (settings.writeShared && config.user) result.push({ scope: "user", id: "user" });
  if ((!settings.writeShared || !settings.recallShared) && (config.bot || config.user))
    result.push({ scope: "session", id: threadScopeId(target.threadId) });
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
  exclusions(target: MemoryTarget): Promise<ReadonlySet<string>>;
  policy(threadId: string): Promise<ConversationMemoryPolicy>;
  configuration(botId: string): Promise<Config>;
  onError(error: unknown): void;
}) {
  const controller = new AbortController();
  const signal = controller.signal;
  const jobs = new Map<string, Job>();
  const activities = new Map<string, Activity>();
  const idle = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  const logWrites = new Map<string, Promise<void>>();
  const active = new Set<Promise<unknown>>();
  const suspended = new Set<string>();
  let serial = Promise.resolve();
  let daily: ReturnType<typeof setTimeout> | undefined;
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
    if (!config.selection || !(config.bot || config.user)) {
      await bot.clearMemoryRecallLog(logs.map(row => row.key));
      return;
    }
    if (after === target.head) return;
    const inference = options.inference();
    const history = await options.history.organizationReferences(target.branchId, target.head, after, await options.policy(target.threadId), signal);
    const excluded = await options.exclusions(target);
    const positions = new Map(history.map(({ item }, index) => [item.id, index]));
    const reads = new Map<string, Awaited<ReturnType<BotHistory["readBatch"]>>[number]>();
    const hydrate = async (start: number, stop: number) => {
      const items = history.slice(start, stop).map(ref => ref.item);
      for (const item of items) reads.set(item.id, { id: item.id, text: "", role: item.source });
      for (const body of await options.history.readBatch(target.botId, target, target.head, items.filter(row => !excluded.has(row.id)), signal))
        reads.set(body.id, body);
    };
    let start = 0;
    while (start < history.length) {
      signal.throwIfAborted();
      if (suspended.has(target.botId)) return;
      const found = await findParagraphWork(inference, scopeId, [target.branchId, after]);
      let plan = found.work?.recipe.input;
      let decision = found.work ? found.work.recipe.decisionStatus : await inference.describeDecision().catch(() => null);
      const bound = found.work?.recipe.binding ?? await inference.bind(config.selection);
      let budget = paragraphCapacity(bound, decision);
      const position = plan ? positions.get(plan.paragraph.lastId) : undefined;
      let end = position === undefined ? start : position + 1;
      let skipped = false;
      if (plan && position === undefined) return; // A shorter trigger cannot overtake already frozen work.
      if (!plan) {
        const settings = history[start]!.settings;
        const scopes = destinations(target, settings, config).map(destination => destination.scope);
        let tokens = 0;
        const messages: ParagraphInput["messages"] = [];
        // Leave room for the working set. Its actual size is charged below.
        const retryScale = 2 ** Math.min(found.attempts, 8);
        const passageBudget = Math.max(1, Math.floor(budget.evidence * 0.66 / retryScale));
        while (end < history.length && history[end]!.settings === settings) {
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
        const candidates = new Map([...remembered, ...recalled.filter(row => canShareExistingEvidence(row.row)).map(row => [row.key, row.row] as const)]);
        const rows: Knowledge[] = [];
        let remaining = Math.floor(Math.max(0, budget.evidence - tokens) / retryScale);
        for (const row of candidates.values()) {
          const cost = memoryTokens(JSON.stringify([row.content, row.trigger])) + 96;
          if (cost > remaining) continue;
          remaining -= cost;
          rows.push(row);
        }
        plan = { paragraph, messages, destinations: scopes, rows,
          pairs: await pairsOf(target, sources, rows, decision?.status === "ready") };
      }
      const recallKeys = logs.filter(log => {
        const index = positions.get(log.inputId);
        return index !== undefined && index < end;
      }).map(log => log.key);
      const head = plan.paragraph.lastId;
      if (!plan.messages.length || !plan.destinations.length) {
        if (skipped && plan.destinations.length) {
          // One HistoryItem can be larger than either model. Record the missed
          // inspection with its pointer and continue with subsequent originals.
          const [source] = await openSources(target, [plan.destinations[0]!]);
          if (source) {
            const change = { scope: plan.destinations[0]!, paragraph: plan.paragraph, inputs: [], reviewed: [],
              archived: [], conflicts: [], outputs: [], rejected: 1, decision: "failed" as const };
            await source.authority.organizeMemory(change, { id: found.key, intent: JSON.stringify(change) });
            await bot.advanceMemoryCursor({ branchId: target.branchId, expected: after, head, workId: found.key, recallKeys });
            await source.authority.releaseOrganizationReceipt(found.key);
          }
        } else await bot.advanceMemoryCursor({ branchId: target.branchId, expected: after, head, recallKeys });
      } else {
        const sources = await openSources(target, plan.destinations);
        const binding = found.work?.recipe.binding ?? { ...bound, configuration: { ...bound.configuration, maxOutputTokens: budget.output } };
        const change = await organizeParagraph(inference, { scopeId, key: found.key, work: found.work, plan, binding, decision, signal,
          findDuplicates: async (text, scope) => (await memoryCandidates({
            ...sourceOptions(target, sources.filter(source => scope === "session" ? source.scope === "session" : source.scope !== "session")),
            views: [text], perPath: 4,
          })).map(row => row.row),
        });
        const currentlyExcluded = await options.exclusions(target);
        if (plan.messages.some(message => currentlyExcluded.has(message.id))) {
          const work = await inference.find(found.key);
          if (work && !work.consumed) await inference.reject(work);
          throw new Error("Memory evidence was withdrawn while organizing");
        }
        signal.throwIfAborted();
        if (suspended.has(target.botId)) return;
        for (const source of sources) {
          const mutation = change.changes.get(source.scope as DestinationScope)!;
          await source.authority.organizeMemory(mutation, { id: change.workId, intent: JSON.stringify(mutation) });
        }
        await bot.advanceMemoryCursor({ branchId: target.branchId, expected: after, head, workId: change.workId,
          reconsider: change.reconsider, recallKeys });
        await settle(target, change.workId);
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
  function enqueue(target: MemoryTarget, delay = 0, failures = 0) {
    if (signal.aborted || suspended.has(target.botId)) return;
    const previous = jobs.get(target.branchId);
    if (previous?.target.head === target.head) return;
    clearTimeout(previous?.timer);
    const job: Job = { target };
    jobs.set(target.branchId, job);
    const written = options.runtime.botMemorySchedule({ branchId: target.branchId, target: target.head }, signal);
    track(written.catch(report));
    job.timer = setTimeout(() => {
      job.timer = undefined;
      const scheduled = exclusively(async () => {
        await written;
        await execute(target);
        if (!signal.aborted && !suspended.has(target.botId))
          await options.runtime.botMemorySchedule({ branchId: target.branchId, completed: target.head }, signal);
      }).then(() => { if (jobs.get(target.branchId) === job) jobs.delete(target.branchId); }, error => {
        report(error);
        if (jobs.get(target.branchId) !== job) return;
        jobs.delete(target.branchId);
        enqueue(target, Math.min(DAY, 1000 * 2 ** Math.min(16, failures)), failures + 1);
      });
      track(scheduled);
    }, delay);
    job.timer.unref();
    return written;
  }
  function trackActivity(entry: Activity) {
    if (signal.aborted) return;
    if ((activities.get(entry.principal)?.at ?? -1) <= entry.at) activities.set(entry.principal, entry);
    const branch = entry.target.branchId;
    const previous = idle.get(branch);
    if (previous && previous.at >= entry.at) return;
    clearTimeout(previous?.timer);
    const timer = setTimeout(() => {
      idle.delete(branch);
      track(branchTarget(entry.target.threadId, branch).then(latest => { if (latest) enqueue(latest); }).catch(report));
    }, Math.max(0, entry.at + DAY - Date.now()));
    timer.unref();
    idle.set(branch, { at: entry.at, timer });
  }

  async function readEvents() {
    cursor ??= (await options.runtime.status(signal)).eventCursor;
    while (cursor < notified) {
      const page = await options.runtime.events(cursor, 256, signal);
      if (!page.length) break;
      for (const event of page) {
        const payload = event.data as { through_id?: string; input_id?: string } | null;
        if (event.thread_id && event.branch_id && event.kind === "context.published" && payload?.through_id) {
          const target = await branchTarget(event.thread_id, event.branch_id, payload.through_id);
          if (target) enqueue(target);
        }
        if (event.thread_id && event.branch_id && event.kind === "run.accepted" && payload?.input_id) {
          const target = await branchTarget(event.thread_id, event.branch_id);
          if (target) {
            const run = await options.runtime.run(event.subject, signal);
            const principal = run.principal_id ?? "";
            const previous = activities.get(principal)?.target;
            const entry = { target, principal, at: Date.now() };
            trackActivity(entry);
            await options.runtime.botMemorySchedule({ branchId: target.branchId, activityAt: entry.at }, signal);
            if (previous && previous.threadId !== target.threadId) {
              const latest = await branchTarget(previous.threadId, previous.branchId);
              if (latest) enqueue(latest);
            }
          }
        }
        cursor = event.cursor;
      }
    }
  }
  const pump = () => {
    if (pumping || signal.aborted) return;
    pumping = readEvents().catch(report).finally(() => { pumping = undefined; });
  };

  async function reviewOldest() {
    if (signal.aborted) return;
    const before = Date.now() - DAY;
    const owners: Array<Destination & { botId?: string; threadId?: string }> = [{ id: "user", scope: "user" }];
    for (const botId of await options.botIds()) {
      owners.push({ id: botScopeId(botId), scope: "bot", botId });
      const scope = await options.runtime.botScope(botId, signal, true);
      for (const thread of scope.threads) if (thread.bot_id === botId)
        owners.push({ id: threadScopeId(thread.thread_id), scope: "session", botId, threadId: thread.thread_id });
    }
    const due = (await Promise.all(owners.map(async owner => {
      const store = await options.savedStore(owner.id);
      const rows = await store?.oldestMemoryReviews(before, DAILY_REVIEW_BUDGET) ?? [];
      return rows.flatMap(row => store ? [{ row, store, owner }] : []);
    }))).flat().sort((left, right) => (left.row.memory?.reviewedAt ?? left.row.createdAt) - (right.row.memory?.reviewedAt ?? right.row.createdAt));
    let reviewed = 0;
    for (const { row, store, owner } of due) {
      if (reviewed >= DAILY_REVIEW_BUDGET) break;
      const pointer = row.source?.paragraphs?.[0];
      const botId = owner.botId ?? (pointer ? (await options.runtime.thread(pointer.threadId, signal)).bot_id : null);
      if (!botId || suspended.has(botId)) continue;
      const config = await options.configuration(botId);
      if (!config.selection || (owner.scope === "bot" ? !config.bot : owner.scope === "user" ? !config.user : !config.bot && !config.user)) continue;
      reviewed++;
      const scopeId = botScopeId(botId);
      const sources = [{ scope: owner.scope, scopeId: owner.id, authority: store }];
      const similar = (await memoryCandidates({ sources, views: [row.content, row.trigger], workspaceId: scopeId,
        vectors: options.vectors() ?? undefined, signal })).find(candidate => candidate.row.createdAt > row.createdAt
          && candidate.row.source?.paragraphs?.length && [...candidate.paths].some(path => path !== "recent"));
      const paragraph = similar?.row.source?.paragraphs?.[0];
      if (!paragraph) { await store.rescheduleMemoryReview(row.id, before); continue; }
      const thread = await options.runtime.thread(paragraph.threadId, signal);
      if (!thread.bot_id) continue;
      const target = { ...paragraph, head: paragraph.lastId, botId: thread.bot_id };
      const excluded = await options.exclusions(target);
      const original = await options.history.paragraph(thread.bot_id, paragraph, paragraph.lastId, undefined, signal);
      const messages = original.filter(message => !excluded.has(message.id));
      const inference = options.inference();
      const found = await findParagraphWork(inference, scopeId, ["review", owner.id, row.id, row.memory?.reviewedAt]);
      const decision = found.work ? found.work.recipe.decisionStatus : await inference.describeDecision().catch(() => null);
      const binding = found.work?.recipe.binding ?? await inference.bind(config.selection);
      if (!messages.length || memoryTokens(JSON.stringify([messages, row.content, similar!.row.content])) + 192 > paragraphCapacity(binding, decision).evidence) {
        await store.rescheduleMemoryReview(row.id, before);
        continue;
      }
      const plan = { paragraph, messages, rows: [row, similar!.row], destinations: [owner.scope], pairs: [] };
      const change = await organizeParagraph(inference, { scopeId, ...found, plan, binding, decision, signal, findDuplicates: async () => [] });
      const mutation = change.changes.get(owner.scope)!;
      if (!mutation.reviewed.includes(row.id)) mutation.reviewed.push(row.id);
      await store.organizeMemory(mutation, { id: change.workId, intent: JSON.stringify(mutation) });
      await finishParagraphWork(inference, change.workId);
      await store.releaseOrganizationReceipt(change.workId);
    }
  }
  function scheduleReview(last: number | null) {
    if (signal.aborted) return;
    daily = setTimeout(() => {
      const run = exclusively(async () => {
        await reviewOldest();
        const at = Date.now();
        await options.runtime.botMemorySchedule({ reviewedAt: at }, signal);
        scheduleReview(at);
      }).catch(error => { report(error); scheduleReview(Date.now()); });
      track(run);
    }, last === null ? DAY : Math.max(0, last + DAY - Date.now()));
    daily.unref();
  }
  async function recover(botId?: string) {
    const schedule = await options.runtime.botMemorySchedule({}, signal);
    if (!botId) {
      if (schedule?.reviewedAt == null) await options.runtime.botMemorySchedule({ reviewedAt: Date.now() }, signal);
      scheduleReview(schedule?.reviewedAt ?? Date.now());
    }
    for (const row of schedule?.branches ?? []) {
      if (botId && row.botId !== botId) continue;
      if (row.activityAt && row.head) trackActivity({ target: { ...row, head: row.head }, principal: row.principal ?? "", at: row.activityAt });
      if (row.target) enqueue({ ...row, head: row.target });
    }
    for (const id of botId ? [botId] : await options.botIds()) {
      const store = await options.savedStore(botScopeId(id));
      if (!store) continue;
      const legacy = await store.listOrganizerProgress();
      await options.inference().settleLegacyWork(botScopeId(id), new Set(legacy.filter(row => row.workId && (row.status === "formed" || row.status === "reviewed-empty")).map(row => row.workId!)));
      for (const row of legacy) {
        if (row.key.startsWith("paragraph-activity:") && row.sourceKey) {
          const entry: Activity = JSON.parse(row.sourceKey);
          if (!schedule?.branches.some(branch => branch.branchId === entry.target.branchId && branch.activityAt)) {
            trackActivity(entry);
            await options.runtime.botMemorySchedule({ branchId: entry.target.branchId, activityAt: entry.at }, signal);
          }
        } else if (row.key.startsWith("paragraph-target:") && row.status === "pending" && row.sourceKey) {
          await enqueue(JSON.parse(row.sourceKey) as MemoryTarget);
        }
      }
      await store.clearLegacyMemoryScheduling();
    }
  }
  return {
    start() {
      remove = options.runtime.onEvent(event => {
        if (event.stream !== "durable") return;
        notified = Math.max(notified, event.cursor);
        cursor ??= Math.max(0, event.cursor - 1);
        pump();
      });
      track(recover().catch(report));
    },
    async beforeSleep(botId: string) {
      const scope = await options.runtime.botScope(botId, signal, true);
      for (const thread of scope.threads) {
        if (thread.bot_id !== botId || thread.parent_thread_id) continue;
        for (const branch of thread.branches) if (branch.head) {
          const target = { botId, threadId: thread.thread_id, branchId: branch.branch_id, head: branch.head };
          await exclusively(() => execute(target));
        }
      }
    },
    log({ botId, branchId, runId, inputId, entries }: { botId: string; branchId: string; runId: string; inputId: string; entries: KnowledgeRecallItem[] }) {
      const rows = entries.flatMap(entry => entry.scope && entry.scope !== "workspace" ? [{ scope: entry.scope, id: entry.id,
        ...(entry.memory ? { revision: entry.memory.revisedAt ?? entry.memory.formedAt } : {}) }] : []);
      if (!rows.length || signal.aborted) return;
      const write = (logWrites.get(branchId) ?? Promise.resolve()).then(async () => {
        const config = await options.configuration(botId);
        if (!config.selection || !(config.user || config.bot)) return;
        const store = await options.store(botScopeId(botId));
        await store?.recordMemoryRecall({ key: JSON.stringify([branchId, runId, inputId]), branchId, inputId, rows });
      }).catch(report);
      logWrites.set(branchId, write);
      void write.finally(() => { if (logWrites.get(branchId) === write) logWrites.delete(branchId); });
    },
    async suspend(scopeId: string, botId: string) {
      suspended.add(botId);
      for (const [branch, job] of jobs) if (job.target.botId === botId) {
        clearTimeout(job.timer);
        jobs.delete(branch);
      }
      await options.inference().suspendScope(scopeId);
    },
    resume(scopeId: string, botId: string) {
      suspended.delete(botId);
      options.inference().resumeScope(scopeId);
      track(recover(botId).catch(report));
    },
    async close() {
      remove?.();
      clearTimeout(daily);
      controller.abort();
      for (const job of jobs.values()) clearTimeout(job.timer);
      for (const entry of idle.values()) clearTimeout(entry.timer);
      await Promise.allSettled([pumping, serial, ...active, ...logWrites.values()]);
    },
  };
}
