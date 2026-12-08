import React from 'react';
import type { ThreadIdentity, ThreadsAPI, ThreadMemoryAPI, ThreadFileTarget, ThreadSnapshot } from '@varin/application-client';
import type { ChatToolExecutionState } from './types';
import type { ChatToolCall, ChatToolResultMessage } from './types';
export interface UiCardProjection { call: ChatToolCall; result?: ChatToolResultMessage; compact: boolean; ownerCallId?: string }

export interface TimelinePresentation {
  readOnly?: boolean;
  api: ThreadsAPI;
  identity: ThreadIdentity;
  quote(text: string): void;
  assistant?: { name: string; icon: React.ReactNode };
  runFailure?(runId: string): string | undefined;
  toolReference?(callId: string, text: string): import('@varin/application-client').ContentReference | undefined;
  quoteReference?(reference: import('@varin/application-client').ContentReference): Promise<void>;
  readAttachment?(ref: string, signal: AbortSignal): Promise<Blob>;
  head: string | null;
  snapshot?: ThreadSnapshot;
  openSection?(section: 'plan' | 'recovery' | 'context' | 'threads'): void;
  /** File references are relative to this conversation, not sidebar navigation. */
  fileDirectory?: string;
  resourceTargets?: import('@varin/application-client').ThreadSourceTarget[];
  unavailableResources?: import('@varin/application-client').ThreadSourceTargets['unavailable'];
  toolExecutions: Record<string, ChatToolExecutionState>;
  uiInlineViews?: boolean;
  uiEmbeds?: Record<string, import('@/lib/interactive-ui/embed-projection').UiEmbedPlacement>;
  uiCards?: Record<string, UiCardProjection>;
  sourceEntry?(callId: string): string | undefined;
  findMaterial?(snapshotId: string): { title: string; finalUrl?: string } | undefined;
  liveGeneration?: import('@/lib/agent-runtime/thread-projection').ProgressActivity;
  revealQuestion?(operationId: string): void;
  openContext?(jobRunId?: string): void;
  openFile(callId: string, path: string, line?: number, office?: { objectId?: string; changed?: string[] }): Promise<void>;
  fileTarget(callId: string, path: string): Promise<Extract<ThreadFileTarget, { kind: 'document' }>>;
  memory?: ThreadMemoryAPI;
  followups?: readonly import('@varin/protocol').Followup[];
  renderExtras?(itemId: string, options?: { hideImages?: boolean }): React.ReactNode;
}
export type ConversationPresentation = TimelinePresentation;
/** Presentation-only examples never activate extension renderers or file links. */
export const ConversationPreviewContext = React.createContext(false);
export const ConversationContext = React.createContext<TimelinePresentation | null>(null);
export function useTimelinePresentation() {
  return React.useContext(ConversationContext);
}
/** Read-only renderers can be mounted in settings without an execution owner. */
export function useOptionalConversationPresentation() {
  return useTimelinePresentation();
}
export function useConversationPresentation() {
  const value = useOptionalConversationPresentation();
  if (!value) throw new Error('Conversation presentation is not mounted');
  return value;
}
export function useRequiredTimelinePresentation() {
  const value = useTimelinePresentation();
  if (!value) throw new Error('Timeline presentation is not mounted');
  return value;
}
