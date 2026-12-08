import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { beforeEach, expect, it, vi } from 'vitest';
import type { BotSummary, ThreadSummary } from '@varin/application-client';
import opencode from '@/assets/harness-logos/opencode.svg';
import { ChatAgentMessageBubble } from '@/components/conversation/ChatAgentMessageBubble';
import { ChatReceivedThreadMessage } from '@/components/conversation/ChatReceivedThreadMessage';
import { ConversationContext, type ConversationPresentation } from '@/components/conversation/ConversationContext';
import { ConversationToolsContext } from '@/lib/conversationTools';
import { botFigurePresets } from '@/workbenches/bot/botFigurePresets';

const state = vi.hoisted(() => ({
  threads: [] as Pick<ThreadSummary, 'thread_id' | 'title' | 'avatar' | 'parent_thread_id' | 'bot_id' | 'harness'>[],
}));
vi.mock('@/lib/agent-runtime/threadNavigation', () => ({ openThreadFromNavigation: vi.fn() }));
vi.mock('@/stores/useThreadStore', () => ({ useThreadStore: (select: (value: object) => unknown) => select(state) }));
vi.mock('@/stores/useConversationOrganizationStore', () => ({
  useConversationOrganizationStore: (select: (value: object) => unknown) => select({}),
}));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/AgentAvatar', () => ({ AgentAvatar: ({ identity }: { identity: string }) => <span data-native-avatar={identity} /> }));
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: () => null }));
vi.mock('@/components/ui', () => ({ toast: { error: vi.fn() } }));
const render = (element: React.ReactElement) => parseHTML(`<html><body>${renderToStaticMarkup(element)}</body></html>`).document;
beforeEach(() => {
  state.threads = [
    { thread_id: 'parent', title: 'Coordinator', avatar: 'native-role', parent_thread_id: null, bot_id: null },
    { thread_id: 'work', title: 'OpenCode work', avatar: 'role-portrait', parent_thread_id: 'parent', bot_id: null,
      harness: { configurationId: 'opencode', harness: 'acp', profileId: 'opencode', cwd: '/work', capabilities: null } },
  ];
});
it('uses the same product mark for manual and dispatched collaboration participants, preserving native avatars', () => {
  const outgoing = render(<ChatAgentMessageBubble id="send" senderThreadId="parent" targetThreadId="work" text="Check it"><p>Check it</p></ChatAgentMessageBubble>);
  expect(outgoing.querySelector('[data-native-avatar="parent"]')).not.toBeNull();
  expect(outgoing.querySelector('.chat-agent-message-route img')?.getAttribute('src')).toBe(opencode);
  expect(outgoing.body.textContent).toContain('OpenCode work');
  const incoming = render(<ChatAgentMessageBubble id="reply" senderThreadId="work" targetThreadId="parent" text="Done"><p>Done</p></ChatAgentMessageBubble>);
  expect(incoming.querySelector('.chat-agent-message-avatar img')?.getAttribute('src')).toBe(opencode);
  expect(incoming.querySelector('[data-native-avatar="parent"]')).not.toBeNull();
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
