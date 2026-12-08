import { retainParkingObservations } from '@varin/application-client';
import { prepareExternalDraft } from '@/lib/agent-runtime/prepareExternalDraft';
import { submitDraftOnce } from '@/lib/agent-runtime/draftSubmission';
import { ChatUserReferences } from '@/components/conversation/ChatUserReferences';
import { acknowledgeDraftMarkers, insertDraftMarker, referenceMarkerObject } from '@/lib/agent-editor/contentReferences';
import { beginContentReferenceInsertion } from '@/lib/agent-editor/attachments';
import { DraftContentReferences } from './DraftContentReferences';
import { externalFollowupState } from '@/lib/followupPresentation';
import { draftImageReferences } from '@/lib/images/references';
import { externalAttachmentSupported } from './externalAttachments';
import React from 'react';
import { LegendList, type LegendListRef } from '@legendapp/list/react';
import { ComposerActionForm } from './ComposerActionForm';
import { ExternalSessionGoalForm } from './ExternalSessionGoalForm';
import { attachProcessTerminal } from '@/lib/attachProcessTerminal';
import { openExternalConversationFromNavigation, startThreadFromNavigation } from '@/lib/agent-runtime/threadNavigation';
import {
  createExternalAgentsHttpAPI,
  createExternalToolProjector,
  decodeManagedTerminalRef,
  encodeManagedTerminalRef,
  ExternalAgentError,
  externalToolText,
  getRuntimeKey,
  readResourceAsset,
  getRuntimeEndpointGeneration,
  subscribeRuntimeEndpointChanged,
  type ExternalConversationSnapshot,
  type ExternalConversation as ExternalConversationRecord,
  type ExternalItem,
  type ExternalHarness,
  type ExternalTurn,
  type ExternalObservation,
  type ExternalSendOptions,
} from '@varin/application-client';
import { useExternalAgents, useExternalAgentStore } from '@/stores/useExternalAgentStore';
import { EMPTY_THREAD_DRAFT, useThreadDraftStore } from '@/stores/useThreadDraftStore';
import { useUIStore } from '@/stores/useUIStore';
import { useMessageQueueStore } from '@/stores/messageQueueStore';
import { useI18n } from '@/lib/i18n';
import { formatDirectoryName } from '@/lib/utils';
import { THINKING_LEVELS } from '@varin/protocol';
import { ThreadComposer } from './ThreadComposer';
import { HarnessSelector } from './HarnessSelector';
import { HarnessIcon } from './HarnessIcon';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { ChatExploreSteps } from '@/components/conversation/ChatExploreCard';
import { ChatTurnNavigator, type ChatTurnNavigatorHandle } from '@/components/conversation/ChatTurnNavigator';
import { useTimelineHistoryPrefetch, type TimelineEarlierHistory } from '@/components/conversation/useTimelineHistoryPrefetch';
import { ChatHistoryRetry } from '@/components/conversation/ChatHistoryRetry';
import { ObservedFileSummary } from '@/components/conversation/ChatTurnChangeSummary';
import { ChatThinkingBlock } from '@/components/conversation/ChatThinkingBlock';
import { WorkProcessHeading } from '@/components/conversation/WorkProcessParts';
import { completedWorkSteps, type WorkPartRole } from '@/components/conversation/completedWork';
import { completedWorkDisclosure } from '@/components/conversation/completedWorkDisclosure';
import { externalComposerKey, threadHostKey, useThreadStore } from '@/stores/useThreadStore';
import { ToolDisclosureScope } from '@/components/conversation/ToolDisclosure';
import { DraftAttachmentTray } from './DraftAttachmentTray';
import { hasDraftInlineImages } from '@/lib/agent-runtime/draftImages';
import { ImageReplyDraftContext } from '@/components/images/useImageReply';
import type { ComposerEditorHandle } from '@/components/chat/composer/editor/ComposerEditor';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConversationScrollbar } from '@/components/conversation/ConversationScrollbar';
import { ExternalOverview } from './ExternalOverview';
import { projectExternalFileChanges } from '@/components/conversation/fileChangePreview';
import { ExternalToolStep } from './ExternalToolPresentation';
import { ChatContextMenu, ChatMoreButton, ChatTextSource, type ExternalChatMenuOwner } from '@/components/conversation/ChatContextMenu';
import { useChatQuoteObject } from '@/components/conversation/chatQuoteObjects';
import { externalReplyReference } from './externalReplyReference';
import { openFileInMainEditor } from '@/lib/openFileInMainEditor';
import { resourceIdFromWorkspacePath, workspacePathFromResourceId } from '@/lib/documents/path';
import { revealResourceInEditor } from '@/lib/agent-editor/navigation';
import { useMobilePages } from '@/contexts/mobile-pages';
import { parseFileLink, type ParsedFileReference } from '@/components/chat/fileReferenceParser';
import type { ChatFileResource, ChatFileTarget } from '@/components/conversation/chatFileTargets';
import { toast } from '@/components/ui';
import { ChatAgentMessageBubble } from '@/components/conversation/ChatAgentMessageBubble';
import { ExternalInteractionForm } from './ExternalInteractionForm';
import { ExternalInputQueue } from './ExternalInputQueue';
import { ExternalConnectionStatus } from './ExternalConnectionStatus';
import { externalSessionInput, normalizeExternalSessionChoice } from './externalSessionChoice';
import { selectThreadFiles } from '@/lib/agent-runtime/fileAttachments';
import { ThreadAttachments } from './ThreadAttachments';
import { ExternalObservedContent } from './ExternalObservedContent';
import { ExternalObservedImages } from './ExternalObservedImages';
import { externalObservedText } from './externalObservedText';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { BotHandoffDialog } from '@/components/sections/bots/BotHandoffDialog';
import { ExternalExportForm } from './ThreadExportForm';
import { ThreadRememberForm } from './ThreadRememberForm';
import { ComposerRecipientPicker } from './ComposerRecipientPicker';
import { ComposerDirectedInput } from './ComposerDirectedInput';
import { ThreadHandoffForm } from './ThreadHandoffForm';
import type { ComposerWorkflowRecipient } from './composerWorkflowState';
import { ExternalScheduleForm } from './ExternalScheduleForm';

function attachNativeTerminal(c: ExternalConversationRecord, handoff: string) {
  const owner = c.executionSource?.resource_owner;
  const session = owner?.kind === 'managed_host' ? encodeManagedTerminalRef({ resourceOwner: owner, sessionId: handoff }) : handoff;
  attachProcessTerminal(c.cwd, session, c.title, owner);
}

const inputConfirmed = (turn: ExternalTurn): boolean =>
  !turn.steering || ['appended', 'queued', 'handled'].includes(turn.steering.state);
