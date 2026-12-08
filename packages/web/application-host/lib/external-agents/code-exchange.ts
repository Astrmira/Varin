/** External files cross the same snapshot/three-way merge journal as native peers. */
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from 'node:crypto';
import { inspectRemoteOriginalExchange } from './managed-code-exchange.js';
import type { ChildSourceHandoff, LaunchSource } from '../kernel/protocol.generated.js';
import type { ToolInvocationAuthority } from '../kernel/tool-invocation.js';
import {
  openCodeTarget,
  openExchangeScope,
  openFixedCodeSource,
  type CodeExchangeOwners,
  type CodeParticipant,
  type ExchangeScope,
} from '../kernel/code-exchange.js';
import { savedSourceLaunch } from '../kernel/source-launch.js';
import { integrationCompletion } from '../kernel/integration-tool-owner.js';
import type { IntegrationPlanInput } from '../workspace/working-state/integration-coordinator.js';
import type { ToolExecutionReceipt } from '../kernel/tool-bridge.js';
import { record, text } from './transport.js';
import type { WorkingResult } from '../workspace/working-state/types.js';

export interface OriginalExchangeJournal {
  operation_id: string;
  dispatch_operation_id: string | null;
  conversation_id: string;
  parent_branch_id: string;
  handoff: ChildSourceHandoff | null;
  source: unknown;
}

export function externalCodeIntegration(caller:ToolInvocationAuthority,self:CodeParticipant,child:OriginalExchangeJournal,
  direction:'receive'|'send',externalSource:LaunchSource,result:WorkingResult,target:ExchangeScope,signal:AbortSignal):IntegrationPlanInput & {operationId:string} {
  if(!result.root)throw new Error('External exchange snapshot has no retained root');
  const sourceId=direction==='receive'?child.conversation_id:caller.threadId;
  const targetId=direction==='receive'?caller.threadId:child.conversation_id;
  return {
      operationId: `integration:${caller.operationId}`,
      workspaceId: externalSource.workspace_id,
      threadId: sourceId,
      branchId: result.branchId,
      resultRevision: result.resultRevision,
      scopedWorkingStates: (target as ExchangeScope).workingStates,
      parentAuthority: {
        kind: 'directory',
        directory: target.directory,
        workspaceId: (target as ExchangeScope).documentWorkspaceId,
      },
      signal,
      operationBinding: {
        kind: 'external_code_exchange',
        externalOperationId: child.dispatch_operation_id ?? child.operation_id,
        direction,
        operationId: caller.operationId,
        parentRunId: caller.runId,
        parentThreadId: caller.threadId,
        parentBranchId: self.branchId,
        childThreadId: sourceId,
        targetThreadId: targetId,
        origin: caller.origin,
        callId: caller.callId,
        target: direction === 'receive' ? self.source : externalSource,
        result: {
          workspaceId: externalSource.workspace_id,
          branchId: result.branchId,
          resultRevision: result.resultRevision,
          root: result.root,
          publicationId: `code-exchange:${caller.operationId}`,
        },
      },
    };

}

export async function inspectOriginalExchange(
  owners: CodeExchangeOwners,
  caller: ToolInvocationAuthority,
  self: CodeParticipant,
  child: OriginalExchangeJournal,
  direction: 'receive' | 'send',
  result: WorkingResult,
  signal: AbortSignal,
): Promise<ToolExecutionReceipt> {
  const savedSource=record(child.source);
  const externalSource=record(savedSource.executionSource??savedSource.nativeSource);
  if(self.source.resource_owner.kind==='managed_host'||record(externalSource.resource_owner).kind==='managed_host'
    ||child.handoff?.source.resource_owner.kind==='managed_host') return inspectRemoteOriginalExchange(owners,caller,self,child,direction,result,signal);
  const opened: Array<{ release(): Promise<void> }> = [];
  try {
    const saved = record(child.source),
      handoff = child.handoff,
      recordedCwd = text(saved.cwd);
    const native=record(saved.nativeSource);
    let cwd=recordedCwd;
    if(native.mode==='native_workspace'){
      const owner=owners.kernel.nativeWorkspaces;if(!owner)throw new Error('Native external source is unavailable');
      const entry=await owner.open(native as unknown as LaunchSource,signal);
      cwd=(await owner.acquire(native as unknown as LaunchSource,entry.grant,signal)).path;
    }
    if (!handoff || !cwd) throw new Error('This external Agent has not prepared a file source');
    if (
      handoff.source.resource_owner.kind !== 'local' ||
      self.source.resource_owner.kind !== 'local' ||
      handoff.source.workspace_id !== self.source.workspace_id ||
      !isDeepStrictEqual(handoff.source.resource_owner, self.source.resource_owner)
    )
      throw new Error('These sources belong to different resource owners');
    const own =
      self.source.mode === 'fixed_branch'
        ? await openFixedCodeSource(owners, caller, self.source, signal)
        : await openExchangeScope(owners, caller, self, signal);
    opened.push(own);
    const preparedBaseline=record(saved.baseline);
    const baseline = record(native.mode==='native_workspace'?record(preparedBaseline.pin).source:preparedBaseline.source);
    if (typeof baseline.branch_id !== 'string' || typeof baseline.revision !== 'number')
      throw Object.assign(new Error('This external source has no isolated baseline for code exchange'), {
        code: 'baseline_unavailable',
      });
    const grant = await owners.kernel.issueGrant(
      {
        grantId: `exchange:${randomUUID()}`,
        owningWorkspace: handoff.source.workspace_id,
        executionWorkspace: text(native.execution_workspace_id)||handoff.source.execution_workspace_id,
        threadId: caller.threadId,
        runId: caller.runId,
        operationId: caller.operationId,
        capabilities: ['storage.read', 'storage.write'],
        pathScopes: [''],
      },
      signal,
    );
    let rootId: string;
    try {
      const root = await owners.kernel
        .scoped(grant)
        .fileRootRegister(
          {
            workspaceId: handoff.source.workspace_id,
            executionWorkspaceId: text(native.execution_workspace_id)||handoff.source.execution_workspace_id,
            canonicalRoot: cwd,
          },
          signal,
        );
      rootId = String(root.rootId);
    } finally {
      await owners.kernel.retireGrant(grant.grantId);
    }
    const source: LaunchSource = native.mode==='native_workspace'?native as unknown as LaunchSource:{
      workspace_id: handoff.source.workspace_id,
      execution_workspace_id: handoff.source.execution_workspace_id,
      resource_owner: handoff.source.resource_owner,
      mode: 'materialized',
      branch_id: baseline.branch_id,
      revision: baseline.revision,
      environment_run_id: child.conversation_id,
      live_root: null,
    };
    const external = await openCodeTarget(
      owners,
      caller,
      savedSourceLaunch(caller.runId, source, []),
      { rootId, canonicalRoot: cwd },
      signal,
    );
    opened.push(external);
    const target = direction === 'receive' ? own : external;
    if (!('directory' in target)) throw new Error('Resume this fixed source before receiving file changes');
    const { signal: _signal, ...inspection } = externalCodeIntegration(caller, self, child, direction, source, result, target as ExchangeScope, signal);
    const receipt = await owners.coordinator.inspectIntegration(inspection);
    if (!receipt) throw new Error('The original file exchange has no confirmed result');
    return integrationCompletion(receipt);
  } finally {
    for (const scope of opened.reverse())
      await scope.release().catch((error) => owners.onCleanupError(caller.operationId, error));
  }
}
