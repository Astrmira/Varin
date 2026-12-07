import React from 'react';
import { ThreadRequestError, getRuntimeEndpointGeneration, threadMemorySourceText, type ExternalConversationSnapshot, type ExternalUserDispatchCatalog,
  type ThreadSnapshot, type ThreadsAPI } from '@varin/application-client';
import { EMPTY_THREAD_DRAFT, useThreadDraftStore } from '@/stores/useThreadDraftStore';
import { composerFileSelections } from '@/components/chat/composer/submit/fileSelections';
import { ComposerSelectedFiles } from './ComposerSelectedFiles';
import { prepareDraftFiles, prepareThreadFiles } from '@/lib/agent-runtime/fileAttachments';
import { ThreadFileDrafts } from './ThreadAttachments';
import { useI18n } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { ComposerModelAssist } from './ComposerModelAssist';
import { openExternalConversationFromNavigation, openThreadFromNavigation } from '@/lib/agent-runtime/threadNavigation';
import { ComposerRecipientPicker, type ComposerSender } from './ComposerRecipientPicker';
import { composerWorkflowFailure, directedComposerKey, type ComposerWorkflowRecipient } from './composerWorkflowState';

type Collaboration = NonNullable<ThreadsAPI['collaboration']>;
type Catalog = Awaited<ReturnType<Collaboration['dispatchCatalog']>> | ExternalUserDispatchCatalog;
type HandoffHistory = { id: string; source: string; text: string }[];
const nativeHistory = (items: ThreadSnapshot['history']): HandoffHistory => items.map(item => ({ id: item.id, source: item.source, text: threadMemorySourceText(item) })).filter(item => item.text);
const externalHistory = (items: ExternalConversationSnapshot['items']): HandoffHistory => items.filter(item => item.complete && ['assistant', 'user', 'notice'].includes(item.kind) && item.text)
  .map(item => ({ id: item.id, source: item.kind, text: item.text }));

/** Handoff is user-edited input. History is opt-in and selected by immutable references; no summary
 * request or dispatch is started by opening, selecting a recipient, or cancelling this view. */
