import React from 'react';
import type { ChatToolCall, ChatToolExecutionState, ChatToolResultMessage } from './types';
import { useOptionalConversationPresentation } from './ConversationContext';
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
  const { t } = useI18n();
  const capture = React.useCallback(() => captureToolReference(conversation!.identity, call, execution, result, generating,
    conversation?.sourceEntry?.(call.id), executionById), [conversation, call, execution, executionById, result, generating]);
  const attach = useChatQuoteObject(conversation ? capture : undefined);
  if (!conversation) return <>{children}</>;
  return <div ref={attach} data-chat-quote-object data-chat-tool-call-id={link ? undefined : call.id} className="min-w-0">
    <WorkActions.Provider value={<>
      <WorkAction data-chat-quote-action icon="chat-quote" label={label ?? t('chat.context.quoteTool')}
        onClick={() => void addChatObjectReference(conversation.identity, capture(), conversation.api).catch(error => toast.error(error instanceof Error ? error.message : String(error)))} />
      <ChatMoreButton />
    </>}>{children}</WorkActions.Provider>
  </div>;
}

/** A folded group offers its actual calls one by one, never a synthetic result. */
export function ChatToolQuoteGroup({ calls, executionById, resultByCallId, generatingCallIds, children }: React.PropsWithChildren<{
  calls: ChatToolCall[]; executionById: Record<string, ChatToolExecutionState>; resultByCallId: ReadonlyMap<string, ChatToolResultMessage>; generatingCallIds?: ReadonlySet<string>;
}>) {
  const conversation = useOptionalConversationPresentation();
  const capture = React.useCallback(() => calls.map(call => captureToolReference(conversation!.identity,
    call, executionById[call.id], resultByCallId.get(call.id), generatingCallIds?.has(call.id), conversation?.sourceEntry?.(call.id), executionById)),
    [conversation, calls, executionById, resultByCallId, generatingCallIds]);
  const attach = useChatQuoteGroup(conversation ? capture : undefined);
  return <div ref={attach} data-chat-quote-group data-chat-tool-call-ids={JSON.stringify(calls.map(call => call.id))} className="min-w-0">
    <WorkActions.Provider value={conversation ? <ChatMoreButton /> : null}>{children}</WorkActions.Provider>
  </div>;
}
