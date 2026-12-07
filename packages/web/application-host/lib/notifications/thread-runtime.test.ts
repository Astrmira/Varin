import { expect, it, vi } from 'vitest';
import { createThreadNotificationDelivery, createThreadNotificationRuntime } from './thread-runtime.js';
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
it('applies Host event rules while mobile delivery remains independent of desktop presentation', async () => {
  const desktop = vi.fn(() => false);
  const broadcast = vi.fn();
  const mobilePush = vi.fn(async () => {});
  const send = createThreadNotificationDelivery({
    readSettings: async () => ({ notifyOnCompletion: false, notifyOnQuestion: false }),
    desktop, broadcast, mobilePush, webPush: async () => {}, apns: async () => {},
  });
  const payload = { threadId: 'thread', branchId: 'branch', runId: 'run', title: 'Varin', body: 'Body', tag: 'tag' };
  await send({ ...payload, kind: 'completion' }, 'completion');
  await send({ ...payload, kind: 'attention' }, 'question');
  await send({ ...payload, kind: 'error' }, 'error');
  expect(desktop).toHaveBeenCalledOnce();
  expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }), { desktopNotificationDelivered: false });
  expect(mobilePush).toHaveBeenCalledWith(expect.objectContaining({ kind: 'error', data: expect.objectContaining({ threadId: 'thread' }) }));
});
it('projects only new native durable facts with original Thread and branch identity', async () => {
  let onEvent: (event: { stream: string }) => void = () => {};
  const events: Array<{ cursor: number; kind: string; data?: unknown; subject?: string }> = [];
  const send = vi.fn(async (_value: unknown) => {});
  const runtime = { status: async () => ({ eventCursor: 10 }), events: async (cursor: number) => events.filter(event => event.cursor > cursor),
    thread: async (id: string) => ({ title: 'Native original', deleted_at_ms: null, archived: false, parent_thread_id: id === 'child-thread' ? 'thread' : null }),
    childExecutionForRun: async (id: string) => id === 'child' ? {} : null,
    operation: async (id: string) => ({ run_id: id === 'child-permission' ? 'child-continuation' : 'root', phase: 'awaiting' }),
    run: async (id: string) => ({ id, thread_id: id === 'root' ? 'thread' : 'child-thread', branch_id: id === 'root' ? 'branch' : 'child-branch' }),
    onEvent: (fn: typeof onEvent) => { onEvent = fn; return () => {}; }, onReady: () => () => {}, onExit: () => () => {} };
  const owner = createThreadNotificationRuntime({ runtime: runtime as never, send, onError: error => { throw error; } });
  await flush(); expect(send).not.toHaveBeenCalled();
  events.push({ cursor: 11, kind: 'run.changed', data: { id: 'child', state: 'completed', thread_id: 'child-thread', branch_id: 'child-branch' } },
    { cursor: 12, kind: 'run.changed', data: { id: 'root', state: 'completed', thread_id: 'thread', branch_id: 'branch' } },
    { cursor: 13, kind: 'question.opened', subject: 'original-question' },
    { cursor: 14, kind: 'run.changed', data: { id: 'child-continuation', state: 'completed', thread_id: 'child-thread', branch_id: 'child-branch' } },
    { cursor: 15, kind: 'run.changed', data: { id: 'child-retry', state: 'failed', thread_id: 'child-thread', branch_id: 'child-branch' } },
    { cursor: 16, kind: 'permission.opened', subject: 'child-permission' });
  events.push({ cursor: 17, kind: 'run.changed', data: { id: 'root', state: 'completed', thread_id: 'thread', branch_id: 'branch', hasVisibleAssistantOutput: false } });
  onEvent({ stream: 'durable' }); await flush();
  expect(send.mock.calls.map(([value]) => value)).toMatchObject([
    { threadId: 'thread', branchId: 'branch', runId: 'root', kind: 'completion', title: 'Native original' },
    { threadId: 'thread', branchId: 'branch', runId: 'root', kind: 'attention' },
    { threadId: 'child-thread', branchId: 'child-branch', runId: 'child-continuation', kind: 'attention' }]);
  onEvent({ stream: 'durable' }); await flush(); expect(send).toHaveBeenCalledTimes(3);
  await owner.dispose();
});
it('drains the original presentation send on shutdown rather than treating abort as delivery completion', async () => {
  let onEvent: (event: { stream: string }) => void = () => {}, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const events: unknown[] = [];
  const runtime = { status: async () => ({ eventCursor: 0 }), events: async (cursor: number) => cursor === 0 ? events : [],
    thread: async () => ({ title: 'Original', deleted_at_ms: null, archived: false }), childExecutionForRun: async () => null,
    onEvent: (fn: typeof onEvent) => { onEvent = fn; return () => {}; }, onReady: () => () => {}, onExit: () => () => {} };
  const send = vi.fn(() => gate); const owner = createThreadNotificationRuntime({ runtime: runtime as never, send, onError: () => {} }); await flush();
  events.push({ cursor: 1, kind: 'run.changed', data: { id: 'root', state: 'completed', thread_id: 'thread', branch_id: 'branch' } });
  onEvent({ stream: 'durable' }); await flush(); expect(send).toHaveBeenCalledOnce();
  let stopped = false; const stopping = owner.dispose().then(() => { stopped = true; }); await flush(); expect(stopped).toBe(false);
  release(); await stopping; expect(stopped).toBe(true);
});
it('routes committed external attention with fixed text and the original external target', async () => {
  let onEvent: (event: { stream: string }) => void = () => {};
  const events: Array<{ cursor: number; kind: string; data: unknown }> = [];
  const push = vi.fn(async (_payload: unknown) => {});
  const send = createThreadNotificationDelivery({ readSettings: async () => ({ notifyOnQuestion: false }),
    desktop: () => false, broadcast: () => {}, webPush: push, mobilePush: push, apns: push });
  const owner = createThreadNotificationRuntime({ runtime: {
    status: async () => ({ eventCursor: 2 }), events: async (cursor: number) => events.filter(event => event.cursor > cursor),
    onEvent: (fn: typeof onEvent) => { onEvent = fn; return () => {}; }, onReady: () => () => {}, onExit: () => () => {},
  } as never, send, onError: error => { throw error; } });
  await flush();
  events.push({ cursor: 3, kind: 'external.changed', data: { conversationId: 'external:child' } },
    { cursor: 4, kind: 'external.changed', data: { conversationId: 'external:child', notice: { kind: 'question', turnId: 'turn' } } },
    { cursor: 5, kind: 'external.changed', data: { conversationId: 'external:child', notice: { kind: 'permission', turnId: 'turn', title: 'External code review', text: 'private tool arguments' } } });
  onEvent({ stream: 'durable' });
  await flush();
  expect(push).toHaveBeenCalledTimes(3);
  expect(push.mock.calls[0]?.[0]).toEqual({ externalConversationId: 'external:child', turnId: 'turn', kind: 'attention', title: 'External code review',
    body: 'Your approval is needed.', tag: 'external:turn:5', data: { type: 'external_conversation', externalConversationId: 'external:child', url: '/?external=external%3Achild' } });
  await owner.dispose();
});