const Item = React.memo(function Item({
  item,
  active,
  expanded = false,
  openFile,
  conversationId,
  title,
  draftKey,
  readAttachment,
  readAttachmentPreview,
}: {
  readAttachment(ref: string, signal: AbortSignal): Promise<Blob>;
  readAttachmentPreview?: (ref: string, signal: AbortSignal) => Promise<Blob | null>;
  item: ExternalItem;
  conversationId: string;
  title: string;
  draftKey?: string;
  active: boolean;
  expanded?: boolean;
  openFile(file: ParsedFileReference): void;
}) {
  const { t } = useI18n();
  const body = externalObservedText(item);
  const streaming = active && !item.complete;
  const captureTool = React.useCallback(() => {
    const tool = item.tool!;
    return { ...externalReplyReference(conversationId, title, [item],
      [tool.name, tool.command, item.text || externalToolText(tool.output)].filter(Boolean).join('\n\n')), title: tool.name };
  }, [conversationId, title, item]);
  const toolTarget = useChatQuoteObject(item.tool ? captureTool : undefined);
  const source = { kind: 'external' as const, conversationId, turnId: item.turnId, itemIds: [item.id] };
  const attachments = <ThreadAttachments attachments={item.attachments} read={readAttachment} readPreview={readAttachmentPreview}
    external={{ source, quote: draftKey ? reference => insertDraftMarker(draftKey, referenceMarkerObject(reference)) : undefined }} />;
  if (item.kind === 'reasoning')
    return (
      <ChatThinkingBlock
        content={{ type: 'thinking', thinking: item.text }}
        messageId={item.id}
        streaming={active && !item.complete}
        label={t('chat.context.thinking')}
      />
    );
  if (item.senderThreadId)
    return (
      <ChatAgentMessageBubble
        id={item.id}
        kind={item.kind === 'notice' ? 'message' : 'task'}
        senderThreadId={item.senderThreadId}
        text={item.text}
        attachments={attachments}
      >
        <ChatTextSource entryId={item.id} text={item.text} offset={0}>
          <MarkdownRenderer content={item.text} messageId={item.id} variant="assistant" />
        </ChatTextSource>
      </ChatAgentMessageBubble>
    );
  if (item.kind === 'tool' && item.tool) return <div ref={toolTarget} data-chat-quote-object data-conversation-entry-id={item.id}>
    <ExternalToolStep item={item} expanded={expanded} openFile={openFile}
      media={<>{item.images?.length ? <ExternalObservedImages item={item} /> : null}{attachments}</>} />
  </div>;
  const references = item.kind === 'user' && (item.contentReferences?.length || item.contentReferenceOccurrences?.length);
  return (
    <div
      data-conversation-entry-id={item.id}
      data-conversation-user-message={item.kind === 'user' ? '' : undefined}
      className={item.kind === 'user' ? 'ml-auto w-fit max-w-full rounded-xl bg-[var(--chat-user-message-bg)] px-4 py-3 text-[var(--chat-user-message)]' : 'py-2'}
    >
      {!references && item.images?.length ? <ExternalObservedImages item={item} /> : null}
      {references ? <ChatUserReferences message={{ role: 'user', timestamp: 0,
        content: [{ type: 'text', text: item.text }, ...(item.images ?? []).map(image => ({ type: 'image' as const, ...image }))], contentReferences: item.contentReferences,
        contentReferenceOccurrences: item.contentReferenceOccurrences, fileAttachments: item.attachments, attachmentImageReferences: item.attachmentImageReferences }} messageId={item.id} plain={false} readAttachment={readAttachment} /> :
        <ChatTextSource entryId={item.id} text={body} offset={0} role={item.kind} streaming={streaming}>
          <MarkdownRenderer content={body} messageId={item.id} isStreaming={streaming && item.kind === 'assistant'}
            variant={item.kind === 'notice' ? 'tool' : 'assistant'} openFileLink={item.kind === 'assistant' ? openFile : undefined} />
        </ChatTextSource>}
      <ExternalObservedContent blocks={item.blocks} openFile={openFile} />
      {attachments}
    </div>
  );
});
function TurnFooter({ turn, hasReply, canQuote }: { turn: ExternalTurn; hasReply: boolean; canQuote: boolean }) {
  const { t } = useI18n();
  const usage = turn.usage;
  const input = usage?.input,
    cached = usage?.cachedInput ?? 0,
    created = usage?.cacheCreated ?? 0;
  const denominator =
    input === undefined || usage?.inputIncludesCache === undefined
      ? undefined
      : input + (usage.inputIncludesCache ? 0 : cached + created);
  const rate =
    cached > 0 && denominator && cached <= denominator
      ? `${((cached / denominator) * 100).toFixed(1)}%`
      : undefined;
  return (
    <div className="mb-6 mt-3 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 typography-micro text-muted-foreground">
      <div className="flex items-center gap-2">
        {hasReply && <><ChatMoreButton action="copyTurn" />{canQuote && <ChatMoreButton action="quoteTurn" />}<ChatMoreButton /></>}
        {!turn.recordedOnly && <span>{t(`external.status.${turn.status}`)}</span>}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 tabular-nums">
        {usage?.scope === 'conversation' && <span>{t('external.conversationUsage')}</span>}
        {usage?.scope === 'last_request' && <span>{t('external.lastRequest')}</span>}
        {input !== undefined && <span>↓ {input.toLocaleString()}</span>}
        {usage?.output !== undefined && <span>↑ {usage.output.toLocaleString()}</span>}
        {cached > 0 && (
          <span>
            {t('external.cached')} {cached.toLocaleString()}
          </span>
        )}
        {created > 0 && (
          <span>
            {t('external.cacheCreated')} {created.toLocaleString()}
          </span>
        )}
        {rate && (
          <span>
            {t('external.cacheRate')} {rate}
          </span>
        )}
      </div>
    </div>
  );
}
function projectExternalMessages(items: ExternalItem[], receipts: ExternalTurn[], activeTurn: string | undefined,
  mode: import('@/stores/useUIStore').ChatRenderMode, collapseWork: boolean, showThinking: boolean) {
  const receiptsById = new Map(receipts.map(turn => [turn.id, turn]));
  const groups: ExternalItem[][] = [];
  const turns = new Map<string, ExternalItem[]>();
  for (const item of items) {
    const entries = turns.get(item.turnId) ?? [];
    entries.push(item);
    turns.set(item.turnId, entries);
  }
  const work = new Map<string, Set<ExternalItem>>();
  if (collapseWork) for (const [id, turn] of turns) {
    const receipt = receiptsById.get(id);
    if (id === activeTurn || receipt?.status !== 'completed' || receipt.steering || receipt.consumedByTurnId) continue;
    const steps = completedWorkSteps(turn, (item): WorkPartRole => {
      if (item.senderThreadId || item.attachments?.length || item.images?.length) return item.kind === 'tool' ? 'kept-tool' : 'keep';
      if (item.kind === 'assistant') return item.text.trim() ? item.phase ?? 'reply' : 'keep';
      if (item.kind === 'tool') return 'tool';
      return ((item.kind === 'reasoning' && showThinking) || item.kind === 'plan') && item.text.trim() ? 'step' : 'keep';
    }, item => item.responseId);
    if (steps.size) work.set(id, steps);
  }
  // Sort inside each turn's original slots. A steering input can have its
  // own receipt between two pieces of the same completed response.
  let ordered = items;
  if (mode === 'sorted') {
    const sortedTurns = new Map([...turns].map(([id, turn]) => [id, {
      index: 0, items: work.has(id) ? turn : [
        ...turn.filter(i => i.kind === 'user'),
        ...turn.filter(i => i.kind !== 'user' && i.kind !== 'assistant'),
        ...turn.filter(i => i.kind === 'assistant'),
      ],
    }]));
    ordered = items.map(item => {
      const turn = sortedTurns.get(item.turnId)!;
      return turn.items[turn.index++]!;
    });
  }
  for (const item of ordered) {
    const category = item.tool?.category;
    const last = groups.at(-1);
    const previous = last?.[0];
    const sameStep = previous && work.get(previous.turnId)?.has(previous) === work.get(item.turnId)?.has(item);
    if ((category === 'read' || category === 'search') && previous?.turnId === item.turnId && sameStep &&
        item.tool?.status === 'completed' && previous.tool?.status === 'completed' && !item.images?.length && !item.attachments?.length &&
        !previous.images?.length && !previous.attachments?.length &&
        previous.tool.category === category) last!.push(item);
    else groups.push([item]);
  }
  // Supplements can interleave their own input receipt with one real turn's
  // output. Its completion belongs after the last group, not every boundary.
  const lastGroupByTurn = new Map(groups.map((group, index) => [group[0]!.turnId, index]));
  return { groups, turns, work, receiptsById, lastGroupByTurn };
}

