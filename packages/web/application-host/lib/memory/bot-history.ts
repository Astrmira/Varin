import { currentRequestPrincipal } from '../kernel/request-principal.js';
import type { MemorySourceSpan } from '@varin/protocol';
import { threadMemorySourceText, type ThreadIdentity } from '@varin/application-client';
import type { AgentRuntimeClient } from '../kernel/agent-runtime-client.js';
import { KnowledgeMutationError } from '../knowledge/store.js';
import { sourceRevision } from './memory-sources.js';
import type { BotRecallWork } from './bot-recall-context.js';
import type { ConversationMemoryPolicy, ConversationMemorySettings } from './bot-memory-metadata.js';
export interface HistoryMemoryMaterial {
    work?: BotRecallWork;
    span: Extract<MemorySourceSpan, {
        kind: 'history-item';
    }>;
    text: string;
    role: string;
}
type Reference = Awaited<ReturnType<AgentRuntimeClient['historyPage']>>['items'][number];

export function createBotHistory(runtime: AgentRuntimeClient) {
    const owner = async (identity: ThreadIdentity, signal?: AbortSignal): Promise<string> => {
        if (identity.runtime !== 'agent')
            throw new KnowledgeMutationError('invalid', 'An Agent Thread identity is required');
        const thread = await runtime.thread(identity.threadId, signal);
        if (!thread.bot_id || !thread.branches.some(branch => branch.branch_id === identity.branchId))
            throw new KnowledgeMutationError('invalid', 'This conversation is not owned by a Bot');
        return thread.bot_id;
    };
    const read = async (botId: string, span: Extract<MemorySourceSpan, {
        kind: 'history-item';
    }>, signal?: AbortSignal): Promise<HistoryMemoryMaterial> => {
        const item = await runtime.botHistory({ botId, ...(currentRequestPrincipal() === undefined ? {} : { principalId: currentRequestPrincipal() ?? null }), threadId: span.threadId, branchId: span.branchId, headId: span.headId, itemId: span.id }, signal);
        const text = threadMemorySourceText(item);
        const body=item.content as { content?: { kind?: string; output?: { data?: { kind?: string; senderThreadId?: string; source?: { itemId?: string; sourceThreadId?: string; sourceBranchId?: string; matterId?: string } } } } } | null;
        const data=body?.content?.output?.data;
        const work: BotRecallWork | undefined = data?.kind === 'work_update'
            ? { threadId: data.source?.sourceThreadId, branchId: data.source?.sourceBranchId, matterId: data.source?.matterId }
            : data?.kind === 'child_report' ? { threadId: data.senderThreadId } : undefined;
        return { span: { ...span, revision: sourceRevision(text) }, text, role: item.source, ...(work ? { work } : {}) };
    };
    const recent = async (identity: ThreadIdentity, signal?: AbortSignal): Promise<HistoryMemoryMaterial[]> => {
        const botId = await owner(identity, signal);
        const found = new Map<string, HistoryMemoryMaterial>();
        let before: string | undefined;
        let head: string | undefined;
        do {
            const page = await runtime.historyPage({ branchId: identity.branchId, limit: 100,
                ...(head ? { headId: head } : {}), ...(before ? { beforeId: before } : {}) }, signal);
            head = page.head ?? undefined;
            if (!head) return [];
            for (const reference of [...page.items].reverse()) {
                // The latest exchange and actual incoming event explain short continuations
                // and background wakeups. Tool transcripts stay on their original reader.
                const role = reference.source;
                if (role === 'user' && found.has('user')) return [...found.values()].reverse();
                const key = role === 'agent' || role === 'environment' ? 'incoming' : role;
                if (!['user', 'assistant', 'incoming'].includes(key) || found.has(key)) continue;
                const material = await read(botId, { kind: 'history-item', id: reference.id,
                    threadId: reference.thread_id, branchId: identity.branchId, headId: head,
                    revision: '', start: 0, end: 1 }, signal);
                if (material.text) found.set(key, { ...material, span: { ...material.span, end: material.text.length } });
                if (found.has('user') && found.has('assistant')) break;
            }
            if (found.has('user') && found.has('assistant')) break;
            before = page.previous ?? undefined;
        } while (before);
        return [...found.values()].reverse();
    };
    const message = async (botId: string, identity: { threadId: string; branchId: string }, headId: string, itemId: string, signal?: AbortSignal) => {
        const principalId = currentRequestPrincipal();
        const item = await runtime.botHistory({ botId, ...identity, headId, itemId, ...(principalId === undefined ? {} : { principalId }) }, signal);
        return { id: itemId, role: item.source, text: threadMemorySourceText(item) };
    };
    async function references(branchId: string, headId: string, signal?: AbortSignal, afterId?: string): Promise<Reference[]> {
        let beforeId: string | undefined;
        const pages: Reference[][] = [];
        do {
            const page = await runtime.historyPage({ branchId, headId, limit: 256,
                ...(beforeId ? { beforeId } : {}), ...(afterId ? { afterId } : {}) }, signal);
            if (afterId && page.boundary_reset) return [];
            pages.push(page.items);
            beforeId = page.previous ?? undefined;
        } while (beforeId);
        return pages.reverse().flat();
    }
    async function organizationReferences(branchId: string, head: string, after: string | null, policy: ConversationMemoryPolicy, signal?: AbortSignal) {
        if (!policy.changes.length)
            return (await references(branchId, head, signal, after ?? undefined)).map(item => ({ item, settings: policy.initial }));
        const items = await references(branchId, head, signal);
        const positions = new Map(items.map((item, index) => [item.id, index]));
        if (after && !positions.has(after)) return [];
        const boundaries = new Map<number, ConversationMemorySettings>();
        for (const change of policy.changes) {
            const direct = change.heads[branchId];
            let through = direct ? positions.get(direct) : undefined;
            if (through === undefined) {
                // A fork can share the originals of a saved boundary without
                // containing that branch's head. Compare their immutable IDs.
                let furthest = -1;
                for (const [other, anchor] of Object.entries(change.heads)) {
                    const ancestry = await references(other, anchor, signal);
                    for (const ref of ancestry) furthest = Math.max(furthest, positions.get(ref.id) ?? -1);
                }
                through = furthest;
            }
            boundaries.set(through + 1, change.settings);
        }
        let settings = policy.initial;
        const start = after ? positions.get(after)! + 1 : 0;
        return items.flatMap((item, index) => {
            settings = boundaries.get(index) ?? settings;
            return index >= start ? [{ item, settings }] : [];
        });
    }
    async function readBatch(botId: string, identity: { threadId: string; branchId: string }, headId: string, items: Reference[], signal?: AbortSignal) {
        const itemIds = items.filter(item => item.thread_id === identity.threadId && item.source !== "tool" && item.source !== "compaction").map(item => item.id);
        if (!itemIds.length) return [];
        const principalId = currentRequestPrincipal();
        const bodies = await runtime.botHistoryBatch({
            botId, threadId: identity.threadId, branchId: identity.branchId, headId, itemId: itemIds[0]!, itemIds,
            ...(principalId === undefined ? {} : { principalId }) }, signal);
        return bodies.map(item => ({ id: item.id, role: item.source, text: threadMemorySourceText(item) }));
    }
    const paragraph = async (botId: string, identity: { threadId: string; branchId: string; firstId?: string }, head: string, after?: string,
        signal?: AbortSignal) => {
        let before: string | undefined;
        const pages: Array<Awaited<ReturnType<AgentRuntimeClient["historyPage"]>>["items"]> = [];
        do {
            const page = await runtime.historyPage({ branchId: identity.branchId, headId: head, limit: 100,
                ...(after ? { afterId: after } : {}), ...(before ? { beforeId: before } : {}) }, signal);
            if (after && page.boundary_reset) return [];
            pages.unshift(page.items);
            before = page.previous ?? undefined;
        } while (before);
        const items = pages.flat();
        const start = identity.firstId ? items.findIndex(item => item.id === identity.firstId) : 0;
        if (start < 0) throw new KnowledgeMutationError("not-found", "The original memory paragraph is unavailable");
        const materials: Array<Awaited<ReturnType<typeof message>>> = [];
        for (let offset = start; offset < items.length; offset += 32)
            materials.push(...(await readBatch(botId, identity, head, items.slice(offset, offset + 32), signal)).filter(row => row.text));
        return materials;
    };
    async function currentRunParagraph(identity: ThreadIdentity, runId: string, signal?: AbortSignal) {
        let before: string | undefined, head: string | undefined;
        let first: string | undefined, last: string | undefined;
        do {
            const page = await runtime.historyPage({ branchId: identity.branchId, limit: 100,
                ...(head ? { headId: head } : {}), ...(before ? { beforeId: before } : {}) }, signal);
            head = page.head ?? undefined;
            const rows = [...page.items].reverse();
            for (const row of rows) {
                if (row.run_id !== runId) {
                    if (first && last) return { threadId: identity.threadId, branchId: identity.branchId, firstId: first, lastId: last };
                    continue;
                }
                if (row.source === "compaction" || row.source === "tool") continue;
                first = row.id;
                last ??= row.id;
                if (["user", "agent", "environment"].includes(row.source))
                    return { threadId: identity.threadId, branchId: identity.branchId, firstId: row.id, lastId: last };
            }
            before = page.previous ?? undefined;
        } while (before);
        if (!first || !last) throw new KnowledgeMutationError("invalid", "This turn has no original conversation to attach");
        return { threadId: identity.threadId, branchId: identity.branchId, firstId: first, lastId: last };
    }
    return { owner, read, recent, message, paragraph, organizationReferences, readBatch, currentRunParagraph };
}
export type BotHistory = ReturnType<typeof createBotHistory>;
