import React from 'react';
import { getRuntimeEndpointGeneration } from '@varin/application-client';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { useI18n } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

export function ImageSaveForm({ filename, read }: { filename: string; read(signal: AbortSignal): Promise<Blob | undefined> }) {
  const { t } = useI18n();
  const workspace = React.useContext(RuntimeAPIContext)?.workspace;
  const [folder, setFolder] = React.useState('');
  const [name, setName] = React.useState(filename);
  const [saving, setSaving] = React.useState(false);
  const [savedPath, setSavedPath] = React.useState<string>();
  const [error, setError] = React.useState<string>();
  const pending = React.useRef<AbortController | undefined>(undefined);
  React.useEffect(() => () => pending.current?.abort(), []);
  const submit = async () => {
    if (!workspace || pending.current) return;
    if (!name.trim() || /[/\\]/.test(name) || name === '.' || name === '..') { setError('Enter a file name without a directory.'); return; }
    const host = getRuntimeEndpointGeneration(), controller = new AbortController();
    pending.current = controller;
    const current = () => !controller.signal.aborted && host === getRuntimeEndpointGeneration();
    setSaving(true); setError(undefined); setSavedPath(undefined);
    try {
      const original = await read(controller.signal);
      if (!current()) return;
      if (!original) throw new Error(t('chat.context.sourceUnavailable'));
      const result = await workspace.upload(folder.trim(), [new File([original], name, { type: original.type })]);
      if (!current()) return;
      const entry = result.entries.find(value => value.type === 'file');
      if (!result.success || !entry?.path) throw new Error('The file service did not confirm an image save.');
      setSavedPath(entry.path);
    } catch (failure) {
      if (current()) setError(failure instanceof Error ? failure.message : 'Image save failed.');
    } finally {
      pending.current = undefined;
      if (!controller.signal.aborted) setSaving(false);
    }
  };
  return <div>
    <div className="my-2 flex flex-wrap gap-2">
      <Input aria-label={t('chat.media.folder')} placeholder={t('chat.media.folder')} value={folder} disabled={saving} onChange={event => setFolder(event.target.value)} />
      <Input aria-label={t('chat.media.filename')} value={name} disabled={saving} onChange={event => setName(event.target.value)} />
      <Button type="button" variant="outline" size="sm" disabled={saving} onClick={() => void submit()}>{t(saving ? 'chat.media.saving' : 'chat.media.save')}</Button>
    </div>
    {savedPath && <p role="status" className="break-words typography-meta">{t('chat.media.saved', { path: savedPath })}</p>}
    {error && <p role="alert" className="break-words typography-meta text-destructive">{error}</p>}
  </div>;
}
