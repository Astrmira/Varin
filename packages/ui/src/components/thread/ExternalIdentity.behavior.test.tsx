import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { beforeEach, expect, it, vi } from 'vitest';
import type { BotSummary, ExternalConversation, ExternalDelegation, ThreadSummary } from '@varin/application-client';
import { ExternalDelegateList } from './ExternalDelegates';
import opencode from '@/assets/harness-logos/opencode.svg';
import { ChatAgentMessageBubble } from '@/components/conversation/ChatAgentMessageBubble';
import { ChatReceivedThreadMessage } from '@/components/conversation/ChatReceivedThreadMessage';
import { ConversationContext, type ConversationPresentation } from '@/components/conversation/ConversationContext';
import { ConversationToolsContext } from '@/lib/conversationTools';
import { botFigurePresets } from '@/workbenches/bot/botFigurePresets';

const state = vi.hoisted(() => ({
  conversations: [] as ExternalConversation[], children: [] as ExternalDelegation[],
  threads: [] as Pick<ThreadSummary, 'thread_id' | 'title' | 'avatar' | 'parent_thread_id' | 'bot_id'>[],
}));
vi.mock('@/stores/useExternalAgentStore', () => ({ useExternalAgents: () => {},
  useExternalAgentStore: (select: (value: typeof state) => unknown) => select(state), openConversationFromNavigation: vi.fn() }));
vi.mock('@/stores/useThreadStore', () => ({ useThreadStore: (select: (value: object) => unknown) => select(state) }));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/AgentAvatar', () => ({ AgentAvatar: ({ identity }: { identity: string }) => <span data-native-avatar={identity} /> }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/components/ui', () => ({ toast: { error: vi.fn() } }));
const render = (element: React.ReactElement) => parseHTML(`<html><body>${renderToStaticMarkup(element)}</body></html>`).document;
beforeEach(() => {
  state.threads = [{ thread_id: 'parent', title: 'Coordinator', avatar: 'native-role', parent_thread_id: null, bot_id: null }];
  state.conversations = [{ id: 'work', configurationId: 'opencode', harness: 'acp', title: 'Claude Code', cwd: '/work' } as ExternalConversation];
  state.children = [{ operationId: 'dispatch', conversationId: 'work', parentThreadId: 'parent', parentBranchId: 'branch', name: 'Audit',
    harness: 'acp', configurationId: 'opencode', avatar: 'role-portrait', state: 'running', reportReady: false, acceptedAtMs: 1 }];
});
it('places one product logo in a delegated task main slot instead of the role avatar and duplicate badge', () => {
  const document = render(<ExternalDelegateList parentThreadId="parent" />);
  expect(document.querySelectorAll('img')).toHaveLength(1);
  expect(document.querySelector('img')?.getAttribute('src')).toBe(opencode);
  expect(document.querySelector('[data-native-avatar]')).toBeNull();
  expect(document.body.textContent).toContain('Audit');
});
it('uses the same product mark for manual and dispatched collaboration participants, preserving native avatars', () => {
  state.children = [];
  const outgoing = render(<ChatAgentMessageBubble id="send" senderThreadId="parent" targetThreadId="work" text="Check it"><p>Check it</p></ChatAgentMessageBubble>);
  expect(outgoing.querySelector('[data-native-avatar="parent"]')).not.toBeNull();
  expect(outgoing.querySelector('.chat-agent-message-route img')?.getAttribute('src')).toBe(opencode);
  expect(outgoing.body.textContent).toContain('Claude Code');
  const incoming = render(<ChatAgentMessageBubble id="reply" senderThreadId="work" targetThreadId="parent" text="Done"><p>Done</p></ChatAgentMessageBubble>);
  expect(incoming.querySelector('.chat-agent-message-avatar img')?.getAttribute('src')).toBe(opencode);
  expect(incoming.querySelector('[data-native-avatar="parent"]')).not.toBeNull();
});
it('keeps the admitted product identity before the conversation directory catches up', () => {
  state.conversations = [];
  const document = render(<ChatAgentMessageBubble id="report" senderThreadId="work" targetThreadId="parent" text="Done"><p>Done</p></ChatAgentMessageBubble>);
  expect(document.querySelector('.chat-agent-message-avatar img')?.getAttribute('src')).toBe(opencode);
});

it('uses the Bot profile for a report recipient before its Thread appears in the directory', () => {
  state.threads = [{ thread_id: 'worker', title: 'Review agent', parent_thread_id: 'parent', bot_id: 'bot' }];
  const bot = { id: 'bot', name: 'Review Bot', appearance: { kind: 'preset', character: 'gpt', color: 'original' } } as BotSummary;
  const identity = { runtime: 'agent' as const, threadId: 'parent', branchId: 'bot-branch' };
  const entryId = 'child-report:bot-branch:operation';
  const report = { sender_thread_id: 'worker', history_ids: [], outcome: 'succeeded', detail: 'Review complete' };
  const renderReport = (parentThreadId: string | null, profileReady = true) => {
    const presentation = { identity, snapshot: { thread: { thread_id: 'parent', title: 'Coordinator', avatar: 'native-role',
      parent_thread_id: parentThreadId, bot_id: 'bot' } } } as ConversationPresentation;
    return render(<ConversationToolsContext.Provider value={profileReady ? { identity, bot, bots: [bot], target: null } : null}>
      <ConversationContext.Provider value={presentation}>
        <ChatReceivedThreadMessage id={entryId} entryId={entryId} sessionId="session" senderThreadId="worker"
          content={`Report from child worker. Finished.\n${JSON.stringify({ report })}`} />
      </ConversationContext.Provider>
    </ConversationToolsContext.Provider>);
  };
  const document = renderReport(null);
  expect(document.querySelector('[data-kind="report"] .chat-agent-message-avatar [data-native-avatar="worker"]')).not.toBeNull();
  expect(document.querySelector('.chat-agent-message-route [title="Review Bot"] img')?.getAttribute('src')).toBe(botFigurePresets.gpt.portrait);
  expect(document.querySelector('[data-native-avatar="parent"]')).toBeNull();
  const loading = renderReport(null, false);
  expect(loading.querySelector('.chat-agent-message-route [title="Coordinator"] .bot-figure')).not.toBeNull();

  const delegated = renderReport('bot-entry');
  expect(delegated.querySelector('.chat-agent-message-route [title="Coordinator"] [data-native-avatar="parent"]')).not.toBeNull();
});
