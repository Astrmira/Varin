import { retainParkingObservations } from '@varin/application-client';
import { prepareQuotedFiles } from '@/lib/agent-runtime/quoteAttachments';
import { ChatUserReferences } from '@/components/conversation/ChatUserReferences';
import { freezeDraftContentReferences, acknowledgeDraftMarkers, insertDraftMarker, draftAttachmentImageReferences } from '@/lib/agent-editor/contentReferences';
import { DraftContentReferences } from './DraftContentReferences';
import { externalFollowupState } from '@/lib/followupPresentation';
import { draftImageReferences } from '@/lib/images/references';
import { externalAttachmentSupported } from './externalAttachments';
import React from 'react';
import { ComposerActionForm } from './ComposerActionForm';
import { ExternalSessionGoalForm } from './ExternalSessionGoalForm';
import { attachProcessTerminal } from '@/lib/attachProcessTerminal';
import { openExternalConversationFromNavigation, startThreadFromNavigation } from '@/lib/agent-runtime/threadNavigation';
import {
  createExternalAgentsHttpAPI,
  decodeManagedTerminalRef,
  encodeManagedTerminalRef,
  ExternalAgentError,
  getRuntimeEndpointGeneration,
  subscribeRuntimeEndpointChanged,
  type ExternalConversationSnapshot,
  type ExternalConversation as ExternalConversationRecord,
  type ExternalItem,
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
import { renderTerminalOutput } from '@/components/chat/message/parts/toolOutput';
import { ChatThinkingBlock } from '@/components/conversation/ChatThinkingBlock';
import { CompletedWorkButton } from '@/components/conversation/CompletedWorkButton';
import { completedWorkSteps, type WorkPartRole } from '@/components/conversation/completedWork';
import { completedWorkDisclosure } from '@/components/conversation/completedWorkDisclosure';
import { externalComposerKey, threadHostKey, useThreadStore } from '@/stores/useThreadStore';
import { ToolDisclosure, ToolDisclosureScope, ToolStatus } from '@/components/conversation/ToolDisclosure';
import { ImageAttachmentStrip } from '@/components/chat/composer/ImageAttachmentStrip';
import { prepareDraftMarkerImages, hasDraftInlineImages } from '@/lib/agent-runtime/draftImages';
import { ConversationImageViewer } from '@/components/images/ConversationImage';
import { ImageReplyDraftContext } from '@/components/images/useImageReply';
import {
  removeDraftImage, updateDraftImage,
} from '@/components/chat/composer/imageAttachments';
import type { ComposerEditorHandle } from '@/components/chat/composer/editor/ComposerEditor';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ConversationScrollbar } from '@/components/conversation/ConversationScrollbar';
import { ExternalOverview } from './ExternalOverview';
import { ChatFileChangePreview } from '@/components/conversation/ChatFileChangePreview';
import { projectExternalFileChanges, type FileChangePreview } from '@/components/conversation/fileChangePreview';
import { PartialJson } from '@/lib/interactive-ui/partial-json';
import { openFileInMainEditor } from '@/lib/openFileInMainEditor';
import { resourceIdFromWorkspacePath, workspacePathFromResourceId } from '@/lib/documents/path';
import { revealResourceInEditor } from '@/lib/agent-editor/navigation';
import { useMobilePages } from '@/contexts/mobile-pages';
import type { ParsedFileReference } from '@/components/chat/fileReferenceParser';
import { toast } from '@/components/ui';
import { ChatAgentMessageBubble } from '@/components/conversation/ChatAgentMessageBubble';
import { ExternalInteractionForm } from './ExternalInteractionForm';
import { ExternalInputQueue } from './ExternalInputQueue';
import { ExternalConnectionStatus } from './ExternalConnectionStatus';
import { externalSessionInput, normalizeExternalSessionChoice } from './externalSessionChoice';
import { removeDraftFile, attachmentImageReferences, selectThreadFiles, prepareDraftFiles } from '@/lib/agent-runtime/fileAttachments';
import { ThreadAttachments, ThreadFileDrafts } from './ThreadAttachments';
import { ExternalObservedContent } from './ExternalObservedContent';
import { externalObservedText } from './externalObservedText';

