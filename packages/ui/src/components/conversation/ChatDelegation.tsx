import { DelegationBatchContext } from './workProcessPresentation';
import { WorkButton, WorkCard, WorkStep } from './WorkProcessParts';
import { workCardId } from './workProcessPresentation';
import React from 'react';
import type { DelegatedExecution } from '@varin/protocol';
import { getRuntimeEndpointGeneration } from '@varin/application-client';
import { AgentAvatar } from '@/components/ui/AgentAvatar';
import { Icon } from '@/components/icon/Icon';
import { useI18n } from '@/lib/i18n';
import { useThreadStore } from '@/stores/useThreadStore';
import { openCollaborationMember } from '@/lib/openCollaborationMember';
import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { useOptionalConversationPresentation } from './ConversationContext';
import { ToolStatus } from './ToolDisclosure';
import { ChildPreparation, ChildState, ChildFileResult } from './childPresentation';
import { ThreadChildReport } from '../thread/ThreadChildReport';
import { ThreadIntegrationPanel } from '../thread/ThreadIntegrationPanel';
import { canCancelOperation } from '../thread/threadOperations';
import { invocationOperationId, toolRecord, toolText } from './toolInvocation';
import type { ToolViewProps } from './toolViewTypes';
import { useExternalAgents, useExternalAgentStore } from '@/stores/useExternalAgentStore';
import { ExternalDelegationMessage } from '../thread/ExternalDelegates';
import { ChildNavigationContext } from './childNavigation';
import { CollaborationAvatar } from '../thread/CollaborationAvatar';
import { ConversationToolsContext } from '@/lib/conversationTools';
import { directThreadBotId, isLeadThread } from '@/lib/agent-runtime/threadRole';

export function ChatDelegationCard({ callId, execution, count, children }: React.PropsWithChildren<{
  callId: string; execution?: ToolViewProps['execution']; count: number;
}>) {
  const { t } = useI18n();
  const conversation = useOptionalConversationPresentation();
  const shell = React.useContext(ConversationToolsContext);
  const threadId = execution?.child?.execution?.parent_thread_id ?? execution?.child?.task?.parent_thread_id ?? conversation?.identity.threadId;
  const current = conversation?.snapshot?.thread;
  const thread = useThreadStore(state => current && current.thread_id === threadId ? current
    : threadId ? state.threads.find(thread => thread.thread_id === threadId) : undefined);
  const parent = useThreadStore(state => thread?.parent_thread_id
    ? state.threads.find(candidate => candidate.thread_id === thread.parent_thread_id) : undefined);
  const activeBot = threadId && shell?.identity?.threadId === threadId ? shell.bot : undefined;
  const botId = thread ? directThreadBotId(thread) : activeBot?.id;
  const bot = botId ? activeBot?.id === botId ? activeBot : shell?.bots.find(bot => bot.id === botId) : undefined;
  const lead = thread ? isLeadThread(thread, new Map(parent ? [[parent.thread_id, parent]] : [])) : false;
  const icon = threadId ? <CollaborationAvatar identity={threadId} member={{ avatar: thread?.avatar, botId, bot, lead }} size={22} /> : 'ai-agent';
  return <WorkCard id={workCardId(callId)} icon={icon} title={t('chat.workProcess.delegated', { count })}>
    <div className="work-card-body">{children}</div>
  </WorkCard>;
}

export function ChatDelegation(props: ToolViewProps) {
  const batched = React.useContext(DelegationBatchContext);
  return batched ? <DelegationMember {...props} /> : <ChatDelegationCard callId={props.call.id} execution={props.execution} count={1}>
    <DelegationMember {...props} />
  </ChatDelegationCard>;
}

