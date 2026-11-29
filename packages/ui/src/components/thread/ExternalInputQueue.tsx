import React from 'react';
import type { ExternalAgentsAPI, ExternalTurn } from '@varin/application-client';
import type { Attachment } from '@varin/protocol';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Textarea } from '@/components/ui/textarea';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';

export function ExternalInputQueue({ api, id, turns, onChange }: {
  api: ExternalAgentsAPI;
  id: string;
  turns: ExternalTurn[];
  onChange(): void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(false);
  const [selected, select] = React.useState<{ id: string; revision: number }>();
  const [input, setInput] = React.useState<{ text: string; attachments: Attachment[] }>();
  const [files, setFiles] = React.useState<Array<{ key: string; file: File }>>([]);
  const fileInput = React.useRef<HTMLInputElement>(null);
  const [error, setError] = React.useState<string>();
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    if (!selected || !open) return;
    setInput(undefined);
    setFiles([]);
    setError(undefined);
    const controller = new AbortController();
    void api.queuedInput(id, selected.id, controller.signal).then(value => {
      if (!controller.signal.aborted) setInput(value);
    }, cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => controller.abort();
  }, [api, id, open, selected]);
  const current = turns.find(turn => turn.id === selected?.id);
  const editable = current?.inputRevision !== undefined && current.inputRevision === selected?.revision;
  const update = async (withdraw: boolean) => {
    if (!selected || !input || !editable || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      if (withdraw) await api.withdrawQueuedInput(id, selected.id, selected.revision);
      else {
        const refs = input.attachments.map(file => file.ref);
        for (const { key, file } of files) {
          const uploaded = await api.uploadAttachment(id, { key, filename: file.name, mimeType: file.type || 'application/octet-stream', data: file });
          refs.push(uploaded.ref);
        }
        await api.editQueuedInput(id, selected.id, selected.revision, input.text, refs);
      }
      select(undefined);
      onChange();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setBusy(false); }
  };
  if (!turns.length && !open) return null;
  return <Dialog open={open} onOpenChange={value => { if (!busy) setOpen(value); }} onOpenChangeComplete={value => { if (!value) select(undefined); }}>
    <DialogTrigger render={<Button type="button" variant="ghost" size="sm" className="mb-1 typography-meta text-muted-foreground" />}>
      {t('external.queued')} · {turns.length}
    </DialogTrigger>
    <DialogContent>
      <DialogTitle>{t('external.queue.title')}</DialogTitle>
      <DialogDescription>{t('external.queue.description')}</DialogDescription>
      {!selected ? <div className="grid gap-1">
        {turns.map((turn, index) => <Button key={turn.id} type="button" variant="ghost" className="justify-start"
          disabled={turn.inputRevision === undefined} onClick={() => select({ id: turn.id, revision: turn.inputRevision! })}>
          <span className="truncate">{turn.inputPreview || t('external.queue.item', { number: index + 1 })}</span>
        </Button>)}
        {!turns.length && <p className="typography-meta text-muted-foreground">{t('external.queue.empty')}</p>}
      </div> : <>
        {input ? <>
          <Textarea aria-label={t('external.queue.message')} value={input.text} disabled={!editable || busy}
            onChange={event => setInput({ ...input, text: event.target.value })} />
          <div className="flex flex-wrap items-center gap-2">
            {[
              ...input.attachments.map(file => ({ key: file.ref, name: file.filename,
                remove: () => setInput({ ...input, attachments: input.attachments.filter(entry => entry.ref !== file.ref) }) })),
              ...files.map(file => ({ key: file.key, name: file.file.name,
                remove: () => setFiles(current => current.filter(entry => entry.key !== file.key)) })),
            ].map(file => <span key={file.key} className="flex min-w-0 items-center gap-1 rounded-md bg-muted pl-2 typography-meta">
              <span className="truncate" title={file.name}>{file.name}</span>
              <Button variant="ghost" size="sm" type="button" onClick={file.remove} disabled={!editable || busy} aria-label={t('external.queue.removeFile', { file: file.name })}>
                <Icon name="close" className="size-3" />
              </Button>
            </span>)}
            <input ref={fileInput} type="file" multiple hidden onChange={event => {
              const selected = Array.from(event.currentTarget.files ?? []);
              setFiles(current => [...current, ...selected.map(file => ({ file, key: crypto.randomUUID() }))]);
              event.currentTarget.value = '';
            }} />
            <Button variant="outline" size="sm" type="button" disabled={!editable || busy} onClick={() => fileInput.current?.click()}>{t('external.queue.addFiles')}</Button>
          </div>
        </> : !error && <p role="status">{t('common.loading')}</p>}
        {!editable && <p role="status" className="typography-meta text-muted-foreground">{t('external.queue.changed')}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { select(undefined); setError(undefined); }}>{t('external.history.backQueue')}</Button>
          <Button type="button" variant="ghost" size="sm" className="ml-auto" disabled={!editable || !input || busy} onClick={() => void update(true)}>{t('external.queue.withdraw')}</Button>
          <Button type="button" size="sm" disabled={!editable || !input || busy} onClick={() => void update(false)}>{t('external.save')}</Button>
        </div>
      </>}
      {error && <p role="alert" className="typography-meta text-destructive">{error}</p>}
    </DialogContent>
  </Dialog>;
}