export function ThreadHandoffForm({ api, snapshot, externalSnapshot, draftKey, referenceScope, initialText, onRecipient, onDone, refresh, ...sender }: {
  api: ThreadsAPI; snapshot?: ThreadSnapshot; externalSnapshot?: ExternalConversationSnapshot; draftKey: string; referenceScope?: string; initialText: string;
  onRecipient(recipient: ComposerWorkflowRecipient): void; onDone(): void; refresh?(): void;
} & ComposerSender) {
  const { identity, external } = sender;
  const { t } = useI18n(), key = `${draftKey}:handoff`;
  const draft = useThreadDraftStore(state => state.drafts[key] ?? EMPTY_THREAD_DRAFT);
  const original = useThreadDraftStore(state => state.drafts[draftKey] ?? EMPTY_THREAD_DRAFT);
  const patch = React.useCallback((value: Parameters<ReturnType<typeof useThreadDraftStore.getState>['patch']>[1]) => useThreadDraftStore.getState().patch(key, value), [key]);
  const attempt = draft.composerWorkflow?.handoff;
  const [host] = React.useState(getRuntimeEndpointGeneration), [cut] = React.useState(attempt?.pending?.background?.[0]?.headId ?? snapshot?.historyPage.head);
  const initial = React.useRef(initialText), alive = React.useRef(true), sending = React.useRef(false);
  const retained = attempt?.pending ?? attempt?.externalPending, receipt = attempt?.receipt ?? attempt?.externalReceipt;
  const target = attempt?.externalPending?.destination;
  const [mode, setMode] = React.useState<'existing' | 'new'>(retained || receipt ? 'new' : 'existing'), [recipient, setRecipient] = React.useState<ComposerWorkflowRecipient>();
  const [catalog, setCatalog] = React.useState<Catalog>(), [model, setModel] = React.useState(attempt?.pending?.model ?? (target?.kind === 'thread' ? target.model : '')), [thinking, setThinking] = React.useState(attempt?.pending?.thinking ?? (target?.kind === 'thread' ? target.thinking ?? '' : ''));
  const [executor, setExecutor] = React.useState(target?.kind === 'external' ? target.configurationId : '');
  const [project, setProject] = React.useState(retained?.projectId ?? ''), [workMode, setWorkMode] = React.useState<'shared' | 'read_only' | 'isolated_write'>(retained?.workMode ?? 'read_only');
  const [name, setName] = React.useState(retained?.name ?? ''), [includeFiles, setIncludeFiles] = React.useState(false);
  const [history, setHistory] = React.useState(() => snapshot ? nativeHistory(snapshot.history) : externalHistory(externalSnapshot?.items ?? []));
  const [previous, setPrevious] = React.useState<string | number | null>(snapshot?.historyPage.previous ?? externalSnapshot?.previous ?? null);
  const [selected, setSelected] = React.useState<string[]>(attempt?.pending?.background?.[0]?.itemIds ?? attempt?.externalPending?.itemIds ?? []), [busy, setBusy] = React.useState(false), [error, setError] = React.useState<string>();
  const locked = busy || Boolean(retained || receipt);
  const latestSource = React.useRef(referenceScope); latestSource.current = referenceScope;
  const current = () => alive.current && host === getRuntimeEndpointGeneration();
  React.useEffect(() => { alive.current = true; if (!useThreadDraftStore.getState().drafts[key]) patch({ text: initial.current }); return () => { alive.current = false; }; }, [key, patch]);
  const loadCatalog = React.useCallback(async () => {
    if (!api.collaboration || host !== getRuntimeEndpointGeneration()) return;
    try { const result = identity ? await api.collaboration.dispatchCatalog(identity) : await api.collaboration.externalDispatchCatalog?.(external!.id);
      if (alive.current && host === getRuntimeEndpointGeneration()) { setCatalog(result); setError(undefined); } }
    catch (cause) { if (alive.current && host === getRuntimeEndpointGeneration()) setError(composerWorkflowFailure(cause)); }
  }, [api, host, identity?.threadId, identity?.branchId, external?.id]);
  React.useEffect(() => { if (mode === 'new') void loadCatalog(); }, [mode, loadCatalog]);
  const text = () => [draft.text, ...history.filter(item => selected.includes(item.id)).map(item => `${t('composer.workflow.contextMessage')} ${item.id} (${item.source})\n${item.text}`)].filter(Boolean).join('\n\n');
  const confirm = async () => {
    if (!current() || sending.current) return;
    sending.current = true; setBusy(true); setError(undefined);
    try {
      if (mode === 'existing') {
        if (!recipient) return;
        if (includeFiles) composerFileSelections(original.selectedAttachments, latestSource.current ?? '');
        const targetKey = directedComposerKey(draftKey, 'identity' in recipient ? recipient.identity : recipient.externalId);
        const existing = useThreadDraftStore.getState().drafts[targetKey];
        if (existing?.collaboration?.attempts || existing?.collaboration?.sending || existing?.externalInput) throw new Error(t('composer.workflow.recipientPending'));
        useThreadDraftStore.getState().patch(targetKey, value => ({ text: [value.text, text()].filter(Boolean).join('\n\n'),
          ...(includeFiles ? { files: [...(value.files ?? []), ...(original.files ?? []).filter(file => !value.files?.some(previous => previous.id === file.id))],
            selectedAttachments: [...(value.selectedAttachments ?? []), ...(original.selectedAttachments ?? []).filter(file => !value.selectedAttachments?.some(previous => previous.id === file.id))] } : {}) }));
        onRecipient(recipient); onDone(); return;
      }
      if (external) {
        const dispatch = api.collaboration?.externalDispatch;
        if (!dispatch) return;
        let input = attempt?.externalPending;
        if (!input) {
          const files = includeFiles ? await prepareDraftFiles(draftKey, original.files ?? [], `external:${external.id}`,
            (file, signal) => external.api.uploadAttachment(external.id, { key: file.uploadKey ?? file.id, filename: file.filename, mimeType: file.mimeType, data: file.data }, signal)) : [];
          if (!current()) return;
          input = { conversationId: external.id, purpose: 'handoff', key: crypto.randomUUID(), text: draft.text,
            ...(name.trim() ? { name: name.trim() } : {}), ...(selected.length ? { itemIds: [...selected] } : {}),
            ...(files.length ? { attachments: files.map(file => file.ref) } : {}),
            projectId: project || null, workMode: executor ? 'shared' : workMode,
            destination: executor ? { kind: 'external', configurationId: executor } : { kind: 'thread', model, ...(thinking ? { thinking } : {}) } };
          patch({ composerWorkflow: { handoff: { externalPending: input } } });
        }
        const result = await dispatch(input);
        patch({ composerWorkflow: { handoff: { externalReceipt: result } } });
        if (current()) refresh?.();
        return;
      }
      if (!api.collaboration?.dispatch || !identity) return;
      let input = attempt?.pending;
      if (!input) {
        if (!catalog || !('runId' in catalog) || !catalog.runId) return;
        const files = includeFiles ? original.files ?? [] : [];
        const selectedFiles = includeFiles ? original.selectedAttachments ?? [] : [];
        composerFileSelections(selectedFiles, latestSource.current ?? '');
        // Capture only this explicit file choice. Upload, retry and reference reuse stay with the
        // same original Thread attachment owner; selecting a target does not transfer bytes.
        const attachments = await prepareThreadFiles(api, identity, draftKey, files);
        if (!current()) return;
        const selections = composerFileSelections(selectedFiles, latestSource.current ?? '');
        const selectedAttachments = [...attachments.map(({ ref }) => ({ ref })), ...selections];
        input = { ...identity, key: crypto.randomUUID(), runId: catalog.runId, expectedHead: catalog.headId, text: draft.text, ...(name.trim() ? { name: name.trim() } : {}),
          model, ...(thinking ? { thinking } : {}), projectId: project || null, workMode,
          ...(selected.length && cut ? { background: [{ threadId: identity.threadId, branchId: identity.branchId, headId: cut, itemIds: [...selected] }] } : {}),
          ...(selectedAttachments.length ? { attachments: selectedAttachments } : {}) };
        patch({ composerWorkflow: { handoff: { pending: input } } });
      }
      const receipt = await api.collaboration.dispatch(input);
      patch({ composerWorkflow: { handoff: { receipt } } });
      if (current()) refresh?.();
    } catch (cause) {
      const request = useThreadDraftStore.getState().drafts[key]?.composerWorkflow?.handoff;
      if (request && cause instanceof ThreadRequestError && cause.admission === 'not_started') patch({ composerWorkflow: { handoff: { ...request, rejected: true } } });
      if (current()) setError(composerWorkflowFailure(cause));
    }
    finally { sending.current = false; if (current()) setBusy(false); }
  };
  const selectedModel = catalog?.models.find(candidate => candidate.id === model);
  const externalCatalog = catalog && 'directory' in catalog ? catalog : undefined;
  const unavailable = catalog && 'unavailable' in catalog ? catalog.unavailable : undefined;
  const includeSelections = !external && (original.selectedAttachments?.length ?? 0) > 0;
  const loadHistory = async () => {
    if (typeof previous === 'string' && identity && cut) {
      const page = await api.historyPage(identity, { headId: cut, beforeId: previous });
      if (current()) { setHistory(old => [...nativeHistory(page.items), ...old]); setPrevious(page.previous); }
    } else if (typeof previous === 'number' && external) {
      const page = await external.api.read(external.id, previous);
      if (current()) { setHistory(old => [...externalHistory(page.items), ...old]); setPrevious(page.previous ?? null); }
    }
  };
  return <div className="space-y-3 typography-ui-label">
    <p className="text-muted-foreground">{t('composer.handoff.background')}</p>
    <label className="block space-y-1">{t('composer.handoff.target')}<select aria-label={t('composer.handoff.target')} value={mode} disabled={locked} onChange={event => setMode(event.target.value as 'existing' | 'new')} className="w-full rounded border bg-background p-2"><option value="existing">{t('composer.workflow.existingTask')}</option><option value="new">{t('composer.handoff.new')}</option></select></label>
    {mode === 'existing' && (recipient ? <div className="flex items-center gap-2"><span className="min-w-0 flex-1 truncate">{recipient.name}</span><Button type="button" variant="ghost" disabled={locked} onClick={() => setRecipient(undefined)}>{t('composer.workflow.changeRecipient')}</Button></div> : <ComposerRecipientPicker api={api} {...sender} onSelect={setRecipient} />)}
    {mode === 'new' && <>
      <label className="block space-y-1">{t('composer.name')}<input aria-label={t('composer.name')} value={name} disabled={locked} onChange={event => setName(event.target.value)} className="w-full rounded border bg-background p-2" /></label>
      {externalCatalog?.executors.length ? <label className="block space-y-1">{t('external.handoff.executor')}<select value={executor} disabled={locked} onChange={event => setExecutor(event.target.value)} className="w-full rounded border bg-background p-2">
        <option value="">Varin</option>{externalCatalog.executors.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}</select></label> : null}
      {!executor && <label className="block space-y-1">{t('composer.command.model')}<select aria-label={t('composer.command.model')} value={model} disabled={locked || !catalog} onChange={event => { setModel(event.target.value); setThinking(''); }} className="w-full rounded border bg-background p-2"><option value="">{t('composer.workflow.chooseModel')}</option>{catalog?.models.map(choice => <option key={choice.id} value={choice.id}>{choice.name} · {choice.channelName}</option>)}</select></label>}
      {!executor && Boolean(selectedModel?.thinkingLevels?.length) && <label className="block space-y-1">{t('composer.command.thinking')}<select aria-label={t('composer.command.thinking')} value={thinking} disabled={locked} onChange={event => setThinking(event.target.value)} className="w-full rounded border bg-background p-2"><option value="">{selectedModel?.defaultThinkingLevel ?? t('composer.workflow.modelDefault')}</option>{selectedModel?.thinkingLevels?.map(level => <option key={level} value={level}>{level}</option>)}</select></label>}
      <label className="block space-y-1">{t('composer.workflow.executionSource')}<select aria-label={t('composer.workflow.executionSource')} value={project} disabled={locked || !catalog} onChange={event => setProject(event.target.value)} className="w-full rounded border bg-background p-2"><option value="">{externalCatalog?.directory ? t('external.handoff.originalDirectory', { directory: externalCatalog.directory }) : t('composer.workflow.noProject')}</option>{catalog?.projects.map(choice => <option key={choice.id} value={choice.id}>{choice.name} · {choice.path}</option>)}</select></label>
      {(project || externalCatalog?.directory) && <label className="block space-y-1">{t('composer.workflow.workMode')}<select aria-label={t('composer.workflow.workMode')} value={executor ? 'shared' : workMode} disabled={locked || Boolean(executor)} onChange={event => setWorkMode(event.target.value as typeof workMode)} className="w-full rounded border bg-background p-2">{(['read_only', 'shared', 'isolated_write'] as const).map(value => <option key={value} value={value}>{t(`composer.workflow.workMode.${value}`)}</option>)}</select></label>}
      {unavailable && <p role="alert">{unavailable}</p>}
      {!catalog && !error && <p role="status">{t('common.loading')}</p>}
    </>}
    <label className="block space-y-1">{t('composer.handoff.instructions')}<textarea aria-label={t('composer.handoff.instructions')} rows={4} value={draft.text} disabled={locked} onChange={event => patch({ text: event.target.value })} className="w-full resize-y rounded border bg-background p-2" /></label>
    <details><summary>{t('composer.workflow.chooseContext')}</summary><div className="max-h-48 space-y-2 overflow-y-auto py-2">{history.map(item => <label key={item.id} className="flex items-start gap-2"><input type="checkbox" disabled={locked} checked={selected.includes(item.id)} onChange={event => setSelected(previous => event.target.checked ? [...previous, item.id] : previous.filter(id => id !== item.id))} /><span className="line-clamp-3">{item.source} · {item.text}</span></label>)}</div>
      {previous && <Button type="button" variant="ghost" size="sm" disabled={locked} onClick={() => { setBusy(true); void loadHistory().catch(cause => { if (current()) setError(composerWorkflowFailure(cause)); }).finally(() => { if (current()) setBusy(false); }); }}>{t('composer.menu.more')}</Button>}
    </details>
    {attempt?.pending && <div className="space-y-1 text-muted-foreground"><p>{t('composer.workflow.retrySameHandoff')}</p>{attempt.pending.background?.map(source => <p key={`${source.threadId}:${source.branchId}:${source.headId}`}>{source.threadId} · {source.branchId} · {source.headId}<br />{source.itemIds.join(', ')}</p>)}{attempt.pending.attachments?.map((file, index) => <p key={index}>{'ref' in file ? file.ref : file.path}</p>)}</div>}
    {!retained && Boolean(original.files?.length || includeSelections) && <><label className="flex items-center gap-2"><input type="checkbox" checked={includeFiles} disabled={locked} onChange={event => setIncludeFiles(event.target.checked)} />{t('composer.workflow.includeDraftFiles')}</label>{includeFiles && <><ThreadFileDrafts files={original.files} locked onRemove={() => {}} />{includeSelections && <ComposerSelectedFiles files={original.selectedAttachments} locked onRemove={() => {}} />}</>}</>}
    <ComposerModelAssist api={api} identity={identity} externalId={external?.id} draftKey={draftKey} text={text()} purpose="handoff" disabled={locked} onApply={text => { patch({ text }); setSelected([]); }} />
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {receipt ? <div role="status">{t('composer.workflow.handoffAccepted')} · {'threadId' in receipt ? receipt.threadId : receipt.kind === 'thread' ? receipt.identity.threadId : receipt.id}
      <Button type="button" variant="ghost" onClick={() => {
        if ('threadId' in receipt) {
          onRecipient({ identity: { runtime: 'agent', threadId: receipt.threadId, branchId: receipt.branchId }, name: name || receipt.threadId });
          onDone();
        } else {
          const open = receipt.kind === 'thread' ? openThreadFromNavigation(receipt.identity) : openExternalConversationFromNavigation(receipt.id);
          void open.then(onDone, cause => { if (current()) setError(composerWorkflowFailure(cause)); });
        }
      }}>{t('composer.workflow.openRecipient')}</Button></div>
      : <Button type="button" disabled={busy || !retained && !draft.text.trim() || (mode === 'existing' ? !recipient : !retained && (!catalog || Boolean(unavailable) || !(executor || model)))} onClick={() => void confirm()}>{t(retained ? 'composer.menu.retry' : mode === 'existing' ? 'composer.workflow.prepareMessage' : 'composer.confirm')}</Button>}
    {receipt && <Button type="button" variant="ghost" onClick={() => { patch({ text: '', composerWorkflow: undefined }); setSelected([]); setIncludeFiles(false); setModel(''); setExecutor(''); void loadCatalog(); }}>{t('composer.workflow.newHandoff')}</Button>}
    {attempt?.rejected && <Button type="button" variant="ghost" onClick={() => { patch({ composerWorkflow: undefined }); void loadCatalog(); }}>{t('composer.workflow.editRetry')}</Button>}
    {mode === 'new' && !catalog && error && <Button type="button" variant="ghost" onClick={() => void loadCatalog()}>{t('composer.menu.retry')}</Button>}
  </div>;
}
