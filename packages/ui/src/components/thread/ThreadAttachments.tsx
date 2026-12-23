import React from 'react';
import { useChatQuoteObject, captureAttachmentReference, addChatObjectReference } from '@/components/conversation/chatQuoteObjects';
import { getRuntimeEndpointGeneration, type ThreadIdentity, type ThreadsAPI, type ContentReference } from '@varin/application-client';
import type { Attachment } from '@varin/protocol';
import { Icon } from '@/components/icon/Icon';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { ConversationImageViewer } from '@/components/images/ConversationImage';
import { DraftFileImages } from '@/components/images/DraftFileImages';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useI18n } from '@/lib/i18n';
import { attachmentSize, updateDraftFileAnnotation } from '@/lib/agent-runtime/fileAttachments';
import type { DraftFileAttachment } from '@/stores/useThreadDraftStore';
import { WorkAction, WorkButton } from '@/components/conversation/WorkProcessParts';
import { ChatMoreButton } from '@/components/conversation/ChatContextMenu';

type Reader = { api: Pick<ThreadsAPI, 'attachments'>; identity: ThreadIdentity };
type AttachmentReaders = {
  read?: (ref: string, signal: AbortSignal) => Promise<Blob>;
  readPreview?: (ref: string, signal: AbortSignal) => Promise<Blob | null>;
};
type ExternalQuote = { source: Extract<ContentReference['source'], { kind: 'external' }>; quote?(reference: ContentReference): Promise<void> };
/** Fixed typed objects only: names, Markdown paths and arbitrary tool JSON never become file grants. */
export function ThreadAttachments({ attachments, api, identity, read, readPreview, external, userImages = false }: Partial<Reader> & AttachmentReaders & { attachments?: readonly Attachment[]; external?: ExternalQuote; userImages?: boolean }) {
  const { t } = useI18n();
  if (!attachments?.length) return null;
  return <div role="group" className={userImages ? 'contents' : 'work-file-grid'} aria-label={t('chat.attachments.files')}>
    {attachments.map((attachment, index) => <AttachmentCard key={JSON.stringify([getRuntimeEndpointGeneration(), identity, attachment.ref, index])}
      attachment={attachment} api={api} identity={identity} read={read} readPreview={readPreview} external={external} userImage={userImages} />)}
  </div>;
}

