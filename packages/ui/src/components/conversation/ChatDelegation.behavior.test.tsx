import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { I18nProvider } from '@/lib/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { useThreadStore } from '@/stores/useThreadStore';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { ConversationToolsContext } from '@/lib/conversationTools';
import type { BotSummary } from '@varin/application-client';
import { ConversationContext, type ConversationPresentation } from './ConversationContext';
import { ToolDisclosureScope } from './ToolDisclosure';
import { ChatDelegation } from './ChatDelegation';
import type { ChatToolExecutionState } from './types';
import type { ThreadSummary } from '@varin/protocol';

let root: Root, container: HTMLElement;
let originalThreads: ThreadSummary[];
let originalSelection: ReturnType<typeof useThreadStore.getState>['selectedIdentity'];
let originalDirectory: string;
beforeEach(() => {
  originalThreads = useThreadStore.getState().threads;
  originalSelection = useThreadStore.getState().selectedIdentity;
  originalDirectory = useDirectoryStore.getState().currentDirectory;
  const { window } = parseHTML('<html><body><div id="root"></div></body></html>');
  for (const [key, value] of Object.entries({ window, document: window.document, HTMLElement: window.HTMLElement, Element: window.Element, SVGElement: window.SVGElement, IS_REACT_ACT_ENVIRONMENT: true })) vi.stubGlobal(key, value);
  container = window.document.getElementById('root')!; root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  useThreadStore.setState({ threads: originalThreads, selectedIdentity: originalSelection });
  useDirectoryStore.setState({ currentDirectory: originalDirectory });
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

it('opens the exact delegated branch, cancels only its original operation, and retains disclosure choice', async () => {
  const cancelOperation = vi.fn(async () => {});
  const navigate = vi.spyOn(useUIStore.getState(), 'openContextPanelTab').mockImplementation(() => {});
  const execution = { toolCallId: 'dispatch', operationId: 'original-operation', status: 'running',
    operation: { id: 'original-operation', phase: 'running', executor: 'dispatch' },
    child: { task: { name: 'Later task', child_thread_id: 'child', child_branch_id: 'later-branch' },
      execution: { execution_id: 'original-operation', name: 'Source audit', child_thread_id: 'child', child_branch_id: 'original-branch',
        state: 'running', code_result: { kind: 'no_changes' } } } } as unknown as ChatToolExecutionState;
  const identity = { runtime: 'agent' as const, threadId: 'parent', branchId: 'parent-branch' };
  useThreadStore.setState({ selectedIdentity: identity });
  useDirectoryStore.setState({ currentDirectory: '/navigation-workspace' });
  const presentation = { identity, api: { cancelOperation }, toolExecutions: {} } as unknown as ConversationPresentation;
  const render = async (visible = true) => act(async () => root.render(<I18nProvider><ConversationContext.Provider value={presentation}>
    <ToolDisclosureScope sessionId="delegation-actions">{visible && <ChatDelegation call={{ type: 'toolCall', id: 'dispatch', name: 'dispatch', arguments: { task: 'Read source' } }}
      execution={execution} cwd="/workspace" status="running" output={null} details={<p>Original receipt</p>} />}</ToolDisclosureScope>
  </ConversationContext.Provider></I18nProvider>));
  await render();
  expect(container.textContent).toContain('Source audit');
  expect(container.textContent).not.toContain('Later task');
  const member = () => container.querySelector<HTMLButtonElement>('.work-member .work-row-hit')!;
  await act(async () => member().click());
  const button = (text: string) => [...container.querySelectorAll('button')].find(node => node.textContent?.includes(text))!;
  await act(async () => button('View conversation').click());
  expect(navigate).toHaveBeenCalledWith('/navigation-workspace', { mode: 'threads', thread: identity, member: { runtime: 'agent', threadId: 'child', branchId: 'original-branch' } });
  await act(async () => button('Stop task').click());
  expect(cancelOperation).toHaveBeenCalledExactlyOnceWith('original-operation');
  expect(container.textContent).toContain('Stopping');
  await render(false); await render();
  expect(member().getAttribute('aria-expanded')).toBe('true');
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Invocation details"]')!.click());
  expect(container.textContent).toContain('Original receipt');
});

it('keeps a completed child’s saved avatar after leaving and reopening its collapsed dispatch card', async () => {
  const threadId = 'thread:child:avatar-child';
  const summary = { thread_id: threadId, avatar: 'cove-sage' } as ThreadSummary;
  useThreadStore.setState({ threads: [summary] });
  const executions = vi.fn();
  const presentation = { identity: { runtime: 'agent', threadId: 'parent', branchId: 'parent-branch' },
    api: { collaboration: { executions } }, toolExecutions: {} } as unknown as ConversationPresentation;
  const live = { toolCallId: 'dispatch', operationId: 'dispatch-operation', status: 'running',
    child: { task: { child_thread_id: threadId, child_branch_id: 'child-branch', name: 'probe-child', avatar: summary.avatar } } } as unknown as ChatToolExecutionState;
  const render = async (execution?: ChatToolExecutionState) => act(async () => root.render(<I18nProvider><ConversationContext.Provider value={presentation}>
    <ToolDisclosureScope sessionId="delegation-avatar"><ChatDelegation
      call={{ type: 'toolCall', id: 'dispatch', name: 'dispatch', arguments: { task: 'Read source' } }}
      execution={execution} result={{ role: 'toolResult', toolCallId: 'dispatch', toolName: 'dispatch', timestamp: 0,
        content: [], isError: false, status: 'background', details: { threadId, branchId: 'child-branch', name: 'probe-child' } }}
      cwd="/workspace" status={execution ? 'running' : 'background'} output={null} details={null} />
    </ToolDisclosureScope>
  </ConversationContext.Provider></I18nProvider>));
  const avatar = () => container.querySelector('.work-member [data-agent-avatar]')?.getAttribute('data-agent-avatar');
  await render(live);
  expect(avatar()).toBe(summary.avatar);
  await act(async () => root.render(null));
  // A fresh history projection no longer contains this settled child, but the
  // original acceptance receipt still identifies its Thread.
  await render();
  expect(container.querySelector('.work-member .work-row-hit')?.getAttribute('aria-expanded')).toBe('false');
  expect(avatar()).toBe(summary.avatar);
  expect(container.textContent).toContain('probe-child');
  expect(executions).not.toHaveBeenCalled();
  await act(async () => useThreadStore.setState({ threads: [{ ...summary, title: 'Renamed child' }] }));
  expect(avatar()).toBe(summary.avatar);
});

it.each(['bot', 'agent', 'bot-task'] as const)('shows the %s dispatcher in the heading and the assignee below it', async actor => {
  const bot = { id: 'coordinator-bot', appearance: { kind: 'preset', character: 'gpt', color: 'theme' } } as BotSummary;
  const botThread = { thread_id: 'bot-entry', bot_id: bot.id, parent_thread_id: null } as ThreadSummary;
  const dispatcher = actor === 'bot' ? botThread : {
    thread_id: 'dispatcher', bot_id: actor === 'bot-task' ? bot.id : null,
    parent_thread_id: actor === 'bot-task' ? botThread.thread_id : null, avatar: 'dome-ivory',
  } as ThreadSummary;
  useThreadStore.setState({ threads: [botThread, dispatcher] });
  const identity = { runtime: 'agent' as const, threadId: dispatcher.thread_id, branchId: 'dispatcher-branch' };
  const presentation = { identity, snapshot: { thread: dispatcher }, toolExecutions: {} } as unknown as ConversationPresentation;
  const execution = { toolCallId: 'dispatch', operationId: 'dispatch-operation', status: 'running',
    child: { task: { parent_thread_id: dispatcher.thread_id, child_thread_id: 'assignee', name: 'Source audit', avatar: 'cove-sage' } } } as unknown as ChatToolExecutionState;
  await act(async () => root.render(<I18nProvider><ConversationToolsContext.Provider value={{ identity, target: null, bot, bots: [bot] }}>
    <ConversationContext.Provider value={presentation}><ChatDelegation
      call={{ type: 'toolCall', id: 'dispatch', name: 'dispatch', arguments: { task: 'Read source' } }}
      execution={execution} cwd="/workspace" status="running" output={null} details={null} />
    </ConversationContext.Provider>
  </ConversationToolsContext.Provider></I18nProvider>));
  const heading = container.querySelector('.work-card-heading .work-card-icon');
  if (actor === 'bot') expect(heading?.querySelector('.bot-preset-portrait img')?.getAttribute('src')).toContain('gpt.webp');
  else {
    expect(heading?.querySelector('[data-agent-avatar]')?.getAttribute('data-agent-avatar')).toBe('dome-ivory');
    expect(heading?.querySelector('[data-agent-role="lead"]')).not.toBeNull();
  }
  expect(container.querySelector('.work-member [data-agent-avatar]')?.getAttribute('data-agent-avatar')).toBe('cove-sage');
});

it('opens the member in the surrounding workbench from its expanded actions', async () => {
  const { ChildNavigationContext } = await import('./childNavigation');
  const panel = vi.spyOn(useUIStore.getState(), 'openContextPanelTab').mockImplementation(() => {});
  const open = vi.fn();
  const execution = { toolCallId: 'dispatch', operationId: 'operation', status: 'running',
    child: { task: { name: 'Writer', child_thread_id: 'child', child_branch_id: 'child-branch' } } } as unknown as ChatToolExecutionState;
  const presentation = { identity: { runtime: 'agent' as const, threadId: 'parent', branchId: 'parent-branch' }, api: { cancelOperation: vi.fn() }, toolExecutions: {} } as unknown as ConversationPresentation;
  await act(async () => root.render(<I18nProvider><ChildNavigationContext.Provider value={{ label: 'Open in workbench', open }}><ConversationContext.Provider value={presentation}>
    <ToolDisclosureScope sessionId="delegation-workbench"><ChatDelegation call={{ type: 'toolCall', id: 'dispatch', name: 'dispatch', arguments: { task: 'Draft notes' } }}
      execution={execution} cwd="/workspace" status="running" output={null} details={null} /></ToolDisclosureScope>
  </ConversationContext.Provider></ChildNavigationContext.Provider></I18nProvider>));
  const member = container.querySelector<HTMLButtonElement>('.work-member .work-row-hit')!;
  expect(member.getAttribute('aria-expanded')).toBe('false');
  await act(async () => member.click());
  const go = [...container.querySelectorAll('button')].find(button => button.textContent?.includes('Open in workbench'))!;
  await act(async () => go.click());
  expect(open).toHaveBeenCalledExactlyOnceWith({ runtime: 'agent', threadId: 'child', branchId: 'child-branch' });
  expect(panel).not.toHaveBeenCalled();
});
