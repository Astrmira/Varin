import React, { useEffect, useState } from 'react';
import type { ThreadExtensionEffectsAPI, ThreadIdentity, ThreadSnapshot, ThreadsAPI } from '@varin/application-client';
import type { DeferredEffectRuleState, InferenceBinding, InferenceReceipt } from '@varin/protocol';
import { Button } from '@/components/ui/button';
import { ThreadOutput } from './ThreadMedia';
import { useI18n } from '@/lib/i18n';
import { canCancelOperation, type QuestionScope } from './threadOperations';
import { savedDelivery } from './ThreadPermission';

const operationCancelLabel = (operation: ThreadSnapshot['operations'][number]): string => {
  if ((operation.intent as { kind?: string } | null)?.kind === 'inference_request_v1') return 'Stop inference request';
  if (operation.mcp_resource_subscription) return 'Stop resource observation';
  if (operation.host_job?.mcpTask) return 'Request remote task cancellation';
  if ((operation.executor === 'dispatch' || operation.executor === 'user_dispatch')) return 'Cancel child task';
  if (operation.waiting_on?.startsWith('host-job-wait:')
    || (operation.execution_owner?.kind === 'kernel' && (operation.executor === 'wait_child'
      || operation.executor === 'wait_process' || (operation.executor === 'send' && operation.waiting_on !== null)))) {
    return 'Cancel observation wait';
  }
  return 'Cancel operation';
};

function InferenceStatus({ operation }: { operation: ThreadSnapshot['operations'][number] }) {
  const intent = operation.intent as { kind?: string; binding?: InferenceBinding } | null;
  if (intent?.kind !== 'inference_request_v1' || !intent.binding) return null;
  const state = operation.result?.kind === 'control'
    ? operation.result.value as { dispatched: boolean; recovered: boolean; receipt?: InferenceReceipt } : undefined;
  const receipt = state?.receipt;
  const problem = receipt?.problem;
  const preparation = intent.binding.requestKind === 'preparation';
  const explanation = problem === 'receipt_pending' ? preparation
    ? 'The preparation transport has stopped, but its original response is awaiting durable publication.'
    : 'The transport has stopped, but its original response is awaiting durable publication. Usage remains unknown until that receipt is stored.'
    : problem === 'owner_interrupted' ? preparation
      ? 'The original preparation executor was interrupted; this request will not be replayed.'
      : 'The original executor was interrupted. Remote usage is unconfirmed; this request will not be replayed.'
    : problem === 'invalid_response' ? 'The provider response was stored, but its model result was invalid. Check the selected protocol.'
    : problem === 'http_rejected' ? 'The provider rejected this request. Check the original connection and account.'
    : problem === 'transport_failed' ? 'The transport stopped without a complete response. Check the original service before requesting another inference.'
    : problem === 'not_dispatched' ? 'This request was not sent. Check its parent operation, Goal and current access before starting a new inference.'
    : problem === 'cancelled' ? 'Cancellation was requested. Any usage already received remains accounted.' : null;
  return <section aria-label="Inference request" className="space-y-1 text-xs text-muted-foreground">
    <p>{intent.binding.purpose} · {intent.binding.providerId} / {intent.binding.modelId} · {preparation ? 'Preparation' : 'Model compute'}</p>
    <p>{receipt?.requestStarted === false ? 'Not sent' : receipt?.requestStarted === true ? 'Transport started' : state?.dispatched ? 'Dispatch recorded; sending unconfirmed' : 'Awaiting dispatch'}
      {' · '}{receipt?.localExecutorStopped ? 'Local executor stopped' : 'Local executor stop unconfirmed'}</p>
    {preparation ? <p>Tokenization or template preparation; no model inference usage.</p>
      : <p>Input tokens: {receipt?.usage.inputTokens ?? 'unknown'} · Output tokens: {receipt?.usage.outputTokens ?? 'unknown'}</p>}
    {!preparation && receipt?.providerCompleted && receipt.usage.measurement === 'missing'
      && <p>The response does not establish input/output token usage or cost.</p>}
    {explanation && <p role="status">{explanation}</p>}
  </section>;
}