export function ThreadFileDrafts({ files = [], locked, onRemove, draftKey, onReference }: {
  files?: readonly DraftFileAttachment[]; locked: boolean; onRemove(id: string): void; draftKey?: string; onReference?(reference: number): void;
}) {
  const { t } = useI18n();
  const images = React.useMemo(() => files.filter(file => file.mimeType.startsWith('image/')), [files]);
  return files.length ? <div role="group" className="flex flex-wrap gap-2" aria-label={t('chat.attachments.files')}>
    <DraftFileImages key={draftKey} files={images} locked={locked} onRemove={onRemove} onReference={onReference}
      onUpdate={draftKey ? (id, doc, image) => updateDraftFileAnnotation(draftKey, id, doc, image) : undefined} />
    {files.filter(file => !file.mimeType.startsWith('image/')).map(file => <div key={file.id} className="min-w-0 max-w-full rounded-lg border border-border/60 p-2">
      <div className="flex items-start gap-2">
        <AttachmentCard draft attachment={{ ref: '', filename: file.filename, mimeType: file.mimeType, byteLength: file.data.size }} data={file.data} />
        <button type="button" disabled={locked || file.status === 'preparing'} aria-label={t('chat.attachments.remove', { name: file.filename })}
          onClick={() => onRemove(file.id)} className="text-muted-foreground hover:text-foreground disabled:opacity-40"><Icon name="close" className="size-4" /></button>
      </div>
    </div>)}
    {files.filter(file => file.status === 'preparing' || file.status === 'failed').map(file => <p key={file.id} role={file.status === 'failed' ? 'alert' : 'status'} className={`w-full typography-micro ${file.status === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>
      {file.filename} · {t(`chat.attachments.${file.status}`)}{file.error ? `: ${file.error}` : ''}
    </p>)}
  </div> : null;
}

function saveAttachmentUrl(url: string, filename: string) {
  const link = document.createElement('a'); link.href = url; link.download = filename;
  link.hidden = true; document.body.append(link); link.click(); link.remove();
}

export async function downloadAttachment({ api, identity }: Reader, attachment: Attachment) {
  const host = getRuntimeEndpointGeneration();
  const blob = await api.attachments.read(identity, { ref: attachment.ref });
  if (host !== getRuntimeEndpointGeneration()) return;
  const url = URL.createObjectURL(blob);
  try { saveAttachmentUrl(url, attachment.filename); }
  finally { setTimeout(() => URL.revokeObjectURL(url), 0); }
}

export function AttachmentPreview(props: Reader & { attachment: Attachment; onDismiss(): void }) {
  return <AttachmentCard key={props.attachment.ref} {...props} />;
}

function AttachmentCard({ attachment, data, api, identity, read, readPreview, draft, external, userImage, onDismiss }: { attachment: Attachment; data?: Blob; draft?: boolean; external?: ExternalQuote; userImage?: boolean; onDismiss?(): void } & Partial<Reader> & AttachmentReaders) {
  const { t } = useI18n();
  const localId=React.useId();
  const host = getRuntimeEndpointGeneration();
  const image = attachment.mimeType.startsWith('image/');
  const pdf = attachment.mimeType === 'application/pdf';
  const text = attachment.mimeType.startsWith('text/') || ['application/json', 'application/xml'].includes(attachment.mimeType);
  const [open, setOpen] = React.useState(!!onDismiss);
  const changeOpen = (next: boolean) => { setOpen(next); if (!next) onDismiss?.(); };
  const [url, setUrl] = React.useState<string>();
  const [imagePreview, setImagePreview] = React.useState<string>();
  const [preview, setPreview] = React.useState<string>();
  const [error, setError] = React.useState<string>();
  const [busy, setBusy] = React.useState(false);
  const card = React.useRef<HTMLDivElement>(null);
  const captureReference = React.useCallback((): ContentReference => external
    ? { ref: `attachment-selection:${crypto.randomUUID()}`, title: attachment.filename, attachment: { ref: attachment.ref }, source: external.source }
    : captureAttachmentReference(identity!, attachment,
      card.current?.closest<HTMLElement>('[data-conversation-entry-id]')?.dataset.conversationEntryId), [attachment, identity, external]);
  const hasTarget = !draft && (external || api && identity) && attachment.ref;
  const quoteTarget = useChatQuoteObject(hasTarget ? captureReference : undefined);
  const owner = React.useRef<{ controller?: AbortController; url?: string; blob?: Blob }>({});
  React.useEffect(() => {
    const state = owner.current;
    return () => {
      state.controller?.abort();
      if (state.url) URL.revokeObjectURL(state.url);
      state.controller = undefined; state.url = undefined; state.blob = undefined;
    };
  }, []);
  const load = async () => {
    const state = owner.current;
    if (state.blob || state.controller) return state.blob;
    const controller = new AbortController(); state.controller = controller;
    setBusy(true); setError(undefined);
    try {
      const blob = data ?? (read ? await read(attachment.ref, controller.signal) : api && identity ? await api.attachments.read(identity, { ref: attachment.ref }, controller.signal) : undefined);
      if (!blob) throw new Error('The original attachment reader is unavailable.');
      if (controller.signal.aborted || host !== getRuntimeEndpointGeneration()) return;
      state.blob = blob; state.url = URL.createObjectURL(blob.slice(0, blob.size, attachment.mimeType)); setUrl(state.url);
      if (text) {
        const value = await blob.text();
        if (!controller.signal.aborted && host === getRuntimeEndpointGeneration()) setPreview(value);
      }
      return blob;
    } catch (failure) {
      if (!controller.signal.aborted && host === getRuntimeEndpointGeneration()) setError(failure instanceof Error ? failure.message : String(failure));
    } finally { if (!controller.signal.aborted) { state.controller = undefined; setBusy(false); } }
  };
  const quote = async () => {
    if (!attachment.ref || host !== getRuntimeEndpointGeneration()) return;
    try {
      if (external?.quote) await external.quote(captureReference());
      else if (identity && api) await addChatObjectReference(identity, captureReference(), api);
    }
    catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); }
  };
  const download = async () => {
    const blob = await load();
    if (!blob || !owner.current.url || host !== getRuntimeEndpointGeneration()) return;
    saveAttachmentUrl(owner.current.url, attachment.filename);
  };
  React.useEffect(() => { if (onDismiss) void load(); }, []);
  const previewReader = React.useRef<(signal: AbortSignal) => Promise<Blob | null | undefined>>(undefined);
  previewReader.current = async signal => {
    if (data) return data;
    if (readPreview) return readPreview(attachment.ref, signal);
    if (!read && identity) return api?.attachments.preview?.(identity, { ref: attachment.ref }, signal);
  };
  React.useEffect(() => {
    if (!image || !card.current || typeof IntersectionObserver === 'undefined') return;
    const controller = new AbortController();
    let previewUrl: string | undefined;
    const showPreview = async () => {
      const blob = await previewReader.current?.(controller.signal).catch(() => undefined);
      if (!blob || controller.signal.aborted || host !== getRuntimeEndpointGeneration()) return;
      previewUrl = URL.createObjectURL(blob);
      setImagePreview(previewUrl);
    };
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer.disconnect(); void showPreview(); }
    });
    observer.observe(card.current);
    return () => {
      observer.disconnect();
      controller.abort();
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [data, host, image]);
  const photo = imagePreview ?? url;
  const imageViewer = open && url && image && <ConversationImageViewer src={url} identity={identity} sourceId={attachment.ref || localId}
    sourceReference={identity ? captureReference().source : undefined} label={attachment.filename} onClose={() => changeOpen(false)} />;
  if (image && userImage) return <div ref={node => { card.current = node; quoteTarget(node); }} data-chat-quote-object={hasTarget ? true : undefined}
    data-attachment-ref={attachment.ref} data-chat-image data-chat-user-image data-chat-image-filename={attachment.filename} className="chat-user-image work-image">
    <button type="button" data-chat-image-open className="chat-user-image-preview" disabled={busy}
      aria-label={t('chat.attachments.preview', { name: attachment.filename })} title={error ?? attachment.filename}
      onClick={() => { setOpen(true); void load(); }}>
      {photo ? <img src={photo} alt={attachment.filename} decoding="async" /> : <Icon name={busy ? 'loader-4' : 'file-image'} className={busy ? 'size-5 motion-safe:animate-spin' : 'size-5'} />}
    </button>
    <div className="work-hover-actions"><ChatMoreButton /></div>
    {error && <span role="alert" className="sr-only">{error}</span>}
    {imageViewer}
  </div>;
  const dialog = imageViewer || <Dialog open={open} onOpenChange={changeOpen}><DialogContent className="max-w-[90vw]" aria-describedby={undefined}><DialogTitle className="break-words">{attachment.filename}</DialogTitle>
    {url && image ? <img src={url} alt={attachment.filename} className="max-h-[70vh] max-w-full object-contain" />
      : url && pdf ? <iframe sandbox="" src={url} title={attachment.filename} className="h-[65vh] w-full" />
        : preview !== undefined ? <pre className="max-h-[65vh] overflow-auto whitespace-pre-wrap break-words text-sm">{preview}</pre>
          : busy ? <p role="status">{t('chat.media.loading')}</p> : !error ? <p>{t('chat.attachments.noPreview')}</p> : null}
    {error && <p role="alert">{error}</p>}
    <div className="flex gap-3 typography-meta">
      {!draft && <WorkButton aria-label={`${t('chat.media.download')}: ${attachment.filename}`} disabled={busy} onClick={() => void download()}>{t('chat.media.download')}</WorkButton>}
      {/* Do not open executable/HTML bytes under the application's Blob origin. */}
      {url && (image && attachment.mimeType !== 'image/svg+xml' || pdf) && <a href={url} target="_blank" rel="noopener noreferrer">{t('chat.attachments.open')}</a>}
    </div>
  </DialogContent></Dialog>;
  if (onDismiss) return dialog;
  return <div ref={node => { card.current = node; quoteTarget(node); }} data-chat-quote-object={hasTarget ? true : undefined} role="group" aria-label={attachment.filename} aria-busy={busy}
    className={draft ? 'min-w-0 max-w-full typography-meta' : 'work-file-tile typography-meta'} data-attachment-ref={attachment.ref || undefined}>
    <button type="button" title={attachment.filename} aria-label={t('chat.attachments.preview', { name: attachment.filename })}
      className="work-file-open flex max-w-full items-center gap-2 text-left" onClick={() => { setOpen(true); void load(); }}>
      {image && photo ? <img src={photo} alt={attachment.filename} className="size-12 rounded object-cover" /> : <Icon name={image ? 'file-image' : pdf ? 'file-pdf' : 'file'} className="size-5 shrink-0" />}
      <span className="min-w-0"><span className="block max-w-64 break-words" title={attachment.filename}>{attachment.filename}</span>
        <span className="block typography-micro text-muted-foreground">{attachment.filename.includes('.') && `${attachment.filename.split('.').at(-1)!.toUpperCase()} · `}{attachmentSize(attachment.byteLength)}</span></span>
    </button>
    {!draft && <div className="work-hover-actions">
      {(external?.quote || api && identity) && attachment.ref && <WorkAction icon="chat-quote" label={t(image ? 'chat.context.quoteImage' : 'chat.context.quoteFile')} disabled={busy} onClick={() => void quote()} />}
      <WorkAction icon="download" data-chat-attachment-download label={`${t('chat.media.download')}: ${attachment.filename}`} disabled={busy} onClick={() => void download()} />
      {attachment.ref && <WorkAction icon="file-copy" label={`${t('chat.attachments.copyRef')}: ${attachment.filename}`} onClick={() => void copyTextToClipboard(attachment.ref).then(result => { if (!result.ok) setError(result.error); })} />}
    </div>}
    {busy && <p role="status">{t('chat.media.loading')}</p>}
    {error && <p role="alert" className="break-words text-destructive">{error}</p>}
    {dialog}
  </div>;
}