function DelegationMember({ call, execution, result, status, generating, output, details }: ToolViewProps) {
  const { t } = useI18n();
  const conversation = useOptionalConversationPresentation();
  const args = toolRecord(call.arguments), receipt = toolRecord(result?.details ?? execution?.result);
  const operationId = invocationOperationId(call, execution);
  useExternalAgents();
  const externalChildren = useExternalAgentStore(state => state.children);
  const external = externalChildren.find(child => child.operationId === operationId);
  const original = execution?.child?.execution;
  const [expanded, setExpanded] = React.useState(false);
  const [loaded, setLoaded] = React.useState<{ id: string; execution?: DelegatedExecution }>();
  const [error, setError] = React.useState<string>();
  const [retry, setRetry] = React.useState(0);
  const [stopping, setStopping] = React.useState(false);
  const host = getRuntimeEndpointGeneration();
  const owner = [host, conversation?.identity.threadId, conversation?.identity.branchId, operationId].join(':');
  const exact = original ?? (loaded?.id === owner ? loaded.execution : undefined);
  const child = execution?.child?.task;
  const threadId = exact?.child_thread_id ?? child?.child_thread_id ?? toolText(receipt.threadId);
  // Settled children leave the current-task snapshot. Their persisted avatar is
  // still in the same Thread directory the sidebar uses, including after remount.
  const savedAvatar = useThreadStore(state => state.threads.find(thread => thread.thread_id === threadId)?.avatar);
  // Work a Bot conversation hands over directly leads its task; ordinary sub-tasks do not.
  const leadsTask = useThreadStore(state => {
    const parent = state.threads.find(thread => thread.thread_id === conversation?.identity.threadId);
    return !!parent?.bot_id && !parent.parent_thread_id;
  });
  const branchId = exact?.child_branch_id ?? child?.child_branch_id ?? toolText(receipt.branchId);
  const name = exact?.name || child?.name || toolText(receipt.name) || toolText(args.name) || t('chat.tools.delegatedTask');
  const task = toolText(args.task);
  const childState = execution?.child?.activity?.state ?? exact?.state;
  const report = exact?.report;
  const active = execution?.operation && canCancelOperation(execution.operation);
  // A member that joins while it starts arrives with settle; history is still.
  const [arrives] = React.useState(() => Boolean(generating) || (status === 'running' || status === 'stopping')
    || ['queued', 'preparing', 'starting', 'running'].includes(childState ?? ''));
  React.useEffect(() => {
    if (external || !expanded || !operationId || !conversation?.api.collaboration || original || result?.notDispatched
      || generating || result?.status !== 'background' && !execution?.child) return;
    const controller = new AbortController(); setError(undefined);
    void conversation.api.collaboration.executions(conversation.identity, operationId, controller.signal).then(rows => {
      if (!controller.signal.aborted && host === getRuntimeEndpointGeneration())
        setLoaded({ id: owner, execution: rows.find(row => row.execution_id === operationId) });
    }, failure => { if (!controller.signal.aborted) setError(String(failure)); });
    return () => controller.abort();
  }, [expanded, conversation?.api, conversation?.identity, operationId, original, owner, host, retry, result?.notDispatched, result?.status, generating, execution?.child, external]);
  const childNavigation = React.useContext(ChildNavigationContext);
  const open = () => {
    if (!conversation || !threadId || !branchId) return;
    const member = { runtime: 'agent' as const, threadId, branchId };
    if (childNavigation) { childNavigation.open(member); return; }
    openCollaborationMember(conversation.identity, member);
  };
  const cancel = async () => {
    if (!conversation || !operationId || stopping) return;
    setStopping(true); setError(undefined);
    try { await conversation.api.cancelOperation(operationId); }
    catch (failure) { if (host === getRuntimeEndpointGeneration()) { setStopping(false); setError(String(failure)); } }
  };
  if (external) return <ExternalDelegationMessage child={external} />;
  const memberState = childState ? <ChildState state={(stopping || exact?.cancel_requested || execution?.operation?.cancel_requested) && active ? 'stopping' : childState} />
    : <ToolStatus status={status} generating={generating} stopped={stopping && Boolean(active)} />;
  const activity = execution?.child?.activity?.reason;
  return <WorkStep id={'tool:' + call.id} className="work-member" icon="ai-agent" onExpanded={setExpanded} raw={details}
    title={<span className="work-member-main" data-arrive={arrives || undefined}>
      <AgentAvatar identity={threadId || name} avatar={child?.avatar ?? exact?.avatar ?? execution?.agent?.avatar ?? savedAvatar} size={28}
        {...(leadsTask ? { role: 'lead' as const } : {})} />
      <span className="work-member-label"><strong className="truncate">{name}</strong>
        {task && <span className="truncate typography-micro text-muted-foreground" title={task}>{task}</span>}</span>
    </span>}
    meta={memberState} below={active && activity ? <p className="work-member-note">{activity}</p>
      : report?.detail ? <p className="work-member-note">{report.detail.split(/\r?\n/, 1)[0]}</p> : undefined}>
    <div className="space-y-2">
      {exact?.preparation && childState === 'preparing' && <ChildPreparation progress={exact.preparation} />}
      <div className="work-panel-actions">
        {threadId && branchId && conversation && <WorkButton onClick={open}>{childNavigation?.label || t('chat.tools.viewConversation')} <Icon name="external-link" className="size-3" /></WorkButton>}
        {active && !conversation?.readOnly && <WorkButton disabled={stopping || execution?.operation?.cancel_requested} onClick={() => void cancel()}>{t(stopping || execution?.operation?.cancel_requested ? 'chat.children.stopping' : 'chat.tools.stopTask')}</WorkButton>}
      </div>
      {error && <p role="alert" className="typography-meta text-destructive">{error} <WorkButton onClick={() => setRetry(value => value + 1)}>{t('chat.script.retry')}</WorkButton></p>}
      {report?.detail && <MarkdownRenderer content={report.detail} messageId={call.id + ':report'} />}
      {operationId && conversation && report?.history_ids.map(itemId => <ThreadChildReport key={itemId}
        api={conversation.api} identity={conversation.identity} operationId={operationId} executionId={exact?.execution_id} itemId={itemId} />)}
      {exact && (exact.code_result.kind !== 'pending' || childState === 'settling') && <ChildFileResult result={exact.code_result} />}
      {exact && conversation && <ThreadIntegrationPanel api={conversation.api} identity={conversation.identity} execution={exact} />}
      {(status === 'error' || status === 'unknown' || status === 'cancelled') && output}
    </div>
  </WorkStep>;
}
