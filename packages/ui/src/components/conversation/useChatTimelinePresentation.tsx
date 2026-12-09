import { VARIN_CONVERSATION_SLOTS } from '@varin/extension-contract';
import React from 'react';
import { prefersReducedMotion } from '@/hooks/usePrefersReducedMotion';
import { useWorkbenchMatchRenderers } from '@/lib/extensions/workbench-registry';
import { useUIStore } from '@/stores/useUIStore';
import { findChatAssistantWaitingTurnId } from './chatAssistantWaiting';
import { ChatTimelineBlockView } from './ChatTimelineBlockView';
import { projectChatTimelineBlocks, type ChatTimelineBlock, type ChatTimelineBlocks, type ChatTimelineBlockAliases } from './chatTimelineBlocks';
import type { ChatTimelineProps } from './ChatTimelineEntries';
import { projectChatTimeline, type ChatTimelineProjection } from './chatTimelineProjection';
import { completedWorkDisclosure } from './completedWorkDisclosure';
import { ConversationPreviewContext } from './ConversationContext';
import { timelinePresentationCache } from './timelinePresentationCache';
import type { ChatSessionEntry } from './types';

const NO_EXTENSION_PRESENTATION: ReadonlyMap<string, () => React.ReactNode> = new Map();

export function useChatTimelinePresentation(props: ChatTimelineProps, isMobile: boolean) {
  const renderMode = useUIStore(state => state.chatRenderMode);
  const sortedMessages = renderMode === 'sorted';
  const dialogueMessages = renderMode === 'dialogue';
  const stickyUserHeader = useUIStore(state => state.stickyUserHeader);
  const activityRenderMode = useUIStore(state => state.activityRenderMode);
  const collapseCompletedWork = useUIStore(state => state.collapseCompletedWork);
  const showThinking = useUIStore(state => state.showReasoningTraces);

  const projectionRef = React.useRef<ChatTimelineProjection | undefined>(undefined);
  const blocksRef = React.useRef<ChatTimelineBlocks | undefined>(undefined);
  const projectionSessionRef = React.useRef(props.sessionId);
  if (projectionSessionRef.current !== props.sessionId) {
    projectionSessionRef.current = props.sessionId;
    projectionRef.current = undefined;
    blocksRef.current = undefined;
  }
  const projection = React.useMemo(() => projectChatTimeline(
    props.entries,
    props.liveAssistant,
    props.liveUser,
    projectionRef.current,
  ), [props.sessionId, props.entries, props.liveAssistant, props.liveUser]);
  projectionRef.current = projection;
  const assistantWaitingTurnId = React.useMemo(() => findChatAssistantWaitingTurnId(
    projection.items,
    props.assistantWaiting !== undefined,
    projection.liveItem,
    props.activeRunId,
  ), [projection.items, projection.liveItem, props.assistantWaiting, props.activeRunId]);

  const [activityRevision, updateActivity] = React.useReducer(value => value + 1, 0);
  const preview = React.useContext(ConversationPreviewContext);
  const messageRenderers = useWorkbenchMatchRenderers<{ cwd: string; entry: ChatSessionEntry; sessionId: string }>('message-renderer', VARIN_CONVERSATION_SLOTS.messages, !preview);
  const extensionPresentation = React.useMemo(() => {
    if (preview || !messageRenderers.length) return NO_EXTENSION_PRESENTATION;
    const rendered = new Map<string, () => React.ReactNode>();
    for (const entry of projection.visibleEntries) {
      const input = { cwd: props.cwd, entry, sessionId: props.sessionId };
      const renderer = messageRenderers.find(renderer => renderer.implementation.matches(input));
      if (renderer) rendered.set(entry.id, () => renderer.implementation.render(input));
    }
    return rendered;
  }, [preview, messageRenderers, projection.visibleEntries, props.cwd, props.sessionId]);
  const customIds = React.useMemo(() => new Set(extensionPresentation.keys()), [extensionPresentation]);
  const activityState = React.useMemo(() => timelinePresentationCache(props.sessionId, 'activity', () => ({ mode: activityRenderMode, choices: new Map<string, boolean>() })), [props.sessionId, activityRenderMode]);
  if (activityState.mode !== activityRenderMode) { activityState.mode = activityRenderMode; activityState.choices.clear(); }
  const dialogueChoices = React.useMemo(() => timelinePresentationCache(props.sessionId, 'dialogue-disclosure', () => new Map<string, boolean>()), [props.sessionId]);
  const workDisclosure = React.useMemo(() => completedWorkDisclosure(props.sessionId), [props.sessionId]);
  const isActivityExpanded = React.useCallback((id: string, active = false) => {
    if (id.startsWith('work:')) return workDisclosure.isOpen(id);
    if (id.startsWith('dialogue:')) return dialogueChoices.get(active ? id + ':running' : id) ?? (active || !collapseCompletedWork);
    return activityState.choices.get(id) ?? activityRenderMode === 'summary';
  }, [activityState, activityRenderMode, collapseCompletedWork, dialogueChoices, workDisclosure]);
  const activityTransitions = React.useMemo(() => new Map<string, { phase: 'opening' | 'closing'; timer: ReturnType<typeof setTimeout> }>(), [props.sessionId, renderMode, activityRenderMode]);
  React.useEffect(() => () => { for (const item of activityTransitions.values()) clearTimeout(item.timer); activityTransitions.clear(); }, [activityTransitions]);
  const setActivityExpanded = React.useCallback((id: string, expanded: boolean, active = false) => {
    if (id.startsWith('work:')) {
      workDisclosure.setOpen(id, expanded);
      updateActivity();
      return;
    }
    (id.startsWith('dialogue:') ? dialogueChoices : activityState.choices).set(active && id.startsWith('dialogue:') ? id + ':running' : id, expanded);
    const previous = activityTransitions.get(id);
    if (previous) clearTimeout(previous.timer);
    activityTransitions.delete(id);
    if (!id.startsWith('dialogue:') && !prefersReducedMotion()) {
      // Retain virtual rows through their closing motion. The list measures the
      // changing height and keeps its existing reading-position ownership.
      activityTransitions.set(id, { phase: expanded ? 'opening' : 'closing', timer: setTimeout(() => { activityTransitions.delete(id); updateActivity(); }, 220) });
    }
    updateActivity();
  }, [activityState, dialogueChoices, activityTransitions, workDisclosure]);
  const blockAliases = React.useMemo(() => timelinePresentationCache(props.sessionId, 'block-identities', () => new Map() as ChatTimelineBlockAliases), [props.sessionId]);
  const blocks = React.useMemo(() => projectChatTimelineBlocks(projection, {
    sorted: sortedMessages, dialogue: dialogueMessages, collapseCompletedWork, activeRunId: props.activeRunId,
    expanded: id => isActivityExpanded(id) || activityTransitions.get(id)?.phase === 'closing',
    previous: blocksRef.current, customIds, showThinking, aliases: blockAliases, executions: props.toolExecutions,
  }), [projection, sortedMessages, dialogueMessages, collapseCompletedWork, props.activeRunId, customIds,
    showThinking, blockAliases, props.toolExecutions, isActivityExpanded, activityTransitions, activityRevision]);
  blocksRef.current = blocks;
  const lastFooterId = React.useMemo(() => blocks.items.filter(item => item.kind === 'footer').at(-1)?.id, [blocks.items]);
  const userRows = React.useMemo(() => !isMobile && stickyUserHeader ? blocks.items.flatMap((block, index) => block.kind === 'user' ? [index] : []) : [], [blocks.items, isMobile, stickyUserHeader]);
  const waitingGroupId = React.useMemo(() => {
    if (!props.assistantWaiting) return undefined;
    let runGroup: string | undefined, turnGroup: string | undefined;
    for (const group of blocks.groups.values()) {
      if (props.activeRunId && group.runId === props.activeRunId) runGroup = group.id;
      if (group.ownerId === assistantWaitingTurnId) turnGroup = group.id;
    }
    return runGroup ?? turnGroup;
  }, [blocks.groups, props.assistantWaiting, props.activeRunId, assistantWaitingTurnId]);

  const renderItem = React.useCallback(({ item: block }: { item: ChatTimelineBlock }) => {
    return (
    <ChatTimelineBlockView
      {...('group' in block && block.group.id === waitingGroupId && props.assistantWaiting
        ? { assistantWaiting: props.assistantWaiting }
        : {})}
      cwd={props.cwd}
      runActive={Boolean(props.activeRunId && 'group' in block && block.group.runId === props.activeRunId)}
      forkBusyEntryId={props.forkBusyEntryId}
      hiddenThinkingLabel={props.hiddenThinkingLabel}
      latestFooter={block.id === lastFooterId}
      block={block} projection={projection} sorted={sortedMessages}
      activityTransition={'group' in block ? activityTransitions.get(block.group.id)?.phase : undefined}
      extensionPresentation={extensionPresentation}
      expanded={block.kind === 'dialogue' || block.kind === 'work-header' ? isActivityExpanded(block.id, block.kind === 'dialogue' && block.active) : 'group' in block && isActivityExpanded(block.group.id)} onExpandedChange={setActivityExpanded}
      liveUserStatus={block.kind === 'user' && block.turn.liveUser ? props.liveUserStatus : undefined}
      onFork={props.onFork}
      onOpenThread={props.onOpenThread}
      onRecover={props.onRecover}
      onEdit={props.onEdit}
      recoveryBusyEntryId={props.recoveryBusyEntryId}
      sessionId={props.sessionId}
      threadBusyEntryId={props.threadBusyEntryId}
    />
    );
  }, [
    projection,
    props.assistantWaiting,
    waitingGroupId,
    props.cwd,
    props.activeRunId,
    props.forkBusyEntryId,
    props.hiddenThinkingLabel,
    lastFooterId,
    sortedMessages,
    isActivityExpanded,
    setActivityExpanded,
    activityTransitions,
    extensionPresentation,
    props.liveUserStatus,
    props.onFork,
    props.onOpenThread,
    props.onRecover,
    props.onEdit,
    props.recoveryBusyEntryId,
    props.sessionId,
    props.threadBusyEntryId,
  ]);
  const extraData = React.useMemo(() => ({ renderItem, activityRevision }), [renderItem, activityRevision]);

  return {
    projection, projectionRef, projectionSessionRef, blocks, blocksRef, userRows,
    sortedMessages, dialogueMessages, showThinking, isActivityExpanded, setActivityExpanded, renderItem, extraData,
  };
}
