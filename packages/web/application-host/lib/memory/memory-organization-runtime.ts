import type { AgentRuntimeClient } from "../kernel/agent-runtime-client.js";
import { botScopeId, threadScopeId } from "../knowledge/owner-scope.js";
import type { KnowledgeStore, MemoryOrganization, MemoryParagraph, MemoryRecallLog, KnowledgeScope } from "../knowledge/store.js";
import type { KnowledgeRecallItem } from "../knowledge/recall-material.js";
import type { KnowledgeVectorRuntime } from "../knowledge/vectors/index.js";
import type { ModelSelection } from "@varin/protocol";
import type { createMemoryInference } from "./memory-inference.js";
import type { BotHistory, SharedMemoryBoundary } from "./bot-history.js";
import { organizeParagraph, type ParagraphMessage } from "./organize-paragraph.js";
import { memoryCandidates } from "./memory-candidates.js";

export interface ConversationMemorySettings { recallShared: boolean; writeShared: boolean }

const IDLE_MS = 24 * 60 * 60 * 1000;
const DAILY_REVIEW_BUDGET = 4;
type Target = { threadId: string; branchId: string; head: string; botId: string };
type Destination = { id: string; scope: MemoryOrganization["scope"] };
type Pending = { target: Target; timer: ReturnType<typeof setTimeout> };
type Activity = { target: Target; principal: string; at: number };

