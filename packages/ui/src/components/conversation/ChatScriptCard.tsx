import { ToolStep, WorkButton, WorkOutputTail, WorkStep } from './WorkProcessParts';
import { toolStepIcon, toolStepName, toolValueLabel } from './toolLabels';
import React from 'react';
import type { Operation, OperationCallSummary } from '@varin/protocol';
import { getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged } from '@varin/application-client';
import { useI18n } from '@/lib/i18n';
import { Icon } from '@/components/icon/Icon';
import { useOptionalConversationPresentation } from './ConversationContext';
import type { ChatToolCall, ChatToolExecutionState, ChatToolResultMessage } from './types';
import { useToolDisclosureChoices } from './toolDisclosureContext';
import { getToolSummary } from '@/components/chat/message/parts/toolSummary';
import { invocationData, presentInvocation, toolRecord, toolText, type ToolDisplayStatus } from './toolInvocation';
import { computerResultSummary } from './computerToolPresentation';
import { toolSubject } from './toolSubject';
import { useToolTargets } from './toolTargetContext';
import { standaloneDescendants } from './standaloneTools';
import { orderScriptCalls, scriptArguments, scriptCallStatus, scriptDescendants, scriptOperationId, scriptTitleKey, scriptToolLabels } from './scriptPresentation';

