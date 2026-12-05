import { expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openWorkspaceKnowledge } from '../knowledge/store.js';
import { createKnowledgeContextRuntime } from '../knowledge/context-runtime.js';
import { createMemoryService } from '../memory/memory-service.js';
import { createBotHistory } from '../memory/bot-history.js';
import { createBotMemoryOwner } from './bot-memory-owner.js';
import { createMemoryOwner, type MemoryQuery } from './memory-owner.js';
import { MemoryBridge, type PrivateMemoryResponse } from './memory-bridge.js';
import { sourceRevision } from '../memory/memory-sources.js';

it('rejects model writes and fences explicit reads by conversation memory settings', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'varin-bot-read-'));
    const store = await openWorkspaceKnowledge({ dataDir, hostId: 'fixture', workspaceId: 'bot', scope: 'bot', embedding: null });
    try {
        const target = { scope: 'bot' as const, ownerId: 'bot' };
        const memory = createMemoryService({ storeForScopeId: async () => store, userStore: async () => null, ownerForThread: async () => target });
        const item = (await memory.remember(target, { content: 'Blue accents' })).item;
        const owner = createBotMemoryOwner({ memory, runtime: { run: async () => ({ id: 'run', thread_id: 'thread', branch_id: 'branch' }), thread: async () => ({ bot_id: 'bot' }) } as never,
            settings: async () => ({ recallShared: false, writeShared: true }),
            history: {} as never, prepareContext: {} as never, knowledge: async () => ({ knowledge: [] }) });
        const query = { action: 'tool' as const, runId: 'run', scope: { botId: 'bot', mode: 'bot' as const, threadId: 'thread', projectId: null } };
        const signal = new AbortController().signal;
        expect(await owner({ ...query, arguments: { action: 'get', scope: 'bot', id: item.id } }, signal)).toMatchObject({ status: 'rejected' });
        expect(await owner({ ...query, arguments: { action: 'remember', content: 'Unwanted write' } }, signal)).toMatchObject({ status: 'rejected' });
        expect((await memory.list(target, { activeOnly: true })).map(row => row.content)).toEqual(['Blue accents']);
    } finally { await store.close(); await rm(dataDir, { recursive: true, force: true }); }
});
it('captures real Knowledge correction then forgetting at the Bot request-material owner', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'varin-bot-correction-review-'));
    const store = await openWorkspaceKnowledge({ dataDir, hostId: 'test-host', workspaceId: 'bot-test', scope: 'bot', embedding: null });
    try {
        const memoryOwner = { scope: 'bot' as const, ownerId: 'test-bot' };
        const memory = createMemoryService({ storeForScopeId: async () => store, userStore: async () => null,
            ownerForThread: async () => memoryOwner, associationForThread: async (threadId) => ({ threadIds: [threadId] }) });
        const knowledge = createKnowledgeContextRuntime({ getStore: async () => store,
            recallForThread: async ({ input, threadId }) => memory.search(memoryOwner, input, 8, { threadId }) });
        const runtime = { run: async () => ({ id: 'run', thread_id: 'thread', branch_id: 'main' }), thread: async () => ({ bot_id: 'test-bot' }), historyPage: async () => ({ head: 'latest-original' }) };
        const originalText='Continue. FORGOTTEN_CORRECTION_BODY';
        const originalSource={kind:'history-item' as const,id:'original-user',threadId:'thread:worker',branchId:'worker-main',headId:'original-user',revision:sourceRevision(originalText),start:10,end:originalText.length};
        const recall=vi.fn(knowledge.knowledgeForThread);
        const owner = createBotMemoryOwner({ runtime: runtime as never, memory,
            history: { recent: async () => [{ role: 'environment', originalId:'original-user',text: originalText,
                span:{...originalSource,id:'relayed-user',threadId:'thread',branchId:'branch',headId:'relayed-user',start:0} }] } as never,
            prepareContext: { refresh: async () => ({}) } as never, knowledge: recall });
        const states: unknown[] = [];
        const sync = async () => {
            const result = await owner({ action: 'synchronize', runId: 'run', scope: { botId: 'test-bot', mode: 'bot', threadId: 'thread', projectId: null },
                previousState: states.at(-1), checkpoint: { personalization: { mode: 'bot', threadId: 'thread' } } as never }, new AbortController().signal);
            expect(result.status).toBe('ready');
            if (result.status !== 'ready')
                throw new Error(result.message);
            states.push(result.state);
            return (result as unknown as {
                state: {
                    botKnowledge: {
                        items: unknown[];
                        corrections: unknown[];
                        invalidations: unknown[];
                    };
                };
            }).state;
        };
        const first = await memory.remember(memoryOwner, { content: 'OLD launch requirement', source: { kind: 'user-extracted', threadId: 'thread' } });
        await sync();
        const updated = await memory.correct(memoryOwner, first.item.id, { content: 'FORGOTTEN_CORRECTION_BODY', source: { kind: 'user-extracted', threadId: 'thread',spans:[originalSource] } });
        expect((await sync()).botKnowledge.corrections).toHaveLength(1);
        await memory.forget(memoryOwner, updated.id);
        const final = await sync();
        expect(final.botKnowledge.items).toEqual([]);
        expect(final.botKnowledge.invalidations).toContainEqual({ id: updated.id, scope: 'bot' });
        expect(final.botKnowledge.corrections).toEqual([]);
        expect(recall.mock.calls.at(-1)![0].query).toContain('Continue.');
        expect(recall.mock.calls.at(-1)![0].query).not.toContain('FORGOTTEN_CORRECTION_BODY');
    }
    finally {
        await store.close();
        await rm(dataDir, { recursive: true, force: true });
    }
});
it('reads a previously committed mutation receipt without replaying the original Bot tool', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'varin-bot-receipt-review-'));
    const store = await openWorkspaceKnowledge({ dataDir, hostId: 'fixture', workspaceId: 'bot', scope: 'bot', embedding: null });
    try {
        const target = { scope: 'bot' as const, ownerId: 'bot' };
        const memory = createMemoryService({ storeForScopeId: async () => store, userStore: async () => null, ownerForThread: async () => target });
        const text = 'Preserve the original signed deployment decision.';
        const runtime = { run: async () => ({ id: 'run', thread_id: 'thread:bot', branch_id: 'branch' }), thread: async () => ({ bot_id: 'bot' }) };
        const owner = createBotMemoryOwner({ runtime: runtime as never, history: {} as never, prepareContext: {} as never,
            knowledge: async () => ({ knowledge: [] }), memory });
        const scope = { mode: 'bot' as const, threadId: 'thread:bot', projectId: null, botId: 'bot' };
        const args = { action: 'remember' as const, content: text };
        const origin = { id: 'old-operation', intent: JSON.stringify({ arguments: args, botId: 'bot', owner: { ownerId: 'bot', scope: 'bot' }, threadId: 'thread:bot' }) };
        await memory.remember(target, { content: text }, origin);
        const observed = await owner({ action: 'receipt', runId: 'run', scope, origin: origin.id, arguments: args }, AbortSignal.abort());
        expect(observed).toMatchObject({ status: 'ready', memoryReceipt: { origin, action: 'remember' } });
        expect(await memory.list(target)).toHaveLength(1);
    } finally { await store.close(); await rm(dataDir, { recursive: true, force: true }); }
});
it('withdraws shared recall immediately and resumes it with the next input', async () => {
    let recallShared = true;
    const knowledge = vi.fn(async () => ({ knowledge: [] }));
    const owner = createBotMemoryOwner({
        runtime: { run: async () => ({ id: 'run', thread_id: 'thread', branch_id: 'branch' }),
            thread: async () => ({ bot_id: 'bot' }), historyPage: async () => ({ head: 'first' }) } as never,
        history: { recent: async () => [] } as never, memory: { exclusions: async () => [] } as never,
        prepareContext: { refresh: async () => ({}) } as never, settings: async () => ({ recallShared, writeShared: true }), knowledge,
    });
    let previousState: unknown;
    const sync = async (recallInputHint: string) => {
        const result = await owner({ action: 'synchronize', runId: 'run', recallInputHint, previousState,
            scope: { mode: 'bot', threadId: 'thread', projectId: null, botId: 'bot' },
            checkpoint: { personalization: { mode: 'bot', threadId: 'thread' } } as never }, new AbortController().signal);
        if (result.status !== 'ready') throw new Error(result.message);
        previousState = result.state;
    };
    await sync('first');
    recallShared = false;
    await sync('first');
    recallShared = true;
    await sync('first');
    await sync('second');
    expect(knowledge.mock.calls).toEqual([true, false, false, true].map(recallShared => [
        expect.objectContaining({ settings: { recallShared, writeShared: true } }),
    ]));
});
// Match Catalog HistoryPageRead: pages travel newest to oldest; each page itself is chronological.
it('keeps the latest user recall query across the original 100-item page boundary', async () => {
    const messages = Array.from({ length: 101 }, (_, i) => ({ id: `h${i}`, thread_id: 'thread:bot', source: 'user', content: i === 100 ? 'CURRENT launch question' : `OLD question ${i}` }));
    const runtime = {
        run: async () => ({ id: 'run', thread_id: 'thread:bot', branch_id: 'branch' }),
        thread: async () => ({ bot_id: 'bot', branches: [{ branch_id: 'branch' }] }),
        historyPage: async (input: {
            beforeId?: string;
        }) => input.beforeId
            ? { head: 'h100', items: messages.slice(0, 1), previous: null }
            : { head: 'h100', items: messages.slice(1), previous: 'h1' },
        botHistory: async (input: {
            itemId: string;
        }) => messages.find(item => item.id === input.itemId),
    };
    const history = createBotHistory(runtime as never);
    const knowledge = vi.fn(async (_input: {
        query: string;
    }) => ({ knowledge: [] }));
    const prepareContext = { refresh: async () => ({}) };
    const owner = createBotMemoryOwner({ runtime: runtime as never, history, memory: { exclusions: async () => [] } as never, prepareContext: prepareContext as never, knowledge: knowledge as never });
    const result = await owner({ action: 'synchronize', runId: 'run', scope: { botId: 'bot', mode: 'bot', threadId: 'thread:bot', projectId: null },
        checkpoint: { personalization: { mode: 'bot', threadId: 'thread:bot' } } as never }, new AbortController().signal);
    expect(result.status).toBe('ready');
    expect(knowledge).toHaveBeenCalledOnce();
    expect(knowledge.mock.calls[0]![0].query).toContain('CURRENT launch question');
    expect(knowledge.mock.calls[0]![0].query).not.toContain('OLD question');
});
it('Sleep joins the original domain promise and only explicit pre-write evidence can clear Unknown', async () => {
    const responses: PrivateMemoryResponse[] = [];
    const bridge = new MemoryBridge(() => 'epoch', async (response) => { responses.push(response); }, () => { throw new Error('Unexpected transport failure'); });
    let finish!: () => void;
    let entered!: () => void;
    const entry = new Promise<void>(resolve => { entered = resolve; });
    const ownerWork = new Promise<void>(resolve => { finish = resolve; });
    bridge.setOwner(async (query) => {
        if (query.action === 'receipt')
            return { status: 'ready', memoryReceipt: null };
        entered();
        await ownerWork;
        return { status: 'unknown', message: 'Aborted before the mutation owner was entered', mutationNotStarted: true };
    });
    const query: MemoryQuery = { action: 'tool', runId: 'original-run', origin: 'original-operation',
        scope: { mode: 'bot', botId: 'bot', threadId: 'thread', projectId: null }, arguments: { action: 'forget', id: 1 } };
    bridge.consume({ v: 1, kind: 'memory-request', id: 'tool', kernelEpoch: 'epoch', query });
    await entry;
    bridge.consume({ v: 1, kind: 'memory-cancel', id: 'tool', kernelEpoch: 'epoch' });
    await vi.waitFor(() => expect(responses[0]?.result.status).toBe('unknown'));
    let drained = false;
    const drain = bridge.drainRuns(new Set(['original-run'])).then(() => { drained = true; });
    await Promise.resolve();
    expect(drained).toBe(false);
    finish();
    await drain;
    bridge.consume({ v: 1, kind: 'memory-request', id: 'receipt', kernelEpoch: 'epoch', query: { ...query, action: 'receipt' } });
    await vi.waitFor(() => expect(responses.at(-1)?.result).toMatchObject({ executionReceipt: { effect: 'none', executorStopped: true } }));
    bridge.close();
    bridge.consume({ v: 1, kind: 'memory-request', id: 'lost-proof', kernelEpoch: 'epoch', query: { ...query, action: 'receipt' } });
    await vi.waitFor(() => expect(responses.at(-1)?.id).toBe('lost-proof'));
    expect(responses.at(-1)?.result).not.toHaveProperty('executionReceipt');
});
