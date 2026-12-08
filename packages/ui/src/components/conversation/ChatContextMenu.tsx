import React from 'react';
import { ChatTextSourceContext } from './chatTextSourceContext';
import type { ChatSessionMessageEntry } from './types';
import { getRuntimeKey, subscribeRuntimeEndpointChanged, type ContentReference, type ChatMemoryPassage, type ThreadIdentity } from '@varin/application-client';
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem, ContextMenuSeparator } from '@/components/ui/context-menu';
import { ConversationImageViewer } from '@/components/images/ConversationImage';
import { toast } from '@/components/ui';
import { useI18n } from '@/lib/i18n';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useOptionalConversationPresentation } from './ConversationContext';
import { captureMarkdownImageReader } from '@/components/chat/markdown/markdownImages';
import { captureChatSelection, captureChatSourceBlock, chatTextSourceOffset, type ChatTextSource as ChatSourceData } from './chatSelection';
import { ChatMemoryDialog } from './ChatMemoryDialog';
import { resolveChatTimelineItem, type ChatTimelineProjection } from './chatTimelineProjection';
import type { ChatTimelineProps } from './ChatTimelineEntries';
import { captureAssistantTurn } from './chatQuoteCapture';
import { captureChatQuoteObject, captureChatQuoteGroup, addChatObjectReference } from './chatQuoteObjects';
import { addContentReference, beginContentReferenceInsertion } from '@/lib/agent-editor/attachments';
import { insertDraftMarker, referenceMarkerObject } from '@/lib/agent-editor/contentReferences';
import { ReferenceNavigationContext } from './ReferenceNavigation';
import { fileToImageAttachment } from '@/components/chat/composer/imageAttachments';
import { ChatFileMenu } from './ChatFileMenu';
import { ChatFileTargetsContext, type ChatFileTarget } from './chatFileTargets';
import { WorkAction } from './WorkProcessParts';
const BotHandoffDialog = React.lazy(() => import('@/components/sections/bots/BotHandoffDialog').then(module => ({ default: module.BotHandoffDialog })));

const SOURCE_LINK = '#varin-chat-source:';
export const CHAT_QUOTE_EVENT = 'varin:chat-quote';

const ChatActionsContext = React.createContext<{
  sources: Map<HTMLElement, ChatSourceData>;
  resolve(source: ChatSourceData): ChatSourceData;
  more(element: HTMLElement): void;
  actOnTurn(element: HTMLElement, action: 'quoteTurn' | 'copyTurn'): void;
} | null>(null);

export { ChatTextSourceContext } from './chatTextSourceContext';
export const ChatTextSource: React.FC<ChatSourceData & { children: React.ReactNode; role?: string; contentIdentity?: string }> = ({ children, entryId, text, offset, contentIndex, role, contentIdentity, streaming }) => {
  const context = React.useContext(ChatActionsContext);
  const resolved = context?.resolve({ entryId, text, offset, contentIndex, role, contentIdentity, streaming }) ?? { entryId, text, offset, contentIndex, role, contentIdentity, streaming };
  offset = resolved.offset; entryId = resolved.entryId;
  const previous = React.useRef<HTMLDivElement | null>(null);
  const attach = React.useCallback((element: HTMLDivElement | null) => {
    if (previous.current) context?.sources.delete(previous.current);
    previous.current = element;
    if (element) context?.sources.set(element, { entryId, text, offset, contentIndex, role, contentIdentity, streaming });
  }, [contentIndex, context, entryId, offset, text, role, contentIdentity, streaming]);
  return <ChatTextSourceContext.Provider value={{ entryId, text, offset, contentIndex, role, contentIdentity, streaming }}><div ref={attach} className="contents" data-conversation-chat-source data-conversation-source-id={entryId} data-conversation-source-offset={offset}>{children}</div></ChatTextSourceContext.Provider>;
};

