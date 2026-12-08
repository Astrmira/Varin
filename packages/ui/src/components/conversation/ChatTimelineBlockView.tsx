import { countUiWork } from '@/lib/performance-observation';
import React from 'react';
import { motion } from 'motion/react';
import type { ChatTimelineProjection } from './chatTimelineProjection';
import { blockGroupLive, blockGroupSorted, blockGroupDialogue, type ChatTimelineBlock } from './chatTimelineBlocks';
import { ChatDialogueBlock, ChatSortedActivityGroup, ChatTimelineEntryList, ChatTurnUserMessage, type ChatTimelineProps } from './ChatTimelineEntries';
import { ChatTurnAssistantChrome } from './ChatTurnAssistantChrome';
import { WorkProcessHeading } from './WorkProcessParts';
import { WorkRail } from './workProcessPresentation';
import { ChatRunFailureCard } from './ChatRunFailureCard';
import { toolDisplayStatus } from './toolInvocation';
import { ConversationContext, useRequiredTimelinePresentation } from './ConversationContext';
import { projectTimelineRow } from './timelineRowProjection';
import { useI18n } from '@/lib/i18n';
import { pauseLoopsOffscreen } from '@/lib/motion/loops';
import { useUIStore } from '@/stores/useUIStore';

type BlockProps = Omit<ChatTimelineProps, 'entries' | 'liveAssistant' | 'liveUser' | 'toolExecutions' | 'activeRunId'> & {
  block: ChatTimelineBlock;
  runActive: boolean;
  projection: Pick<ChatTimelineProjection, 'liveAssistant' | 'resultByCallId'>;
  sorted: boolean;
  expanded: boolean;
  activityTransition?: 'opening' | 'closing';
  onExpandedChange(groupId: string, expanded: boolean, active?: boolean): void;
  extensionPresentation: ReadonlyMap<string, () => React.ReactNode>;
};

export const ChatTimelineBlockView = (props: Omit<BlockProps, 'projection'> & { projection: ChatTimelineProjection }) => {
  const context = useRequiredTimelinePresentation();
  const row = projectTimelineRow(props.block, props.projection, context);
  return <ConversationContext.Provider value={row.presentation}><TimelineRow {...props} projection={row.projection} /></ConversationContext.Provider>;
};