function McpTaskStatus({ operation }: { operation: ThreadSnapshot['operations'][number] }) {
  const job = operation.host_job;
  const link = job?.mcpTask;
  if (!link || job.binding.subject.kind !== 'mcp') return null;
  const problem = link.problem;
  const problemText = problem?.kind === 'owner' ? 'The original MCP connection or account is unavailable. Restore that connection to observe this task.'
    : problem?.kind === 'expired' ? 'The remote task retention period has elapsed. Its execution may still be running.'
    : problem?.kind === 'unsupported' ? problem.stage === 'cancel' ? 'This server does not support task cancellation. Check the original service.'
      : problem.stage === 'interaction' ? 'This task needs an interaction that this client does not support. Check the original service.'
      : 'The original service does not support this task operation. Check its task capabilities before retrying.'
    : problem?.kind === 'protocol' ? 'The server could not provide a valid task response. Check the original service; the task identity is retained.'
    : problem?.kind === 'transport' ? 'The original MCP connection could not be reached. Check its connection; observation can resume when it is available.' : null;
  return <section aria-label="Remote MCP task" className="space-y-1 text-xs text-muted-foreground">
    <p>{job.binding.subject.endpoint.server} · remote task {link.task.taskId}</p>
    <p>Remote status: {link.task.status.replaceAll('_', ' ')} · {link.resultReady ? 'Result stored' : 'Result not received'}</p>
    <p>{operation.external_receipt?.executor_stopped ? 'Executor stop confirmed' : 'Executor stop unconfirmed'}
      {operation.cancel_requested && ' · Cancellation requested'}</p>
    {link.task.status === 'cancelled' && !operation.external_receipt?.executor_stopped && <p>The server acknowledged cancellation. This does not prove execution has stopped.</p>}
    {link.task.status === 'input_required' && <p>The server is waiting for an interaction on the original task result stream.</p>}
    {link.availability === 'unavailable' && <p>Current task observation unavailable</p>}
    {problemText && <p role="status">{problemText} · {problem!.stage}{problem!.rpcCode !== undefined ? ` · RPC ${problem!.rpcCode}` : ''}</p>}
  </section>;
}

function McpResourceStatus({ operation }: { operation: ThreadSnapshot['operations'][number] }) {
  const subscription = operation.mcp_resource_subscription;
  if (!subscription) return null;
  const availability = {
    pending: 'Subscription acknowledgement pending',
    active: 'Resource observation active',
    gap: 'Resource observation gap: some updates may have been missed',
    unavailable: 'Resource observation unavailable',
    closed: 'Resource observation closed',
  }[subscription.availability];
  const cleanup = {
    not_requested: 'Remote cleanup not requested',
    shared: 'Remote subscription retained for other observers',
    acknowledged: 'Remote unsubscribe acknowledged',
    unknown: 'Remote cleanup unconfirmed',
  }[subscription.remoteCleanup];
  return <section aria-label="MCP resource observation" className="space-y-1 text-xs text-muted-foreground">
    <p>{subscription.binding.endpoint.server} · {subscription.binding.uri}</p>
    <p>{availability}</p>
    <p>{subscription.localReleased ? 'Local observation released' : 'Local observation retained'} · {cleanup}</p>
    {subscription.availability === 'gap' && <p>Read the resource explicitly if you need its current contents.</p>}
    {subscription.problem && <p role="status">{subscription.availability === 'closed' && subscription.localReleased
      ? 'Observation has ended locally. Check the original service if remote cleanup needs attention.'
      : 'Check the original MCP connection and resource access. Updates do not read the resource automatically.'}</p>}
  </section>;
}


export function ExtensionEffectControls({ api, operation, pending }: {
  api: ThreadExtensionEffectsAPI; operation: ThreadSnapshot['operations'][number]; pending: boolean;
}) {
  const { t } = useI18n();
  const [rule, setRule] = useState<DeferredEffectRuleState | null>();
  const [confirm, setConfirm] = useState<'rule' | 'retry'>();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<'unknown' | 'verified' | 'retryQueued' | 'error'>();
  useEffect(() => {
    const loading = new AbortController();
    void api.rule(operation.id, loading.signal).then(setRule, () => {
      if (!loading.signal.aborted) setStatus('error');
    });
    return () => loading.abort();
  }, [api, operation.id]);
  const toggle = async (enabled: boolean) => {
    setBusy(true);
    setStatus(undefined);
    try { setRule(await api.setRule(operation.id, enabled, rule?.revision)); setConfirm(undefined); }
    catch {
      setStatus('error');
      const current = await api.rule(operation.id).catch(() => undefined);
      if (current !== undefined) setRule(current);
    } finally { setBusy(false); }
  };
  const reconcile = async () => {
    setBusy(true);
    setStatus(undefined);
    try { setStatus((await api.reconcile(operation.id)).effect === 'unknown' ? 'unknown' : 'verified'); }
    catch { setStatus('error'); }
    finally { setBusy(false); }
  };
  const retry = async () => {
    setBusy(true);
    setStatus(undefined);
    try { await api.retry(operation.id); setConfirm(undefined); setStatus('retryQueued'); }
    catch { setStatus('error'); }
    finally { setBusy(false); }
  };
  const disabled = pending || busy;
  const reconcilable = operation.host_job?.deferredEffect?.reconciles && operation.external_receipt?.executor_stopped
    && operation.effect === 'unknown' && status !== 'verified';
  const retryable = operation.external_receipt?.executor_stopped && operation.outcome === 'failed'
    && operation.effect === 'none' && status !== 'retryQueued';
  return <div className="space-y-2">
    <div className="flex flex-wrap gap-2">
      {rule !== undefined && !confirm && <Button type="button" size="sm" variant="outline" disabled={disabled}
        onClick={() => rule?.enabled ? void toggle(false) : setConfirm('rule')}>
        {t(rule?.enabled ? 'thread.effectRule.stop' : 'thread.effectRule.start')}
      </Button>}
      {reconcilable && <Button type="button" size="sm" variant="outline" disabled={disabled}
        onClick={() => void reconcile()}>{t('thread.effectRule.reconcile')}</Button>}
      {retryable && !confirm && <Button type="button" size="sm" variant="outline" disabled={disabled}
        onClick={() => setConfirm('retry')}>{t('thread.effectRule.retry')}</Button>}
    </div>
    {confirm && <div className="space-y-2">
      <p>{t(confirm === 'rule' ? 'thread.effectRule.confirm' : 'thread.effectRule.confirmRetry')}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" autoFocus disabled={disabled} onClick={() => confirm === 'rule' ? void toggle(true) : void retry()}>
          {t(confirm === 'rule' ? 'thread.effectRule.enable' : 'thread.effectRule.retry')}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => setConfirm(undefined)}>{t('thread.effectRule.back')}</Button>
      </div>
    </div>}
    {status && <p role={status === 'error' ? 'alert' : 'status'}>
      {t(status === 'error' ? 'thread.effectRule.error' : status === 'unknown' ? 'thread.effectRule.unknown'
        : status === 'retryQueued' ? 'thread.effectRule.retryQueued' : 'thread.effectRule.verified')}
    </p>}
  </div>;
}