export const ChatMoreButton: React.FC<{ action?: 'more' | 'quoteTurn' | 'copyTurn' }> = ({ action = 'more' }) => {
  const context = React.useContext(ChatActionsContext);
  const { t } = useI18n();
  if (!context) return null;
  return <WorkAction data-chat-more icon={action === 'quoteTurn' ? 'chat-quote' : action === 'copyTurn' ? 'file-copy' : 'more'}
    label={t(action === 'quoteTurn' ? 'chat.workProcess.quoteReply' : action === 'copyTurn' ? 'chat.messageBody.actions.copyMessageAria' : 'chat.context.more')}
    onClick={event => {
      if (action === 'more') context.more(event.currentTarget);
      else context.actOnTurn(event.currentTarget, action);
    }} />;
};

interface MenuTurn {
  text: string;
  passages: ChatMemoryPassage[];
  streaming?: boolean;
  fork?(): void | Promise<void>;
}

export interface ExternalChatMenuOwner {
  id: string;
  title: string;
  draftKey?: string;
  turn(id: string): MenuTurn | undefined;
  itemTurn(id: string): string | undefined;
  readAttachment(ref: string, signal: AbortSignal): Promise<Blob>;
  openThread?(reference: ContentReference): Promise<void>;
  fileTarget?(element: HTMLElement): ChatFileTarget | undefined;
  renderHandoff?(selection: ContentReference | undefined, close: () => void): React.ReactNode;
  renderRemember?(text: string, close: () => void): React.ReactNode;
}

interface MenuTarget {
  kind: 'selection' | 'user' | 'turn' | 'block' | 'code' | 'link' | 'file' | 'image' | 'object' | 'group';
  text: string;
  copyText?: string;
  entry?: ChatSessionMessageEntry;
  sourceEntryId?: string;
  href?: string;
  element?: HTMLElement;
  selection?: Range;
  passages?: ChatMemoryPassage[];
  complete?: boolean;
  runtimeKey: string;
  file?: ChatFileTarget;
  reference?: ContentReference;
  references?: ContentReference[];
  turn?: MenuTurn;
  identity?: ThreadIdentity;
  externalSource?: Extract<ContentReference['source'], { kind: 'external' }>;
  externalTurnSource?: Extract<ContentReference['source'], { kind: 'external' }>;
  title?: string;
  sourceRole?: 'user' | 'assistant' | 'tool';
  streaming?: boolean;
  capturedAt: string;
  readImageOriginal?: ReturnType<typeof captureMarkdownImageReader>;

}

type NativeChatMenuProps = Pick<ChatTimelineProps,
  'sessionId' | 'entries' | 'onFork' | 'onOpenThread' | 'onRecover' | 'forkBusyEntryId' | 'threadBusyEntryId' | 'recoveryBusyEntryId'
> & { projection: ChatTimelineProjection; onRevealEntry(entryId: string): void | Promise<void> };

