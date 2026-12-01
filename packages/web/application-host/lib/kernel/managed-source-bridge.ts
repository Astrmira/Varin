import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ManagedSourceClient } from '../resource-nodes/managed-remote-client.js';
import type { ManagedHostSourceOwner, ManagedSourceReceipt, ManagedSourceToolRequest } from '../resource-nodes/managed-remote-types.js';
import type { SourceToolBinding, SourceResourceAction, ToolOrigin, LaunchSource } from './protocol.generated.js';
import { controlManagedScript } from './managed-script-source.js';
import { releaseManagedPackageSource, type ManagedPackageCleanup } from './managed-package-source.js';
import { recallManagedScheduleReceipt, type ManagedScheduleReceiptQuery } from './managed-schedule-receipt.js';
import { ManagedResponseError } from '../resource-nodes/managed-remote-client.js';
import { SourceAdmissionError } from './source-admission-error.js';
import { KernelClientError } from './kernel-error.js';
import type { FollowupEventOwner } from './followup-event-owner.js';
import { ReverseCallChannel, reverseCallRecord as record, reverseCallText as text, type ReverseCallResponse } from './reverse-call-channel.js';

export type ManagedSourceOwner = (owner: ManagedHostSourceOwner) => Promise<ManagedSourceClient>;
type ManagedSourceReply = { ok: boolean; value?: unknown; message?: string; error?: { code: string; message: string; details?: unknown } };
export type PrivateManagedSourceFrame = ReverseCallResponse<'source-resource', ManagedSourceReply>
  | { v: 1; kind: 'source-process-terminal'; kernelEpoch: string; source: LaunchSource; executionOwner: unknown; process: Record<string, unknown> };

const requestCancelled = new DOMException('Managed source request cancelled', 'AbortError');