/** Presentation reads the original call lineage; scripts are never inspected by executing them. */
export function ChatScriptCard({ call, execution, executions = {}, status, result, output, rawDetails, renderCall, preview = false, generating = false }: {
  call: ChatToolCall; execution?: ChatToolExecutionState; executions?: Record<string, ChatToolExecutionState>;
  status: ToolDisplayStatus; result?: ChatToolResultMessage; sessionId: string;
  output: React.ReactNode; rawDetails: React.ReactNode; renderCall(operation: Operation): React.ReactNode; preview?: boolean; generating?: boolean;
}) {
  const { t } = useI18n();
  const api = useOptionalConversationPresentation()?.api;
  const generation = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  const [view, setView] = React.useState<{ owner: string; calls: OperationCallSummary[] }>();
  const [error, setError] = React.useState(false);
  const [retry, setRetry] = React.useState(0);
  const [expanded, setExpanded] = React.useState(false);
  const operationId = scriptOperationId(call, execution);
  const owner = `${generation}:${operationId}`;
  const calls = view?.owner === owner ? view.calls : [];
  const liveCalls = scriptDescendants(call.id, executions);
  const signature = JSON.stringify(liveCalls.map(item => [item.operationId, item.status]));
  const admitted = (status !== 'running' && status !== 'stopping') || execution?.revision !== undefined || liveCalls.length > 0;
  const args = scriptArguments(call);
  const title = typeof args.title === 'string' ? args.title.replace(/\s+/g, ' ').trim() : '';
  React.useEffect(() => {
    setError(false);
    if (!expanded || preview || generating || !admitted || result?.notDispatched || call.name !== 'script_run' || !operationId || !api?.toolCalls) return;
    const controller = new AbortController();
    void api.toolCalls(operationId, controller.signal).then(value => {
      if (!controller.signal.aborted) setView({ owner, calls: orderScriptCalls(value) });
    }, () => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [api, operationId, owner, call.name, preview, generating, admitted, execution?.revision, result?.notDispatched, status, signature, retry, expanded]);
  const liveById = new Map(liveCalls.map(item => [item.operationId, item]));
  const detached = new Set((standaloneDescendants(executions).get(call.id) ?? []).map(child => executions[child.id]?.operationId).filter(Boolean));
  const inlineCalls = calls.filter(item => !detached.has(item.operationId));
  const details = result?.details && typeof result.details === 'object' && !Array.isArray(result.details) ? result.details : undefined;
  const valueText = typeof details?.valueText === 'string' ? details.valueText : undefined;
  const failure = typeof details?.error === 'string' ? details.error
    : details?.error && typeof details.error === 'object' && !Array.isArray(details.error) && typeof details.error.message === 'string' ? details.error.message : undefined;
  const running = status === 'running' || status === 'stopping';
  const partial = toolRecord(execution?.partialResult ?? execution?.result);
  const tail = toolText(partial.output ?? partial.valueText ?? partial.stdout)
    || liveCalls.map(item => toolStepName(item.name, t) + ' · ' + toolValueLabel(item.status, t)).slice(-4).join('\n');
  const attention = calls.filter(item => ['failed', 'indeterminate'].includes(item.outcome ?? '')).length;
  return <ToolStep id={'tool:' + call.id} icon="code-sslash" title={title || t(scriptTitleKey(call, calls))} status={status}
    meta={calls.length ? [t('chat.timeline.tools.callCount', { count: calls.length }), attention ? t('chat.script.attention', { count: attention }) : ''].filter(Boolean).join(' · ') : undefined}
    onExpanded={setExpanded} below={running && tail ? <WorkOutputTail text={tail} /> : undefined} raw={rawDetails}>
    <div className="space-y-2">
      {failure && status !== 'error' && <p role="alert" className="whitespace-pre-wrap break-words typography-meta text-destructive">{failure}</p>}
      {output}
      {valueText && <pre className="overflow-auto whitespace-pre-wrap break-words rounded-md bg-background/70 p-2 typography-micro">{valueText}</pre>}
      {inlineCalls.length > 0 && <section aria-label={t('chat.script.calls')} className="space-y-1">
        <p className="typography-micro text-muted-foreground">{t('chat.script.calls')}</p>
        {inlineCalls.map(item => <ScriptCallRow key={`${owner}:${item.operationId}`} call={item} live={liveById.get(item.operationId)} renderCall={renderCall} />)}
      </section>}
      {error && <p role="alert" className="typography-meta text-muted-foreground">{t('chat.script.loadFailed')} <WorkButton onClick={() => setRetry(value => value + 1)}>{t('chat.script.retry')}</WorkButton></p>}
    </div>
  </ToolStep>;
}

function ScriptCallRow({ call, live, renderCall }: { call: OperationCallSummary; live?: ChatToolExecutionState; renderCall(operation: Operation): React.ReactNode }) {
  const { t } = useI18n();
  const targets = useToolTargets();
  const api = useOptionalConversationPresentation()?.api;
  const choices = useToolDisclosureChoices();
  const [open, setOpen] = React.useState(() => choices?.get('script-call:' + call.operationId) ?? false);
  const [operation, setOperation] = React.useState<Operation>();
  const [error, setError] = React.useState(false);
  const [retry, setRetry] = React.useState(0);
  const status = live?.status ?? scriptCallStatus(call);
  const label = scriptToolLabels[call.name];
  const savedCall = operation?.intent as { call?: { arguments?: unknown } } | undefined;
  const original = presentInvocation({ name: call.name, arguments: live?.args ?? savedCall?.call?.arguments ?? {} });
  const completion = operation?.call_completion;
  const data = toolRecord(invocationData(live?.result ?? (completion && completion.kind !== 'not_dispatched' ? completion.content?.data : undefined), original));
  const receipt = computerResultSummary(original.name, data, toolRecord(original.arguments), t);
  const summary = toolSubject({ name: original.name, arguments: original.arguments as ChatToolCall['arguments'] }, data, t, targets)
    || getToolSummary({ toolName: original.name, arguments: original.arguments }).text;
  React.useEffect(() => {
    if (!open || !api) return;
    let active = true; setError(false);
    void api.operation(call.operationId).then(value => {
      if (active && value.id === call.operationId) setOperation(value);
    }, () => { if (active) setError(true); });
    return () => { active = false; };
  }, [api, call.operationId, status, open, retry]);
  return <div style={{ paddingInlineStart: call.depth * 12 }}>
    <WorkStep id={'script-call:' + call.operationId} icon={toolStepIcon(original.name)} onExpanded={setOpen}
      title={<>{label ? t(label) : toolStepName(original.name, t)}{summary && summary !== call.name && ' · ' + summary}</>}
      meta={receipt} status={call.cancelRequested && call.phase !== 'terminal' ? 'stopping' : status}>
      {error && <p role="alert" className="typography-meta text-muted-foreground">{t('chat.script.loadFailed')} <WorkButton onClick={() => setRetry(value => value + 1)}>{t('chat.script.retry')}</WorkButton></p>}
      {operation ? renderCall(operation) : !error && <Icon name="loader-4" className="size-3.5 animate-spin motion-reduce:animate-none" />}
    </WorkStep>
  </div>;
}