export const ChatContextMenu: React.FC<{ children: React.ReactNode } & (NativeChatMenuProps |
  { sessionId: string; external: ExternalChatMenuOwner })> = (props) => {
  const { t } = useI18n();
  const external = 'external' in props ? props.external : undefined;
  const native = 'entries' in props ? props : undefined;
  const presentation = useOptionalConversationPresentation();
  const identity = native ? presentation?.identity : undefined;
  const destination = external ? external.draftKey : identity;
  const canHandoff = identity && presentation && !presentation.readOnly
    && Boolean(presentation.snapshot && (!presentation.snapshot.thread.bot_id || presentation.snapshot.thread.parent_thread_id));
  const revealEntry = native?.onRevealEntry;
  const navigation = React.useContext(ReferenceNavigationContext);
  React.useEffect(() => {
    if (!navigation || !revealEntry) return;
    navigation.revealEntry = revealEntry;
    return () => { if (navigation.revealEntry === revealEntry) delete navigation.revealEntry; };
  }, [navigation, revealEntry]);
  const root = React.useRef<HTMLDivElement>(null);
  const [sources] = React.useState(() => new Map<HTMLElement, ChatSourceData>());
  const [fileTargets] = React.useState(() => new Map<HTMLElement, ChatFileTarget>());
  const [open, setOpen] = React.useState(false);
  const [target, setTarget] = React.useState<MenuTarget | null>(null);
  const targetRef = React.useRef<MenuTarget | null>(null);
  const capturedEvent = React.useRef<Event | null>(null);
  const turnAction = React.useRef<(element: HTMLElement, action: 'quoteTurn' | 'copyTurn') => void>(() => {});
  const [memorySources, setMemorySources] = React.useState<ChatMemoryPassage[] | null>(null);
  const [imagePreview, setImagePreview] = React.useState<string | null>(null);
  const [handingOff, setHandingOff] = React.useState(false);
  const [externalHandoff, setExternalHandoff] = React.useState<{ selection?: ContentReference } | null>(null);
  const [externalMemory, setExternalMemory] = React.useState<string>();
  const closeMemory = React.useCallback(() => setMemorySources(null), []);
  const entries = native?.entries;
  const resolve = React.useCallback((source: ChatSourceData): ChatSourceData => {
    if (!entries) return source;
    const entry = entries.find(entry => entry.id === source.entryId
      || entry.type === 'message' && entry.message.role === 'toolResult' && source.entryId === `tool-result:${entry.message.toolCallId}`);
    const content = entry?.type === 'message' && 'content' in entry.message ? entry.message.content : undefined;
    return { ...source, entryId: entry?.id ?? source.entryId, offset: chatTextSourceOffset(source, Array.isArray(content) ? content : undefined) };
  }, [entries]);
  const context = React.useMemo(() => ({ sources, resolve, actOnTurn: (element: HTMLElement, action: 'quoteTurn' | 'copyTurn') => turnAction.current(element, action), more: (element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    element.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left, clientY: rect.bottom }));
  } }), [sources, resolve]);
  React.useEffect(() => subscribeRuntimeEndpointChanged(() => {
    setOpen(false); setMemorySources(null); setImagePreview(null); setHandingOff(false); setExternalHandoff(null); setExternalMemory(undefined);
  }), []);
  React.useEffect(() => {
    if (!open || !target?.selection || typeof Highlight === 'undefined' || !CSS.highlights) return;
    CSS.highlights.set('varin-chat-selection', new Highlight(target.selection));
    return () => { CSS.highlights.delete('varin-chat-selection'); };
  }, [open, target]);

  const capture = (node: EventTarget | null): MenuTarget | null => {
    const element = node instanceof Element ? node : null;
    const file = element?.closest<HTMLElement>(external ? '[data-varin-history-file],[data-varin-file-link="true"]' : '[data-varin-file-link="true"]');
    const sourceButton = element?.closest<HTMLButtonElement>('button[data-chat-source-url]');
    if (!element || !root.current?.contains(element)
      || element.closest('input,textarea,[contenteditable="true"],[data-interactive-ui],[data-conversation-ui-fragment]')
      || (element.closest('button') && !file && !sourceButton && !element.closest('img, [data-chat-more], [data-md-image-src], [data-chat-image], [data-chat-quote-object]'))) return null;
    const runtimeKey = getRuntimeKey();
    const common = { runtimeKey, ...(identity ? { identity: { ...identity } } : {}), capturedAt: new Date().toISOString() };
    const resolved = native ? new Map([...sources].map(([element, source]) => [element, resolve(source)] as const)) : sources;
    const turnId = element.closest<HTMLElement>('[data-turn-id],[data-turn-entry]')?.getAttribute('data-turn-id')
      ?? element.closest<HTMLElement>('[data-turn-entry]')?.getAttribute('data-turn-entry');
    const row = native?.projection.items.find(item => item.id === turnId);
    const item = row && native && resolveChatTimelineItem(row, native.projection.liveItem);
    const turnEntries = item?.kind === 'turn' ? item.turn.entries : item?.kind === 'entry' ? [item.entry] : [];
    const live = item?.kind === 'turn' ? item.turn.liveAssistant : item?.kind === 'live-assistant' ? item.message : undefined;
    const turn = external ? turnId ? external.turn(turnId) : undefined : captureAssistantTurn(turnEntries, live);
    const sourceFor = (itemIds: readonly string[]): MenuTarget['externalSource'] => {
      if (!external) return undefined;
      const ids = [...new Set(itemIds)];
      const turns = new Set(ids.map(id => external.itemTurn(id)));
      const relatedTurn = turns.size === 1 ? [...turns][0] : ids.length ? undefined : turnId;
      return { kind: 'external', conversationId: external.id, ...(relatedTurn ? { turnId: relatedTurn } : {}), itemIds: ids };
    };
    const externalTurnSource = turn?.passages.length ? sourceFor(turn.passages.map(passage => passage.entryId)) : undefined;
    const sourceTitle = (role?: string) => role === 'user' ? t('chat.context.userSource') : external?.title ?? 'Varin';

    const selection = window.getSelection();
    if (!element.closest('[data-chat-more]') && selection && !selection.isCollapsed && selection.rangeCount > 0) {
      const range = selection.getRangeAt(0).cloneRange();
      if (root.current.contains(range.commonAncestorContainer)) {
        const captured = captureChatSelection(range, resolved, selection.toString());
        if (captured.text) {
          const roles = new Set(captured.passages.map(passage => entries?.find(entry => entry.id === passage.entryId)).flatMap(entry =>
            entry?.type === 'message' ? [entry.message.role === 'toolResult' ? 'tool' : entry.message.role] : []));
          const role = roles.size === 1 ? [...roles][0] : undefined;
          const sourceRole = role === 'user' || role === 'assistant' || role === 'tool' ? role : undefined;
          return { kind: 'selection', ...captured, selection: range, sourceRole,
            title: captured.cardTitle || (sourceRole === 'user' ? t('chat.context.userSource') : sourceRole === 'assistant' ? 'Varin' : t('chat.context.quoteSelection')),
            sourceEntryId: captured.passages[0]?.entryId, externalSource: sourceFor(captured.passages.map(passage => passage.entryId)), ...common };
        }
      }
    }
    const image = element.closest<HTMLImageElement>('img') ?? element.closest('[data-chat-image]')?.querySelector('img');
    const imageLink = element.closest<HTMLElement>('[data-md-image-src],[data-md-image-link]');
    if ((image || imageLink) && file?.tagName !== 'BUTTON') {
      const imageElement = imageLink ?? image!;
      const sourceEntryId = imageElement.closest<HTMLElement>('[data-conversation-source-id]')?.dataset.conversationSourceId
        ?? imageElement.closest<HTMLElement>('[data-conversation-entry-id]')?.dataset.conversationEntryId;
      return { kind: 'image', text: '', href: image?.currentSrc || image?.src, element: imageElement,
        readImageOriginal: captureMarkdownImageReader(imageElement),
        reference: imageElement.closest('[data-attachment-ref],figure[data-chat-quote-object]') ? captureChatQuoteObject(imageElement) || undefined : undefined,
        sourceEntryId, externalSource: sourceFor(sourceEntryId ? [sourceEntryId] : []), ...common };
    }
    if (file) {
      const path = file.getAttribute('data-varin-file-path') || file.textContent || '';
      const captured = external ? external.fileTarget?.(file) : fileTargets.get(file) ?? {
        path, directory: file.getAttribute('data-varin-file-directory') || undefined, runtimeKey,
        open: () => {
          if (!file.isConnected || file.getAttribute('data-varin-file-path') !== path) throw new Error(t('chat.context.sourceUnavailable'));
          file.click();
        },
      };
      if (captured) return { kind: 'file', text: captured.path, element: file, ...common, file: captured };
    }
    if (sourceButton?.dataset.chatSourceUrl) return { kind: 'link', text: '', href: sourceButton.dataset.chatSourceUrl, element: sourceButton, ...common };
    const reference = captureChatQuoteObject(element);
    if (reference) return { kind: 'object', text: reference.text ?? '', reference, element: element.closest<HTMLElement>('[data-attachment-ref]') ?? undefined, ...common };
    const references = captureChatQuoteGroup(element);
    if (references?.length) return { kind: 'group', text: '', references, ...common };
    const block = captureChatSourceBlock(element, resolved);
    const source = block?.source;
    const entry = entries?.find((row): row is ChatSessionMessageEntry => row.id === source?.entryId && row.type === 'message');
    const user = source?.role === 'user' || entry?.message.role === 'user';
    const reply = source?.role === 'assistant' && turn?.text ? { turn, externalTurnSource } : {};
    const body = block ? { text: block.text, passages: block.passages, sourceEntryId: source?.entryId, entry,
      sourceRole: user ? 'user' as const : source?.role === 'tool' ? 'tool' as const : 'assistant' as const,
      title: block.cardTitle || sourceTitle(source?.role ?? entry?.message.role), streaming: source?.streaming,
      externalSource: sourceFor(source?.entryId ? [source.entryId] : []), ...common } : undefined;
    const link = element.closest<HTMLAnchorElement>('a[href]');
    if (link) return { kind: 'link', text: '', ...body, href: link.href, element: link, ...common,
      ...reply };
    if (body) return { ...body, kind: entry?.message.role === 'user' || user && block!.kind !== 'code' ? 'user' : block!.kind, ...reply };
    // Chrome has no implicit body target. The only available quote expands the
    // explicitly named turn; a blank area must never guess the last message.
    const entryForActions = turnEntries.filter((entry): entry is ChatSessionMessageEntry => entry.type === 'message' && entry.message.role === 'assistant'
      && entry.message.content.some(part => part.type === 'text' && Boolean(part.text.trim()))).at(-1);
    return turn?.text ? { kind: 'turn', text: '', turn, entry: entryForActions, externalTurnSource, ...common } : null;
  };
  const freeze = (eventTarget: EventTarget | null) => {
    const captured = capture(eventTarget);
    targetRef.current = captured;
    setTarget(captured);
    return captured;
  };
  const perform = (action: (value: MenuTarget) => void | Promise<void>) => {
    const value = targetRef.current;
    if (!value || value.runtimeKey !== getRuntimeKey()) return;
    void Promise.resolve().then(() => {
      if (value.runtimeKey === getRuntimeKey()) return action(value);
    }).catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
  };
  const copy = async (value: string) => {
    const result = await copyTextToClipboard(value);
    if (!result.ok) throw new Error(result.error);
  };
  const textReference = (value: MenuTarget, wholeTurn = false): ContentReference | undefined => {
    const capture = wholeTurn ? value.turn : value;
    if (!capture?.text) return;
    if (external) {
      const source = wholeTurn ? value.externalTurnSource : value.externalSource;
      return source ? { ref: `external-reply:${crypto.randomUUID()}`, title: external.title, label: external.title, text: capture.text, source } : undefined;
    }
    if (!value.identity) return;
    const passages = capture.passages ?? [];
    const sourceEntryId = wholeTurn ? passages[0]?.entryId : value.sourceEntryId;
    const sourceLink = sourceEntryId ? `${SOURCE_LINK}${encodeURIComponent(props.sessionId)}:${encodeURIComponent(sourceEntryId)}` : '';
    return { ref: `chat-selection:${crypto.randomUUID()}`,
      title: wholeTurn ? 'Varin' : value.title ?? t('chat.context.source'), text: capture.text,
      source: { kind: 'chat', thread: value.identity, itemId: sourceEntryId, passages, href: sourceLink,
        capturedAt: value.capturedAt, streaming: capture.streaming, role: wholeTurn ? 'assistant' : value.sourceRole } };
  };
  const quoteObject = (value: MenuTarget, reference: ContentReference) => {
    if (external?.draftKey) return insertDraftMarker(external.draftKey, referenceMarkerObject(reference));
    if (value.identity && presentation) return addChatObjectReference(value.identity, reference, presentation.api);
  };
  const quote = (value: MenuTarget, wholeTurn = false) => {
    if (value.reference) return quoteObject(value, value.reference);
    const reference = textReference(value, wholeTurn);
    if (!reference) return;
    if (external?.draftKey) return insertDraftMarker(external.draftKey, referenceMarkerObject(reference));
    if (value.identity) addContentReference(value.identity, reference);
  };
  turnAction.current = (element, action) => {
    const value = capture(element);
    if (value?.turn) void Promise.resolve(action === 'quoteTurn' ? quote(value, true) : copy(value.turn.text)).catch(error => toast.error(String(error)));
  };
  const openTarget = (value: MenuTarget) => {
    const figure = value.element?.closest('[data-md-image-src]');
    if (value.kind === 'image' && figure) figure.querySelector<HTMLButtonElement>('.md-image-frame')?.click();
    else if(value.kind==='image'&&value.element?.closest('button'))value.element.closest('button')?.click();
    else if (value.kind === 'image' && value.href) setImagePreview(value.href);
    else if (value.element?.isConnected) value.element.click();
    else if (value.href && /^(https?:|data:image\/|blob:)/u.test(value.href)) window.open(value.href, '_blank', 'noopener,noreferrer');
    else throw new Error(t('chat.context.sourceUnavailable'));
  };
  const imageAction = async (value: MenuTarget, action: 'copy' | 'save' | 'quote') => {
    if (action === 'quote' && value.reference) return quoteObject(value, value.reference);
    const insertion = action === 'quote' && destination ? beginContentReferenceInsertion(destination) : undefined;
    const controller = new AbortController();
    let original: Awaited<ReturnType<NonNullable<MenuTarget['readImageOriginal']>>> | undefined;
    try {
      const readImage = async () => {
        const attachment = value.reference?.attachment?.ref;
        if (external && attachment) return external.readAttachment(attachment, controller.signal);
        original = await value.readImageOriginal?.(controller.signal);
        if (original?.readBlob) return original.readBlob(controller.signal);
        const src = original?.src ?? value.href;
        if (!src) throw new Error(t('chat.context.sourceUnavailable'));
        const response = await fetch(src, { signal: controller.signal });
        if (!response.ok) throw new Error(t('chat.context.failed'));
        return response.blob();
      };
      const blob = await readImage();
      if (value.runtimeKey !== getRuntimeKey()) return;
      if (action === 'quote' && insertion) {
        const source = value.externalSource ?? (value.identity ? { kind: 'chat' as const, thread: value.identity,
          itemId: value.sourceEntryId, passages: [], capturedAt: value.capturedAt } : undefined);
        if (!source) return;
        const image = await fileToImageAttachment(new File([blob], 'reference', { type: blob.type }));
        if (value.runtimeKey !== getRuntimeKey()) return;
        insertion.add({ ref: `chat-image:${crypto.randomUUID()}`, title: t('chat.context.openImage'), image, source });
      } else if (action === 'save') {
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url; anchor.download = value.reference?.attachment ? value.reference.title : `image.${blob.type.split('/')[1] || 'png'}`;
        anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 0);
      } else {
        const bitmap = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width; canvas.height = bitmap.height;
        canvas.getContext('2d')!.drawImage(bitmap, 0, 0); bitmap.close();
        const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error(t('chat.context.failed'))), 'image/png'));
        if (value.runtimeKey !== getRuntimeKey()) return;
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
      }
    } finally { original?.release?.(); insertion?.dispose(); }
  };
  return <ChatActionsContext.Provider value={context}><ChatFileTargetsContext.Provider value={fileTargets}>
    <ContextMenu open={open} onOpenChange={(next, details) => {
      if (next && capturedEvent.current !== details.event && !freeze(details.event.target)) { details.cancel(); return; }
      setOpen(next);

    }}>
      <ContextMenuTrigger asChild>
        <div ref={root} className="flex min-h-0 min-w-0 flex-1"
          onContextMenuCapture={(event) => {
            if (event.target instanceof Element && event.target.closest('[data-interactive-ui],[data-conversation-ui-fragment]')) return;
            capturedEvent.current = event.nativeEvent;
            if (!freeze(event.target)) event.stopPropagation();
          }}
          onClickCapture={(event) => {
            const href = (event.target as Element).closest('a')?.getAttribute('href');
            if (!href?.startsWith(SOURCE_LINK) || !revealEntry) return;
            event.preventDefault(); event.stopPropagation();
            try {
              const [session, entry] = href.slice(SOURCE_LINK.length).split(':').map(decodeURIComponent);
              if (session !== props.sessionId || !entry) throw new Error(t('chat.context.sourceUnavailable'));
              void Promise.resolve(revealEntry(entry)).catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)));
            } catch { toast.error(t('chat.context.sourceUnavailable')); }
          }}>
          {props.children}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-48">
        {target?.kind === 'group' ? destination && target.references?.map((reference, index) => <ContextMenuItem key={reference.ref}
          onClick={() => perform(value => { if (value.references?.[index]) return quoteObject(value, value.references[index]!); })}>
          {t('chat.context.quoteTool')} · {index + 1}. {reference.title}
        </ContextMenuItem>) : target?.kind === 'image' ? <>
          {destination && <ContextMenuItem onClick={() => perform(value => imageAction(value, 'quote'))}>{t('chat.context.quoteImage')}</ContextMenuItem>}
          <ContextMenuItem onClick={() => perform(openTarget)}>{t('chat.context.openImage')}</ContextMenuItem>
          <ContextMenuItem onClick={() => perform((value) => imageAction(value, 'copy'))}>{t('chat.context.copyImage')}</ContextMenuItem>
          <ContextMenuItem onClick={() => perform((value) => imageAction(value, 'save'))}>{t('chat.context.saveImage')}</ContextMenuItem>
        </> : target?.kind === 'file' && target.file ? <ChatFileMenu target={target.file} conversation={native ? presentation ?? undefined : undefined} /> : target?.kind === 'link' ? <>
          <ContextMenuItem onClick={() => perform(openTarget)}>{t('chat.context.openLink')}</ContextMenuItem>
          <ContextMenuItem onClick={() => perform((value) => copy(value.href ?? ''))}>{t('chat.context.copyLink')}</ContextMenuItem>
          {destination && target.text && <ContextMenuItem onClick={() => perform(value => quote(value))}>{t('chat.context.quoteBlock')}</ContextMenuItem>}
          {destination && target.turn && <ContextMenuItem onClick={() => perform(value => quote(value, true))}>{t('chat.context.quoteTurn')}</ContextMenuItem>}
        </> : target ? <>
          {target.text && <ContextMenuItem onClick={() => perform((value) => copy(value.copyText ?? value.text))}>{t(target.kind === 'code' ? 'chat.context.copyCode' : 'chat.context.copy')}</ContextMenuItem>}
          {destination && (target.text || target.reference) && <ContextMenuItem onClick={() => perform(value => quote(value))}>{t(target.kind === 'selection' ? 'chat.context.quoteSelection' : target.kind === 'code' ? 'chat.context.quoteCode' : target.kind === 'object'
            ? target.reference?.source.kind === 'tool' || external && !target.reference?.attachment ? 'chat.context.quoteTool' : 'chat.context.quoteFile'
            : 'chat.context.quoteBlock')}</ContextMenuItem>}
          {target.kind === 'object' && target.element?.dataset.attachmentRef && <>
            {external && <ContextMenuItem onClick={() => perform(value => value.element?.querySelector<HTMLButtonElement>('.work-file-open')?.click())}>{t('chat.context.openFile')}</ContextMenuItem>}
            <ContextMenuItem onClick={() => perform(value => value.element?.querySelector<HTMLButtonElement>('[data-chat-attachment-download]')?.click())}>{t('chat.media.download')}</ContextMenuItem>
            <ContextMenuItem onClick={() => perform(value => copy(value.element?.dataset.attachmentRef ?? ''))}>{t('chat.attachments.copyRef')}</ContextMenuItem>
          </>}
          {target.turn && <>{destination && <ContextMenuItem onClick={() => perform(value => quote(value, true))}>{t('chat.context.quoteTurn')}</ContextMenuItem>}
            <ContextMenuItem onClick={() => perform(value => copy(value.turn!.text))}>{t('chat.context.copyTurn')}</ContextMenuItem></>}
          {canHandoff && <ContextMenuItem onClick={() => setHandingOff(true)}>{t('bot.handoff.title')}</ContextMenuItem>}
          {external?.renderHandoff && <ContextMenuItem onClick={() => perform(value => setExternalHandoff({
            selection: value.reference?.text ? { ...value.reference, attachment: undefined, image: undefined } : textReference(value, value.kind === 'turn'),
          }))}>{t('bot.handoff.title')}</ContextMenuItem>}
          {target.kind === 'selection' && external?.renderRemember && <><ContextMenuSeparator />
            <ContextMenuItem onClick={() => perform(value => setExternalMemory(value.text))}>{t('chat.context.extract')}</ContextMenuItem>
          </>}
          {external && (external.openThread && (target.text || target.turn?.text) || target.turn?.fork) && <>
            <ContextMenuSeparator />
            {external.openThread && (target.text || target.turn?.text) && <ContextMenuItem onClick={() => perform(value => {
              const reference = textReference(value, Boolean(value.turn));
              if (reference) return external.openThread!(reference);
            })}>{t('chat.messageBody.actions.openThread')}</ContextMenuItem>}
            {target.turn?.fork && <ContextMenuItem onClick={() => perform(value => value.turn?.fork?.())}>{t('external.history.forkHere')}</ContextMenuItem>}
          </>}
          {target.kind === 'selection' && native && presentation?.memory && presentation.head ? <>
            <ContextMenuSeparator />
            <ContextMenuItem disabled={!presentation.memory || !presentation.head || !target.complete} title={target.complete ? undefined : t('chat.context.sourceUnavailable')}
              onClick={() => perform((value) => setMemorySources(value.passages!))}>{t('chat.context.extract')}</ContextMenuItem>
          </> : native && target.entry && (native.onFork || native.onOpenThread || (target.kind === 'user' && native.onRecover)) ? <>
            <ContextMenuSeparator />
            {native.onOpenThread ? <ContextMenuItem disabled={!!native.threadBusyEntryId}
              onClick={() => perform((value) => native.onOpenThread!(value.entry!, { carryBlocks: true }))}>{t('chat.messageBody.actions.openThread')}</ContextMenuItem> : null}
            {native.onOpenThread && target.kind === 'turn' ? <ContextMenuItem disabled={!!native.threadBusyEntryId}
              onClick={() => perform(value => native.onOpenThread!(value.entry!, { carryBlocks: false }))}>{t('chat.messageBody.actions.openThreadWithoutBlocks')}</ContextMenuItem> : null}
            {native.onFork ? <ContextMenuItem disabled={!!native.forkBusyEntryId}
              onClick={() => perform((value) => native.onFork!(value.entry!))}>{t('chat.messageBody.actions.fork')}</ContextMenuItem> : null}
            {target.kind === 'user' && native.onRecover ? <ContextMenuItem disabled={!!native.recoveryBusyEntryId}
              onClick={() => perform((value) => native.onRecover!(value.entry!))}>{t('chat.messageBody.actions.revert')}</ContextMenuItem> : null}
          </> : null}
        </> : null}
      </ContextMenuContent>
    </ContextMenu>
    {memorySources ? <ChatMemoryDialog sessionId={props.sessionId} sources={memorySources} onClose={closeMemory} /> : null}
    {handingOff && canHandoff && <React.Suspense fallback={null}><BotHandoffDialog identity={identity} onClose={() => setHandingOff(false)} /></React.Suspense>}
    {externalHandoff && external?.renderHandoff?.(externalHandoff.selection, () => setExternalHandoff(null))}
    {externalMemory && external?.renderRemember?.(externalMemory, () => setExternalMemory(undefined))}
    {imagePreview ? <ConversationImageViewer src={imagePreview} onClose={()=>setImagePreview(null)} /> : null}
  </ChatFileTargetsContext.Provider></ChatActionsContext.Provider>;
};