function attachNativeTerminal(c: ExternalConversationRecord, handoff: string) {
  const owner = c.executionSource?.resource_owner;
  const session = owner?.kind === 'managed_host' ? encodeManagedTerminalRef({ resourceOwner: owner, sessionId: handoff }) : handoff;
  attachProcessTerminal(c.cwd, session, c.title, owner);
}

const describe = (value: unknown): string =>
  typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value, null, 2);
const inputConfirmed = (turn: ExternalTurn): boolean =>
  !turn.steering || ['appended', 'queued', 'handled'].includes(turn.steering.state);
const heading = (item: ExternalItem) => {
  if (!item.tool) return item.text.split('\n').find((v) => v.trim()) ?? '';
  const input =
    item.tool.input && typeof item.tool.input === 'object'
      ? (item.tool.input as Record<string, unknown>)
      : {};
  return [
    item.tool.name,
    item.tool.command ?? input.command ?? item.tool.path ?? input.file_path ?? input.path ?? input.pattern,
  ]
    .filter(Boolean)
    .join(' · ');
};
function ObservedImages({ item }: { item: ExternalItem }) {
  const { t } = useI18n();
  const [selected, setSelected] = React.useState<number>();
  const image = selected === undefined ? undefined : item.images?.[selected];
  return <>
    <div className="mb-3 flex flex-wrap gap-2">
      {item.images?.map((value, index) => {
        const number = value.reference ?? index + 1;
        const label = t('chat.imageReference.token', { number });
        return <button key={index} type="button" className="relative overflow-hidden rounded-lg border border-border"
          onClick={() => setSelected(index)} aria-label={label}>
          <img src={`data:${value.mimeType};base64,${value.data}`} className="size-24 object-cover" alt={label} />
          <span className="absolute bottom-1 right-1 rounded bg-background/80 px-1 typography-micro text-muted-foreground">{number}</span>
        </button>;
      })}
    </div>
    {image && selected !== undefined && <ConversationImageViewer src={`data:${image.mimeType};base64,${image.data}`}
      sourceId={`${item.id}:image:${selected}`} label={t('chat.imageReference.token', { number: image.reference ?? selected + 1 })}
      onClose={() => setSelected(undefined)} />}
  </>;
}
const Item = React.memo(function Item({
  item,
  active,
  expanded = false,
  openFile,
  readAttachment,
}: {
  readAttachment(ref: string, signal: AbortSignal): Promise<Blob>;
  item: ExternalItem;
  active: boolean;
  expanded?: boolean;
  openFile(file: ParsedFileReference): void;
}) {
  const { t } = useI18n();
  const json = React.useRef({ raw: '', reader: new PartialJson() });
  let input = item.tool?.input;
  if (typeof input === 'string' && input.trimStart().startsWith('{')) {
    if (!input.startsWith(json.current.raw)) json.current = { raw: '', reader: new PartialJson() };
    json.current.reader.feed(input.slice(json.current.raw.length));
    json.current.raw = input;
    input = json.current.reader.value;
  }
  const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const filePath = args.file_path ?? args.path,
    content = args.content ?? args.text;
  const file = React.useMemo<FileChangePreview | undefined>(() => {
    if (
      !['Write', 'write', 'write_file', 'file_write'].includes(item.tool?.name ?? '') ||
      typeof filePath !== 'string' ||
      typeof content !== 'string'
    )
      return;
    const lines = content.replace(/\r\n/g, '\n').split('\n');
    if (lines.at(-1) === '') lines.pop();
    return {
      path: filePath,
      operation: 'write',
      lines: lines.map((text, index) => ({
        kind: 'add',
        text,
        key: `w${index}`,
        pending: item.tool?.status === 'running' && index === lines.length - 1,
      })),
    };
  }, [item.tool?.name, item.tool?.status, filePath, content]);
  const nativeChanges = React.useMemo(() => projectExternalFileChanges(item.blocks ?? []), [item.blocks]);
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
        attachments={<ThreadAttachments attachments={item.attachments} read={readAttachment} />}
      >
        <MarkdownRenderer content={item.text} messageId={item.id} variant="assistant" />
      </ChatAgentMessageBubble>
    );
  const previews = (nativeChanges.length ? nativeChanges : file ? [file] : []).map((change, index) => <ChatFileChangePreview
        key={JSON.stringify([change.path, index])}
        previewId={nativeChanges.length ? `${item.id}:file:${index}` : item.id}
        file={change}
        phase={
          item.tool?.status === 'failed'
            ? 'failed'
            : item.tool?.status === 'completed'
              ? 'applied'
              : typeof item.tool?.input === 'string'
                ? 'generating'
                : 'applying'
        }
        onOpen={() => openFile({ path: change.path })}
      />);
  if (file && !nativeChanges.length && !item.images?.length && !item.blocks?.length) return <>{previews}</>;
  if (item.kind === 'tool' && item.tool) {
    const command = item.blocks?.find(block => block.kind === 'command');
    return <>
      {previews}
      <ToolDisclosure id={`tool:${item.id}`} initiallyExpanded={expanded} className="my-2">
        <summary className="flex min-w-0 cursor-pointer items-center gap-2 py-2 typography-meta text-muted-foreground">
          <Icon name={item.tool.command ? 'terminal' : 'code-box'} className="size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 truncate">{heading(item)}</span>
          <ToolStatus
            status={
              item.tool.status === 'completed'
                ? 'success'
                : item.tool.status === 'failed'
                  ? 'error'
                  : 'running'
            }
          />
          <Icon name="arrow-right-s" className="size-3" />
        </summary>
        <div className="space-y-3 border-l border-border/60 pl-4">
          <ExternalObservedContent blocks={item.blocks} openFile={openFile} />
          {item.images?.length ? <ObservedImages item={item} /> : null}
          {item.tool.input !== undefined && <pre className="max-h-72 overflow-y-auto whitespace-pre-wrap break-all typography-meta text-muted-foreground">
            {describe(item.tool.input)}
          </pre>}
          {command && typeof item.tool.output === 'string' && item.tool.output ?
            <pre tabIndex={0} className="tool-process-output" data-conversation-tool-scroll="true">
              {renderTerminalOutput(item.tool.output)}
            </pre> : item.tool.output !== undefined && item.tool.output !== '' && (
            <pre className="max-h-96 overflow-y-auto whitespace-pre-wrap break-all typography-meta">
              {describe(item.tool.output)}
            </pre>
          )}
        </div>
      </ToolDisclosure>
    </>;
  }
  const references = item.kind === 'user' && (item.contentReferences?.length || item.contentReferenceOccurrences?.length);
  return (
    <div
      data-conversation-user-message={item.kind === 'user' ? '' : undefined}
      className={item.kind === 'user' ? 'ml-auto w-fit max-w-full rounded-xl bg-[var(--chat-user-message-bg)] px-4 py-3 text-[var(--chat-user-message)]' : 'py-2'}
    >
      {!references && item.images?.length ? <ObservedImages item={item} /> : null}
      {references ? <ChatUserReferences message={{ role: 'user', timestamp: 0,
        content: [{ type: 'text', text: item.text }, ...(item.images ?? []).map(image => ({ type: 'image' as const, ...image }))], contentReferences: item.contentReferences,
        contentReferenceOccurrences: item.contentReferenceOccurrences, fileAttachments: item.attachments, attachmentImageReferences: item.attachmentImageReferences }} messageId={item.id} plain={false} readAttachment={readAttachment} /> : <MarkdownRenderer
        content={externalObservedText(item)}
        messageId={item.id}
        isStreaming={active && !item.complete && item.kind === 'assistant'}
        variant={item.kind === 'notice' ? 'tool' : 'assistant'}
        openFileLink={item.kind === 'assistant' ? openFile : undefined}
      />}
      <ExternalObservedContent blocks={item.blocks} openFile={openFile} />
      <ThreadAttachments attachments={item.attachments} read={readAttachment} />
    </div>
  );
});
function TurnFooter({ turn, answer, fork }: { turn: ExternalTurn; answer?: string; fork?: () => void }) {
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
        {answer && (
          <button
            type="button"
            className="flex size-6 items-center justify-center rounded hover:bg-interactive-hover hover:text-foreground"
            aria-label={t('chat.messageBody.actions.copyMessageAria')}
            onClick={() =>
              void navigator.clipboard.writeText(answer).catch((error) => toast.error(String(error)))
            }
          >
            <Icon name="file-copy" className="size-3.5" />
          </button>
        )}
        {fork && <button type="button" className="flex size-6 items-center justify-center rounded hover:bg-interactive-hover hover:text-foreground"
          title={t('external.history.forkHere')} aria-label={t('external.history.forkHere')} onClick={fork}>
          <Icon name="git-branch" className="size-3.5" />
        </button>}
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
    const activity = item.kind === 'tool' || (item.kind === 'reasoning' && showThinking);
    const last = groups.at(-1);
    if (
      mode !== 'live' &&
      !work.has(item.turnId) &&
      activity &&
      last?.every((v) => v.kind === 'tool' || (v.kind === 'reasoning' && showThinking)) &&
      last[0]?.turnId === item.turnId
    )
      last.push(item);
    else groups.push([item]);
  }
  // Supplements can interleave their own input receipt with one real turn's
  // output. Its completion belongs after the last group, not every boundary.
  const lastGroupByTurn = new Map(groups.map((group, index) => [group[0]!.turnId, index]));
  return { groups, turns, work, receiptsById, lastGroupByTurn };
}

