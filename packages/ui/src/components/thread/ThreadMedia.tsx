import { useChatQuoteObject, captureMediaReference, addChatObjectReference } from '@/components/conversation/chatQuoteObjects';
import { useI18n } from '@/lib/i18n';
import { ConversationImageViewer } from '@/components/images/ConversationImage';
import { Icon } from '@/components/icon/Icon';
import React from 'react';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { Input } from '@/components/ui/input';
import { ThreadAttachments } from './ThreadAttachments';
import { ThreadMaterialLinks } from './ThreadMaterials';
import type { OutputBody, OutputMediaHolder, StoredMedia } from '@varin/protocol';
import { getRuntimeEndpointGeneration, readThreadMediaBlob, readThreadMediaPreview, ThreadRequestError, subscribeRuntimeEndpointChanged, type ThreadMediaReader } from '@varin/application-client';
import type { ThreadIdentity, ThreadsAPI } from '@varin/application-client';
import { Button } from '@/components/ui/button';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { WorkAction } from '@/components/conversation/WorkProcessParts';

type Reader = ThreadMediaReader & Partial<Pick<ThreadsAPI, 'attachments'>>;
type Scope = { api: Reader; identity: ThreadIdentity; holder: OutputMediaHolder };

/** Only an explicit typed part reaches the byte reader. The holder supplies authority. */
export function ThreadMedia(props: Scope & { media: StoredMedia; partIndex: number; thumbnail?: boolean; imageReference?: number }) {
  const host = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  const key = JSON.stringify([host, props.identity, props.holder, props.partIndex, props.media]);
  return <MediaView key={key} {...props} host={host} />;
}
function MediaView({ api, identity, holder, media, partIndex, host, thumbnail = false, imageReference }: Scope & { media: StoredMedia; partIndex: number; host: number; thumbnail?: boolean; imageReference?: number }) {
  const { t } = useI18n();
  const figure = React.useRef<HTMLElement | null>(null);
  const captureReference = React.useCallback(() => captureMediaReference(identity, holder, media, partIndex), [identity, holder, media, partIndex]);
  const quoteTarget = useChatQuoteObject(api.attachments ? captureReference : undefined);
  const [expanded, setExpanded] = React.useState(false);
  const runtime = React.useContext(RuntimeAPIContext);
  const [saveDirectory, setSaveDirectory] = React.useState('');
  const [kind, subtype] = media.media_type.split(';', 1)[0]!.split('/');
  const player = kind === 'audio' || kind === 'video' ? kind : undefined;
  const extension = subtype === 'jpeg' ? 'jpg' : media.media_type === 'audio/mpeg' ? 'mp3' : subtype || 'bin';
  const [saveName, setSaveName] = React.useState(`${kind === 'image' ? 'image' : player ?? 'attachment'}-${partIndex}.${extension}`);
  const [saving, setSaving] = React.useState(false);
  const [savedPath, setSavedPath] = React.useState<string>();
  const [saveError, setSaveError] = React.useState<string>();
  const savingRef = React.useRef(false);
  const loaded = React.useRef<Blob | null>(null);
  const [url, setUrl] = React.useState<string>();
  const [previewUrl, setPreviewUrl] = React.useState<string>();
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const [displayFailed, setDisplayFailed] = React.useState(false);
  const pending = React.useRef<{ controller: AbortController; result: Promise<Blob | undefined> } | undefined>(undefined);
  const objectUrl = React.useRef<string | undefined>(undefined);
  const clear = React.useCallback(() => {
    pending.current?.controller.abort(); pending.current = undefined;
    if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    objectUrl.current = undefined; loaded.current = null;
  }, []);
  React.useEffect(() => clear, [clear]);
  const image = kind === 'image';
  const load = React.useCallback(() => {
    if (loaded.current && !displayFailed) return Promise.resolve(loaded.current);
    if (pending.current) return pending.current.result;
    clear();
    const controller = new AbortController();
    setUrl(undefined); setError(undefined); setDisplayFailed(false); setLoading(true);
    const read = async () => {
      try {
        const blob = await readThreadMediaBlob(api, { ...identity, holder, partIndex }, media, controller.signal);
        if (controller.signal.aborted || host !== getRuntimeEndpointGeneration()) return;
        const next = URL.createObjectURL(blob); loaded.current = blob;
        objectUrl.current = next; setUrl(next);
        return blob;
      } catch (value) {
        if (!controller.signal.aborted && host === getRuntimeEndpointGeneration()) {
          setError(value instanceof ThreadRequestError ? value.status === 404 ? 'The original media is missing.'
            : value.status === 403 ? 'Access to the original media is unavailable.'
            : value.status === 409 ? 'The original media holder changed. Refresh the conversation before retrying.'
            : `Could not read original media (${value.code}).`
            : value instanceof Error ? value.message : 'Could not read original media.');
        }
      } finally {
        if (!controller.signal.aborted && pending.current?.controller === controller) { pending.current = undefined; setLoading(false); }
      }
    };
    const result = read();
    pending.current = { controller, result };
    return result;
  }, [api, identity, holder, partIndex, media, host, clear, displayFailed]);
  const fetchPreview = React.useRef((signal: AbortSignal) => readThreadMediaPreview(api, { ...identity, holder, partIndex }, media, signal));
  fetchPreview.current = signal => readThreadMediaPreview(api, { ...identity, holder, partIndex }, media, signal);
  React.useEffect(() => {
    const element = figure.current;
    if (!image || !element) return;
    const controller = new AbortController();
    let preview: string | undefined;
    const showPreview = async () => {
      const blob = await fetchPreview.current(controller.signal).catch(() => null);
      if (!blob || controller.signal.aborted || host !== getRuntimeEndpointGeneration()) return;
      preview = URL.createObjectURL(blob);
      setPreviewUrl(preview);
    };
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); void showPreview(); }
    });
    if (observer) observer.observe(element);
    else void showPreview();
    return () => {
      observer?.disconnect();
      controller.abort();
      if (preview) URL.revokeObjectURL(preview);
    };
  }, [host, image]);
  const openOriginal = async () => {
    if (await load() && host === getRuntimeEndpointGeneration()) setExpanded(true);
  };
  const download = async () => {
    if (!await load() || !objectUrl.current || host !== getRuntimeEndpointGeneration()) return;
    const link = document.createElement('a');
    link.href = objectUrl.current; link.download = saveName;
    link.hidden = true; document.body.append(link); link.click(); link.remove();
  };
  const save = async () => {
    if (!runtime?.workspace || savingRef.current || host !== getRuntimeEndpointGeneration()) return;
    if (!saveName.trim() || /[/\\]/.test(saveName) || saveName === '.' || saveName === '..') { setSaveError('Enter a file name without a directory.'); return; }
    const destination = saveDirectory.trim();
    savingRef.current = true; setSaving(true); setSaveError(undefined); setSavedPath(undefined);
    try {
      const original = await load();
      if (!original || host !== getRuntimeEndpointGeneration()) return;
      const file = new File([original], saveName, { type: media.media_type });
      // The selected Host's existing upload/file owner handles writes and recovery.
      // This operation never calls the image provider or changes its retained resource.
      const result = await runtime.workspace.upload(destination, [file]);
      if (host !== getRuntimeEndpointGeneration()) return;
      const entry = result.entries.find(value => value.type === 'file');
      if (!result.success || !entry?.path) throw new Error('The file service did not confirm an image save.');
      setSavedPath(entry.path);
    } catch (error) {
      if (host === getRuntimeEndpointGeneration()) setSaveError(error instanceof Error ? error.message : 'Image save failed. The original image is still available.');
    } finally { savingRef.current = false; setSaving(false); }
  };
  const quote = async () => {
    if (!api.attachments || host !== getRuntimeEndpointGeneration()) return;
    try { await addChatObjectReference(identity, captureReference(), { ...api, attachments: api.attachments }); }
    catch (value) { if (host === getRuntimeEndpointGeneration()) setError(value instanceof Error ? value.message : String(value)); }
  };
  const imageUrl = previewUrl ?? url;
  const actions = <>
    {api.attachments && <button type="button" className="typography-micro text-muted-foreground hover:text-foreground" onClick={() => void quote()}>{t(image ? 'chat.context.quoteImage' : 'chat.context.quoteFile')}</button>}
    {(image || url) && <div className="flex items-center gap-3 typography-micro text-muted-foreground">
      {url ? <a href={url} download={saveName} className="inline-flex items-center gap-1 hover:text-foreground"><Icon name="download" className="size-3.5" />{t('chat.media.download')}</a>
        : <button type="button" disabled={loading} onClick={() => void download()} className="inline-flex items-center gap-1 hover:text-foreground"><Icon name="download" className="size-3.5" />{t('chat.media.download')}</button>}
      {url && <button type="button" className="hover:text-foreground" onClick={() => { setExpanded(false); clear(); setUrl(undefined); }}>{t('chat.media.close')}</button>}
    </div>}
    {image && runtime?.workspace && <details className="typography-meta text-muted-foreground"><summary className="cursor-pointer">{t('chat.media.saveToProject')}</summary>
      <div className="my-2 flex flex-wrap gap-2">
        <Input aria-label={t('chat.media.folder')} placeholder={t('chat.media.folder')} value={saveDirectory} disabled={saving} onChange={event => setSaveDirectory(event.target.value)} />
        <Input aria-label={t('chat.media.filename')} value={saveName} disabled={saving} onChange={event => setSaveName(event.target.value)} />
        <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => void save()}>{t(saving ? 'chat.media.saving' : 'chat.media.save')}</Button>
      </div>
      {savedPath && <p role="status">{t('chat.media.saved', { path: savedPath })}</p>}
      {saveError && <p role="alert">{saveError}</p>}
    </details>}
  </>;
  return <figure ref={element => { figure.current = element; quoteTarget(element); }} data-chat-quote-object={api.attachments ? true : undefined} className={thumbnail ? "work-image tool-viewed-image-media" : "my-2 max-w-full space-y-2"} aria-label="Stored media">
    {imageReference !== undefined && <figcaption className="typography-micro text-muted-foreground">{t('chat.imageReference.token', { number: imageReference })}</figcaption>}
    {!image && !player && <figcaption className="typography-meta text-muted-foreground">{media.media_type}</figcaption>}
    {error && <p role="alert" className={thumbnail ? "sr-only" : "typography-meta text-destructive"}>{error}</p>}
    {imageUrl && image && !displayFailed && <button type="button" disabled={loading} className={thumbnail ? "tool-viewed-image" : "block max-w-full overflow-hidden rounded-lg border border-border/70 bg-background"} onClick={() => void openOriginal()} aria-label={t('chat.media.view')}>
      <img src={imageUrl} alt={t('chat.media.image')} className={thumbnail ? "h-full w-full object-contain" : "max-h-[32rem] max-w-full object-contain"} decoding="async" onError={() => {
        if (previewUrl) { setPreviewUrl(undefined); return; }
        setDisplayFailed(true); setError('The browser could not display this image.');
      }} />
    </button>}
    {url && player && !displayFailed && React.createElement(player, {
      src: url, controls: true, autoPlay: true, preload: 'metadata', playsInline: player === 'video' ? true : undefined,
      className: player === 'audio' ? 'block w-full max-w-sm' : 'block max-h-[32rem] max-w-full rounded-md',
      'aria-label': t(player === 'audio' ? 'chat.media.playAudio' : 'chat.media.playVideo'),
      onError: () => { setDisplayFailed(true); setError(t('chat.media.playFailed')); },
    })}
    {!thumbnail && actions}
    {thumbnail && <div className="work-hover-actions">
      {api.attachments && <WorkAction icon="chat-quote" label={t('chat.context.quoteImage')} onClick={() => void quote()} />}
      <WorkAction icon="download" label={t('chat.media.download')} disabled={loading} onClick={() => void download()} />
    </div>}
    {(!(image ? imageUrl : url) || displayFailed && image) && !loading && <Button type="button" variant="ghost" size="sm" title={error} onClick={() => void (image ? openOriginal() : load())}>
      {player && !error && <Icon name="play" className="size-4" />}{t(error ? 'chat.media.retry' : image ? 'chat.media.view' : player === 'audio' ? 'chat.media.playAudio' : player === 'video' ? 'chat.media.playVideo' : 'chat.media.read')}
    </Button>}
    {loading && <span role="status" className="inline-flex items-center gap-2 typography-meta text-muted-foreground"><Icon name="loader-4" className="size-3.5 animate-spin" />{t('chat.media.loading')}</span>}
    {url && image && expanded && <ConversationImageViewer src={url} identity={identity} sourceId={JSON.stringify([holder,partIndex,media])} sourceReference={{ kind: 'chat', thread: identity, itemId: holder.kind === 'history' ? holder.itemId : undefined, passages: [] }} label={saveName} onClose={()=>setExpanded(false)} footer={thumbnail?actions:undefined} />}
  </figure>;
}

export function ThreadOutput({ api, identity, holder, output, messageId }: Scope & { output: OutputBody; messageId: string }) {
  return <div aria-label="Typed output">
    <ThreadMaterialLinks data={output.data} />
    {output.parts.map((part, index) => part.kind === 'text'
      ? <MarkdownRenderer key={index} messageId={`${messageId}:${index}`} content={part.text} />
      : part.kind === 'attachment' ? api.attachments ? <ThreadAttachments key={index} api={{ attachments: api.attachments }} identity={identity} attachments={[part.attachment]} /> : <p key={index}>{part.attachment.filename}</p>
      : <ThreadMedia key={index} api={api} identity={identity} holder={holder} media={part.media} partIndex={index} />)}
    <details><summary>Output data</summary><pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(output.data, null, 2)}</pre></details>
  </div>;
}
