import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ChatDialogueActivity } from './ChatDialogueActivity';
import { ChatThinkingBlock } from './ChatThinkingBlock';
import { useUIStore } from '@/stores/useUIStore';
import { projectChatDialogue } from './chatDialogueProjection';
import type { ChatAssistantMessage, ChatToolExecutionState } from './types';

vi.mock('@/lib/i18n', async original => ({
  ...await original<typeof import('@/lib/i18n')>(),
  useI18n: () => ({ t: (key: string, values?: Record<string, unknown>) => key + (values ? JSON.stringify(values) : '') }),
}));
vi.mock('@/components/icon/Icon', () => ({ Icon: ({ name }: { name: string }) => <svg data-icon={name} /> }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/hooks/usePrefersReducedMotion', () => ({ usePrefersReducedMotion: () => false }));
let root: Root, container: HTMLElement, height: number, message: ChatAssistantMessage;
let executions: Record<string, ChatToolExecutionState>;
const scroll = vi.fn(function (this: HTMLElement, options?: ScrollToOptions | number, y?: number) { this.scrollTop = typeof options === 'number' ? y ?? 0 : options?.top ?? 0; });
beforeEach(() => {
  const { window, document } = parseHTML('<html><body></body></html>');
  vi.stubGlobal('window', window); vi.stubGlobal('document', document); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // The file change tray animates with motion, which checks the DOM classes.
  vi.stubGlobal('Element', window.Element); vi.stubGlobal('HTMLElement', window.HTMLElement); vi.stubGlobal('SVGElement', window.SVGElement);
  height = 60; scroll.mockClear();
  vi.useFakeTimers();
  useUIStore.setState({ showReasoningTraces: true, collapsibleThinkingBlocks: true });
  Object.defineProperties(window.HTMLElement.prototype, { clientHeight: { configurable: true, get: () => 20 }, scrollHeight: { configurable: true, get: () => height } });
  window.HTMLElement.prototype.scrollTo = scroll;
  container = document.createElement('div'); document.body.append(container); root = createRoot(container);
  message = { id: 'assistant', runId: 'run', role: 'assistant', model: '', provider: '', api: '', timestamp: 0, stopReason: 'pending',
    content: [{ id: 'thought', type: 'thinking', thinking: 'Inspect the layout first.' }] };
  executions = {};
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });
// Labels change in place and hold at least 260ms; springs settle within a second.
const settle = () => act(async () => { vi.advanceTimersByTime(1000); });
const render = async (history = false, showThinking = true) => {
  const items = history ? projectChatDialogue([{ type: 'message', id: 'history', runId: 'run', parentId: null, timestamp: '', message }], undefined, { showThinking })
    : projectChatDialogue([], message, { showThinking });
  const item = items[0];
  await act(async () => root.render(item?.kind === 'process' ? <ChatDialogueActivity process={item} executions={executions} results={new Map()}
    active={!history} renderActivity={activity => activity.kind === 'thinking'
      ? <ChatThinkingBlock content={activity.content} messageId={activity.id} streaming={!history && activity.streaming} label="chat.reasoningTrace.thinking" />
      : <div data-expanded-content>Details</div>} /> : null));
};
const heading = () => container.querySelector('summary, button[aria-expanded]')!;

test('a completed section includes the wait before the next model request', () => {
  const entries = [
    { id: 'tool-item', requestId: 'first', generation: { startedAtMs: 1000, elapsedMs: 1000, finished: true },
      content: [{ type: 'toolCall' as const, id: 'tool', name: 'process_spawn', arguments: {} }] },
    { id: 'reply', requestId: 'second', generation: { startedAtMs: 8000, elapsedMs: 500, finished: true },
      content: [{ type: 'text' as const, text: 'Done' }] },
  ].map(item => ({ id: item.id, type: 'message' as const, runId: 'run', parentId: null, timestamp: '',
    message: { ...message, ...item, stopReason: 'stop' as const } }));
  expect(projectChatDialogue(entries.slice(0, 1))[0]).toMatchObject({ kind: 'process', startedAt: 1000, finishedAt: undefined });
  expect(projectChatDialogue(entries)[0]).toMatchObject({ kind: 'process', startedAt: 1000, finishedAt: 8000, tail: false });
});

test('working opens the rail, updates its label when folded, and collapses when the run ends', async () => {
  await render();
  expect(heading().getAttribute('aria-expanded')).toBe('true');
  expect(heading().textContent).toContain('chat.workProcess.running');
  expect(container.querySelector('.work-rail')).not.toBeNull();
  await act(async () => (heading() as HTMLButtonElement).click());
  await settle();
  expect(heading().getAttribute('aria-expanded')).toBe('false');
  expect(heading().textContent).toContain('chat.dialogue.thinkingNow');
  message = { ...message, stopReason: 'stop' };
  await render(true);
  expect(heading().getAttribute('aria-expanded')).toBe('false');
  expect(heading().textContent).toContain('chat.workProcess.completed');
  expect(heading().textContent).toContain('common.duration.secondsCompact');
  await act(async () => (heading() as HTMLButtonElement).click());
  expect(container.querySelector('.thinking-block')?.textContent).toContain('Inspect the layout first.');
});

test('consecutive successful reads share a row, while a failing call remains a separate step', async () => {
  const ids = ['first', 'second', 'missing'];
  message = { ...message, stopReason: 'stop', content: ids.map(id => ({ type: 'toolCall' as const, id, name: 'file_read', arguments: { path: id } })) };
  executions = Object.fromEntries(ids.map(id => [id, { toolCallId: id, name: 'file_read', args: {}, status: id === 'missing' ? 'error' as const : 'success' as const }]));
  await render(true);
  expect(heading().textContent).toContain('chat.workProcess.steps{"count":3}');
  expect(heading().textContent).toContain('chat.dialogue.failures{"count":1}');
  await act(async () => (heading() as HTMLButtonElement).click());
  const steps = container.querySelectorAll('.work-rail > li');
  expect(steps).toHaveLength(2);
  expect(steps[0].textContent).toContain('chat.workProcess.readFiles{"count":2}');
  expect(steps[0].querySelector('[data-expanded-content]')).toBeNull();
  expect(steps[1].querySelector('[data-expanded-content]')).not.toBeNull();
  await act(async () => steps[0].querySelector('button')!.click());
  expect(steps[0].querySelectorAll('[data-expanded-content]')).toHaveLength(2);
});

test('file changes show in a tray under the folded row and retract together once all have finished', async () => {
  document.documentElement.dataset.motion = 'off';
  const write = (id: string, path: string) => ({ type: 'toolCall' as const, id, name: 'file_write', arguments: { path, content: 'x' } });
  const tray = () => [...container.querySelectorAll('[data-conversation-file-tray] [data-tray-activity]')].map(node => node.getAttribute('data-tray-activity'));
  const renderTray = async (expanded = false) => {
    const item = projectChatDialogue([], message, { showThinking: true })[0]!;
    await act(async () => root.render(item.kind === 'process' ? <ChatDialogueActivity process={item} executions={executions} results={new Map()}
      active expanded={expanded} renderActivity={activity => <div data-tray-activity={activity.id} />} /> : null));
  };
  message = { ...message, content: [...message.content, write('a', 'a.ts'), write('b', 'b.ts'), { type: 'toolCall', id: 'r', name: 'file_read', arguments: { path: 'c.ts' } }] };
  executions = {
    a: { toolCallId: 'a', name: 'file_write', args: {}, status: 'running' },
    b: { toolCallId: 'b', name: 'file_write', args: {}, status: 'running' },
    r: { toolCallId: 'r', name: 'file_read', args: {}, status: 'running' },
  };
  message = { ...message, stopReason: 'toolUse' };
  await renderTray();
  // Only the changes, in the order they began; ordinary tools stay folded.
  expect(tray()).toEqual(['tool:a', 'tool:b']);
  // One finishing does not retract it while another is still applying.
  executions = { ...executions, a: { ...executions.a!, status: 'success' } };
  await renderTray();
  await settle();
  expect(tray()).toEqual(['tool:a', 'tool:b']);
  // All finished: it lingers for reading time, then retracts as a batch.
  executions = { ...executions, b: { ...executions.b!, status: 'success' } };
  await renderTray();
  await act(async () => { vi.advanceTimersByTime(500); });
  expect(tray()).toEqual(['tool:a', 'tool:b']);
  // A change that begins during the linger joins the batch and restarts it.
  message = { ...message, content: [...message.content, write('c', 'c.ts')] };
  executions = { ...executions, c: { toolCallId: 'c', name: 'file_write', args: {}, status: 'running' } };
  await renderTray();
  expect(tray()).toEqual(['tool:a', 'tool:b', 'tool:c']);
  executions = { ...executions, c: { ...executions.c!, status: 'success' } };
  await renderTray();
  await act(async () => { vi.advanceTimersByTime(500); });
  expect(tray()).toHaveLength(3);
  // (Pointer hold is checked in a real browser: motion-lab/checks/tray.cjs.)
  await act(async () => { vi.advanceTimersByTime(300); });
  expect(tray()).toEqual([]);
  // Expanded, the cards belong to the body: no tray.
  executions = { ...executions, d: { toolCallId: 'd', name: 'file_write', args: {}, status: 'running' } };
  message = { ...message, content: [...message.content, write('d', 'd.ts')] };
  await renderTray(true);
  expect(tray()).toEqual([]);
  // Folded again: a new batch with only the change that is working.
  await renderTray();
  expect(tray()).toEqual(['tool:d']);
  delete document.documentElement.dataset.motion;
});

test('redacted and disabled thinking never exposes text through the collapsed header', async () => {
  message = { ...message, content: [{ id: 'thought', type: 'thinking', thinking: 'Private content', redacted: true }] };
  await render();
  expect(container.textContent).not.toContain('Private content');
  expect(container.querySelector('.thinking-block')?.textContent).toContain('chat.reasoningTrace.unavailable');
  expect(heading().querySelector('.thinking-preview')).toBeNull();
  await render(false, false);
  expect(container.children.length).toBe(0);
});

test('a completed computer wait shows its unmet condition rather than a generic success receipt', async () => {
  message = { ...message, stopReason: 'toolUse', content: [
    { type: 'toolCall', id: 'query', name: 'computer_query', arguments: { app: 'Preferences', match: { name: 'Saved' } } },
    { type: 'toolCall', id: 'await', name: 'computer_await', arguments: { app: 'Preferences', match: { name: 'Saved' }, condition: 'present' } },
  ] };
  executions = {
    query: { toolCallId: 'query', name: 'computer_query', args: {}, status: 'success' },
    await: { toolCallId: 'await', name: 'computer_await', args: {}, status: 'success', result: { status: 'timed_out', elapsedMs: 1000, condition: 'present' } },
  };
  await render();
  await act(async () => (heading() as HTMLButtonElement).click());
  await settle();
  expect(heading().textContent).toContain('chat.tools.computer.timedOut');
  expect(heading().textContent).toContain('Saved');
  expect(heading().textContent).not.toContain('chat.dialogue.finished');
});
