import React from 'react';
import {
  createModelConnectionsHttpAPI, defaultConversationModel, getRuntimeEndpointGeneration,
  type ExternalAgentsAPI, type ExternalConversationSnapshot, type ThreadsAPI,
} from '@varin/application-client';
import { useExternalAgents, useExternalAgentStore } from '@/stores/useExternalAgentStore';
import { useThreadStore } from '@/stores/useThreadStore';
import { useThreadDraftStore } from '@/stores/useThreadDraftStore';
import { openExternalConversationFromNavigation, openThreadFromNavigation } from '@/lib/agent-runtime/threadNavigation';
import { deliverThreadInput } from '@/lib/agent-runtime/threadInputDelivery';
import { useI18n } from '@/lib/i18n';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { QuestionChoices } from '@/components/ui/question-controls';
import { WorkButton } from '@/components/conversation/WorkProcessParts';
import { composerWorkflowFailure, type ExternalTransferAttempt } from './composerWorkflowState';
import { externalReplyReference } from './ExternalMessageActions';

/** A user-directed handoff transfers selected text through the destination's
 * own input owner. The original harness and its working directory are passive. */
export function ExternalTransferForm({ api, threads, snapshot, intent, draftKey, initialText, complete }: {
  api: ExternalAgentsAPI; threads: ThreadsAPI; snapshot: ExternalConversationSnapshot;
  intent: 'handoff' | 'contact'; draftKey: string; initialText: string; complete(): void;
}) {
  const { t } = useI18n();
  const settings = useExternalAgents();
  const catalog = useThreadStore(state => state.threads);
  const external = useExternalAgentStore(state => state.conversations);
  const [host] = React.useState(getRuntimeEndpointGeneration);
  const scope = `${draftKey}:external-${intent}`;
  const retained = useThreadDraftStore(state => state.drafts[scope]?.composerWorkflow?.externalTransfer);
  const save = (attempt?: ExternalTransferAttempt) => useThreadDraftStore.getState().patch(scope, { composerWorkflow: { externalTransfer: attempt } });
  const [directory, setDirectory] = React.useState({ items: snapshot.items, previous: snapshot.previous });
  const [destination, setDestination] = React.useState(retained?.choice ?? '');
  const [text, setText] = React.useState(retained?.text ?? initialText);
  const [selected, setSelected] = React.useState<string[]>(retained?.source.source.kind === 'external' ? retained.source.source.itemIds ?? [] : []);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const flight = React.useRef(false);
  const alive = React.useRef(true);
  const contextId = React.useId();
  React.useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = () => alive.current && host === getRuntimeEndpointGeneration();
  const locked = busy || Boolean(retained);
  const accepted = retained?.accepted ? retained.destination : undefined;
  const source = snapshot.conversation;
  const candidates = directory.items.filter(item => ['user', 'assistant', 'notice'].includes(item.kind) && item.text.trim());
  const destinations = [
    ...catalog.filter(thread => !thread.archived && thread.deleted_at_ms === null && !thread.bot_id)
      .flatMap(thread => thread.branches.map((branch, index) => ({
        id: JSON.stringify(['native', thread.thread_id, branch.branch_id]),
        label: thread.title + (thread.branches.length > 1 ? ' · ' + (index + 1) : ''),
      }))),
    ...external.filter(value => value.id !== source.id && !value.archived && !value.deleted)
      .map(value => ({ id: JSON.stringify(['external', value.id]), label: value.title + ' · ' + value.harness })),
    ...(intent === 'handoff' ? [
      { id: JSON.stringify(['new-native']), label: t('composer.handoff.new') },
      ...(settings?.agents ?? []).filter(agent => agent.enabled && agent.availability !== 'disabled')
        .map(agent => ({ id: JSON.stringify(['new-external', agent.id]), label: t('composer.handoff.new') + ' · ' + agent.name })),
    ] : []),
  ];
  const deliver = async () => {
    if (flight.current || !current() || accepted || !destination || !text.trim()) return;
    flight.current = true; setBusy(true); setError('');
    const items = intent === 'handoff' ? candidates.filter(item => selected.includes(item.id)) : [];
    let operation: ExternalTransferAttempt = retained ?? { key: crypto.randomUUID(), choice: destination, text, source: externalReplyReference(source.id, source.title, items) };
    const update = (patch: Partial<ExternalTransferAttempt>) => {
      operation = { ...operation, ...patch };
      if (host === getRuntimeEndpointGeneration()) save(operation);
    };
    update({});
    try {
      const [kind, id, branchId] = JSON.parse(operation.choice) as [string, string, string];
      let target = operation.destination;
      if (!target) {
        if (kind === 'native') target = { kind, identity: { runtime: 'agent', threadId: id, branchId } };
        else if (kind === 'external') target = { kind, id };
        else if (kind === 'new-native') target = { kind: 'native', identity: await threads.create(operation.key + ':conversation') };
        else {
          const created = await api.create({ key: operation.key + ':conversation', configurationId: id });
          target = { kind: 'external', id: created.id };
        }
        update({ destination: target });
      }
      if (host !== getRuntimeEndpointGeneration()) return;
      const payload = { key: operation.key, text: operation.text, contentReferences: [operation.source] };
      if (target.kind === 'external') {
        await api.send(target.id, payload.key, payload);
      } else {
        if (!operation.input) {
          const snapshot = await threads.snapshot(target.identity);
          const branch = snapshot.thread.branches.find(branch => branch.branch_id === target.identity.branchId);
          if (!branch) throw new Error(t('composer.scope.changed'));
          if (branch.active_run_id) update({ input: { kind: 'enqueue', input: { ...target.identity, ...payload, mode: 'next_run' }, editorText: payload.text, fingerprint: payload.key, status: 'sending' } });
          else {
            const saved = snapshot.modelSelection.desired?.configuration ?? branch.latest_run?.configuration;
            const config = saved as { providerId?: string; catalogModelId?: string; model?: string } | undefined;
            const model = config?.providerId && config.model ? { providerId: config.providerId, modelId: config.catalogModelId ?? config.model }
              : defaultConversationModel((await createModelConnectionsHttpAPI(host).readSettings()).global, await threads.listModels());
            if (!model) throw new Error(t('bot.handoff.modelRequired'));
            update({ input: { kind: 'submit', input: { ...target.identity, ...payload, model, expectedHead: branch.head }, editorText: payload.text, fingerprint: payload.key, status: 'sending' } });
          }
        }
        if (host !== getRuntimeEndpointGeneration()) return;
        await deliverThreadInput(threads, operation.input!, pending => update({ input: pending }));
      }
      update({ accepted: true });
    } catch (cause) { if (current()) setError(composerWorkflowFailure(cause)); }
    finally { flight.current = false; if (current()) setBusy(false); }
  };
  const load = async () => {
    if (!directory.previous || busy) return;
    setBusy(true);
    try {
      const page = await api.read(source.id, directory.previous);
      if (current()) setDirectory(old => ({
        items: [...new Map([...page.items, ...old.items].map(item => [item.id, item])).values()], previous: page.previous,
      }));
    } catch (cause) { if (current()) setError(composerWorkflowFailure(cause)); }
    finally { if (current()) setBusy(false); }
  };
  const open = async () => {
    if (!accepted || !current()) return;
    try {
      if (accepted.kind === 'external') await openExternalConversationFromNavigation(accepted.id);
      else await openThreadFromNavigation(accepted.identity);
      if (host === getRuntimeEndpointGeneration()) save();
      complete();
    } catch (cause) { if (current()) setError(composerWorkflowFailure(cause)); }
  };
  return <div className="space-y-3 typography-ui-label">
    <Select value={destination} onValueChange={setDestination} disabled={locked}>
      <SelectTrigger className="w-full" aria-label={t('composer.handoff.target')}><SelectValue placeholder={t('composer.workflow.findRecipient')} /></SelectTrigger>
      <SelectContent>{destinations.map(option => <SelectItem key={option.id} value={option.id}>{option.label}</SelectItem>)}</SelectContent>
    </Select>
    <Textarea value={text} disabled={locked} rows={4} aria-label={t('composer.handoff.instructions')} onChange={event => setText(event.target.value)} />
    {intent === 'handoff' && <details>
      <summary id={contextId}>{t('composer.workflow.chooseContext')}</summary>
      <div className="max-h-56 overflow-auto py-2"><QuestionChoices name={contextId} labelledBy={contextId}
        selected={selected} multiple disabled={locked} onChange={setSelected}
        options={candidates.map(item => ({ id: item.id, label: item.text.trim().slice(0, 200) }))} /></div>
      {directory.previous && <WorkButton disabled={locked} onClick={() => void load()}>{t('composer.menu.more')}</WorkButton>}
    </details>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
    {accepted ? <div role="status">{t('composer.workflow.handoffAccepted')} <WorkButton onClick={() => void open()}>{t('composer.workflow.openRecipient')}</WorkButton></div>
      : <WorkButton variant="default" disabled={busy || !destination || !text.trim()} onClick={() => void deliver()}>{t(retained ? 'composer.menu.retry' : 'composer.confirm')}</WorkButton>}
  </div>;
}
