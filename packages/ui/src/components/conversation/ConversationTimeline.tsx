import { shareSnapshot } from '@/lib/agent-runtime/structural-sharing';
import type { ThreadStreamingStore } from '@/lib/agent-runtime/thread-streaming-store';
import { countUiWork } from '@/lib/performance-observation';
import React from 'react';
import { HarnessIcon } from '../thread/HarnessIcon';
import { threadMaterialsFromResult } from '@/components/thread/threadMaterialsFromResult';
import { InlineUiViews } from '@/components/interactive-ui/InlineUiViews';
import { presentInvocation, invocationData } from './toolInvocation';
import { prepareUiEmbeds } from '@/lib/interactive-ui/embed-projection';
import { uiSession, notifyUiSessions } from '@/lib/interactive-ui/sessions';
import type { ThreadIdentity, ThreadSnapshot, ThreadsAPI, ThreadMemoryAPI } from '@varin/application-client';
import type { ThreadHistoryItem as HistoryItem } from '@varin/application-client';
import { ChatTimeline } from './ChatTimeline';
import { presentAssistantWaiting } from './chatAssistantWaiting';
import type { ChatTimelineProps } from './ChatTimelineEntries';
import { ConversationContext, type UiCardProjection } from './ConversationContext';
import type { ChatToolCall, ChatUserMessage, ChatSessionSubmissionStatus } from './types';
import { getUiSession } from '@/lib/interactive-ui/sessions';
import { projectUiWork } from '@/lib/interactive-ui/work-projection';
import { HistoryPresentation, assistant } from './historyPresentation';
import { contextTimelineEntries } from '@/lib/contextPresentation';
import { useOpenThreadContext } from '@/lib/openThreadContext';
import { useTimelineViewStore } from './timelineViewStore';
import { threadHostKey, threadComposerKey } from '@/stores/useThreadStore';
import { ThreadAttachments } from '../thread/ThreadAttachments';
import { ThreadContent } from '../thread/ThreadContent';
import { ThreadSkillMaterials } from '../thread/ThreadSkillMaterials';
import { ReviewTransferActions } from '../thread/ReviewTransferActions';
import { historyParts } from '@/lib/agent-runtime/thread-content';
import { ThreadMedia } from '../thread/ThreadMedia';
import { getRuntimeEndpointGeneration } from '@varin/application-client';
import { revealResourceInEditor } from '@/lib/agent-editor/navigation';
import { useI18n } from '@/lib/i18n';
import { toast } from '@/components/ui';
import type { StreamingToolCall, StreamingTextPart, ToolExecutionProgress } from '@/lib/agent-runtime/thread-projection';