function Messages({ sessionId, items, activeTurn, openFile, receipts, replyHeader, readAttachment, forkReply, harness }: {
  sessionId: string;
  readAttachment(ref: string, signal: AbortSignal): Promise<Blob>;
  items: ExternalItem[];
  activeTurn?: string;
  openFile(file: ParsedFileReference): void;
  receipts: ExternalTurn[];
  replyHeader(execution: ExternalTurn['execution']): React.ReactNode;
  harness: string;
  forkReply?: (id: string) => void;
}) {
  const mode = useUIStore(state => state.chatRenderMode);
  const collapseWork = useUIStore(state => state.collapseCompletedWork);
  const showThinking = useUIStore(state => state.showReasoningTraces);
  const choices = React.useMemo(() => completedWorkDisclosure(sessionId), [sessionId]);
  const [, updateDisclosure] = React.useReducer(value => value + 1, 0);
  const { groups, turns, work, receiptsById, lastGroupByTurn } = React.useMemo(() =>
    projectExternalMessages(items, receipts, activeTurn, mode, collapseWork, showThinking), [items, receipts, activeTurn, mode, collapseWork, showThinking]);
  const shownReplies = new Set<string>();
  const shownWork = new Set<string>();
  return (
    <>
      {groups.map((group, index) => {
        const first = group[0]!;
        const startsReply = first.kind !== 'user' && !shownReplies.has(first.turnId);
        if (startsReply) shownReplies.add(first.turnId);
        const receipt = receiptsById.get(first.turnId);
        const step = work.get(first.turnId)?.has(first);
        const showButton = step && !shownWork.has(first.turnId);
        if (showButton) shownWork.add(first.turnId);
        const choiceId = `work:${first.turnId}`;
        const expanded = choices.isOpen(choiceId);
        const ended =
          receipt &&
          !receipt.consumedByTurnId && !receipt.steering &&
          ['completed', 'failed', 'cancelled', 'interrupted'].includes(receipt.status) &&
          lastGroupByTurn.get(receipt.id) === index;
        const content = step && !expanded ? null : group.length === 1 ? (
          <Item readAttachment={readAttachment}
            item={first}
            openFile={openFile}
            active={first.turnId === activeTurn}
            expanded={mode === 'live'}
          />
        ) : (
          <ToolDisclosure id={`external-activity:${first.id}`}>
            <summary className="flex cursor-pointer items-center gap-2 py-2 typography-meta text-muted-foreground">
              <Icon name="arrow-right-s" className="size-3" />
              <span className="min-w-0 truncate">{heading(group.at(-1)!)}</span>
              <span className="tabular-nums">{group.length}</span>
            </summary>
            <div className="border-l border-border/50 pl-4">
              {group.map((item) => (
                <Item readAttachment={readAttachment} key={item.id} item={item} openFile={openFile} active={item.turnId === activeTurn} />
              ))}
            </div>
          </ToolDisclosure>
        );
        const body = <>
          {showButton && receipt && <CompletedWorkButton expanded={expanded} durationMs={receipt.updatedAt - receipt.createdAt}
            onToggle={() => { choices.setOpen(choiceId, !expanded); updateDisclosure(); }} />}
          {content}
        </>;
        return (
          <React.Fragment key={first.id}>
            {startsReply ? <div>{replyHeader(receipt?.execution)}{body}</div> : body}
            {ended && (
              <>
                <TurnFooter
                  turn={receipt}
                  {...(!activeTurn && forkReply && receipt.status !== 'interrupted' &&
                    (receipt.forkCheckpoint || harness === 'codex' && receipt.nativeId) ? { fork: () => forkReply(receipt.id) } : {})}
                  answer={work.has(receipt.id)
                    ? turns.get(receipt.id)?.filter(item => item.kind === 'assistant' && !work.get(receipt.id)!.has(item)).map(item => item.text).join('\n\n')
                    : turns.get(receipt.id)?.filter(item => item.kind === 'assistant').at(-1)?.text}
                />
                {receipt.error && (
                  <p role="alert" className="whitespace-pre-wrap break-words text-sm text-destructive">
                    {receipt.error}
                  </p>
                )}
              </>
            )}
          </React.Fragment>
        );
      })}
    </>
  );
}
export function ExternalConversationView({ id, readOnly = false, turnId }: { id: string; readOnly?: boolean; turnId?: string }) {
  const host = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  return <ExternalConversationSession key={`${host}:${id}:${turnId ?? ''}`} id={id} host={host} readOnly={readOnly || !!turnId} turnId={turnId} />;
}
function ExternalConversationSession({ id, host, readOnly, turnId }: { id: string; host: number; readOnly: boolean; turnId?: string }) {
  const { t } = useI18n();
  const followUpBehavior = useMessageQueueStore(state => state.followUpBehavior);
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
  const [earlier, setEarlier] = React.useState<ExternalItem[]>([]);
  const [previous, setPrevious] = React.useState<number | null>();
  const editor = React.useRef<ComposerEditorHandle | null>(null);
  const fileInput = React.useRef<HTMLInputElement>(null);
  const imageInput = React.useRef<HTMLInputElement>(null);
  const viewport = React.useRef<HTMLDivElement>(null);
  const follow = React.useRef(true);
  const prepend = React.useRef<{ height: number; top: number } | null>(null);
  const track = React.useRef<HTMLDivElement>(null);
  const [scrollElement, setScrollElement] = React.useState<HTMLDivElement | null>(null);
  const bindViewport = React.useCallback((element: HTMLDivElement | null) => {
    viewport.current = element;
    setScrollElement(element);
  }, []);
  const key = useThreadStore(() => externalComposerKey(host, id));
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
            setPrevious((old) => (old === undefined ? (value.previous ?? null) : old));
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
  React.useEffect(() => {
    if (!turnId || !snapshot || !previous || earlier.some(item => item.turnId === turnId) || snapshot.items.some(item => item.turnId === turnId)
      || snapshot.turns.at(-1)?.id === turnId) return;
    const controller = new AbortController();
    void api.read(id, previous, controller.signal).then(page => {
      if (controller.signal.aborted || host !== getRuntimeEndpointGeneration()) return;
      setEarlier(old => [...page.items, ...old]);
      setPrevious(page.previous === previous ? null : page.previous ?? null);
    }, cause => { if (!controller.signal.aborted && host === getRuntimeEndpointGeneration()) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => controller.abort();
  }, [api, id, host, turnId, snapshot, earlier, previous]);
  React.useLayoutEffect(() => {
    if (follow.current && viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [snapshot]);
  React.useLayoutEffect(() => {
    const saved = prepend.current,
      node = viewport.current;
    if (saved && node) {
      node.scrollTop = saved.top + node.scrollHeight - saved.height;
      prepend.current = null;
    }
  }, [earlier]);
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
    follow.current = true;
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
  const openFile = React.useCallback((file: ParsedFileReference) => {
    if (!workRoot || file.path.includes('://')) return;
    const path = /^(?:[A-Za-z]:[\\/]|[\\/])/.test(file.path) ? file.path : `${workRoot}/${file.path}`;
    const resourceId = resourceIdFromWorkspacePath(workRoot, path);
    if (!resourceId || resourceId.split('/').includes('..')) { toast.error(t('external.fileUnavailable')); return; }
    const position = { ...(file.line ? { line: file.line } : {}), ...(file.column ? { column: file.column } : {}) };
    if (workWorkspace) {
      const location = { resourceOwner: workOwner ?? { kind: 'local' as const }, root: workRoot, workspaceId: workWorkspace };
      if (mobile) {
        mobile.openDocument({ path: workspacePathFromResourceId(workRoot, resourceId), directory: workRoot,
          ...position, resource: { location, resourceId, ...position } });
      } else {
        revealResourceInEditor({ workspaceId: workWorkspace, workspaceRoot: workRoot, resourceId, resourceOwner: workOwner, ...position });
      }
    } else if (workOwner?.kind === 'managed_host' || !openFileInMainEditor(workRoot, path, position)) {
      toast.error(t('external.fileUnavailable'));
    }
  }, [workRoot, workOwner, workWorkspace, mobile, t]);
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
  const controls = <button type="button" title={t('external.details')} onClick={() => setDetails(true)}><HarnessSelector value={c.configurationId} harness={c.harness} /></button>;
  return (
    <section className="regular-chat-view relative flex h-full min-h-0 min-w-0 flex-col">
      <div ref={track} className="thread-conversation-layout relative flex min-h-0 min-w-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div
            ref={bindViewport}
            className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            onScroll={(event) => {
              const node = event.currentTarget;
              follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80;
            }}
          >
            <div className="chat-input-column space-y-4 py-6">
              <ToolDisclosureScope sessionId={id}>
                {turnId && <p role="status">{t('arrangements.externalTurn', { turn: turnId, state: externalFollowupState(snapshot.turns.find(turn => turn.id === turnId)?.status ?? '', t) })}</p>}
                {turnId && !messages.length && <p>{t('arrangements.externalTurnEmpty', { turn: turnId })}</p>}
                {previous && (
                  <Button
                    variant="ghost"
                    disabled={pending}
                    onClick={() =>
                      void act(async () => {
                        const page = await api.read(id, previous);
                        if (!isCurrent()) return;
                        const node = viewport.current;
                        if (node) prepend.current = { height: node.scrollHeight, top: node.scrollTop };
                        follow.current = false;
                        setEarlier((old) => [...page.items, ...old]);
                        setPrevious(page.previous ?? null);
                      })
                    }
                  >
                    {t('external.history')}
                  </Button>
                )}
                <ImageReplyDraftContext.Provider value={readOnly?null:key}><Messages sessionId={JSON.stringify([threadHostKey(), 'external', id])} readAttachment={(ref, signal) => api.readAttachment(id, ref, signal)} items={messages} activeTurn={activeTurn} openFile={openFile} receipts={snapshot.turns} replyHeader={replyHeader}
                    harness={c.harness} {...(!readOnly && c.nativeNamespace ? { forkReply: (turn: string) => void forkReply(turn) } : {})} /></ImageReplyDraftContext.Provider>
              </ToolDisclosureScope>
            </div>
          </div>
          {!readOnly && (
            <div className="shrink-0 pb-4 pt-2">
              <div className="chat-input-column">
                {snapshot.interactions.map((request) => (
                  <ExternalInteractionForm
                    key={request.id}
                    request={request}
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
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  const requestedMode = submitMode.current;
                  submitMode.current = undefined;
                  if (acting.current || pending || unresolvedInput || c.needsReview || capabilities?.images === false && hasDraftInlineImages(draft) || (!draft.text.trim() && !draft.images.length && !draft.files?.length && !draft.markerObjects?.length)) return;
                  const originalText = draft.text, originalImages = draft.images, originalFiles = draft.files;
                  const mode = requestedMode === 'boundary' ? 'steer' : requestedMode === 'next_run' ? 'next_turn' : deliveryMode;
                  const delivery: ExternalSendOptions | undefined = mode === 'steer' ? { mode, expectedTurnId: activeTurn } : active || requestedMode ? { mode: 'next_turn' } : undefined;
                  void act(async () => {
                    if (mode === 'steer' && !canSteer) throw new ExternalAgentError('steering_unavailable', t('external.steeringUnavailable'));
                    const ready = await ensureConnected(); if (!ready || !isCurrent()) return;
                    if (!ready.connected || !ready.capabilities || ready.capabilitiesSource === 'cached' || ready.conversation.needsReview) throw new Error(t(ready.conversation.needsReview ? 'external.review' : 'external.prepareHint'));
                    if (hasDraftInlineImages(draft) && !ready.capabilities.images) throw new Error(t('external.imagesUnsupported'));
                    if (mode === 'steer' && (!ready.capabilities.steering || ready.conversation.activeTurn !== delivery?.expectedTurnId)) throw new ExternalAgentError('steering_unavailable', t('external.steeringUnavailable'));
                    if (draft.files?.some(file => !externalAttachmentSupported(ready.capabilities, file))) throw new Error(t('external.filesUnsupported'));
                    const attachments = draft.externalInput ? [] : await prepareDraftFiles(key, draft.files ?? [], `external:${id}`,
                      (file, signal) => api.uploadAttachment(id, { key: file.uploadKey ?? file.id, filename: file.filename, mimeType: file.mimeType, data: file.data }, signal));
                    if (!isCurrent()) return;
                    const quotedFiles = draft.externalInput ? {} : await prepareQuotedFiles({ ...freezeDraftContentReferences(draft), attachments: attachments.map(({ ref }) => ({ ref })), attachmentImageReferences: { ...draftAttachmentImageReferences(draft), ...attachmentImageReferences(draft.files ?? [], attachments).attachmentImageReferences } }, undefined, input => api.uploadAttachment(id, input), undefined, draft.markerObjects);
                    if (!isCurrent()) return;
                    const request = draft.externalInput ?? { key: crypto.randomUUID(), text: draft.text, ...quotedFiles,
                      images: (await prepareDraftMarkerImages(draft)).map(v => ({ data: v.data, mimeType: v.mimeType, reference: v.reference })),
                      ...(mode === 'steer' ? {} : externalSessionInput(normalizeExternalSessionChoice(choice, ready.capabilities), ready.capabilities)) };
                    if (!isCurrent()) return;
                    const captured = draft.externalInputSnapshot ?? { editorText: originalText, markerObjectIds: draft.markerObjects?.map(object => object.id), markerOccurrenceIds: draft.references?.map(reference => reference.id), images: originalImages, fileIds: originalFiles?.map(file => file.id) };
                    patch({ externalInput: request, externalInputOptions: delivery, externalInputSnapshot: captured });
                    await sendPreparedInput(request, delivery, captured);
                  });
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
                  <ThreadFileDrafts draftKey={key} onReference={insertImageReference} files={draft.files} locked={pending || unresolvedInput} onRemove={id => removeDraftFile(key, id)} />
                  <ImageAttachmentStrip
                    key={key}
                    images={draft.images}
                    onUpdate={pending || unresolvedInput ? undefined : (index,image)=>updateDraftImage(key,index,image)}
                    onRemove={(index) => removeDraftImage(key, index)}
                    onReference={insertImageReference}
                  />
                </ThreadComposer>
              </form>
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