function forwardCancellation(signal: AbortSignal, cancel: () => Promise<unknown>): void {
  signal.addEventListener('abort', () => {
    if (signal.reason === requestCancelled) void cancel().catch(() => undefined);
  }, { once: true });
}
interface Query {
  kind: 'tool' | 'resource' | 'control'; phase?: 'authorize' | 'execute' | 'observe' | 'cancel' | 'release'; binding: SourceToolBinding;
  context: { run_id: string; operation_id: string; origin: ToolOrigin | null };
  call?: { call_id: string; name: string; schema_version: string; arguments: unknown };
  journal?: ManagedSourceToolRequest['journal'] | null;
  action?: SourceResourceAction; authorizeOnly?: boolean; watchProcess?: boolean;
}
function source(binding: SourceToolBinding): LaunchSource {
  const fixed = binding.fileSource ?? binding.materializedSource;
  return { resource_owner: binding.resourceOwner, workspace_id: binding.workspaceId, execution_workspace_id: binding.executionWorkspaceId,
    mode: binding.sourceMode, live_root: binding.liveRoot ?? null, branch_id: fixed?.branchId ?? null, revision: fixed?.revision ?? null,
    environment_run_id: binding.environmentRunId ?? null };
}
/** Only the original private Rust transport can call this bridge. It never owns effects. */
export class ManagedSourceBridge {
  private owner?: ManagedSourceOwner;
  private workLocations?: import('./model-work-locations.js').ModelWorkLocationOwner;
  setWorkLocations(owner: import('./model-work-locations.js').ModelWorkLocationOwner): void { this.workLocations = owner; }
  private followupEvents?: FollowupEventOwner;
  private coordinator?: () => string;
  private readonly channel: ReverseCallChannel<'source-resource', Record<string, unknown>, ManagedSourceReply>;
  private readonly observations = new Map<string, { control: AbortController; stopRequested: boolean }>();
  constructor(private readonly epoch: () => string | null, private readonly send: (frame: PrivateManagedSourceFrame) => Promise<void>, failed: () => void) {
    this.channel = new ReverseCallChannel('source-resource', epoch, send, failed, record);
  }
  get frameKinds(): readonly string[] { return this.channel.frameKinds; }
  setOwner(owner: ManagedSourceOwner, coordinator: () => string): void { if (this.owner && this.owner !== owner) throw new Error('Managed source bridge already bound'); this.owner = owner; this.coordinator = coordinator; }
  setFollowupEvents(owner: FollowupEventOwner): void { this.followupEvents = owner; }
  close(): void {
    void this.channel.close();
    for (const observation of this.observations.values()) observation.control.abort();
    this.observations.clear();
  }
  private async observeProcess(client: ManagedSourceClient, query: Query, epoch: string, initial?: ManagedSourceReceipt): Promise<void> {
    if (epoch !== this.epoch()) return;
    const authority = query.binding.remoteAuthority!;
    const key = `${authority.authorityId}:${query.context.operation_id}`;
    const existing = this.observations.get(key);
    if (existing) { existing.stopRequested ||= query.phase === 'cancel'; return; }
    const observation = { control: new AbortController(), stopRequested: query.phase === 'cancel' };
    const control = observation.control; this.observations.set(key, observation);
    try {
      let value = initial;
      while (!control.signal.aborted && epoch === this.epoch()) {
        if (!value) {
          try { value = await client[observation.stopRequested ? 'cancel' : 'observe']({ coordinatorHostId: this.coordinator!(), authorityId: authority.authorityId, resourceEpoch: authority.resourceEpoch, operationId: query.context.operation_id }); }
          catch {
            // Keep observing the same accepted address through a transport outage.
            // Never dispatch the original operation again.
            await new Promise<void>(resolve => { const timer = setTimeout(done, 500); function done() { clearTimeout(timer); control.signal.removeEventListener('abort', done); resolve(); } control.signal.addEventListener('abort', done, { once: true }); });
            continue;
          }
        }
        if (control.signal.aborted || epoch !== this.epoch()) return;
        if (value.resourceEpoch !== authority.resourceEpoch || !isDeepStrictEqual(value.executionOwner, authority.executionOwner) || value.operationId !== query.context.operation_id) throw new Error('Original process owner changed');
        const process = (value as ManagedSourceReceipt & { process?: unknown }).process;
        if (value.executorStopped && record(process) && process.writerActive === false && process.treeConfirmed === true) {
          await this.send({ v: 1, kind: 'source-process-terminal', kernelEpoch: epoch, source: source(query.binding), executionOwner: authority.executionOwner, process }); return;
        }
        await new Promise<void>(resolve => { const timer = setTimeout(done, 500); function done() { clearTimeout(timer); control.signal.removeEventListener('abort', done); resolve(); } control.signal.addEventListener('abort', done, { once: true }); });
        value = undefined;
      }
    } catch { /* Disconnection preserves the original unresolved Catalog process for recall. */ }
    finally { if (this.observations.get(key) === observation) this.observations.delete(key); }
  }
  consume(value: unknown): boolean {
    return this.channel.consume(value, async ({ query: input, epoch, signal, reply: sendReply }) => {
      let result: ManagedSourceReply;
      try {
        if (record(input) && ['work_locations', 'work_location_bind', 'work_location_switch', 'work_location_release', 'work_location_transfer', 'work_location_process_view'].includes(String(input.kind))) {
          if (!this.workLocations) throw new Error('Work location owner is unavailable');
          result = { ok: true, value: await this.workLocations(input, signal) };
        } else if (record(input) && ['followup_event_sources', 'followup_event_source_validate'].includes(String(input.kind))) {
          if (!this.followupEvents) throw new Error('Plugin event source owner is unavailable');
          result = { ok: true, value: await this.followupEvents(input, signal) };
        } else if (record(input) && input.kind === 'script_control') {
          const query = input;
          if (!record(query.source) || !record(query.source.resource_owner) || query.source.resource_owner.kind !== 'managed_host'
            || !text(query.processId) || !text(query.runId) || !text(query.threadId) || typeof query.stop !== 'boolean' || !this.owner || !this.coordinator)
            throw new Error('Original managed script owner unavailable');
          const client = await this.owner(query.source.resource_owner as unknown as ManagedHostSourceOwner);
          result = { ok: true, value: await controlManagedScript(client, { coordinatorHostId: this.coordinator(),
            source: query.source as unknown as LaunchSource, processId: query.processId, runId: query.runId, threadId: query.threadId, stop: query.stop }) };
        } else if (record(input) && input.kind === 'schedule_receipt') {
          const query = input;
          if (!record(query.source) || !record(query.source.resource_owner) || query.source.resource_owner.kind !== 'managed_host'
            || !text(query.operationId) || !text(query.runId) || !text(query.threadId) || !['observe', 'release'].includes(String(query.phase)) || !this.owner || !this.coordinator)
            throw new Error('Original managed schedule receipt owner unavailable');
          const client = await this.owner(query.source.resource_owner as unknown as ManagedHostSourceOwner);
          result = { ok: true, value: await recallManagedScheduleReceipt(client, this.coordinator(), query as unknown as ManagedScheduleReceiptQuery) };
        } else if (record(input) && input.kind === 'package_cleanup') {
          const query = input;
          if (!record(query.source) || !record(query.source.resource_owner) || query.source.resource_owner.kind !== 'managed_host'
            || !text(query.operationId) || !text(query.runId) || !text(query.threadId) || !this.owner || !this.coordinator)
            throw new Error('Original managed package cleanup owner unavailable');
          const client = await this.owner(query.source.resource_owner as unknown as ManagedHostSourceOwner);
          result = { ok: true, value: await releaseManagedPackageSource(client, this.coordinator(), query as unknown as ManagedPackageCleanup) };
        } else if (record(input) && input.kind === 'process_access') {
          const binding = input.binding as SourceToolBinding;
          if (!binding?.remoteAuthority || binding.resourceOwner.kind !== 'managed_host' || !text(input.processId) || !this.owner || !this.coordinator)
            throw new Error('Original managed process binding unavailable');
          const client = await this.owner(binding.resourceOwner);
          result = { ok: true, value: await client.processAccess({ coordinatorHostId: this.coordinator(),
            authorityId: binding.remoteAuthority.authorityId, resourceEpoch: binding.remoteAuthority.resourceEpoch, processId: input.processId }) };
        } else if(record(input)&&input.kind==='file_observation_address') {
          const binding=input.binding as SourceToolBinding;
          if(!binding?.remoteAuthority||binding.resourceOwner.kind!=='managed_host'||!this.coordinator)throw new Error('Original file source binding unavailable');
          result={ok:true,value:{kind:'managed_host',coordinatorHostId:this.coordinator(),authorityId:binding.remoteAuthority.authorityId,resourceEpoch:binding.remoteAuthority.resourceEpoch}};
        } else if(record(input)&&['file_observation','file_observation_scope_close'].includes(String(input.kind))) {
          const query=input;
          if(!record(query.source)||!record(query.source.resource_owner)||query.source.resource_owner.kind!=='managed_host'||!this.owner||!this.coordinator)throw new Error('Original managed observation source missing');
          const client=await this.owner(query.source.resource_owner as unknown as ManagedHostSourceOwner);
          const controller = new AbortController();
          if (signal.reason === requestCancelled) controller.abort();
          else forwardCancellation(signal, async () => controller.abort());
          if(query.kind==='file_observation_scope_close') {
            if(query.coordinatorHostId!==this.coordinator())throw new Error('Original observation coordinator changed');
            result={ok:true,value:await client.closeReadScope({coordinatorHostId:query.coordinatorHostId as string,scope:query.scope as Extract<import('./protocol.generated.js').SourceAuthorityScope,{kind:'source_read'}>,source:query.source as unknown as LaunchSource},controller.signal)};
          } else {
            const authority=query.authority as import('./protocol.generated.js').FileObservationAuthority;
            if(authority?.coordinatorHostId!==this.coordinator())throw new Error('Original observation coordinator changed');
            result={ok:true,value:await client.fileObservation({...authority,requestId:randomUUID(),action:query.action as import('./protocol.generated.js').SourceFileObservationAction},controller.signal)};
          }
        } else if (record(input) && (input.kind === 'integration_receipt' || input.kind === 'file_receipt')) {
          const query=input;
          if (!record(query.source) || !record(query.source.resource_owner) || query.source.resource_owner.kind!=='managed_host' || !text(query.runId) || !text(query.threadId) || !text(query.operationId) || !this.owner || !this.coordinator) throw new Error('Invalid original Integration receipt address');
          const client=await this.owner(query.source.resource_owner as unknown as ManagedHostSourceOwner);
          const address={coordinatorHostId:this.coordinator(),source:query.source as unknown as LaunchSource,runId:query.runId,threadId:query.threadId,operationId:query.operationId};
          const receipt=await (query.kind === 'file_receipt' ? client.fileReceipt(address) : client.integrationReceipt(address));
          result = { ok: true, value: receipt };
        } else {
          const query = input as unknown as Query;
          if (!record(query) || !record(query.binding) || query.binding.resourceOwner?.kind !== 'managed_host' || !query.binding.remoteAuthority || !record(query.context) || !this.owner || !this.coordinator) throw new Error('Managed source authority is unavailable');
          const client = await this.owner(query.binding.resourceOwner), authority = query.binding.remoteAuthority;
          const address = { coordinatorHostId: this.coordinator(), authorityId: authority.authorityId, resourceEpoch: authority.resourceEpoch };
          let reply: unknown;
          if (query.kind === 'tool') {
            if (!query.call || !query.context.origin || query.context.run_id !== query.binding.runId) throw new Error('Managed invocation scope changed');
            const input: ManagedSourceToolRequest = { ...address, ...(query.binding.executionEnvironment ? { executionEnvironment: query.binding.executionEnvironment } : {}), call: { runId: query.context.run_id, operationId: query.context.operation_id,
              origin: query.context.origin, callId: query.call.call_id, name: query.call.name, schemaVersion: query.call.schema_version, arguments: query.call.arguments }, ...(query.journal ? { journal: query.journal } : {}) };
            if (query.phase === 'authorize') reply = await client.authorize(input);
            else {
              if (signal.aborted) {
                reply = { operationId: input.call.operationId, resourceEpoch: authority.resourceEpoch, executionOwner: authority.executionOwner, accepted: false, executorStopped: true, result: { completion: { kind: 'not_dispatched', reason: 'Managed request cancelled before dispatch' }, executor_stopped: true } };
              } else {
                forwardCancellation(signal, () => {
                  if (query.call?.name === 'process_spawn') void this.observeProcess(client, { ...query, phase: 'cancel' }, epoch);
                  return client.cancel({ ...address, operationId: input.call.operationId });
                });
                try { reply = await client.execute(input); }
                catch {
                  try { reply = await client.observe({ ...address, operationId: input.call.operationId }); }
                  catch (error) { if (query.call.name === 'process_spawn') void this.observeProcess(client, query, epoch); throw error; }
                }
              }
              if (!record(reply) || reply.operationId !== input.call.operationId || reply.resourceEpoch !== authority.resourceEpoch || !isDeepStrictEqual(reply.executionOwner, authority.executionOwner)) throw new Error('Managed execution receipt identity changed');
              if (query.call.name === 'process_spawn' && !(record(reply) && reply.accepted === false && reply.executorStopped === true)) void this.observeProcess(client, query, epoch, reply as unknown as ManagedSourceReceipt);
            }
          } else if (query.kind === 'resource') {
            if (!query.action) throw new Error('Closed source action missing');
            const requestId = randomUUID();
            const cancel = () => client.cancelService({ ...address, requestId });
            if (signal.reason === requestCancelled) await cancel();
            else {
              signal.throwIfAborted();
              forwardCancellation(signal, cancel);
            }
            reply = await client.service({ ...address, requestId, operation: { kind: 'native_resource', context: query.context, action: query.action, authorizeOnly: query.authorizeOnly === true } });
          } else if (query.kind === 'control') {
            try { reply = await client[query.phase === 'release' ? 'releaseReceipt' : query.phase === 'cancel' ? 'cancel' : 'observe']({ ...address, operationId: query.context.operation_id }); }
            finally { if (query.watchProcess) void this.observeProcess(client, query, epoch, reply as ManagedSourceReceipt | undefined); }
          } else throw new Error('Unknown closed source request');
          result = { ok: true, value: reply };
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        result = { ok: false, message, ...((error instanceof ManagedResponseError || error instanceof KernelClientError || error instanceof SourceAdmissionError) && typeof error.code === 'string'
          ? { error: { code: error.code, message, ...(!('details' in error) || error.details === undefined ? {} : { details: error.details }) } } : {}) };
      }
      void sendReply(result);
    }, () => requestCancelled);
  }
}