export function createMemoryOrganizationRuntime(options: {
  runtime: AgentRuntimeClient;
  history: BotHistory;
  inference: () => ReturnType<typeof createMemoryInference>;
  store(id: string): Promise<KnowledgeStore | null>;
  savedStore(id: string): Promise<KnowledgeStore | null>;
  botIds(): Promise<string[]>;
  vectors(): KnowledgeVectorRuntime | null;
  exclusions(target: Target): Promise<ReadonlySet<string>>;
  settings(threadId: string): Promise<ConversationMemorySettings & { sharedBoundary?: SharedMemoryBoundary }>;
  configuration(botId: string): Promise<{ selection: ModelSelection | null; bot: boolean; user: boolean }>;
  onError(error: unknown): void;
}) {
  const controller = new AbortController();
  const pending = new Map<string, Pending>();
  const activity = new Map<string, Activity>();
  const idle = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  const runningTargets = new Set<Promise<unknown>>();
  const serial = new Map<string, Promise<void>>();
  const logWrites = new Map<string, Promise<void>>();
  const suspended = new Set<string>();
  const sessionOwners = new Map<string, string>();
  const destinations = (target: Target, isolation: ConversationMemorySettings, config: { bot: boolean; user: boolean }) => {
    const result: Destination[] = [];
    if (isolation.writeShared && config.bot) result.push({ id: botScopeId(target.botId), scope: "bot" });
    if (isolation.writeShared && config.user) result.push({ id: "user", scope: "user" });
    if ((!isolation.recallShared || !isolation.writeShared) && (config.bot || config.user))
      result.push({ id: threadScopeId(target.threadId), scope: "session" });
    return result;
  };
  const execute = async (target: Target, destination: Destination, selection: ModelSelection, logs: MemoryRecallLog[], covered: Set<string>) => {
    const store = await options.store(destination.id);
    if (!store) throw new Error("Memory organization store is unavailable");
    const cursor = await store.getOrganizerProgress(`history-cursor:${target.branchId}`);
    const after = cursor?.sourceKey ?? null;
    const settings = await options.settings(target.threadId);
    const boundary = destination.scope === "session" ? undefined : settings.sharedBoundary;
    const nextCursor = { expected: after, ...(boundary ? { sharedBoundary: boundary.key } : {}) };
    if (after === target.head) {
      if (cursor?.workId) {
        const inference = options.inference();
        const original = await inference.find(cursor.workId.slice("memory-work:".length));
        if (original) await inference.finish(original);
        const verification = await inference.find(cursor.workId.slice("memory-work:".length) + ":verify");
        if (verification) await inference.finish(verification);
        const combined = await inference.find(cursor.workId.slice("memory-work:".length) + ":combined");
        if (combined) await inference.finish(combined);
      }
      return;
    }
    const messages = await options.history.paragraph(target.botId, target, target.head, after ?? undefined, controller.signal,
      boundary?.key === cursor?.sharedBoundary ? undefined : boundary);
    if (!messages.length) return;
    const messageIds = new Set(messages.map(message => message.id));
    const recalls = logs.filter(log => messageIds.has(log.inputId));
    for (const log of recalls) covered.add(log.key);
    const paragraph: MemoryParagraph = { threadId: target.threadId, branchId: target.branchId,
      firstId: messages[0]!.id, lastId: target.head };
    const exclusions = await store.listKnowledge({ scope: destination.scope, activeOnly: false });
    const excluded = await options.exclusions(target);
    const evidence: ParagraphMessage[] = messages.filter(message => !excluded.has(message.id)
      && (message.role === "user" || message.role === "assistant" || message.role === "agent" || message.role === "environment"));
    const remembered = new Set(recalls.flatMap(log => log.rows.map(row => `${row.scope}:${row.id}`)));
    const sources = [{ scope: destination.scope, authority: store, scopeId: destination.id }];
    const records = await store.listMemoryOrganizations();
    const previous = records.find(record => record.paragraph.branchId === target.branchId && record.paragraph.lastId === after);
    const reconsider = previous?.reconsider ?? [];
    if (reconsider.length && previous) {
      const original = await options.history.paragraph(target.botId, previous.paragraph, previous.paragraph.lastId, undefined, controller.signal);
      const start = original.findIndex(message => message.id === previous.paragraph.firstId);
      if (start >= 0) evidence.unshift(...original.slice(start).filter(message => !excluded.has(message.id)));
    }
    const evidenceText = evidence.map(message => message.text).join("\n\n");
    const candidates = await memoryCandidates({ sources, views: [evidenceText],
      workspaceId: botScopeId(target.botId), vectors: options.vectors() ?? undefined, signal: controller.signal });
    const selected = new Map(candidates.map(candidate => [candidate.row.id, candidate.row]));
    for (const row of exclusions) {
      if (row.invalidAt === undefined && row.status === "accepted" && (remembered.has(`${row.scope}:${row.id}`) || reconsider.includes(row.id))) selected.set(row.id, row);
    }
    const allowed = async () => {
      const current = await options.settings(target.threadId);
      if (controller.signal.aborted || suspended.has(target.botId)
        || destination.scope !== "session" && current.sharedBoundary?.key !== boundary?.key
        || !destinations(target, current, await options.configuration(target.botId)).some(item => item.id === destination.id)) return false;
      const revoked = await options.exclusions(target);
      return evidence.every(message => !revoked.has(message.id));
    };
    if (!await allowed()) return;
    if (!evidence.length) {
      const changes: MemoryOrganization = { scope: destination.scope, paragraph, cursor: nextCursor,
        inputs: [], reviewed: [], archived: [], conflicts: [], outputs: [], rejected: 0, decision: "unconfigured" };
      await store.organizeMemory(changes, { id: JSON.stringify(["empty-paragraph", paragraph]), intent: JSON.stringify(changes) });
      return;
    }
    const rows = [...selected.values()];
    const vector = options.vectors();
    const status = vector ? await options.inference().describeDecision().catch(() => null) : null;
    const pairs: Array<[number, number]> = [];
    if (vector && status?.status === "ready") {
      const nearest = new Map(await Promise.all(rows.map(async row => {
        const hit = await vector.search({ scope: destination.scope, scopeId: destination.id, authority: store,
          workspaceId: botScopeId(target.botId), query: row.content, limit: 4, field: "content", signal: controller.signal });
        return [row.id, new Set(hit.hits.filter(result => result.knowledgeId !== row.id && selected.has(result.knowledgeId)).map(result => result.knowledgeId))] as const;
      })));
      for (const [id, neighbors] of nearest) {
        for (const other of neighbors) if (id < other && nearest.get(other)?.has(id)) pairs.push([id, other]);
      }
    }
    await organizeParagraph(options.inference(), { ...destination, scopeId: botScopeId(target.botId),
      paragraph, messages: evidence, rows, pairs, selection, store, cursor: nextCursor, allowed,
      findDuplicates: async text => (await memoryCandidates({ sources, views: [text], workspaceId: botScopeId(target.botId),
        perPath: 5, signal: controller.signal })).filter(candidate => [...candidate.paths].some(path => path.startsWith("text:"))).map(candidate => candidate.row),
    });
  };

  async function organize(target: Target) {
    if (controller.signal.aborted || suspended.has(target.botId)) return false;
    const config = await options.configuration(target.botId);
    if (!config.selection) return false;
    const selection = config.selection;
    const owners = destinations(target, await options.settings(target.threadId), config);
    if (!owners.length) return false;
    for (const owner of owners) if (owner.scope === "session") sessionOwners.set(owner.id, target.botId);
    await logWrites.get(target.branchId);
    const source = await options.savedStore(botScopeId(target.botId));
    const logs = await source?.memoryRecallLog(target.branchId) ?? [];
    const covered = new Set<string>();
    for (const destination of owners) {
      const work = (serial.get(destination.id) ?? Promise.resolve()).catch(() => {}).then(() => execute(target, destination, selection, logs, covered));
      serial.set(destination.id, work);
      try { await work; }
      finally { if (serial.get(destination.id) === work) serial.delete(destination.id); }
    }
    await source?.clearMemoryRecallLog([...covered]);
    return true;
  }

  const jobKey = (target: Target) => `paragraph-target:${JSON.stringify([target.branchId, target.head])}`;
  function enqueue(target: Target, delay = 0, failures = 0) {
    if (controller.signal.aborted || suspended.has(target.botId)) return;
    const key = JSON.stringify([target.branchId, target.head]);
    if (pending.has(key)) return;
    const timer = setTimeout(() => {
      const running = (async () => {
        if (controller.signal.aborted) return;
        const store = await options.store(botScopeId(target.botId));
        const current = await store?.getOrganizerProgress(jobKey(target));
        if (current?.status === "formed") return;
        await store?.putOrganizerProgress({ key: jobKey(target), status: "pending", updatedAt: Date.now(), sourceKey: JSON.stringify(target) });
        if (await organize(target)) await store?.putOrganizerProgress({ key: jobKey(target), status: "formed", updatedAt: Date.now() });
      })().then(() => pending.delete(key), error => {
        pending.delete(key);
        if (controller.signal.aborted) return;
        options.onError(error);
        enqueue(target, Math.min(IDLE_MS, 1000 * 2 ** Math.min(16, failures)), failures + 1);
      });
      runningTargets.add(running);
      void running.finally(() => runningTargets.delete(running));
    }, delay);
    timer.unref();
    pending.set(key, { target, timer });
  }

  async function branchTarget(threadId: string, branchId: string, head?: string) {
    const thread = await options.runtime.thread(threadId, controller.signal);
    const selected = head ?? thread.branches.find(branch => branch.branch_id === branchId)?.head;
    return thread.bot_id && selected ? { botId: thread.bot_id, threadId, branchId, head: selected } : null;
  }

  function trackActivity(entry: Activity) {
    if (controller.signal.aborted) return;
    if ((activity.get(entry.principal)?.at ?? -1) <= entry.at) activity.set(entry.principal, entry);
    const branch = entry.target.branchId;
    const previous = idle.get(branch);
    if (previous && previous.at >= entry.at) return;
    clearTimeout(previous?.timer);
    const timer = setTimeout(() => {
      idle.delete(branch);
      void branchTarget(entry.target.threadId, branch).then(latest => { if (latest) enqueue(latest); })
        .catch(error => { if (!controller.signal.aborted) options.onError(error); });
    }, Math.max(0, entry.at + IDLE_MS - Date.now()));
    timer.unref();
    idle.set(branch, { at: entry.at, timer });
  }

  let cursor: number | undefined;
  let notified = 0;
  let pumping: Promise<void> | undefined;
  async function readEvents() {
    cursor ??= (await options.runtime.status(controller.signal)).eventCursor;
    while (cursor < notified) {
      const page = await options.runtime.events(cursor, 256, controller.signal);
      if (!page.length) break;
      for (const event of page) {
        const payload = event.data as { through_id?: string; input_id?: string; inputId?: string } | null;
        if (event.thread_id && event.branch_id && event.kind === "context.published" && payload?.through_id) {
          const target = await branchTarget(event.thread_id, event.branch_id, payload.through_id);
          if (target) enqueue(target);
        }
        if (event.thread_id && event.branch_id && event.kind === "run.accepted" && (payload?.input_id || payload?.inputId)) {
          const target = await branchTarget(event.thread_id, event.branch_id);
          if (target) {
            const run = await options.runtime.run(event.subject, controller.signal);
            const principal = run.principal_id ?? "";
            const previous = activity.get(principal)?.target;
            const entry = { target, principal, at: Date.now() };
            trackActivity(entry);
            if (previous && previous.threadId !== target.threadId) {
              const latest = await branchTarget(previous.threadId, previous.branchId);
              if (latest) enqueue(latest);
            }
            try {
              const store = await options.store(botScopeId(target.botId));
              await store?.putOrganizerProgress({ key: `paragraph-activity:${target.branchId}`, status: "formed",
                updatedAt: entry.at, sourceKey: JSON.stringify(entry) });
            } catch (error) { if (!controller.signal.aborted) options.onError(error); }
          }
        }
        cursor = event.cursor;
      }
    }
  }
  const pump = () => {
    if (pumping || controller.signal.aborted) return;
    pumping = readEvents().catch(error => { if (!controller.signal.aborted) options.onError(error); })
      .finally(() => { pumping = undefined; });
  };
  let remove: (() => void) | undefined;
  let daily: ReturnType<typeof setTimeout> | undefined;
  async function reviewOldest() {
    const before = Date.now() - IDLE_MS;
    const bots = await options.botIds();
    const owners: Array<Destination & { botId?: string }> = [
      { id: "user", scope: "user" },
      ...bots.map(botId => ({ id: botScopeId(botId), scope: "bot" as const, botId })),
      ...[...sessionOwners].map(([id, botId]) => ({ id, scope: "session" as const, botId })),
    ];
    const due = (await Promise.all(owners.map(async owner => {
      const store = await options.savedStore(owner.id);
      const rows = await store?.oldestMemoryReviews(before, DAILY_REVIEW_BUDGET) ?? [];
      return rows.flatMap(row => store ? [{ row, store, owner }] : []);
    }))).flat().sort((left, right) => (left.row.memory?.reviewedAt ?? left.row.createdAt) - (right.row.memory?.reviewedAt ?? right.row.createdAt));
    for (const { row, store, owner } of due.slice(0, DAILY_REVIEW_BUDGET)) {
      if (controller.signal.aborted) return;
      const source = row.source?.paragraphs?.[0];
      const botId = owner.botId ?? (source ? (await options.runtime.thread(source.threadId, controller.signal)).bot_id : null);
      if (!botId || suspended.has(botId)) continue;
      const config = await options.configuration(botId);
      if (!config.selection || owner.scope === "user" && !config.user || owner.scope !== "user" && !config.bot) continue;
      const sources = [{ scope: owner.scope, scopeId: owner.id, authority: store }];
      const hit = (await memoryCandidates({ sources, views: [row.content, row.trigger], workspaceId: botScopeId(botId),
        vectors: options.vectors() ?? undefined, signal: controller.signal })).find(candidate =>
        candidate.row.createdAt > row.createdAt && !!candidate.row.source?.paragraphs?.length && [...candidate.paths].some(path => path !== "recent"));
      const paragraph = hit?.row.source?.paragraphs?.[0];
      if (!paragraph) { await store.rescheduleMemoryReview(row.id, before); continue; }
      const thread = await options.runtime.thread(paragraph.threadId, controller.signal);
      if (!thread.bot_id) continue;
      const messages = await options.history.paragraph(thread.bot_id, paragraph, paragraph.lastId, undefined, controller.signal);
      const start = messages.findIndex(message => message.id === paragraph.firstId);
      if (start < 0) continue;
      const excluded = await options.exclusions({ ...paragraph, head: paragraph.lastId, botId: thread.bot_id });
      const evidence = messages.slice(start).filter(message => !excluded.has(message.id));
      if (!evidence.length) continue;
      const selection = config.selection;
      const work = (serial.get(owner.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
        await organizeParagraph(options.inference(), { scope: owner.scope, scopeId: botScopeId(botId),
          paragraph, messages: evidence, rows: [row, hit!.row], selection, store, allowed: async () => !suspended.has(botId) });
      });
      serial.set(owner.id, work);
      try { await work; }
      finally { if (serial.get(owner.id) === work) serial.delete(owner.id); }
    }
  }
  function scheduleReview() {
    if (controller.signal.aborted) return;
    daily = setTimeout(() => { void reviewOldest().catch(options.onError).finally(scheduleReview); }, IDLE_MS);
    daily.unref();
  }
  async function recover(botId: string) {
    const store = await options.savedStore(botScopeId(botId));
    const progress = await store?.listOrganizerProgress() ?? [];
    const legacy = new Map<string, boolean>();
    for (const row of progress) {
      if (row.workId && !row.workId.startsWith("memory-work:paragraph:")) {
        const terminal = row.status === "formed" || row.status === "reviewed-empty";
        legacy.set(row.workId, terminal && (legacy.get(row.workId) ?? true));
      }
    }
    if (store) await options.inference().settleLegacyWork(botScopeId(botId), new Set([...legacy].flatMap(([id, committed]) => committed ? [id] : [])));
    for (const row of progress) {
      if (!row.sourceKey) continue;
      if (row.key.startsWith("paragraph-activity:")) {
        const entry: Activity = JSON.parse(row.sourceKey);
        if (entry.target.botId === botId) trackActivity(entry);
        continue;
      }
      if (!row.key.startsWith("paragraph-target:") || row.status !== "pending") continue;
      const target: Target = JSON.parse(row.sourceKey);
      if (target.botId === botId) enqueue(target);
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
      void options.botIds().then(ids => Promise.all(ids.map(recover))).catch(options.onError);
      scheduleReview();
    },
    async beforeSleep(botId: string) {
      const originals = new Map<string, Target>();
      for (const target of [...[...activity.values()].map(entry => entry.target), ...[...pending.values()].map(job => job.target)]) {
        if (target.botId === botId) originals.set(target.branchId, target);
      }
      const scope = await options.runtime.botScope(botId, controller.signal, true);
      for (const thread of scope.threads) {
        if (thread.bot_id !== botId || thread.parent_thread_id) continue;
        for (const branch of thread.branches) if (branch.head && !originals.has(branch.branch_id)) {
          originals.set(branch.branch_id, { threadId: thread.thread_id, branchId: branch.branch_id, head: branch.head, botId });
        }
      }
      for (const target of originals.values()) {
        const latest = await branchTarget(target.threadId, target.branchId);
        if (latest) await organize(latest);
      }
    },
    log({ botId, branchId, runId, inputId, entries }: { botId: string; branchId: string; runId: string; inputId: string; entries: KnowledgeRecallItem[] }) {
      const rows = entries.flatMap(entry => entry.scope ? [{ scope: entry.scope as KnowledgeScope, id: entry.id,
        ...(entry.memory ? { revision: entry.memory.revisedAt ?? entry.memory.formedAt } : {}) }] : []);
      if (!rows.length || controller.signal.aborted) return;
      const write = (logWrites.get(branchId) ?? Promise.resolve()).then(async () => {
        const store = await options.store(botScopeId(botId));
        await store?.recordMemoryRecall({ key: JSON.stringify([branchId, runId, inputId]), branchId, inputId, rows });
      }).catch(options.onError);
      logWrites.set(branchId, write);
      void write.finally(() => { if (logWrites.get(branchId) === write) logWrites.delete(branchId); });
    },
    async suspend(scopeId: string, botId: string) {
      suspended.add(botId);
      for (const [key, job] of pending) {
        if (job.target.botId !== botId) continue;
        clearTimeout(job.timer);
        pending.delete(key);
      }
      await options.inference().suspendScope(scopeId);
    },
    resume(scopeId: string, botId: string) {
      suspended.delete(botId);
      options.inference().resumeScope(scopeId);
      void recover(botId).catch(options.onError);
    },
    async close() {
      remove?.();
      clearTimeout(daily);
      controller.abort();
      for (const job of pending.values()) clearTimeout(job.timer);
      for (const entry of idle.values()) clearTimeout(entry.timer);
      await Promise.allSettled([pumping, ...runningTargets, ...serial.values(), ...logWrites.values()]);
    },
  };
}
