import type { OriginalExchangeJournal } from "./code-exchange.js";
/** Capture and apply stay on the actual Source Host; the coordinator carries receipts only. */
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { LaunchSource } from '../kernel/protocol.generated.js';
import type { CodeExchangeOwners, CodeParticipant } from '../kernel/code-exchange.js';
import type { ToolInvocationAuthority } from '../kernel/tool-invocation.js';
import type { ToolExecutionReceipt } from '../kernel/tool-bridge.js';
import type { WorkingResult } from '../workspace/working-state/types.js';
import type { IntegrationOperationReceipt } from '../workspace/working-state/integration-coordinator.js';
import { admitRunSourceAuthority, savedSourceLaunch, sourceToolSchemas } from '../kernel/source-launch.js';
import { integrationCompletion } from '../kernel/integration-tool-owner.js';
import { record } from './transport.js';

export async function inspectRemoteOriginalExchange(owners:CodeExchangeOwners,caller:ToolInvocationAuthority,self:CodeParticipant,
  child:OriginalExchangeJournal,direction:'receive'|'send',result:WorkingResult,signal:AbortSignal):Promise<ToolExecutionReceipt> {
  const retained:Array<{release():Promise<void>}>=[];
  try {
    const saved=record(child.source),project=record(saved.projectSource),prepared=record(saved.baseline);
    const selected=saved.executionSource??saved.nativeSource??(project.resourceOwner?{
      resource_owner:project.resourceOwner,workspace_id:project.workspaceId,execution_workspace_id:project.executionWorkspaceId,
      mode:project.mode,branch_id:project.branchId??null,revision:project.revision??null,live_root:project.liveRoot??null,
      ...(project.nativeScope?{native_scope:project.nativeScope}:{})}:prepared.source);
    const externalSource=selected as LaunchSource|undefined;
    if(!externalSource||externalSource.resource_owner.kind!=='managed_host'||self.source.resource_owner.kind!=='managed_host'
      ||externalSource.workspace_id!==self.source.workspace_id||!isDeepStrictEqual(externalSource.resource_owner,self.source.resource_owner))
      throw new Error('These sources belong to different original resource owners or workspaces');
    const own=await admitRunSourceAuthority(owners.kernel,owners.runtime,
      savedSourceLaunch(self.runId,self.source,self.launch ? sourceToolSchemas(self.launch.selection).map(tool=>tool.name) : []),
      {signal,resolveLiveSource:owners.resolveLiveSource,purpose:'integration',operationId:caller.operationId,retention:'caller'});
    retained.push(own);
    if(own.kind!=='managed')throw new Error('Original exchange source owner changed');
    const service=own.service;
    const ownAddress={coordinatorHostId:owners.runtime.coordinatorHostId,authorityId:own.binding.authorityId,resourceEpoch:own.binding.resourceEpoch};
    const {runId:_attribution,...source}=savedSourceLaunch(caller.runId,externalSource,[]);
    // This is a source-read lease for the real external conversation, not a
    // fictitious external Run. File effects retain the original caller operation.
    const external=await service.bind({coordinatorHostId:owners.runtime.coordinatorHostId,source:{...source,tools:[]},
      scope:{kind:'source_read',threadId:child.conversation_id,branchId:externalSource.branch_id??child.parent_branch_id,
        key:`external-code:${caller.operationId}:${direction}`},purpose:'read',retention:'caller'},signal);
    const externalAddress={coordinatorHostId:owners.runtime.coordinatorHostId,authorityId:external.authorityId,resourceEpoch:external.resourceEpoch};
    retained.push({release:()=>service.release({...externalAddress,mode:'retire'}).then(()=>{})});
    if(!result.root||result.branchId!==`code-exchange:${caller.operationId}`)throw new Error('Original external capture receipt changed');
    const merged=await service.service({...(direction==='receive'?ownAddress:externalAddress),requestId:randomUUID(),operation:{kind:'external_code_inspect',
      invocation:caller,self,child,direction,externalSource,result}},signal) as IntegrationOperationReceipt;
    return integrationCompletion(merged);
  } finally {for(const lease of retained.reverse())await lease.release().catch(error=>owners.onCleanupError(caller.operationId,error));}
}
