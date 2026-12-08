import React from 'react';
import type { ChatToolCall, ChatToolExecutionState, ChatToolResultMessage } from './types';
import { useOptionalConversationPresentation, useTimelinePresentation } from './ConversationContext';
import { useI18n } from '@/lib/i18n';
import { toast } from '@/components/ui';
import { captureToolReference, addChatObjectReference, useChatQuoteObject, useChatQuoteGroup } from './chatQuoteObjects';
import { WorkAction } from './WorkProcessParts';
import { WorkActions } from './workProcessPresentation';
import { ChatMoreButton } from './ChatContextMenu';

export function ChatToolQuote({ call, execution, executionById, result, generating, link, label, children }: React.PropsWithChildren<{
  call: ChatToolCall; execution?: ChatToolExecutionState; executionById?: Record<string, ChatToolExecutionState>; result?: ChatToolResultMessage; generating?: boolean; link?: boolean; label?: string;
}>) {
  const conversation = useOptionalConversationPresentation();
  const timeline = useTimelinePresentation();
  const { t } = useI18n();
  const capture = React.useCallback(() => conversation ? captureToolReference(conversation.identity, call, execution, result, generating,
    conversation.sourceEntry?.(call.id), executionById) : timeline?.toolReference?.(call.id, result?.content.flatMap(part =>
      part.type === 'text' ? [part.text] : []).join('\n') ?? ''), [conversation, timeline, call, execution, executionById, result, generating]);
  const attach = useChatQuoteObject(conversation || timeline?.toolReference ? capture : undefined);
  if (!conversation && !timeline?.toolReference) return <>{children}</>;
  const quote = () => {
    const reference = capture();
    if (!reference) return;
    if (conversation) void addChatObjectReference(conversation.identity, reference, conversation.api)
      .catch(error => toast.error(error instanceof Error ? error.message : String(error)));
    else void timeline?.quoteReference?.(reference).catch(error => toast.error(error instanceof Error ? error.message : String(error)));
  };
  return <div ref={attach} data-chat-quote-object data-chat-tool-call-id={link ? undefined : call.id} className="min-w-0">
    <WorkActions.Provider value={<>
      {!timeline?.readOnly && <WorkAction data-chat-quote-action icon="chat-quote" label={label ?? t('chat.context.quoteTool')} onClick={quote} />}
      <ChatMoreButton />
    </>}>{children}</WorkActions.Provider>
  </div>;
}

/** A folded group offers its actual calls one by one, never a synthetic result. */
export function ChatToolQuoteGroup({ calls, executionById, resultByCallId, generatingCallIds, children }: React.PropsWithChildren<{
  calls: ChatToolCall[]; executionById: Record<string, ChatToolExecutionState>; resultByCallId: ReadonlyMap<string, ChatToolResultMessage>; generatingCallIds?: ReadonlySet<string>;
}>) {
  const conversation = useOptionalConversationPresentation();
  const timeline = useTimelinePresentation();
  const capture = React.useCallback(() => calls.flatMap(call => {
    if (conversation) return [captureToolReference(conversation.identity, call, executionById[call.id], resultByCallId.get(call.id),
      generatingCallIds?.has(call.id), conversation.sourceEntry?.(call.id), executionById)];
    const reference = timeline?.toolReference?.(call.id, '');
    return reference ? [reference] : [];
  }), [conversation, timeline, calls, executionById, resultByCallId, generatingCallIds]);
  const attach = useChatQuoteGroup(conversation || timeline?.toolReference ? capture : undefined);
  return <div ref={attach} data-chat-quote-group data-chat-tool-call-ids={JSON.stringify(calls.map(call => call.id))} className="min-w-0">
    <WorkActions.Provider value={conversation || timeline?.toolReference ? <ChatMoreButton /> : null}>{children}</WorkActions.Provider>
  </div>;
}