function Messages({ sessionId, items, activeTurn, openFile, receipts, replyHeader, readAttachment, readAttachmentPreview, forkReply, harness,
  conversationId, title, draftKey, header, history, bindViewport, onAtEnd, menu }: {
  sessionId: string;
  readAttachment(ref: string, signal: AbortSignal): Promise<Blob>;
  readAttachmentPreview?: (ref: string, signal: AbortSignal) => Promise<Blob | null>;
  items: ExternalItem[];
  activeTurn?: string;
  openFile(file: ParsedFileReference): void;
  receipts: ExternalTurn[];
  replyHeader(execution: ExternalTurn['execution']): React.ReactNode;
  harness: ExternalHarness;
  forkReply?: (id: string) => void;
  conversationId: string;
  title: string;
  draftKey?: string;
  header?: React.ReactNode;
  history: TimelineEarlierHistory;
  bindViewport(element: HTMLElement | null): void;
  onAtEnd(atEnd: boolean): void;
  menu: Pick<ExternalChatMenuOwner, 'openThread' | 'fileTarget' | 'renderHandoff' | 'renderRemember'>;
}) {
  const mode = useUIStore(state => state.chatRenderMode);
  const collapseWork = useUIStore(state => state.collapseCompletedWork);
  const showThinking = useUIStore(state => state.showReasoningTraces);
  const showNavigator = useUIStore(state => state.promptNavigatorEnabled && !state.isMobile);
  const choices = React.useMemo(() => completedWorkDisclosure(sessionId), [sessionId]);
  const [disclosure, updateDisclosure] = React.useReducer(value => value + 1, 0);
  const list = React.useRef<LegendListRef>(null);
  const loaded = React.useRef(false);
  const { recordHistoryScroll, scheduleHistoryPrefetch } = useTimelineHistoryPrefetch(list, loaded, history);
  const scrollNode = React.useRef<HTMLElement | null>(null);
  const navigator = React.useRef<ChatTurnNavigatorHandle>(null);
  const viewport = React.useCallback((element: HTMLElement | { getScrollableNode(): HTMLElement | null } | null) => {
    scrollNode.current = element && 'getScrollableNode' in element ? element.getScrollableNode() : element;
    bindViewport(scrollNode.current);
  }, [bindViewport]);
  const projectTool = React.useMemo(() => createExternalToolProjector(harness), [harness, sessionId]);
  const visibleItems = React.useMemo(() => items.map(projectTool), [items, projectTool]);
  const { groups, turns, work, receiptsById, lastGroupByTurn } = React.useMemo(() =>
    projectExternalMessages(visibleItems, receipts, activeTurn, mode, collapseWork, showThinking), [visibleItems, receipts, activeTurn, mode, collapseWork, showThinking]);
  const rows = React.useMemo(() => {
    const shownReplies = new Set<string>(), shownWork = new Set<string>();
    return groups.flatMap((group, index) => {
      const first = group[0]!;
      const startsReply = first.kind !== 'user' && !shownReplies.has(first.turnId);
      if (startsReply) shownReplies.add(first.turnId);
      const receipt = receiptsById.get(first.turnId);
      const step = work.get(first.turnId)?.has(first);
      const showButton = Boolean(step && !shownWork.has(first.turnId));
      if (showButton) shownWork.add(first.turnId);
      const expanded = choices.isOpen('work:' + first.turnId);
      const ended = receipt && !receipt.consumedByTurnId && !receipt.steering &&
        ['completed', 'failed', 'cancelled', 'interrupted'].includes(receipt.status) && lastGroupByTurn.get(receipt.id) === index;
      const visible = (!step || expanded) && (first.kind !== 'reasoning' || showThinking);
      return startsReply || showButton || visible || ended
        ? [{ id: first.id, group, startsReply, showButton, expanded, visible, receipt, ended }]
        : [];
    });
  // The disclosure cache retains choices across virtual row unmounts.
  }, [groups, work, receiptsById, lastGroupByTurn, choices, disclosure, showThinking]);
  React.useEffect(() => { scheduleHistoryPrefetch(); }, [rows, history, scheduleHistoryPrefetch]);
  const navigation = React.useMemo(() => {
    const firstRows = new Map<string, number>();
    for (const [index, row] of rows.entries()) if (!firstRows.has(row.group[0]!.turnId)) firstRows.set(row.group[0]!.turnId, index);
    const runs = [...firstRows].filter(([runId]) => !receiptsById.get(runId)?.consumedByTurnId)
      .map(([runId, row]) => ({ runId, firstItemId: rows[row]!.id, lastItemId: turns.get(runId)?.at(-1)?.id ?? null }));
    return { firstRows, runs };
  }, [rows, receiptsById, turns]);
  const readPreview = React.useCallback(async (turnId: string) =>
    turns.get(turnId)?.find(item => item.kind === 'user')?.text ?? receiptsById.get(turnId)?.inputPreview ?? '', [turns, receiptsById]);
  const itemTurns = React.useMemo(() => new Map(visibleItems.map(item => [item.id, item.turnId])), [visibleItems]);
  const replyMenu = (turnId: string) => {
    const receipt = receiptsById.get(turnId);
    const passages = (turns.get(turnId) ?? []).flatMap(item => {
      if (item.kind !== 'assistant' || work.get(turnId)?.has(item)) return [];
      const text = externalObservedText(item);
      return text.trim() ? [{ entryId: item.id, start: 0, text }] : [];
    });
    const fork = receipt && !receipt.consumedByTurnId && !receipt.steering && !activeTurn && forkReply &&
      ['completed', 'failed', 'cancelled'].includes(receipt.status) &&
      (receipt.forkCheckpoint || harness === 'codex' && receipt.nativeId) ? () => forkReply(receipt.id) : undefined;
    return { passages, text: passages.map(passage => passage.text).join('\n\n'), fork };
  };
  const render = ({ item: row }: { item: typeof rows[number] }) => {
    const { group, startsReply, showButton, expanded, visible, receipt, ended } = row;
    const first = group[0]!;
    const turn = turns.get(first.turnId) ?? [];
    const item = (value: ExternalItem) => <Item readAttachment={readAttachment} readAttachmentPreview={readAttachmentPreview}
      item={value} openFile={openFile} active={value.turnId === activeTurn} expanded={mode === 'live'}
      draftKey={draftKey} conversationId={conversationId} title={title} />;
    const category = first.tool?.category;
    return <div className="chat-input-column py-0.5" data-turn-id={first.turnId}>
      {startsReply && replyHeader(receipt?.execution)}
      {showButton && receipt && <WorkProcessHeading active={false} count={work.get(first.turnId)?.size ?? 0}
        expanded={expanded} durationMs={receipt.updatedAt - receipt.createdAt}
        onToggle={() => { choices.setOpen('work:' + first.turnId, !expanded); updateDisclosure(); }} />}
      {visible && (group.length > 1 ? <ChatExploreSteps id={first.id} name={category === 'read' ? 'file_read' : 'file_search'}
        count={group.length} initiallyExpanded={mode === 'live'}>
        {group.map(value => <React.Fragment key={value.id}>{item(value)}</React.Fragment>)}
      </ChatExploreSteps> : item(first))}
      {ended && receipt && <>
        <ObservedFileSummary changes={turn.filter(item => item.tool?.status !== 'failed' && item.tool?.status !== 'running')
          .map(item => ({ id: item.id, files: projectExternalFileChanges(item.blocks ?? []) }))}
          onOpen={path => openFile({ path })} />
        <TurnFooter turn={receipt} hasReply={Boolean(replyMenu(first.turnId).text)} canQuote={Boolean(draftKey)} />
        {receipt.error && <p role="alert" className="whitespace-pre-wrap break-words text-sm text-destructive">{receipt.error}</p>}
      </>}
    </div>;
  };
  return <ChatContextMenu sessionId={sessionId} external={{ ...menu, id: conversationId, title, draftKey, readAttachment,
    turn: replyMenu, itemTurn: id => itemTurns.get(id) }}>
    <div className="conversation-timeline-surface relative isolate flex min-h-0 flex-1">
    {showNavigator && navigation.runs.length > 1 && <ChatTurnNavigator ref={navigator} runs={navigation.runs} agentName={title}
      initialRunId={navigation.runs.at(-1)?.runId} readPreview={readPreview} onSelect={run => {
        const index = navigation.firstRows.get(run.runId);
        if (index !== undefined) void list.current?.scrollToIndex({ index, viewOffset: 16, animated: false });
      }} />}
    <LegendList ref={list} refScrollView={viewport} data={rows} dataKey={sessionId} keyExtractor={row => row.id}
      className="min-h-0 min-w-0 flex-1 overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      contentContainerClassName="py-6" estimatedItemSize={98} initialScrollAtEnd
      maintainScrollAtEnd maintainScrollAtEndThreshold={0.1} maintainVisibleContentPosition={{ data: true, size: true }}
      ListHeaderComponent={<>{header}{history.error && <ChatHistoryRetry retry={() => void history.load(true)} />}</>}
      onLoad={() => { loaded.current = true; scheduleHistoryPrefetch(); }}
      onMetricsChange={scheduleHistoryPrefetch}
      onFirstVisibleItemChanged={({ index }) => {
        const turnId = rows[index]?.group[0]?.turnId;
        if (turnId) navigator.current?.setVisibleRun(turnId);
      }}
      onScroll={({ nativeEvent }) => {
        recordHistoryScroll(nativeEvent.contentOffset.y);
        scheduleHistoryPrefetch();
        const node = scrollNode.current;
        if (node) onAtEnd(node.scrollHeight - node.scrollTop - node.clientHeight < 80);
      }} renderItem={render} tabIndex={0} />
    </div>
  </ChatContextMenu>;
}
export function ExternalConversationView({ id, readOnly = false, turnId }: { id: string; readOnly?: boolean; turnId?: string }) {
  const host = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  return <ExternalConversationSession key={`${host}:${id}:${turnId ?? ''}`} id={id} host={host} readOnly={readOnly || !!turnId} turnId={turnId} />;
}
function ExternalConversationSession({ id, host, readOnly, turnId }: { id: string; host: number; readOnly: boolean; turnId?: string }) {
  const { t } = useI18n();
  const { threads, bots } = React.useContext(RuntimeAPIContext) ?? {};
  const followUpBehavior = useMessageQueueStore(state => state.followUpBehavior);
  const mobileComposer = useUIStore(state => state.isMobile);
  const mobile = useMobilePages();
  const submitMode = React.useRef<'boundary' | 'next_run' | undefined>(undefined);
  const snapshotPublisher = React.useRef({}).current;
  const api = React.useMemo(() => createExternalAgentsHttpAPI(host), [host]);
  const forkKeys = React.useRef(new Map<string, string>());
  const terminalKeys = React.useRef(new Map<'resume' | 'copy', string>());
  const forking = React.useRef(false);
  const settings = useExternalAgents();
  const [snapshot, setSnapshot] = React.useState<ExternalConversationSnapshot>();
  const [error, setError] = React.useState('');
  const [pending, setPending] = React.useState(false);
  const [failure, setFailure] = React.useState<unknown>();
  const [connecting, setConnecting] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);
  const cancellation = React.useRef<Promise<void> | undefined>(undefined);
  const connectionVersion = React.useRef(0);
  const connection = React.useRef<{ cancelled: boolean; promise: Promise<ExternalConversationSnapshot | undefined> } | undefined>(undefined);
  const [terminating, setTerminating] = React.useState(false);
  const acting = React.useRef(false);
  const terminatingRef = React.useRef(false);
  const refreshView = React.useRef<() => Promise<void>>(async () => {});
  const mounted = React.useRef(true);
  React.useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const isCurrent = () => mounted.current && host === getRuntimeEndpointGeneration();
  const forkReply = async (turn: string) => {
    if (forking.current || !isCurrent()) return;
    forking.current = true;
    const key = forkKeys.current.get(turn) ?? crypto.randomUUID();
    forkKeys.current.set(turn, key);
    try {
      const copy = await api.forkConversation(id, turn, key);
      forkKeys.current.delete(turn);
      if (isCurrent()) await openExternalConversationFromNavigation(copy.id);
    } catch (error) {
      if (isCurrent()) toast.error(error instanceof Error ? error.message : String(error));
    } finally { forking.current = false; }
  };
  const openNativeTerminal = async (mode: 'resume' | 'copy') => {
    const key = terminalKeys.current.get(mode) ?? crypto.randomUUID();
    terminalKeys.current.set(mode, key);
    const result = await api.openNativeTerminal(id, key, mode);
    terminalKeys.current.delete(mode);
    if (!isCurrent()) return;
    if (result.id !== id) await openExternalConversationFromNavigation(result.id);
    if (host === getRuntimeEndpointGeneration())
      attachProcessTerminal(result.cwd, result.sessionId, snapshot?.conversation.title, decodeManagedTerminalRef(result.sessionId)?.resourceOwner);
  };
  React.useEffect(() => { if (snapshot) useExternalAgentStore.getState().setSnapshot(snapshot, host, snapshotPublisher); }, [snapshot, host, snapshotPublisher]);
  React.useEffect(() => () => useExternalAgentStore.getState().clearSnapshot(id, host, snapshotPublisher), [id, host, snapshotPublisher]);
  const ensureConnected = (force: boolean | 'models' = false): Promise<ExternalConversationSnapshot | undefined> => {
    if (connection.current) return connection.current.promise;
    if (force === true && snapshot?.connected && snapshot.capabilities?.resume === false) return Promise.reject(new ExternalAgentError('resume_unsupported', t('external.reconnectUnsupported')));
    if (!force && snapshot?.connected && snapshot.capabilitiesSource !== 'cached') return Promise.resolve(snapshot);
    if (!isCurrent() || readOnly || force === true && snapshot?.turns.some(turn => ['queued', 'preparing', 'running', 'waiting_user', 'stopping'].includes(turn.status))) return Promise.resolve(undefined);
    const token = { cancelled: false, promise: Promise.resolve(undefined) as Promise<ExternalConversationSnapshot | undefined> };
    connection.current = token; connectionVersion.current++; setConnecting(true); setFailure(undefined);
    token.promise = (async () => {
      if (force === true) await api.disconnect(id);
      if (!isCurrent() || token.cancelled) return;
      await api.connect(id);
      if (!isCurrent() || token.cancelled) return;
      const value = await api.read(id);
      if (!isCurrent() || token.cancelled) return;
      setSnapshot(value); return value;
    })().catch(error => { if (isCurrent() && !token.cancelled) { setFailure(error); throw error; } return undefined; }).finally(() => {
      if (connection.current === token) { connection.current = undefined; connectionVersion.current++; if (isCurrent()) setConnecting(false); }
    });
    return token.promise;
  };
  const cancelConnection = (): Promise<void> => {
    if (cancellation.current) return cancellation.current;
    if (!isCurrent()) return Promise.resolve();
    setCancelling(true); const token = connection.current; if (token) token.cancelled = true;
    connectionVersion.current++;
    const work = (async () => {
      try {
        await api.disconnect(id);
        if (!isCurrent()) return;
        if (connection.current === token) connection.current = undefined;
        setConnecting(false); setFailure(undefined); await refreshView.current();
      } catch (error) { if (isCurrent()) setFailure(error); }
      finally { cancellation.current = undefined; connectionVersion.current++; if (isCurrent()) setCancelling(false); }
    })();
    cancellation.current = work; return work;
  };
  const [details, setDetails] = React.useState(false);
  const [history, setHistory] = React.useState<Omit<TimelineEarlierHistory, 'available' | 'load'> & { items: ExternalItem[]; previous?: number | null }>(
    { items: [], loading: false, latencyMs: 0 });
  const historyRequest = React.useRef<AbortController | null>(null);
  const { items: earlier, previous } = history;
  React.useEffect(() => () => historyRequest.current?.abort(), []);
  const loadEarlier = React.useCallback(async (retry = false) => {
    if (previous == null || historyRequest.current || (history.error && !retry) || host !== getRuntimeEndpointGeneration()) return;
    const controller = new AbortController();
    historyRequest.current = controller;
    setHistory(old => ({ ...old, loading: true, error: undefined }));
    const started = performance.now();
    try {
      const page = await api.read(id, previous, controller.signal);
      if (!controller.signal.aborted && host === getRuntimeEndpointGeneration()) {
        setHistory(old => ({ items: [...page.items, ...old.items], loading: false, latencyMs: performance.now() - started,
          previous: page.previous === previous ? null : page.previous ?? null }));
      }
    } catch (cause) {
      if (!controller.signal.aborted && host === getRuntimeEndpointGeneration()) {
        setHistory(old => ({ ...old, loading: false, error: cause instanceof Error ? cause.message : String(cause) }));
      }
    } finally {
      historyRequest.current = null;
    }
  }, [api, history.error, host, id, previous]);
  const editor = React.useRef<ComposerEditorHandle | null>(null);
  const fileInput = React.useRef<HTMLInputElement>(null);
  const imageInput = React.useRef<HTMLInputElement>(null);
  const [atEnd, setAtEnd] = React.useState(true);
  const track = React.useRef<HTMLDivElement>(null);
  const [scrollElement, setScrollElement] = React.useState<HTMLElement | null>(null);
  const key = useThreadStore(() => externalComposerKey(host, id));
  const selectRecipient = (recipient?: ComposerWorkflowRecipient) => {
    if (host === getRuntimeEndpointGeneration()) useThreadDraftStore.getState().patch(key,
      current => ({ composerWorkflow: { ...current.composerWorkflow, recipient } }));
  };
  const draft = useThreadDraftStore((state) => state.drafts[key] ?? EMPTY_THREAD_DRAFT);
  React.useLayoutEffect(() => {
    if (!readOnly) useThreadDraftStore.getState().patch(key, {});
  }, [key, readOnly]);
  const patch = (value: Parameters<ReturnType<typeof useThreadDraftStore.getState>['patch']>[1]) =>
    useThreadDraftStore.getState().patch(key, value);
  React.useEffect(() => {
    const controller = new AbortController();
    let refreshing = false,
      dirty = false;
    let frame = 0;
    let current: ExternalConversationSnapshot | undefined;
    let events: ExternalObservation[] = [];
    const render = () => {
      frame = 0;
      if (!current || refreshing || controller.signal.aborted) return;
      const items = new Map(current.items.map((item) => [item.id, item]));
      for (const event of events) {
        if (event.epoch !== current.observationEpoch || event.revision <= current.observationRevision)
          continue;
        if (event.kind === 'native_activity') current = { ...current, nativeActivity: event.activity };
        else if (event.kind === 'item') items.set(event.item.id, event.item);
        else if (event.kind === 'text_delta' || event.kind === 'tool_delta') {
          const old = items.get(event.id);
          if (!old || old.turnId !== event.turnId) {
            void refresh();
            return;
          }
          if (event.kind === 'text_delta')
            items.set(event.id, {
              ...old,
              text: old.text + event.text,
              ...(event.complete === undefined ? {} : { complete: event.complete }),
            });
          else if (old.tool)
            items.set(event.id, {
              ...old,
              tool: { ...old.tool, [event.field]: String(old.tool[event.field] ?? '') + event.text },
            });
        }
        current = { ...current, observationRevision: event.revision };
      }
      events = [];
      current = { ...current, items: [...items.values()] };
      setSnapshot(current);
    };
    const refresh = async () => {
      dirty = true;
      if (refreshing) return;
      refreshing = true;
      try {
        while (dirty && !controller.signal.aborted) {
          dirty = false;
          const version = connectionVersion.current;
          const value = await api.read(id, undefined, controller.signal);
          if (version !== connectionVersion.current) { dirty = true; continue; }
          if (!controller.signal.aborted && host === getRuntimeEndpointGeneration()) {
            current = value;
            setSnapshot(value);
            setHistory(old => old.previous === undefined ? { ...old, previous: value.previous ?? null } : old);
            setError('');
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) setError(String(error));
      } finally {
        refreshing = false;
        if (events.length && current && !controller.signal.aborted && !frame)
          frame = requestAnimationFrame(render);
      }
    };
    refreshView.current = refresh;
    void refresh();
    void api
      .observe(
        id,
        (event) => {
          if (controller.signal.aborted || host !== getRuntimeEndpointGeneration()) return;
          if (event.kind === 'unavailable') {
            setError(event.message);
            return;
          }
          if (event.kind === 'refresh' || (current && event.epoch !== current.observationEpoch)) {
            void refresh();
            return;
          }
          events.push(event);
          if (!frame) frame = requestAnimationFrame(render);
        },
        controller.signal,
      )
      .catch((error) => {
        if (!controller.signal.aborted) setError(String(error));
      });
    return () => {
      controller.abort();
      cancelAnimationFrame(frame);
      refreshView.current = async () => {};
    };
  }, [api, id, host]);
  const findTurnInHistory = !!(turnId && snapshot && previous != null && snapshot.turns.at(-1)?.id !== turnId
    && !earlier.some(item => item.turnId === turnId) && !snapshot.items.some(item => item.turnId === turnId));
  React.useEffect(() => {
    if (findTurnInHistory && !history.loading && !history.error) void loadEarlier();
  }, [findTurnInHistory, history.loading, history.error, loadEarlier]);
  const activityCursor = snapshot?.conversation.activityCursor ?? 0;
  const readCursor = snapshot?.conversation.readCursor ?? 0;
  React.useEffect(() => {
    if (readOnly || !atEnd || activityCursor <= readCursor) return;
    const controller = new AbortController();
    const acknowledge = () => {
      if (document.visibilityState === 'hidden') return;
      void api.markRead(id, activityCursor, controller.signal).catch(() => {});
    };
    acknowledge();
    document.addEventListener('visibilitychange', acknowledge);
    return () => { controller.abort(); document.removeEventListener('visibilitychange', acknowledge); };
  }, [api, id, atEnd, readOnly, activityCursor, readCursor]);
  React.useEffect(() => {
    if (!draft.externalInput) return;
    const receipt = snapshot?.turns.find(turn => turn.key === draft.externalInput!.key);
    if (!receipt) return;
    if (receipt.steering?.state === 'rejected') {
      setFailure(new ExternalAgentError('steering_rejected', receipt.steering.error ?? t('external.steeringRejected')));
      useThreadDraftStore.getState().patch(key, { externalInput: undefined, externalInputOptions: undefined, externalInputSnapshot: undefined });
      return;
    }
    if (!inputConfirmed(receipt)) return;
    useThreadDraftStore.getState().patch(key, current => ({ externalInput: undefined, externalInputOptions: undefined, externalInputSnapshot: undefined,
      ...acknowledgeDraftMarkers(current, draft.externalInputSnapshot?.editorText ?? draft.externalInput!.text, draft.externalInputSnapshot?.markerObjectIds, draft.externalInputSnapshot?.markerOccurrenceIds, draft.externalInputSnapshot),
    }));
  }, [snapshot?.turns, draft.externalInput, draft.externalInputSnapshot, key, t]);
  const act = async (operation: () => Promise<unknown>, refresh = false) => {
    if (acting.current || !isCurrent()) return;
    acting.current = true;
    setPending(true); setError(''); setFailure(undefined);
    try {
      await operation();
      if (refresh && isCurrent()) await refreshView.current();
    } catch (error) {
      if (isCurrent()) setFailure(error);
    } finally {
      acting.current = false;
      if (isCurrent()) setPending(false);
    }
  };
  const sendPreparedInput = async (request: NonNullable<typeof draft.externalInput>, delivery: ExternalSendOptions | undefined,
    captured: typeof draft.externalInputSnapshot) => {
    try {
      const receipt = delivery ? await api.send(id, request.key, request, delivery) : await api.send(id, request.key, request);
      if (!isCurrent()) return;
      if (receipt.steering?.state === 'rejected') throw new ExternalAgentError('steering_rejected', receipt.steering.error ?? t('external.steeringRejected'));
      if (!inputConfirmed(receipt)) { await refreshView.current(); return; }
    } catch (error) {
      if (isCurrent() && error instanceof ExternalAgentError && error.status >= 400 && error.status < 500
        && error.code !== 'host_changed' && error.code !== 'input_changed')
        patch({ externalInput: undefined, externalInputOptions: undefined, externalInputSnapshot: undefined });
      throw error;
    }
    if (!isCurrent()) return;
    const current = useThreadDraftStore.getState().drafts[key];
    patch({ ...(current ? acknowledgeDraftMarkers(current, captured?.editorText ?? request.text, captured?.markerObjectIds, captured?.markerOccurrenceIds, captured) : {}),
      externalInput: undefined, externalInputOptions: undefined, externalInputSnapshot: undefined });
    if (scrollElement) scrollElement.scrollTop = scrollElement.scrollHeight;
    setAtEnd(true);
    await useExternalAgentStore.getState().refresh();
  };
  const insertImageReference = (number: number) => {
    const object = useThreadDraftStore.getState().drafts[key]?.markerObjects?.find(object => object.kind === 'image' && object.number === number);
    if (object) void insertDraftMarker(key, object);
  };
  const addFiles = (files: File[]) => {
    if (!isCurrent() || acting.current || draft.externalInput) return;
    if (files.some(file => !externalAttachmentSupported(snapshot?.capabilities ?? (snapshot ? settings?.capabilityCache?.[snapshot.conversation.configurationId]?.capabilities : undefined), file))) { setFailure(new Error(t('external.filesUnsupported'))); return; }
    selectThreadFiles(key, files);
  };
  const consumedTurnId = turnId ? snapshot?.turns.find(turn => turn.id === turnId)?.consumedByTurnId : undefined;
  const recentItems = snapshot?.items;
  const messages = React.useMemo(() => [...new Map([...earlier, ...(recentItems ?? [])].map(item => [item.id, item])).values()]
    .filter(item => !turnId || item.turnId === turnId || item.turnId === consumedTurnId), [earlier, recentItems, turnId, consumedTurnId]);
  const keepLive = !turnId && Boolean(snapshot?.conversation.activeTurn);
  React.useEffect(() => keepLive ? retainParkingObservations(host) : undefined, [host, keepLive]);
  const workRoot = snapshot?.conversation.executionSource?.live_root?.canonicalRoot ?? snapshot?.conversation.cwd;
  const workOwner = snapshot?.conversation.executionSource?.resource_owner;
  const workWorkspace = snapshot?.conversation.workspaceId;
  const resolveFile = React.useCallback((file: ParsedFileReference): ChatFileResource | undefined => {
    if (!workRoot || file.path.includes('://')) return;
    const path = /^(?:[A-Za-z]:[\\/]|[\\/])/.test(file.path) ? file.path : `${workRoot}/${file.path}`;
    const resourceId = resourceIdFromWorkspacePath(workRoot, path);
    if (!resourceId || resourceId.split('/').includes('..')) return;
    if (workWorkspace) return { path: workspacePathFromResourceId(workRoot, resourceId), directory: workRoot,
      location: { resourceOwner: workOwner ?? { kind: 'local' }, root: workRoot, workspaceId: workWorkspace },
      resource: { workspaceId: workWorkspace, resourceId } };
    if (workOwner?.kind !== 'managed_host') return { path, directory: workRoot };
  }, [workRoot, workWorkspace, workOwner]);
  const openFile = React.useCallback((file: ParsedFileReference) => {
    const target = resolveFile(file);
    if (!target) { toast.error(t('external.fileUnavailable')); return; }
    const position = { ...(file.line ? { line: file.line } : {}), ...(file.column ? { column: file.column } : {}) };
    const { path, directory, location, resource } = target;
    if (location && resource) {
      if (mobile) {
        mobile.openDocument({ path, directory, ...position, resource: { location, resourceId: resource.resourceId, ...position } });
      } else {
        revealResourceInEditor({ workspaceId: resource.workspaceId, workspaceRoot: directory, resourceId: resource.resourceId, resourceOwner: location.resourceOwner, ...position });
      }
    } else if (!openFileInMainEditor(directory, path, position)) {
      toast.error(t('external.fileUnavailable'));
    }
  }, [resolveFile, mobile, t]);
  const fileMenuTarget = (element: HTMLElement): ChatFileTarget | undefined => {
    const link = element.getAttribute('data-varin-history-file');
    const path = element.getAttribute('data-varin-file-path');
    const file = link ? parseFileLink(link) : path ? { path } : undefined;
    const target = file && resolveFile(file);
    if (!file || !target) return undefined;
    const { location, resource } = target;
    const runtimeKey = getRuntimeKey();
    return { path: target.path, directory: target.directory, runtimeKey, open: () => openFile(file), resolve: async () => target,
      desktopPath: workOwner?.kind !== 'managed_host' && !snapshot?.conversation.nativeWorkspace &&
        (!snapshot?.conversation.executionSource || snapshot.conversation.executionSource.mode === 'live_root'),
      quote: !readOnly && location && resource ? async () => {
        const insertion = beginContentReferenceInsertion(key);
        try {
          const ref = `file-selection:${crypto.randomUUID()}`;
          const data = await readResourceAsset(location, resource.resourceId, { kind: 'raw' });
          if (runtimeKey !== getRuntimeKey()) return;
          const filename = target.path.split(/[\\/]/u).at(-1) ?? resource.resourceId;
          const attachment = await api.uploadAttachment(id, { key: ref, filename, mimeType: data.type, data });
          insertion.add({ ref, title: attachment.filename, attachment: { ref: attachment.ref },
            source: { kind: 'external', conversationId: id } });
        } finally { insertion.dispose(); }
      } : undefined };
  };
  if (!snapshot)
    return (
      <p role="status" className="p-6 text-muted-foreground">
        {error || t('common.loading')}
      </p>
    );
  const c = snapshot.conversation,
    activeTurn = c.activeTurn,
    active = snapshot.turns.find((v) => v.id === activeTurn);
  const lastPlan = snapshot.items.filter(item => item.kind === 'plan').at(-1);
  const last = snapshot.turns.filter(turn => !turn.steering && !turn.consumedByTurnId).at(-1),
    queued = snapshot.turns.filter((v) => v.status === 'queued' && !v.steering);
  const capabilities = snapshot.capabilities ?? settings?.capabilityCache?.[c.configurationId]?.capabilities;
  const capabilitiesSource = snapshot.capabilities ? snapshot.capabilitiesSource ?? (snapshot.connected ? 'live' : 'cached') : capabilities ? 'cached' : undefined;
  const canSteer = Boolean(snapshot.connected && capabilitiesSource === 'live' && capabilities?.steering && active && !active.control && ['running', 'waiting_user'].includes(active.status));
  const deliveryMode = canSteer && followUpBehavior !== 'queue' ? 'steer' : 'next_turn';
  const model = draft.externalModels?.[c.configurationId] ?? '';
  const unresolvedInput = Boolean(draft.externalInput && !pending);
  const options = draft.externalOptions?.[c.configurationId] ?? {};
  const choice = { model, ...options };
  const changeChoice = (value: import('./externalSessionChoice').ExternalSessionChoice) => patch({
    externalModels: { ...draft.externalModels, [c.configurationId]: value.model ?? '' },
    externalOptions: { ...draft.externalOptions, [c.configurationId]: { thinking: value.thinking, mode: value.mode, config: value.config } },
  });
  const errorText = failure instanceof Error ? failure.message : failure ? String(failure) : error;
  const agent = c.executionSource?.resource_owner.kind === 'managed_host' ? undefined
    : settings?.agents.find(agent => agent.id === c.configurationId && agent.harness === c.harness);
  const profileId = c.profileId ?? agent?.profileId ?? c.configurationId;
  const profile = settings?.profiles?.find(profile => profile.id === profileId && profile.harness === c.harness);
  const agentName = profile?.name ?? (c.harness === 'acp' ? agent?.name ?? t('external.agent') : {
    codex: 'Codex', claude: 'Claude Code', pi: 'Pi',
  }[c.harness]);
  const replyHeader = (execution: ExternalTurn['execution']) => {
    const { model, modelName, thinking, thinkingName } = execution ?? {};
    const level = thinking === 'none' ? 'off' : thinking;
    const knownLevel = THINKING_LEVELS.find(value => value === level);
    const effort = thinkingName ?? (knownLevel ? t(`settings.agents.thinking.${knownLevel}`) : thinking);
    return (
      <header className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 typography-meta text-muted-foreground">
        <span className="flex min-w-0 items-center gap-2 font-medium text-foreground/85">
          <HarnessIcon harness={c.harness} profileId={profileId} className="size-3.5" />
          <span className="truncate" title={agentName}>{agentName}</span>
        </span>
        {model && <span className="min-w-0 truncate" title={model}>{modelName || model}</span>}
        {effort && <span className="flex min-w-0 items-center gap-1" title={`${t('chat.context.thinking')} · ${effort}`}>
          <Icon name="brain" className="size-3 shrink-0" />
          <span className="truncate">{effort}</span>
        </span>}
      </header>
    );
  };
  const controls = mobileComposer ? <HarnessSelector compact value={c.configurationId} harness={c.harness}
    onDetails={() => setDetails(true)} onChange={async next => {
      if (next === c.configurationId) return;
      try {
        const draft = await startThreadFromNavigation({ directory: workOwner?.kind === 'managed_host' ? undefined : c.cwd });
        if (host === getRuntimeEndpointGeneration()) useThreadDraftStore.getState().patch(draft, { harnessId: next });
      } catch (cause) { if (isCurrent()) setError(cause instanceof Error ? cause.message : String(cause)); }
    }} /> : <button type="button" title={t('external.details')} onClick={() => setDetails(true)}><HarnessSelector value={c.configurationId} harness={c.harness} /></button>;
  return (
    <section className="regular-chat-view relative flex h-full min-h-0 min-w-0 flex-col">
      <div ref={track} className="thread-conversation-layout relative flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <ToolDisclosureScope sessionId={JSON.stringify([threadHostKey(), 'external', id])}>
            <ImageReplyDraftContext.Provider value={readOnly ? null : key}>
              <Messages sessionId={JSON.stringify([threadHostKey(), 'external', id])}
                conversationId={id} title={c.title} draftKey={readOnly ? undefined : key} bindViewport={setScrollElement} onAtEnd={setAtEnd}
                readAttachment={(ref, signal) => api.readAttachment(id, ref, signal)}
                readAttachmentPreview={api.previewAttachment ? (ref, signal) => api.previewAttachment!(id, ref, signal) : undefined}
                items={messages} activeTurn={activeTurn} openFile={openFile} receipts={snapshot.turns} replyHeader={replyHeader}
                harness={c.harness} forkReply={!readOnly && c.nativeNamespace ? turn => void forkReply(turn) : undefined}
                menu={{
                  fileTarget: fileMenuTarget,
                  openThread: !readOnly ? async reference => {
                    const draft = await startThreadFromNavigation({ directory: workOwner?.kind === 'managed_host' ? undefined : c.cwd });
                    if (host === getRuntimeEndpointGeneration()) await insertDraftMarker(draft, referenceMarkerObject(reference));
                  } : undefined,
                  renderHandoff: !readOnly && threads && bots ? (selection, close) =>
                    <BotHandoffDialog onClose={close} external={{ draftKey: key, conversationId: id, title: c.title, initialText: draft.text, selection }} /> : undefined,
                  renderRemember: !readOnly && threads?.workflows ? (text, close) => <Dialog open onOpenChange={open => { if (!open) close(); }}>
                    <DialogContent><DialogHeader><DialogTitle>{t('chat.context.extract')}</DialogTitle></DialogHeader>
                      <ThreadRememberForm api={threads} identity={{ runtime: 'external', id }} draftKey={key} initialText={text} replaceInitialText />
                    </DialogContent>
                  </Dialog> : undefined,
                }}
                history={{ available: !turnId && previous != null, loading: history.loading, error: history.error,
                  latencyMs: history.latencyMs, load: loadEarlier }}
                header={turnId ? <div className="chat-input-column space-y-2">
                  <p role="status">{t('arrangements.externalTurn', { turn: turnId, state: externalFollowupState(snapshot.turns.find(turn => turn.id === turnId)?.status ?? '', t) })}</p>
                  {!findTurnInHistory && !messages.length && <p>{t('arrangements.externalTurnEmpty', { turn: turnId })}</p>}
                </div> : undefined} />
            </ImageReplyDraftContext.Provider>
          </ToolDisclosureScope>
          {!readOnly && (
            <div className="shrink-0 pb-4 pt-2">
              <div className="chat-input-column">
                {snapshot.interactions.map((request) => (
                  <ExternalInteractionForm
                    key={request.id}
                    request={request}
                    harness={c.harness}
                    pending={pending}
                    respond={(answer) => void act(() => api.respond(id, request.id, answer), true)}
                  />
                ))}
                {unresolvedInput && (
                  <div className="mb-3 typography-meta text-muted-foreground">
                    <p>{t('external.sendUnconfirmed')}</p>
                    <p className="line-clamp-2 whitespace-pre-wrap">{draft.externalInput!.text}</p>
                    <Button
                      variant="ghost"
                      disabled={pending || c.needsReview && draft.externalInputOptions?.mode !== 'steer'}
                      onClick={() =>
                        void act(async () => {
                          // A strict supplement retry reconciles its original receipt. Do not
                          // restart a connection or require a still-active target to read it.
                          if (draft.externalInputOptions?.mode !== 'steer') {
                            const ready = await ensureConnected(); if (!ready || !isCurrent()) return;
                            if (!ready.connected || ready.capabilitiesSource === 'cached') throw new Error(t('external.prepareHint'));
                          }
                          const request = draft.externalInput!;
                          await sendPreparedInput(request, draft.externalInputOptions, draft.externalInputSnapshot);
                        })
                      }
                    >
                      {t('external.confirmSend')}
                    </Button>
                  </div>
                )}
                {c.needsReview && (
                  <div className="mb-3 typography-meta text-muted-foreground">
                    {t('external.review')}
                    <Button
                      variant="ghost"
                      disabled={pending || !snapshot.connected}
                      onClick={() => void act(() => api.continueConversation(id), true)}
                    >
                      {t('external.continue')}
                    </Button>
                  </div>
                )}
                {active?.status === 'stopping' && <div className="mb-3 space-y-2 typography-meta text-muted-foreground">
                  <p>{t('external.terminateHint')}</p>
                  <Button type="button" variant="outline" disabled={terminating} onClick={() => {
                    if (terminatingRef.current || !isCurrent()) return;
                    terminatingRef.current = true; setTerminating(true);
                    void api.stop(id, active.id, true).then(async () => {
                      if (!isCurrent()) return;
                      await refreshView.current();
                    }).catch(error => { if (isCurrent()) setFailure(error); }).finally(() => {
                      terminatingRef.current = false; if (isCurrent()) setTerminating(false);
                    });
                  }}>{t('external.terminate')}</Button>
                </div>}
                <ExternalInputQueue api={api} id={id} turns={queued} onChange={() => void refreshView.current()} />
              </div>
              {threads && draft.composerWorkflow?.recipient ? <div className="chat-input-column">
                <ComposerDirectedInput key={key + ':directed'} api={threads} external={{ id, title: c.title, api }} draftKey={key}
                  recipient={draft.composerWorkflow.recipient} select={selectRecipient} onSent={() => void refreshView.current()} />
              </div> : <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const requestedMode = submitMode.current;
                  submitMode.current = undefined;
                  if (acting.current || pending || unresolvedInput || c.needsReview || capabilities?.images === false && hasDraftInlineImages(draft) || (!draft.text.trim() && !draft.images.length && !draft.files?.length && !draft.markerObjects?.length)) return;
                  const mode = requestedMode === 'boundary' ? 'steer' : requestedMode === 'next_run' ? 'next_turn' : deliveryMode;
                  const delivery: ExternalSendOptions | undefined = mode === 'steer' ? { mode, expectedTurnId: activeTurn } : active || requestedMode ? { mode: 'next_turn' } : undefined;
                  void act(() => submitDraftOnce('external', key, async () => {
                    if (mode === 'steer' && !canSteer) throw new ExternalAgentError('steering_unavailable', t('external.steeringUnavailable'));
                    const ready = await ensureConnected(); if (!ready || !isCurrent()) return;
                    if (!ready.connected || !ready.capabilities || ready.capabilitiesSource === 'cached' || ready.conversation.needsReview) throw new Error(t(ready.conversation.needsReview ? 'external.review' : 'external.prepareHint'));
                    if (hasDraftInlineImages(draft) && !ready.capabilities.images) throw new Error(t('external.imagesUnsupported'));
                    if (mode === 'steer' && (!ready.capabilities.steering || ready.conversation.activeTurn !== delivery?.expectedTurnId)) throw new ExternalAgentError('steering_unavailable', t('external.steeringUnavailable'));
                    if (draft.files?.some(file => !externalAttachmentSupported(ready.capabilities, file))) throw new Error(t('external.filesUnsupported'));
                    const prepared = await prepareExternalDraft({
                      draft, draftKey: key, conversationId: id, api, isCurrent, text: draft.text,
                      selection: mode === 'steer' ? {} : externalSessionInput(normalizeExternalSessionChoice(choice, ready.capabilities), ready.capabilities),
                    });
                    if (!prepared) return;
                    const { request, captured } = prepared;
                    patch({ externalInput: request, externalInputOptions: delivery, externalInputSnapshot: captured });
                    await sendPreparedInput(request, delivery, captured);
                  }));
                }}
              >
                {failure instanceof ExternalAgentError && failure.code.startsWith('steering_') && !unresolvedInput && <div className="chat-input-column mb-2">
                  <Button type="submit" variant="ghost" disabled={pending || c.needsReview} onClick={() => { submitMode.current = 'next_run'; }}>{t('external.sendNextTurn')}</Button>
                </div>}
                <input type="file" accept="image/*" multiple hidden ref={imageInput} onChange={event => {
                  const files = [...(event.target.files ?? [])]; event.target.value = ''; addFiles(files);
                }} />
                <input
                  type="file"
                  multiple
                  hidden
                  ref={fileInput}
                  onChange={(event) => {
                    const files = [...(event.target.files ?? [])];
                    event.target.value = '';
                    void addFiles(files);
                  }}
                />
                <ThreadComposer
                  editorRef={editor}
                  value={draft.text}
                  onChange={(text, references) => patch({ text, references })}
                  references={draft.references} backendIdentity={`${c.configurationId}:${c.id}`}
                  directoryLocation={{ local: !workOwner || workOwner.kind === 'local', path: workRoot, live: !c.executionSource || c.executionSource.mode === 'live_root' }}
                  identityKey={key}
                  models={[]}
                  providerId=""
                  modelId=""
                  thinkingLevel="off"
                  onModelChange={() => {}}
                  backendControls={controls}
                  prepareSendMode={mode => { submitMode.current = mode; }}
                  external={{ capabilities, source: capabilitiesSource, choice, delivery: active ? { mode: deliveryMode, canSteer } : undefined, disabled: pending || unresolvedInput, retryDisabled: Boolean(active) || queued.length > 0, retryDisabledReason: snapshot.connected && capabilities?.resume === false && !capabilities.modelsRefresh ? t('external.reconnectUnsupported') : undefined, onChange: changeChoice,
                    onInteract: kind => { if (!c.terminalHandoff && (kind !== 'input' || !failure)) void ensureConnected().catch(() => {}); }, onRetryModels: () => { if (!c.terminalHandoff) void ensureConnected(capabilities?.modelsRefresh ? 'models' : true).catch(() => {}); } }}
                  connectionStatus={c.terminalHandoff ? <Button variant="ghost" size="sm" onClick={() => attachNativeTerminal(c, c.terminalHandoff!)}>
                    <Icon name="terminal-box" className="size-4" />{t('external.terminal.active')}
                  </Button> : <ExternalConnectionStatus snapshot={snapshot} name={settings?.agents.find(agent => agent.id === c.configurationId)?.name}
                    busy={connecting} cancelling={cancelling} error={failure ?? (errorText || undefined)} reconnectDisabled={pending || Boolean(active) || queued.length > 0}
                    onReconnect={() => { void ensureConnected(true).catch(() => {}); }} onCancel={() => { void cancelConnection(); }}
                    onAuthenticate={methodId => { void act(() => api.authenticate(id, methodId), true); }} />}
                  backendCommands={capabilities?.commands}
                  {...(c.harness === 'codex' && c.sessionId && !active && !c.needsReview && !c.terminalHandoff ? { onCompact: () =>
                    void act(() => api.compact(id, crypto.randomUUID())) } : {})}
                  commandActions={{ tree: { run: () => setDetails(true) },
                    export: { content: <ExternalExportForm api={api} snapshot={snapshot} /> },
                    ...(threads ? {
                      handoff: threads.collaboration?.externalDispatch && { content: (complete, context) => <ThreadHandoffForm api={threads}
                        external={{ id, title: c.title, api }} externalSnapshot={snapshot} draftKey={key} initialText={context?.selectedText || context?.text || draft.text}
                        onRecipient={selectRecipient} onDone={complete} refresh={() => void refreshView.current()} /> },
                      contact: { content: complete => <ComposerRecipientPicker api={threads} external={{ id, title: c.title, api }}
                        onSelect={recipient => { selectRecipient(recipient); complete(); }} /> },
                    } : {}),
                    ...(threads?.workflows ? {
                      remember: { content: (_complete, context) => <ThreadRememberForm api={threads} identity={{ runtime: 'external', id }} draftKey={key} initialText={context?.selectedText || context?.text || ''} /> },
                    } : {}),
                    ...(threads && bots ? {
                      schedule: { content: (_complete, context) => <ExternalScheduleForm api={api} threads={threads} bots={bots} conversation={c} initialText={context?.selectedText || context?.text || ''} /> },
                      bot: { content: (complete, context) => <BotHandoffDialog embedded onClose={complete} external={{
                        draftKey: key, conversationId: id, title: c.title, initialText: context?.text ?? draft.text,
                        ...(context?.selectedText ? { selection: externalReplyReference(id, c.title, [], context.selectedText) } : {}),
                      }} /> },
                    } : {}),
                    ...(c.harness === 'codex' && c.sessionId && !c.terminalHandoff ? { goal: { content: (complete: () => void) => <ExternalSessionGoalForm api={api} id={id} done={complete} /> } } : {}),
                    new: { run: async () => { const next = await startThreadFromNavigation({ directory: c.cwd }); if (host === getRuntimeEndpointGeneration()) useThreadDraftStore.getState().patch(next, { harnessId: c.configurationId }); } },
                    rename: { content: complete => <ComposerActionForm initial={c.title} label={t('composer.name')} confirm={async title => { if (host !== getRuntimeEndpointGeneration()) throw new Error(t('composer.scope.changed')); await useExternalAgentStore.getState().update(id, { title }); }} onDone={complete} /> },
                    pin: { run: () => useExternalAgentStore.getState().update(id, { pinned: !c.pinned }), value: t(c.pinned ? 'sessions.sidebar.session.menu.unpin' : 'sessions.sidebar.session.menu.pin') },
                    archive: { run: () => useExternalAgentStore.getState().update(id, { archived: !c.archived }) },
                    delete: { content: complete => <ComposerActionForm danger description={t('sessions.sidebar.dialogs.deleteSession.single', { sessionTitle: c.title })} confirm={() => useExternalAgentStore.getState().update(id, { deleted: true })} onDone={complete} /> },
                    terminal: { run: () => { if (c.terminalHandoff) attachNativeTerminal(c, c.terminalHandoff);
                      else useUIStore.getState().openContextSurface(c.cwd, 'terminal'); } },
                    ...(c.sessionId && c.nativeNamespace && !active && !c.terminalHandoff &&
                      (c.executionSource?.resource_owner.kind !== 'managed_host' || c.executionSource.mode === 'live_root') && ['codex', 'claude'].includes(c.harness)
                      ? { 'terminal-resume': { run: () => openNativeTerminal('resume') },
                          'terminal-copy': { run: () => openNativeTerminal('copy') } } : {}),
                  }}
                  modelDisabled={pending}
                  attachmentDisabled={pending || unresolvedInput}
                  imageDisabled={!capabilities?.images}
                  sendDisabled={pending || unresolvedInput || Boolean(c.needsReview || c.terminalHandoff) || capabilities?.images === false && hasDraftInlineImages(draft) || (!draft.text.trim() && !draft.images.length && !draft.files?.length && !draft.markerObjects?.length)}
                  pending={pending}
                  active={Boolean(active)}
                  retrying={false}
                  onFiles={(files) => void addFiles(files)}
                  onAttachImages={() => imageInput.current?.click()}
                  onAttachPdfs={() => fileInput.current?.click()}
                  onStop={active ? () => void act(() => api.stop(id, active.id)) : undefined}
                  onGoal={() => {}}
                  hasInput={Boolean(draft.text.trim() || draft.images.length || draft.files?.length || draft.markerObjects?.length)}
                  onWorkspace={() => setDetails(true)}
                  workspaceLabel={c.privateWorkspace ? t('thread.composer.chatOnly') : workOwner?.kind === 'managed_host'
                    ? `${t('thread.composer.workLocationRemote')} · ${formatDirectoryName(c.cwd)}` : formatDirectoryName(c.cwd)}
                  workspacePath={workOwner?.kind === 'managed_host' ? undefined : c.cwd}
                  imageReferences={draftImageReferences(draft)} attachmentNames={draft.files?.map(file => file.filename) ?? []}
                  skills={[]}
                >
                  <DraftContentReferences draftKey={key} locked={pending || unresolvedInput} />
                  <DraftAttachmentTray draftKey={key} files={draft.files} images={draft.images} filesFirst
                    locked={pending || unresolvedInput} onReference={insertImageReference} />
                </ThreadComposer>
              </form>}
            </div>
          )}
        </div>
        <ExternalOverview
          id={id}
          status={active?.status ?? last?.status}
          planText={lastPlan?.text}
          planBlock={lastPlan?.blocks?.find(block => block.kind === 'plan')}
          cwd={c.cwd}
          connected={snapshot.connected}
          activity={snapshot.nativeActivity}
        />
        {scrollElement && <ConversationScrollbar viewport={scrollElement} trackRef={track} />}
      </div>
      <Dialog open={details} onOpenChange={setDetails}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('external.details')}</DialogTitle>
          </DialogHeader>
          <dl className="space-y-3 typography-meta">
            <div>
              <dt>{c.harness}</dt>
              <dd className="break-all text-muted-foreground">{c.cwd}</dd>
            </div>
            <div>
              <dt>{snapshot.connected ? t('external.connected') : t('external.disconnected')}</dt>
              <dd className="break-all text-muted-foreground">{c.sessionId}</dd>
            </div>
            {snapshot.capabilities?.protocol && <div><dt>{t('external.protocol')}</dt><dd className="text-muted-foreground">
              {snapshot.capabilities.protocol.name} · {snapshot.capabilities.protocol.version} · {snapshot.capabilities.protocol.agentVersion}
            </dd></div>}
          </dl>
          {snapshot.connected && capabilities?.resume === false && <p className="typography-meta text-muted-foreground">{t('external.reconnectUnsupported')}</p>}
          <Button
            disabled={pending || connecting || readOnly || Boolean(active) || queued.length > 0 || snapshot.connected && capabilities?.resume === false}
            onClick={() => { void ensureConnected(true).catch(() => {}); }}
          >
            {t('external.reconnect')}
          </Button>
        </DialogContent>
      </Dialog>
    </section>
  );
}
