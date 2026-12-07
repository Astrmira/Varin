import React from 'react';
import { composerWorkflowFailure } from './composerWorkflowState';
import { ThreadRequestError, getRuntimeEndpointGeneration, getThreadObservationBus, type ExternalUserDispatchCatalog, type ThreadDispatchCatalog, type ThreadIdentity, type ThreadsAPI } from '@varin/application-client';
import { EMPTY_THREAD_DRAFT, useThreadDraftStore } from '@/stores/useThreadDraftStore';
import { readComposerAssistResult, readExternalComposerAssistResult } from '@/lib/agent-runtime/composerAssist';
import { useI18n } from '@/lib/i18n';
import { Button } from '@/components/ui/button';

/** An explicit normal Agent task, followed by review. Merely opening a workflow never calls a model. */
export function ComposerModelAssist({ api, identity, externalId, draftKey, text, purpose, disabled, onApply }: { api: ThreadsAPI; identity?: ThreadIdentity; externalId?: string; draftKey: string; text: string; purpose: 'memory' | 'handoff'; disabled?: boolean; onApply(text: string): void }) {
  const { t } = useI18n(), key = `${draftKey}:assist:${purpose}`;
  const draft = useThreadDraftStore(state => state.drafts[key] ?? EMPTY_THREAD_DRAFT), state = draft.composerWorkflow?.assist;
  const patch = React.useCallback((value: NonNullable<typeof state>) => useThreadDraftStore.getState().patch(key, { composerWorkflow: { assist: value } }), [key]);
  const receipt = state?.receipt ?? state?.externalReceipt;
  const retained = state?.pending ?? state?.externalPending;
  const savedSelection = state?.externalPending?.destination;
  const [host] = React.useState(getRuntimeEndpointGeneration), [open, setOpen] = React.useState(Boolean(retained || receipt));
  const [catalog, setCatalog] = React.useState<ThreadDispatchCatalog | ExternalUserDispatchCatalog>(), [model, setModel] = React.useState(state?.pending?.model ?? (savedSelection?.kind === 'thread' ? savedSelection.model : ''));
  const [busy, setBusy] = React.useState(false), [error, setError] = React.useState<string>();
  const pending = React.useRef(false), alive = React.useRef(true);
  const current = () => alive.current && host === getRuntimeEndpointGeneration();
  React.useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  React.useEffect(() => {
    if (!open || !api.collaboration) return;
    const abort = new AbortController();
    const read = identity ? api.collaboration.dispatchCatalog(identity, abort.signal)
      : externalId ? api.collaboration.externalDispatchCatalog?.(externalId, abort.signal) : undefined;
    void read?.then(value => {
      if (!abort.signal.aborted && host === getRuntimeEndpointGeneration()) { setCatalog(value); setError(undefined); }
    }, cause => { if (!abort.signal.aborted && host === getRuntimeEndpointGeneration()) setError(composerWorkflowFailure(cause)); });
    return () => abort.abort();
  }, [api, host, identity?.threadId, identity?.branchId, externalId, open]);
  const [readVersion, setReadVersion] = React.useState(0);
  React.useEffect(() => {
    if (!open || !receipt || state?.result || state?.failure) return;
    const controller = new AbortController(); let reading = false, dirty = false;
    const settlement = 'identity' in receipt ? { externalReceipt: receipt } : { receipt };
    const read = async () => {
      if (controller.signal.aborted || host !== getRuntimeEndpointGeneration()) return;
      if (reading) { dirty = true; return; } reading = true;
      try {
        do { dirty = false; const result = 'identity' in receipt ? await readExternalComposerAssistResult(api, receipt, controller.signal)
          : await readComposerAssistResult(api, identity!, receipt, controller.signal);
          if (controller.signal.aborted || host !== getRuntimeEndpointGeneration()) return;
          if (result.status === 'ready') { patch({ ...settlement, result: result.text }); return; }
          if (result.status === 'failed') { patch({ ...settlement, failure: result.message }); return; }
        } while (dirty);
      } catch (cause) { if (!controller.signal.aborted && host === getRuntimeEndpointGeneration()) setError(composerWorkflowFailure(cause)); }
      finally { reading = false; }
    };
    const bus = getThreadObservationBus(api);
    const threadIds = 'identity' in receipt ? [receipt.identity.threadId] : [...new Set([identity!.threadId, receipt.threadId])];
    const subscriptions = threadIds.map(threadId => bus.subscribe({
      threadId, kinds: ['child.*', 'execution.*', 'run.*', 'operation.*'],
    }, () => void read()));
    void read(); return () => { subscriptions.forEach(unsubscribe => unsubscribe()); controller.abort(); };

  }, [api, host, identity, open, patch, readVersion, receipt, state?.result, state?.failure]);
  if (!api.collaboration || (identity ? !api.collaboration.dispatch : !api.collaboration.externalDispatch || !externalId)) return null;
  const unavailable = catalog && 'unavailable' in catalog ? catalog.unavailable : undefined;
  const ready = Boolean(catalog && !unavailable && (externalId || 'runId' in catalog && catalog.runId));
  const start = async () => {
    if (pending.current || !current() || disabled || !retained && !ready) return;
    pending.current = true; setBusy(true); setError(undefined);
    const prompt = `${t(purpose === 'memory' ? 'composer.workflow.assistMemoryPrompt' : 'composer.workflow.assistHandoffPrompt')}\n\n${text}`;
    try {
      if (identity) {
        const source = catalog as ThreadDispatchCatalog;
        const input = state?.pending ?? { ...identity, key: crypto.randomUUID(), runId: source.runId!, expectedHead: source.headId,
          model, projectId: null, workMode: 'read_only' as const, text: prompt };
        patch({ pending: input });
        const receipt = await api.collaboration!.dispatch(input);
        const latest = useThreadDraftStore.getState().drafts[key]?.composerWorkflow?.assist;
        patch({ ...(latest?.receipt?.executionId === receipt.executionId ? latest : {}), pending: undefined, receipt });
      } else {
        const input = state?.externalPending ?? { conversationId: externalId!, key: crypto.randomUUID(), purpose: 'assist' as const,
          destination: { kind: 'thread' as const, model }, projectId: null, workMode: 'read_only' as const, text: prompt };
        patch({ externalPending: input });
        const externalReceipt = await api.collaboration!.externalDispatch!(input);
        if (externalReceipt.kind !== 'thread') throw new Error('The drafting task returned an unexpected receipt');
        patch({ externalReceipt });
      }
    } catch (cause) {
      if (cause instanceof ThreadRequestError && cause.admission === 'not_started')
        patch({ ...useThreadDraftStore.getState().drafts[key]?.composerWorkflow?.assist, rejected: true });
      if (current()) setError(composerWorkflowFailure(cause));
    }
    finally { pending.current = false; if (current()) setBusy(false); }
  };
  return <div className="space-y-2 border-t border-border/50 pt-2">
    <Button type="button" variant="ghost" size="sm" disabled={disabled} aria-expanded={open} onClick={() => setOpen(value => !value)}>{t('composer.workflow.assist')}</Button>
    {open && <div className="space-y-2">
      <p className="text-muted-foreground">{t('composer.workflow.assistDisclosure')}</p>
      {!receipt && <><select aria-label={t('composer.workflow.assistModel')} value={model} disabled={disabled || busy || Boolean(retained)} onChange={event => setModel(event.target.value)} className="w-full rounded border bg-background p-2"><option value="">{t('composer.workflow.chooseModel')}</option>{catalog?.models.map(choice => <option key={choice.id} value={choice.id}>{choice.name} · {choice.channelName}</option>)}</select>
        {unavailable && <p>{unavailable}</p>}
        <Button type="button" disabled={disabled || busy || !retained && (!text.trim() || !model || !ready)} onClick={() => void start()}>{t(retained ? 'composer.menu.retry' : 'composer.workflow.startAssist')}</Button></>}
      {receipt && !state?.result && !state?.failure && <><p role="status">{t(state?.cancelRequested ? 'composer.workflow.assistCancelling' : 'composer.workflow.assistRunning')} · {'identity' in receipt ? receipt.identity.threadId : receipt.threadId}</p>
        <Button type="button" variant="ghost" disabled={busy || state?.cancelRequested} onClick={() => {
          if (pending.current || !current()) return; pending.current = true; setBusy(true);
          const cancel = 'identity' in receipt ? api.cancelRun(receipt.runId) : api.collaboration!.cancelChild(identity!, receipt.operationId);
          void cancel.then(() => { patch({ ...useThreadDraftStore.getState().drafts[key]?.composerWorkflow?.assist, cancelRequested: true }); if (current()) setReadVersion(value => value + 1); }, cause => { if (current()) setError(composerWorkflowFailure(cause)); }).finally(() => { pending.current = false; if (current()) setBusy(false); });
        }}>{t('composer.workflow.cancelAssist')}</Button></>}
      {state?.result && <><textarea readOnly value={state.result} rows={5} aria-label={t('composer.workflow.assistResult')} className="w-full resize-y rounded border bg-background p-2" /><Button type="button" disabled={disabled} onClick={() => { if (current()) onApply(state.result!); }}>{t('composer.workflow.applyDraft')}</Button></>}
      {state?.failure && <p role="alert" className="text-destructive">{state.failure}</p>}
      {(state?.result || state?.failure) && <Button type="button" variant="ghost" onClick={() => { patch({}); setCatalog(undefined); setModel(''); setOpen(false); }}>{t('composer.workflow.newAssist')}</Button>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {state?.rejected && <Button type="button" variant="ghost" onClick={() => { patch({}); setCatalog(undefined); setOpen(false); }}>{t('composer.workflow.editRetry')}</Button>}
      {receipt && error && <Button type="button" variant="ghost" onClick={() => { setError(undefined); setReadVersion(value => value + 1); }}>{t('composer.menu.retry')}</Button>}
    </div>}
  </div>;
}