export function ThreadOperationDetails({ api, identity, operation, readOnly, pending, waitingOn, questionScope, onCancel, onOpenTerminal }: {
  api: ThreadsAPI; identity: ThreadIdentity; operation: ThreadSnapshot['operations'][number]; readOnly: boolean; pending: boolean;
  waitingOn?: string | null; questionScope?: QuestionScope; onCancel(): void; onOpenTerminal?(): void;
}) {
  const { t } = useI18n();
  return <div className="space-y-3 break-words typography-meta">
    <details className="typography-micro text-muted-foreground"><summary>{t('harness.overview.operations')}</summary><p>{operation.phase} · {operation.outcome} · {operation.effect}</p></details>
    <InferenceStatus operation={operation} />
    <McpTaskStatus operation={operation} />
    <McpResourceStatus operation={operation} />
    {operation.host_job?.mcpTaskResult && <ThreadOutput api={api} identity={identity} holder={{ kind: 'operation', operationId: operation.id, output: 'mcp_task_result' }} output={operation.host_job.mcpTaskResult} messageId={operation.id} />}
    {!readOnly && onOpenTerminal && api.processes && operation.executor === 'process_spawn' && operation.call_completion?.kind === 'job_accepted'
      && (operation.intent as { call?: { arguments?: { mode?: string } } } | null)?.call?.arguments?.mode === 'pty'
      && <Button variant="outline" size="sm" disabled={pending} onClick={onOpenTerminal}>Open process terminal</Button>}
    {operation.call_completion && operation.call_completion.kind !== 'not_dispatched' && operation.call_completion.content && <ThreadOutput api={api} identity={identity} holder={{ kind: 'operation', operationId: operation.id, output: 'completion' }} output={operation.call_completion.content} messageId={operation.id + ':completion'} />}
    {operation.result?.kind === 'output' && <ThreadOutput api={api} identity={identity} holder={{ kind: 'operation', operationId: operation.id, output: 'result' }} output={operation.result.output} messageId={operation.id + ':result'} />}
    {operation.external_receipt && <ThreadOutput api={api} identity={identity} holder={{ kind: 'operation', operationId: operation.id, output: 'external_receipt' }} output={operation.external_receipt.result} messageId={operation.id + ':receipt'} />}
    {!readOnly && api.extensionEffects && operation.host_job?.deferredEffect && <ExtensionEffectControls key={operation.id}
      api={api.extensionEffects} operation={operation} pending={pending} />}
    {!readOnly && canCancelOperation(operation, waitingOn, questionScope) && <Button variant="ghost" size="sm" disabled={pending} onClick={onCancel}>{operationCancelLabel(operation)}</Button>}
  </div>;
}

export function ThreadExternalEffects({ api, identity, operations, readOnly, pending, onCancel }: {
  api: ThreadsAPI; identity: ThreadIdentity; operations: ThreadSnapshot['operations']; readOnly: boolean; pending: boolean;
  onCancel(operationId: string): void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [selection, select] = useState<string>();
  const effects = operations.filter(operation => operation.host_job?.deferredEffect && !savedDelivery(operation));
  const selected = effects.find(operation => operation.id === selection);
  if (!effects.length) return null;
  return <details className="mx-auto max-w-3xl px-4 py-2 typography-meta" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer">{t('thread.effectRule.actions')}</summary>
    {open && <div className="space-y-2 pt-2">
      <div className="flex flex-wrap gap-2">{effects.map(operation => <Button key={operation.id} size="sm" type="button"
        variant={selected?.id === operation.id ? 'secondary' : 'outline'} aria-pressed={selected?.id === operation.id}
        data-operation-id={operation.id} onClick={() => select(operation.id)}>
        {operation.executor ?? t('thread.effectRule.actions')}
      </Button>)}</div>
      {selected && <ThreadOperationDetails api={api} identity={identity} operation={selected} readOnly={readOnly} pending={pending}
        onCancel={() => onCancel(selected.id)} />}
    </div>}
  </details>;
}