const TimelineRow = React.memo(({ block, projection, sorted, expanded, activityTransition, runActive, onExpandedChange, extensionPresentation, ...props }: BlockProps) => {
  if (import.meta.env.DEV) countUiWork('timeline.row.render');
  const presentation = useRequiredTimelinePresentation();
  const { t } = useI18n();
  const showThinking = useUIStore(state => state.showReasoningTraces);
  const toolExecutions = presentation.toolExecutions;
  const { cwd, hiddenThinkingLabel, assistantWaiting } = props;
  if (block.kind === 'user') return <div ref={pauseLoopsOffscreen} className="chat-message-column py-1.5 bg-background/95" data-turn-entry={block.id} data-turn-id={block.ownerId}>
    <ChatTurnUserMessage {...props} entry={block.turn.userEntry} message={block.turn.user} status={block.turn.liveUser ? props.liveUserStatus : undefined} />
  </div>;
  const { group } = block;
  const liveAssistant = blockGroupLive(group, projection);
  const sortedPresentation = sorted && block.kind !== 'work-header' && block.kind !== 'work-part' ? blockGroupSorted(group, projection, toolExecutions) : undefined;
  let content: React.ReactNode;
  let bodyKind: string = block.kind;
  let ordinaryActivity = false;
  if (block.kind === 'chrome') content = <ChatTurnAssistantChrome entries={group.entries} liveAssistant={liveAssistant} waiting={assistantWaiting} />;
  else if (block.kind === 'work-header') content = <WorkProcessHeading active={false} count={block.work.steps.size}
    failures={[...block.work.steps].filter(item => item.kind === 'tool' && toolDisplayStatus(projection.resultByCallId.get(item.call.id), toolExecutions[item.call.id]) === 'error').length}
    expanded={expanded} durationMs={block.work.durationMs} onToggle={() => onExpandedChange(block.id, !expanded)} />;
  else if (block.kind === 'dialogue' || block.kind === 'work-part') {
    const item = block.kind === 'work-part' ? block.item : blockGroupDialogue(group, projection, showThinking, toolExecutions).find(item => item.id === block.itemId);
    if (!item) return null;
    bodyKind = item.kind === 'text' ? 'prose' : item.kind;
    content = <ChatDialogueBlock item={item} cwd={cwd} sessionId={props.sessionId} executions={toolExecutions}
      results={projection.resultByCallId} active={runActive || assistantWaiting !== undefined || liveAssistant?.stopReason === 'pending'}
      expanded={expanded} onExpandedChange={value => onExpandedChange(block.id, value, block.kind === 'dialogue' && block.active)} extensionPresentation={extensionPresentation} />;
    if (block.kind === 'work-part' && block.rail) content = <WorkRail.Provider value><div className="work-rail-item" data-last={block.rail === 'end' || undefined}>{content}</div></WorkRail.Provider>;
  }
  else if (block.kind === 'activity-header' || block.kind === 'activity') {
    if (!sortedPresentation) return null;
    const activity = block.kind === 'activity' ? sortedPresentation.activity.filter(item => item.id === block.activityId) : sortedPresentation.activity;
    ordinaryActivity = block.kind === 'activity' && !activity.some(item => item.kind === 'tool' && item.standalone);
    content = <ChatSortedActivityGroup cwd={cwd} executionById={toolExecutions} hiddenThinkingLabel={hiddenThinkingLabel || t('chat.reasoningTrace.thinking')}
      resultByCallId={projection.resultByCallId} projection={{ ...sortedPresentation, activity }}
      part={block.kind === 'activity-header' ? 'header' : 'body'} expanded={block.kind === 'activity' || expanded}
      onExpandedChange={value => onExpandedChange(group.id, value)} />;
  } else {
    content = <ChatTimelineEntryList {...props} toolExecutions={toolExecutions} liveGeneration={block.kind === 'footer' ? presentation.liveGeneration : undefined}
      answerText={block.kind === 'footer' ? block.answerText : undefined}
      entries={block.kind === 'entry' ? [block.entry] : block.kind === 'footer' ? group.entries : []}
      liveAssistant={block.kind === 'footer' || block.kind === 'live-assistant' ? liveAssistant : undefined}
      turnActive={runActive || assistantWaiting !== undefined || liveAssistant?.stopReason === 'pending'}
      projectedResultByCallId={projection.resultByCallId} part={block.kind === 'footer' ? 'footer' : 'body'} sortedPresentation={sortedPresentation} extensionPresentation={extensionPresentation} />;
  }
  // Rows above and below the viewport stay mounted; their loops pause until they scroll back in.
  const failure = block.kind === 'footer' ? presentation.runFailure?.(group.runId) : undefined;
  const body = <div ref={pauseLoopsOffscreen} className="chat-message-column conversation-block" data-conversation-block={bodyKind} data-turn-entry={block.id} data-turn-id={block.ownerId} data-conversation-run-id={group.runId}
    data-conversation-entry-id={block.kind === 'activity' ? block.sourceId : block.kind === 'work-part' && block.item.kind === 'entry' ? block.item.sourceId : undefined}
    data-conversation-message-role={block.kind === 'chrome' || block.kind === 'activity' ? 'assistant' : undefined}>{content}{failure && <ChatRunFailureCard message={failure} />}</div>;
  return ordinaryActivity ? <motion.div initial={activityTransition === 'opening' ? { height: 0, opacity: 0 } : false}
    animate={activityTransition === 'closing' ? { height: 0, opacity: 0 } : { height: 'auto', opacity: 1 }}
    transition={{ duration: activityTransition ? .2 : 0, ease: [.22, 1, .36, 1] }}
    inert={activityTransition === 'closing' ? true : undefined} style={{ overflow: activityTransition ? 'hidden' : undefined }}>{body}</motion.div> : body;
});
