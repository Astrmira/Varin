import React from 'react';
import { getRuntimeEndpointGeneration } from '@varin/application-client';
import { CollaborationAvatar } from '@/components/thread/CollaborationAvatar';
import { HarnessIcon } from '@/components/thread/HarnessIcon';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { useThreadStore } from '@/stores/useThreadStore';
import { useConversationOrganizationStore } from '@/stores/useConversationOrganizationStore';
import { openConversationFromNavigation as openThreadFromNavigation, useExternalAgentStore } from '@/stores/useExternalAgentStore';
import { useToolDisclosureChoices } from './toolDisclosureContext';
import { agentMessagePreview } from './agentMessagePresentation';
import { toast } from '@/components/ui';
import { useOptionalConversationPresentation } from './ConversationContext';
import { ConversationToolsContext } from '@/lib/conversationTools';
import { directThreadBotId } from '@/lib/agent-runtime/threadRole';

/** The same folded message surface for received messages, reports and native send calls. */
export function ChatAgentMessageBubble({ id, senderThreadId, senderBranchId, targetThreadId, targetBranchId,
  text, kind = 'message', outgoing = false, status, live = false, children, attachments }: {
  id: string; senderThreadId?: string; senderBranchId?: string; targetThreadId?: string; targetBranchId?: string;
  text: string; kind?: 'message' | 'report' | 'task'; outgoing?: boolean; status?: React.ReactNode;
  /** Being sent now: the bubble settles in once instead of appearing. */
  live?: boolean;
  children: React.ReactNode;
  attachments?: React.ReactNode;
}) {
  const { t } = useI18n();
  const [arrives] = React.useState(live);
  const choices = useToolDisclosureChoices();
  const key = `agent-message:${id}`;
  const [expanded, setExpanded] = React.useState(() => choices?.get(key) ?? false);
  const [visited, setVisited] = React.useState(expanded);
  const regionId = React.useId();
  const threads = useThreadStore(state => state.threads);
  const external = useExternalAgentStore(state => state.conversations);
  const delegates = useExternalAgentStore(state => state.children);
  const currentThread = useOptionalConversationPresentation()?.snapshot?.thread;
  const tools = React.useContext(ConversationToolsContext);
  const bots = useConversationOrganizationStore(state => state.host === getRuntimeEndpointGeneration() ? state.bots : null);
  const member = (id?: string) => {
    const code = id?.toUpperCase();
    const matches = (thread: NonNullable<typeof currentThread>) => thread.thread_id === id || thread.agent_code === code;
    const thread = id ? (currentThread && matches(currentThread) ? currentThread : threads.find(matches)) : undefined;
    const threadId = thread?.thread_id ?? id;
    const currentBot = threadId && tools?.identity?.threadId === threadId ? tools.bot : undefined;
    // A delegated thread can carry the same bot_id as the direct conversation.
    const botId = thread ? directThreadBotId(thread) : currentBot?.id;
    const bot = botId ? (
      currentBot?.id === botId ? currentBot : tools?.bots.find(bot => bot.id === botId) ?? bots?.find(bot => bot.id === botId)
    ) : undefined;
    const remote = external.find(conversation => conversation.id === id);
    const delegate = delegates.find(child => child.conversationId === id);
    const name = bot?.name || thread?.title || thread?.agent_code || remote?.title || delegate?.name || id || t('chat.agentMessage.agent');
    return { threadId, name, thread, botId, bot, avatar: thread?.avatar, external: remote ?? delegate };
  };
  const source = member(senderThreadId), target = member(targetThreadId);
  const openMember = (threadId?: string, branchId?: string) => {
    if (threadId) void openThreadFromNavigation({ threadId, ...(branchId ? { branchId } : {}) }).catch(error => toast.error(String(error)));
  };
  const label = t(kind === 'report' ? 'collaboration.report' : kind === 'task' ? 'collaboration.dispatch' : 'chat.agentMessage.message');
  const preview = agentMessagePreview(text);
  return <article className="chat-agent-message" data-outgoing={outgoing} data-kind={kind} data-arrive={arrives || undefined}>
    <button type="button" className="chat-agent-message-avatar" disabled={!senderThreadId}
      aria-label={t('collaboration.viewMember', { name: source.name })} onClick={() => openMember(source.threadId, senderBranchId)}>
      {source.external ? <HarnessIcon harness={source.external.harness} configurationId={source.external.configurationId} profileId={source.external.profileId} className="size-[26px]" />
        : <CollaborationAvatar identity={source.threadId ?? id} member={source} size={26} />}
    </button>
    <div className="chat-agent-message-column">
      <div className="chat-agent-message-route">
        <button type="button" disabled={!senderThreadId} title={source.name} onClick={() => openMember(source.threadId, senderBranchId)}><span>{source.name}</span></button>
        {targetThreadId && <><Icon name="arrow-right" className="size-3 shrink-0" />
          <button type="button" title={target.name} onClick={() => openMember(target.threadId, targetBranchId)}>
            {target.external ? <HarnessIcon harness={target.external.harness} configurationId={target.external.configurationId} profileId={target.external.profileId} className="size-3.5" />
              : target.threadId && (target.botId || target.thread) && <CollaborationAvatar identity={target.threadId} member={target} size={14} />}
            <span>{target.name}</span>
          </button></>}
      </div>
      <div className="chat-agent-message-bubble" data-expanded={expanded}>
        <button type="button" className="chat-agent-message-toggle" aria-expanded={expanded} aria-controls={regionId}
          aria-label={t(expanded ? 'chat.agentMessage.collapse' : 'chat.agentMessage.expand')}
          onClick={() => {
            const next = !expanded;
            choices?.set(key, next); setExpanded(next); if (next) setVisited(true);
          }}>
          <span className="chat-agent-message-heading"><span>{label}</span>{status}<Icon name="arrow-down-s" className="chat-agent-message-chevron size-3.5" /></span>
          {preview && <span className="chat-agent-message-preview-reveal" aria-hidden={expanded}>
            <span className="chat-agent-message-preview-inner"><span className="chat-agent-message-preview">{preview}</span></span>
          </span>}
        </button>
        <div id={regionId} className="chat-agent-message-reveal" aria-hidden={!expanded} inert={!expanded ? true : undefined}>
          <div className="chat-agent-message-reveal-inner"><div className="chat-agent-message-content" tabIndex={expanded ? 0 : -1}
            role="region" aria-label={label} data-conversation-tool-scroll="true">
            {visited && children}
          </div></div>
        </div>
        {attachments && <div className="px-3.5 pb-2 empty:hidden">{attachments}</div>}
      </div>
    </div>
  </article>;
}