const noStreamingTools: StreamingToolCall[] = [];
const noToolProgress: ToolExecutionProgress[] = [];
function Timeline({ api, identity, snapshot, history, runUsage, historyReady, historyReset = 0, earlierHistory, navigation, progress, streamingTools = noStreamingTools, toolProgress = noToolProgress, liveGeneration, cwd, working, readOnly, onQuote, onFork, onRecover, onEdit, onQuestion, onOpenSection, memory, header, footer, liveUser, liveUserStatus, viewId, onScrollContainerChange, resourceTargets, unavailableResources }: {
  api: ThreadsAPI; identity: ThreadIdentity; snapshot?: ThreadSnapshot; history: readonly HistoryItem[];
  runUsage?: readonly import('@varin/application-client').ThreadRunUsage[];
  historyReady?: boolean; historyReset?: number; earlierHistory?: ChatTimelineProps['earlierHistory'];
  navigation?: ChatTimelineProps['navigation'];
  resourceTargets?: import('@varin/application-client').ThreadSourceTarget[];
  unavailableResources?: import('@varin/application-client').ThreadSourceTargets['unavailable'];
  progress: StreamingTextPart[]; cwd: string; working: boolean; readOnly?: boolean; onQuote(text: string): void;
  streamingTools?: StreamingToolCall[];
  toolProgress?: ToolExecutionProgress[];
  liveGeneration?: import('@/lib/agent-runtime/thread-projection').ProgressActivity;
  liveUser?: ChatUserMessage; liveUserStatus?: ChatSessionSubmissionStatus;
  onFork?(id: string): void; onRecover?(id: string): void; onEdit?(id: string, message: ChatUserMessage): void; memory?: ThreadMemoryAPI;
  onQuestion?(operationId: string): void;
  onOpenSection?(section: 'plan' | 'recovery' | 'context' | 'threads'): void;
  header?: React.ReactNode; footer?: React.ReactNode;
  /** Independent viewport for an embedded conversation; content identity stays with its Thread. */
  viewId?: string;
  onScrollContainerChange?: ChatTimelineProps['onScrollContainerChange'];
}) {
  if (import.meta.env.DEV) countUiWork('timeline.render');
  const { t } = useI18n();
  const openThreadContext = useOpenThreadContext();
  const key = threadComposerKey(threadHostKey(), identity);
  const timelineKey = viewId ? `${key}:${viewId}` : key;
  const projector = React.useMemo(() => new HistoryPresentation(key), [key]);
  const previousView = React.useRef<ReturnType<HistoryPresentation['project']> | undefined>(undefined);
  const view = React.useMemo(() => {
    const next = shareSnapshot(previousView.current, projector.project(history, snapshot, runUsage, toolProgress));
    previousView.current = next;
    return next;
  }, [history, snapshot, runUsage, toolProgress, projector]);
  const entries = React.useMemo(() => contextTimelineEntries(view.entries, snapshot), [view.entries, snapshot]);
  const findMaterial = React.useMemo(() => {
    let index: Map<string, ReturnType<typeof threadMaterialsFromResult>[number]> | undefined;
    return (snapshotId: string) => {
      if (!index) {
        index = new Map();
        for (const entry of view.entries) {
          if (entry.type !== 'message' || entry.message.role !== 'toolResult') continue;
          for (const material of threadMaterialsFromResult(entry.message.details)) index.set(material.snapshotId, material);
        }
      }
      return index.get(snapshotId);
    };
  }, [view.entries]);
  const openContext = React.useCallback((runId?: string) => openThreadContext(identity, cwd, runId, readOnly), [identity, cwd, readOnly, openThreadContext]);
  const head = history.at(-1)?.id ?? null;
  const sourceView = React.useRef(view);
  React.useLayoutEffect(() => { sourceView.current = view; }, [view]);
  const sourceEntry = React.useCallback((callId: string) => {
    const view = sourceView.current;
    const visited = new Set<string>();
    let original = callId;
    while (!visited.has(original)) {
      visited.add(original);
      const entry = view.entries.find(entry => entry.type === 'message' && entry.message.role === 'assistant'
        && entry.message.content.some(part => part.type === 'toolCall' && part.id === original));
      if (entry) return entry.id;
      const parent = view.toolExecutions[original]?.parentToolCallId;
      if (!parent) return;
      original = parent;
    }
  }, []);
  const committedCards = React.useMemo(() => {
    const cards: Record<string, UiCardProjection> = {}, calls = new Map<string, ChatToolCall>();
    const firstByWork = new Map<string, string>();
    const admit = (call: ChatToolCall, work: string, result?: UiCardProjection['result']) => {
      const first = firstByWork.get(work) ?? call.id; firstByWork.set(work, first);
      cards[first] = { call, result, compact: false };
      if (first !== call.id) cards[call.id] = { call, result, compact: true, ownerCallId: first };
    };
    for (const entry of view.entries) {
      if (entry.type !== 'message') continue;
      if (entry.message.role === 'user') firstByWork.clear();
      if (entry.message.role === 'assistant') for (const original of entry.message.content) {
        const part = original.type === 'toolCall' ? presentInvocation(original) : original;
        if (part.type !== 'toolCall' || part.name !== 'render_ui') continue;
        calls.set(part.id, part);
        cards[part.id] ??= { call: part, compact: false };
        const args = part.arguments as { ref?: string } | null;
        if (args?.ref && firstByWork.has(args.ref.split('@')[0]!)) admit(part, args.ref.split('@')[0]!);
      }
      if (entry.message.role === 'toolResult') {
        const call = calls.get(entry.message.toolCallId);
        const data = invocationData(entry.message.details, call);
        const output = data as { kind?: string; workRef?: string } | undefined;
        const result = { ...entry.message, details: data as typeof entry.message.details };
        if (call) {
          const original = call.arguments as { ref?: string } | null;
          const work = output?.kind === 'ui' ? output.workRef : original?.ref?.split('@')[0];
          if (work) admit(call, work, result); else cards[call.id] = { call, result, compact: false };
        }
      }
    }
    return { cards, firstByWork };
  }, [view.entries]);
  const uiCards = React.useMemo(() => {
    const live = streamingTools.filter(call => call.name === 'render_ui');
    if (!live.length) return committedCards.cards;
    const cards = { ...committedCards.cards };
    for (const call of live) {
      const projected: ChatToolCall = { type: 'toolCall', id: call.id, name: call.name, arguments: {}, rawArguments: call.rawArguments, sequence: call.sequence, interrupted: call.interrupted };
      const first = call.reference && committedCards.firstByWork.get(call.reference.split('@')[0]!);
      if (first) {
        cards[first] = { call: projected, compact: false };
        if (first !== call.id) cards[call.id] = { call: projected, compact: true, ownerCallId: first };
      }
      else cards[call.id] = { call: projected, compact: false };
    }
    return cards;
  }, [committedCards, streamingTools]);
  React.useLayoutEffect(() => {
    for (const [ownerCallId, projected] of Object.entries(uiCards)) {
      if (projected.compact) continue;
      const session = getUiSession(`${key}:${ownerCallId}`);
      if (!session || session.placement !== 'panel') continue;
      const execution = view.toolExecutions[projected.call.id];
      projectUiWork(session, projected.call, projected.result?.details ?? execution?.result,
        projected.call.rawArguments !== undefined && !projected.call.interrupted || execution?.status === 'running', projected.result?.isError ?? execution?.status === 'error');
    }
  }, [uiCards, key, view.toolExecutions]);
  const liveAssistant = React.useMemo(() => progress.length || streamingTools.length ? { ...assistant(`progress:${snapshot?.activeRun?.id ?? key}`, [
    ...progress.filter(part => part.type !== 'retry'),
    ...streamingTools.filter(call => call.name).map(call => ({ type: 'toolCall' as const, id: call.id, name: call.name,
      arguments: call.arguments ?? {}, gateway: call.gateway, rawArguments: call.rawArguments, sequence: call.sequence, interrupted: call.interrupted, order: call.order })),
  ].sort((left, right) => (left.order ?? 0) - (right.order ?? 0)), snapshot?.modelSelection.active?.configuration ?? snapshot?.activeRun?.configuration, working || progress.length > 0),
    runId: snapshot?.activeRun?.id, requestId: liveGeneration?.requestId,
    // Use the stable start boundary. Tick updates belong to the elapsed label.
    generation: liveGeneration?.generation?.startedAtMs ? { startedAtMs: liveGeneration.generation.startedAtMs, elapsedMs: 0, finished: false } : undefined } : undefined,
    [progress, streamingTools, working, snapshot?.modelSelection.active?.configuration, snapshot?.activeRun?.configuration, snapshot?.activeRun?.id, liveGeneration?.requestId, liveGeneration?.generation?.startedAtMs, key]);
  const placeEmbeds = React.useMemo(() => prepareUiEmbeds(view.entries, uiCards), [view.entries, uiCards]);
  const uiPlacement = React.useMemo(() => placeEmbeds(liveAssistant), [placeEmbeds, liveAssistant]);
  const previousTargets = React.useRef<Array<{ key: string; target: string }>>([]);
  React.useLayoutEffect(() => {
    for (const previous of previousTargets.current) {
      const session = getUiSession(previous.key);
      if (session?.inlineTarget === previous.target) { delete session.inlineTarget; delete session.inlineEntryId; }
    }
    previousTargets.current = Object.entries(uiPlacement.targets).map(([sessionId, target]) => {
      const session = uiSession(`${key}:${sessionId}`, identity, getRuntimeEndpointGeneration());
      session.inlineTarget = target;
      session.inlineEntryId = uiPlacement.embeds[target]?.sourceEntryId;
      return { key: session.key, target };
    });
    notifyUiSessions();
  }, [key, identity, uiPlacement]);
  const entering = React.useRef<string | undefined>(undefined);
  const entryKey = `${timelineKey}:${historyReset}`;
  const [preparedEntry, setPreparedEntry] = React.useState<string>();
  const preparation = React.useRef<AbortController | undefined>(undefined);
  React.useLayoutEffect(() => () => {
    preparation.current?.abort(); entering.current = undefined;
  }, [entryKey]);
  const nativeItems = React.useMemo(() => new Map(history.map(item => [item.id, item])), [history]);
  const historyCursorFor = React.useCallback((owner: string, source?: string) => {
    const id = owner.replace(/^(entry|turn):/, '');
    return nativeItems.has(id) ? id : source && nativeItems.has(source) ? source : history[0]?.id;
  }, [nativeItems, history]);
  React.useLayoutEffect(() => {
    if (!snapshot && !historyReady) {
      if (liveUser) setPreparedEntry(entryKey);
      return;
    }
    if (entering.current === entryKey) return;
    const preserveReading = entering.current === undefined && Boolean(historyReady);
    entering.current = entryKey;
    const prepare = () => {
      if (entering.current !== entryKey) return;
      useTimelineViewStore.getState().enter(timelineKey, head, working, preserveReading);
      setPreparedEntry(entryKey);
    };
    const checkpoint = useTimelineViewStore.getState().views[timelineKey]?.viewport;
    if (checkpoint?.mode === 'free-scrolling' && checkpoint.historyItemId && snapshot
      && earlierHistory?.available && !nativeItems.has(checkpoint.historyItemId) && navigation) {
      const controller = new AbortController();
      preparation.current = controller;
      void navigation.ensureItem(checkpoint.historyItemId, controller.signal).catch(() => {
        // A restore/rewind can remove the target; the list will use its end fallback.
      }).then(() => { if (!controller.signal.aborted) prepare(); });
      return;
    }
    // The virtual list captures its initial target when it mounts. Prepare the
    // saved reading position before mounting it, rather than correcting a
    // different initial scroll after the first rows have already appeared.
    prepare();
  }, [snapshot, historyReady, entryKey, timelineKey, head, working, liveUser, earlierHistory?.available, navigation, nativeItems]);
  const renderExtras = React.useCallback((itemId: string, options?: { hideImages?: boolean }) => {
    const item = nativeItems.get(itemId); if (!item) return null;
    const parts = historyParts(item.content, item.source);
    return <>
      <ThreadContent api={api} identity={identity} holder={{ kind: 'history', itemId }} messageId={itemId} parts={parts.filter(part => part.kind === 'attachment'
        ? !(options?.hideImages && item.source === 'user' && part.attachment.mimeType.startsWith('image/'))
        : part.kind === 'media' && !(options?.hideImages && part.media.media_type.startsWith('image/')))} />
      {parts.flatMap(part => part.kind !== 'output' ? [] : part.output.parts.flatMap((part, index) => part.kind === 'media' && !(options?.hideImages && part.media.media_type.startsWith('image/'))
        ? [<ThreadMedia key={index} api={api} identity={identity} holder={{ kind: 'history', itemId }} media={part.media} partIndex={index} />] : part.kind === 'attachment' ? [<ThreadAttachments key={index} api={api} identity={identity} attachments={[part.attachment]} />] : []))}
      <ThreadSkillMaterials content={item.content} />
      {!readOnly && <ReviewTransferActions identity={identity} item={item} />}
    </>;
  }, [nativeItems, api, identity, readOnly]);
  const alive = React.useRef(true);
  const currentIdentity = React.useRef(key);
  currentIdentity.current = key;
  React.useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, [key]);
  const fileTarget = React.useCallback(async (callId: string, path: string) => {
    const host = getRuntimeEndpointGeneration();
    const itemId = sourceEntry(callId);
    if (!itemId) throw new Error(t('chat.files.no_source'));
    const target = await api.fileTarget({ ...identity, itemId, path });
    if (!alive.current || currentIdentity.current !== key || host !== getRuntimeEndpointGeneration()) throw new DOMException('Conversation changed', 'AbortError');
    if (target.kind === 'unavailable') throw new Error(t(`chat.files.${target.reason}`));
    return target;
  }, [api, identity, key, t, sourceEntry]);
  const openFile = React.useCallback(async (callId: string, path: string, line?: number, office?: { objectId?: string; changed?: string[] }) => {
    const host = getRuntimeEndpointGeneration();
    try {
      const target = await fileTarget(callId, path);
      if (!alive.current || host !== getRuntimeEndpointGeneration()) return;
      revealResourceInEditor({ workspaceId: target.workspaceId, workspaceRoot: target.root, resourceId: target.resourceId,
        resourceOwner: target.resourceOwner, thread: identity, toolCallId: callId, ...(line ? { line } : {}), ...(office ? { office } : {}) });
    } catch (error) { if (alive.current && host === getRuntimeEndpointGeneration() && !(error instanceof DOMException && error.name === 'AbortError'))
      toast.error(error instanceof Error ? error.message : String(error)); }
  }, [fileTarget, identity]);
  const forkEntry = React.useCallback<NonNullable<ChatTimelineProps['onFork']>>(entry => onFork?.(entry.id), [onFork]);
  const recoverEntry = React.useCallback<NonNullable<ChatTimelineProps['onRecover']>>(entry => onRecover?.(entry.id), [onRecover]);
  const editEntry = React.useCallback<NonNullable<ChatTimelineProps['onEdit']>>(entry => {
    if (entry.message.role === 'user') onEdit?.(entry.id, entry.message);
  }, [onEdit]);
  const context = React.useMemo(() => {
    const harness = snapshot?.thread.harness;
    const names = { codex: 'Codex', claude: 'Claude Code', pi: 'Pi', acp: harness?.profileId ?? 'ACP' };
    const assistant = harness ? { name: names[harness.harness],
      icon: <HarnessIcon harness={harness.harness} profileId={harness.profileId} className="size-3.5 shrink-0" /> } : undefined;
    return { api, identity, head, fileDirectory: cwd, readOnly, quote: onQuote, revealQuestion: onQuestion, openFile, fileTarget, openContext, memory, followups: snapshot?.followups, snapshot, openSection: onOpenSection, toolExecutions: view.toolExecutions, uiCards, uiInlineViews: true, uiEmbeds: uiPlacement.embeds, sourceEntry, renderExtras, liveGeneration, resourceTargets, unavailableResources, findMaterial, assistant };
  },
    [api, identity, head, cwd, readOnly, onQuote, onQuestion, openFile, fileTarget, openContext, memory, view.toolExecutions, uiCards, uiPlacement, snapshot, onOpenSection, sourceEntry, renderExtras, liveGeneration, resourceTargets, unavailableResources, findMaterial]);
  return <ConversationContext.Provider value={context}>{preparedEntry === entryKey && <ChatTimeline historyCursorFor={historyCursorFor} key={entryKey} sessionId={timelineKey} cwd={cwd} earlierHistory={earlierHistory} navigation={navigation}
    onScrollContainerChange={onScrollContainerChange}
    entries={entries} toolExecutions={view.toolExecutions} liveAssistant={liveAssistant} liveUser={liveUser} liveUserStatus={liveUserStatus} leafId={head}
    activeRunId={working ? snapshot?.activeRun?.id : undefined}
    assistantWaiting={working ? presentAssistantWaiting(snapshot) : undefined} onFork={onFork ? forkEntry : undefined}
    onRecover={onRecover ? recoverEntry : undefined} onEdit={onEdit ? editEntry : undefined} header={header} footer={footer} inlineViews={<InlineUiViews prefix={`${key}:`} />} />}
  </ConversationContext.Provider>;
}


type TimelineProps = React.ComponentProps<typeof Timeline>;
/** Only the presentation subtree subscribes to token frames. The composer, permissions,
 * overview and thread controller keep their durable snapshot cadence. */
export function ConversationTimeline(props: Omit<TimelineProps, 'progress'> & { progress?: StreamingTextPart[]; streamingStore?: ThreadStreamingStore; streamingEnabled?: boolean }) {
  if (props.streamingStore) return <StreamingTimeline {...props} store={props.streamingStore} />;
  return <Timeline {...props} progress={props.progress ?? []} />;
}
function StreamingTimeline({ store, streamingEnabled = true, ...props }: Omit<TimelineProps, 'progress'> & { progress?: StreamingTextPart[]; store: ThreadStreamingStore; streamingEnabled?: boolean }) {
  const state = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  return <Timeline {...props} progress={streamingEnabled ? state.progress : []} streamingTools={streamingEnabled ? state.streamingTools : noStreamingTools} toolProgress={state.toolProgress} liveGeneration={streamingEnabled ? state.progressActivity ?? undefined : undefined} />;
}
