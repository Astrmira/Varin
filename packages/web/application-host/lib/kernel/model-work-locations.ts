// Private adapter for the native model's saved-location references. The Catalog
// owns the reference and Operation; this Host only borrows the original resource.
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ThreadLocationDirectory, ThreadPreparedSource, ThreadPrepareSource, ThreadSourceTarget } from '@varin/application-client';
import type { SourceResourceOwner } from '@varin/protocol';
import type { AgentRuntimeClient } from './agent-runtime-client.js';
import type { KernelClient } from './kernel-client.js';
import { toolOperationId, validToolOrigin, type LaunchSource, type Run, type SourceToolBinding } from './protocol.generated.js';
import { SourceAdmissionError, sourceFailureCode } from './source-admission-error.js';
import { resolveSourceTextPolicy } from './source-provenance.js';
import { resourceSource } from './thread-context.js';
import type { SourceDirectory } from './thread-sources.js';
import { sourceToolSchemas } from './source-launch.js';
import { workLocationCapabilities } from './work-location-capabilities.js';
import { normalizeWorkspaceRelativePath } from '../workspace/path-safety.js';
import { resourceSections } from '../agent-resources/render.js';
import type { PreparedAgentResources } from '../agent-resources/authority.js';
import { waitWithSignal } from '../cancellation.js';
import type { createResourceFileTransfer } from '../workspace/resource-file-routes.js';

import { DORMANT_SCRIPT_IDENTITY, VARIN_BUILTIN_SCRIPT_EXTENSION_ID } from './dormant-script-contract.js';
import { isModelToolOrigin } from './model-tool-origin.js';
import type { ToolInvocationAuthority } from './tool-invocation.js';
import { HarnessServiceError } from '../service-error.js';
import { resolveFileReference, type HostModelReferences } from './model-references.js';

const denied = () => new SourceAdmissionError('source_authority_denied');
const changed = () => new SourceAdmissionError('source_changed');
const unavailable = () => new SourceAdmissionError('source_unavailable');
function safeLocationError(error: unknown, signal: AbortSignal) {
  signal.throwIfAborted();
  return new SourceAdmissionError(sourceFailureCode(error) ?? 'source_unavailable');
}
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

type Row = Extract<ThreadLocationDirectory['locations'][number], { resourceOwner: SourceResourceOwner }>;
interface LocationDescription { id?: string; path: string; workspaceId?: string; resourceOwner: SourceResourceOwner }
interface LocationKey extends LocationDescription { workspaceId: string }
interface Lease { binding: SourceToolBinding; operationId: string; release(): Promise<void> }
interface PreparationFlight<T> { work: Promise<T>; controller: AbortController; consumers: number }
type Runtime = Pick<AgentRuntimeClient, 'run' | 'thread' | 'launch' | 'operation' | 'managedSource' | 'coordinatorHostId' | 'principalCanUseHostResources' | 'childExecutionForRun' | 'deviceFileAccess'>;
export type InvocationFileSource = (input: { runId: string; threadId: string; operationId: string; location?: string | undefined; reference?: string | undefined;
  originalSource?: LaunchSource | null | undefined }, signal?: AbortSignal) => Promise<LaunchSource>;
export type ModelWorkLocationOwner = (query: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;

/** Use the already authorized resource snapshot, not a second path reader.
 * The token changes when the instructions or owning selection change, and
 * the failed preparation includes precisely the instructions for reissue. */
export function workLocationContext(snapshot: PreparedAgentResources, source: LaunchSource) {
  const instructions = [...new Map([...snapshot.instructions, ...(snapshot.instructionScopes ?? []).flatMap(scope => scope.instructions)]
    .filter(entry => entry.origin !== 'user')
    .map(entry => [JSON.stringify([entry.reference.canonicalId, entry.reference.version, entry.appliesTo]), entry])).values()];
  const system = snapshot.system?.origin !== 'user' ? snapshot.system : null;
  const appendSystem = snapshot.appendSystem?.origin !== 'user' ? snapshot.appendSystem : null;
  if (!instructions.length && !system && !appendSystem) return undefined;
  const sections = resourceSections({system,appendSystem,instructions,capturedFiles:snapshot.capturedFiles,skills:[]},'', 'resource_read');
  const rendered = [sections.preamble,sections.append_system,sections.workspace_instructions].filter(Boolean).join('\n\n');
  const revision = 'work-location:' + createHash('sha256').update(JSON.stringify({source,rendered})).digest('hex');
  return {kind:'work_location_context_required' as const,revision,instructions:rendered};
}

function device(target: ThreadSourceTarget) {
  const owner = target.resourceOwner;
  if (owner.kind === 'local') return target.label;
  // An unnamed connection's display label defaults to its URL.
  return !target.label || /(:\/\/|[@/\\?#])/.test(target.label)
    || [owner.hostId, owner.connectionId, owner.endpointIdentity].some(id => target.label.includes(id))
    ? 'Managed Host' : target.label;
}

export function createModelWorkLocations(options: {
  runtime: Runtime; kernel: Pick<KernelClient, 'isReady' | 'kernelEpoch' | 'issueGrant' | 'scoped' | 'retireGrant' | 'textEncodingPolicy'>;
  directory: Pick<SourceDirectory, 'list' | 'describe' | 'resolve'>;
  withSourceUse?: import('../resource-nodes/managed-remote-client.js').ManagedRemoteTargetRegistry['withSourceUse'];
  prepare(input: ThreadPrepareSource, signal?: AbortSignal): Promise<ThreadPreparedSource>;
  captureLocationContext?(run: Run, source: ThreadPreparedSource['source'], signal: AbortSignal, instructionDirectories: string[]): Promise<PreparedAgentResources>;
  executionEnvironment?(): Promise<NonNullable<SourceToolBinding['executionEnvironment']>>;
  openProcessView?(source: LaunchSource, runId: string, processId: string, signal: AbortSignal): Promise<{ toolBinding: SourceToolBinding; release(): Promise<void> }>;
  transfer?: ReturnType<typeof createResourceFileTransfer>;
  references: HostModelReferences;
}) {
  const {runtime, directory, kernel} = options;
  const leases = new Map<string, Lease>();
  const preparing = new Map<string, AbortController>();
  const locationPreparations = new Map<string, PreparationFlight<Awaited<ReturnType<typeof prepareLocation>>>>();
  const locate = async (row: Omit<Row, 'id'> & { id?: string }, signal: AbortSignal): Promise<{key:LocationKey;canonicalPath:string}> => {
    const resolved = await directory.resolve({resourceOwner:row.resourceOwner,path:row.path}, signal);
    if (!isDeepStrictEqual(resolved.resourceOwner,row.resourceOwner) || row.workspaceId && resolved.workspaceId !== row.workspaceId) throw changed();
    return {key:{...(row.id ? { id: row.id } : {}),path:row.path,resourceOwner:row.resourceOwner,workspaceId:resolved.workspaceId},canonicalPath:resolved.path};
  };
  const resolveKey = async (given: Record<string, unknown>, listed: Awaited<ReturnType<SourceDirectory['list']>>, signal: AbortSignal) => {
    const rows = [...(listed.workspace?.locations ?? []), ...(listed.workspace?.projects ?? [])]
      .filter((row): row is Row => 'resourceOwner' in row && row.selection?.mode !== 'native_workspace');
    const saved = given.id === undefined ? undefined : rows.find(row => row.id === given.id);
    if (given.id !== undefined && !saved) throw changed();
    if (Object.keys(given).some(field => !['id', 'path', 'resourceOwner', 'workspaceId'].includes(field))
      || given.workspaceId !== undefined && !nonempty(given.workspaceId)
      || !saved && !nonempty(given.workspaceId)
      || saved?.workspaceId && saved.workspaceId !== given.workspaceId) throw changed();
    const target = listed.targets.find(t => isDeepStrictEqual(t.resourceOwner, given.resourceOwner));
    if (!target) throw unavailable();
    const row = given.id === undefined && nonempty(given.path)
      ? { resourceOwner: target.resourceOwner, path: given.path, name: given.path.split(/[/\\]/).filter(Boolean).at(-1) || given.path }
      : saved;
    if (!row || !isDeepStrictEqual(row.resourceOwner, given.resourceOwner) || row.path !== given.path) throw changed();
    const { key, canonicalPath } = await locate(row, signal);
    if (given.workspaceId !== undefined && given.workspaceId !== key.workspaceId) throw changed();
    return { key, row, target, canonicalPath };
  };
  async function prepareDefault(run: Run, lazy: NonNullable<import('./protocol.generated.js').LaunchIntent['selection']['lazy_work_location']>, signal: AbortSignal) {
    const row = {name:'Default work location',path:lazy.path,resourceOwner:lazy.resource_owner,
      ...(lazy.workspace_id ? {workspaceId:lazy.workspace_id} : {})};
    const {key,canonicalPath} = await locate(row, signal);
    return shareLocationPreparation(run,row,key,canonicalPath,signal);
  }
  const invocationFileSource: InvocationFileSource = async (input, signal = new AbortController().signal) => {
    const refs = options.references;
    const { runId, threadId, operationId, location, reference } = input;
    const [run, launch, operation] = await Promise.all([runtime.run(runId, signal), runtime.launch(runId, signal), runtime.operation(operationId, signal)]);
    if (!launch || run.thread_id !== threadId || operation.run_id !== runId || operation.cancel_requested ||
      run.cancel_requested || !await runtime.principalCanUseHostResources?.(run.principal_id)) throw denied();
    const original = {location:location ?? null,reference:reference ?? null};
    const purpose = 'host.file.source:' + createHash('sha256').update(JSON.stringify(original)).digest('hex');
    const frozen = await refs.target(operationId, purpose, original, signal);
    if (frozen !== null) return frozen as LaunchSource;
    let observed: LaunchSource | undefined;
    if (reference) {
      const target = await resolveFileReference(refs, reference, signal, runId);
      if (target.kind !== 'observation') throw denied();
      observed = target.source;
    }
    let source = observed ?? (input.originalSource === undefined ? launch.selection.source : input.originalSource);
    if (location) {
      const ref = await refs.resolve('observation', location, signal, runId);
      if (ref.owner.split(':', 1)[0] !== 'work-location' || !object(ref.target)) throw new Error('Call work_locations in this conversation to select an available location');
      const { row, key, canonicalPath } = await resolveKey(ref.target, await directory.list(signal), signal);
      source = resourceSource(await shareLocationPreparation(run,row,key,canonicalPath,signal));
      if (observed && !isDeepStrictEqual(source, observed)) throw new Error('The file reference belongs to a different location');
    }
    if (!source && launch.selection.lazy_work_location) {
      source = resourceSource(await prepareDefault(run,launch.selection.lazy_work_location,signal));
    }
    if (!source) throw new HarnessServiceError('unavailable', 'Select a work location or pass a file reference returned by file_read');
    signal.throwIfAborted();
    return await refs.freeze(operationId, purpose, original, source, signal) as LaunchSource;
  };
  const keyFor = (runId: string, operationId: string) => JSON.stringify([runId, operationId]);
  async function admit(query: Record<string, unknown>, signal: AbortSignal) {
    if (!nonempty(query.runId) || !nonempty(query.threadId) || !nonempty(query.callId) ||
      !validToolOrigin(query.origin) || !await isModelToolOrigin(runtime, query.runId, query.origin, signal)) throw denied();
    const run = await runtime.run(query.runId, signal);
    if (run.id !== query.runId || run.thread_id !== query.threadId || run.cancel_requested ||
      !['executing','generating','runnable','waiting'].includes(run.state) ||
      !await runtime.principalCanUseHostResources?.(run.principal_id)) throw denied();
    const [thread, launch] = await Promise.all([runtime.thread(run.thread_id, signal), runtime.launch(run.id, signal)]);
    if ((thread.principal_id ?? null) !== (run.principal_id ?? null) || !launch || launch.run_id !== run.id) throw denied();
    const lazy = launch.selection.source === null ? launch.selection.lazy_work_location : undefined;
    const tools = lazy ? launch.selection.tools : sourceToolSchemas(launch.selection);
    if (!lazy && (launch.selection.source?.mode !== 'live_root' || !tools.some(tool => tool.name === 'file_read'))) throw denied();
    const child = thread.parent_thread_id ? await runtime.childExecutionForRun?.(run.id, signal) : undefined;
    const workbench = child?.selected_profile.workbench;
    if (thread.parent_thread_id && !workbench) {
      // Only the actual accepted, explicitly scoped native dispatch can
      // authorize a child borrow. The parent ID or a plan alone is not a grant.
      const tool = query.tool;
      const matchesDispatchTool = (schema: { name: string; version: string }) =>
        schema.name === tool && schema.version === query.toolVersion;
      if (!lazy || query.kind !== 'work_location_bind' || query.default !== true || query.key !== undefined || !nonempty(query.toolVersion) ||
        typeof tool !== 'string' || !['file_read','file_list','file_search','file_write','file_edit'].includes(tool)
        || !tools.some(matchesDispatchTool)) throw denied();
      if (!child || child.trigger.kind !== 'dispatch' || child.cancel_requested || child.report || child.resources_released
        || child.receipt?.run_id !== run.id || child.child_thread_id !== run.thread_id || child.child_branch_id !== run.branch_id
        || child.parent_thread_id !== thread.parent_thread_id || child.source?.kind !== 'absent'
        || child.launch.source !== null || !isDeepStrictEqual(child.launch.lazy_work_location, lazy)
        || !child.launch.tools.some(matchesDispatchTool)) throw denied();
      const [dispatch, parent, parentLaunch] = await Promise.all([
        runtime.operation(child.child_operation_id, signal),runtime.run(child.parent_run_id, signal),runtime.launch(child.parent_run_id, signal),
      ]);
      if (dispatch.id !== child.child_operation_id || dispatch.run_id !== child.parent_run_id || dispatch.cancel_requested ||
        parent.id !== child.parent_run_id || parent.thread_id !== child.parent_thread_id || parent.branch_id !== child.parent_branch_id ||
        (parent.principal_id ?? null) !== (run.principal_id ?? null) || parentLaunch?.run_id !== child.parent_run_id ||
        !isDeepStrictEqual(parentLaunch.selection.lazy_work_location,lazy)) throw denied();
    }
    signal.throwIfAborted();
    return {run,lazy,tools, deviceFileAccess: runtime.deviceFileAccess && (!thread.parent_thread_id || !!workbench)};
  }
  async function prepareLocation(run: Run, operationId: string, row: Omit<Row, 'id'>, key: LocationKey, canonicalPath: string, signal: AbortSignal) {
    const identity = {runtime: 'agent' as const, threadId: run.thread_id, branchId: run.branch_id};
    const prepared = await options.prepare({...identity, key: `work-location:${operationId}`, resourceOwner: row.resourceOwner,
      // This router admits live directories. Without an explicit mode, the
      // source preparer may mount a registered native branch before rejecting
      // the resulting view here.
      workspaceId: key.workspaceId, mode: 'live_root', selection: row.selection ?? {mode:'live_root'},
      captureScopes: [], content: {mode:'saved-files'}}, signal);
    const source = prepared.source;
    if (source.mode !== 'live_root' || !source.liveRoot || !source.tools.includes('file_read') ||
      source.workspaceId !== key.workspaceId || source.executionWorkspaceId !== key.workspaceId ||
      !isDeepStrictEqual(source.resourceOwner, key.resourceOwner) || prepared.path !== canonicalPath || prepared.path !== source.liveRoot.canonicalRoot) throw changed();
    return { ...source, liveRoot: source.liveRoot };
  }
  async function shareLocationPreparation(run: Run, row: Omit<Row, 'id'>, key: LocationKey, canonicalPath: string, signal: AbortSignal) {
    // This coalesces live-root preparation only. The original Operation
    // independently acquires, fences and releases its exact tool grant.
    const scope = JSON.stringify([run.epoch,run.principal_id,run.thread_id,run.branch_id,key.resourceOwner,key.workspaceId,canonicalPath,row.selection?.mode ?? 'live_root']);
    let flight = locationPreparations.get(scope);
    if (flight?.controller.signal.aborted) {
      // A successor does not race a still-settling abandoned preparation.
      await waitWithSignal(flight.work.catch(() => undefined), signal);
      return shareLocationPreparation(run,row,key,canonicalPath,signal);
    }
    if (!flight) {
      const controller = new AbortController();
      const preparationKey = createHash('sha256').update(scope).digest('hex');
      const next = {controller,consumers:0,
        work: Promise.resolve().then(()=>prepareLocation(run,`prepare:${preparationKey}`,row,key,canonicalPath,controller.signal))
          .finally(() => { if (locationPreparations.get(scope) === next) locationPreparations.delete(scope); })};
      locationPreparations.set(scope,next);
      flight=next;
    }
    flight.consumers++;
    try { return await waitWithSignal(flight.work,signal); }
    finally {
      flight.consumers--;
      if (!flight.consumers && locationPreparations.get(scope) === flight) flight.controller.abort();
    }
  }
  async function lease(run: Run, operationId: string, tool: string, source: Awaited<ReturnType<typeof prepareLocation>>, key: LocationKey, signal: AbortSignal, deviceFileAccess: boolean): Promise<Lease> {
    if (!source.tools.includes(tool)) throw denied();
    const process = tool === 'process_spawn';
    const alternateCapabilities = workLocationCapabilities(tool);
    const capabilities = alternateCapabilities ?? ['storage.read', 'storage.write'];
    const base = { runId: run.id, threadId: run.thread_id, workspaceId: source.workspaceId,
      executionWorkspaceId: source.executionWorkspaceId, resourceOwner: source.resourceOwner, sourceMode: 'live_root' as const,
      enabledTools: [tool], rootId: source.liveRoot.rootId, liveRoot: source.liveRoot };
    if (source.resourceOwner.kind === 'managed_host') {
      const client = await runtime.managedSource(source.resourceOwner, signal);
      const coordinatorHostId = runtime.coordinatorHostId;
      // Do not abort an in-flight remote bind and lose its reply/retirement address.
      const bound = await client.bind({coordinatorHostId, scope: {kind:'run', threadId:run.thread_id, runId:run.id, epoch:run.epoch},
        operationId, purpose: alternateCapabilities ? (tool === 'file_read' ? 'work_location_read' : 'work_location') : 'source',
        retention:'caller', source:{...source, tools:[tool]}});
      const address = {coordinatorHostId, authorityId:bound.authorityId, resourceEpoch:bound.resourceEpoch};
      const release = async () => { await client.release({...address, mode:'retire'}); };
      try {
        if (!isDeepStrictEqual({...bound.source,environment_run_id:bound.source.environment_run_id ?? null},
          {...resourceSource(source),environment_run_id:null}) || !isDeepStrictEqual(bound.physicalRoot, source.liveRoot)
          || !isDeepStrictEqual(bound.capabilities.tools.map(tool => tool.name), [tool])
          || !isDeepStrictEqual(bound.capabilities.grantCapabilities, capabilities)
          || bound.executionOwner.kind !== 'external' || bound.executionOwner.epoch !== bound.resourceEpoch) throw changed();
        return {operationId, release, binding:{...base, grantId:bound.authorityId,
          ...(bound.textEncoding ? {textEncoding:bound.textEncoding} : {}),
          ...(bound.executionEnvironment ? { executionEnvironment: bound.executionEnvironment } : {}),
          remoteAuthority:{authorityId:bound.authorityId,resourceEpoch:bound.resourceEpoch,executionOwner:bound.executionOwner}}};
      } catch (error) { await release(); throw error; }
    }
    // The already registered root and exact tool determine this Operation's grant.
    const grant = await kernel.issueGrant({grantId:`work-location-read:${randomUUID()}`, threadId:run.thread_id,
      runId:run.id, operationId, owningWorkspace:key.workspaceId, executionWorkspace:key.workspaceId,
      capabilities: deviceFileAccess ? [...capabilities, 'filesystem.device'] : capabilities, pathScopes:['']}, signal);
    const release = async () => {
      // Old local grants cannot run in a new epoch. Cleanup must not restart
      // the local kernel when its transport has just exited.
      if (kernel.isReady && grant.kernelEpoch === kernel.kernelEpoch) await kernel.retireGrant(grant.grantId);
    };
    try {
      const textEncoding = await resolveSourceTextPolicy(kernel, kernel.scoped(grant), resourceSource(source)!, source.liveRoot, signal);
      const executionEnvironment = process ? await options.executionEnvironment?.() : undefined;
      return {operationId, release, binding:{...base, grantId:grant.grantId, ...(textEncoding ? {textEncoding} : {}),
        ...(executionEnvironment ? { executionEnvironment } : {})}};
    } catch (error) { await release(); throw error; }
  }
  async function releaseEntry(key: string, entry: Lease) {
    await entry.release();
    if (leases.get(key) === entry) leases.delete(key);
  }
  const query: ModelWorkLocationOwner = async (q, signal) => {
    try {
      if (q.kind === 'work_location_release') {
        if (!nonempty(q.runId) || !nonempty(q.operationId)) throw denied();
        const key = keyFor(q.runId,q.operationId), entry = leases.get(key);
        if (entry) {
          // Rust serializes absent optional fields as null on the return
          // journey. Compare the immutable binding coordinates, not JSON shape.
          const returned = q.binding;
          if (!object(returned) || entry.binding.threadId !== q.threadId || returned.runId !== entry.binding.runId ||
            returned.threadId !== q.threadId || returned.grantId !== entry.binding.grantId ||
            !isDeepStrictEqual(returned.resourceOwner, entry.binding.resourceOwner) ||
            !isDeepStrictEqual(returned.liveRoot,entry.binding.liveRoot) ||
            !isDeepStrictEqual(returned.remoteAuthority ?? null,entry.binding.remoteAuthority ?? null)) throw denied();
          await releaseEntry(key, entry);
        }
        return {};
      }
      const {run,lazy,tools,deviceFileAccess} = await admit(q, signal);
      if (q.kind === 'work_location_process_view') {
        if (!nonempty(q.operationId) || !nonempty(q.processId) || !options.openProcessView) throw denied();
        const process = await runtime.operation(q.processId, signal);
        const origin = await runtime.run(process.run_id, signal);
        if (process.managed_process?.purpose.kind !== 'process_job' || origin.thread_id !== run.thread_id ||
          origin.branch_id !== run.branch_id || origin.principal_id !== run.principal_id) throw denied();
        const source = process.resource_source ?? (await runtime.launch(origin.id, signal))?.selection.source;
        if (source?.mode !== 'live_root') throw unavailable();
        const key = keyFor(run.id, q.operationId);
        if (leases.has(key)) throw changed();
        const view = await options.openProcessView(source, origin.id, process.id, signal);
        try {
          await admit(q, signal);
          leases.set(key, { binding: view.toolBinding, operationId: q.operationId, release: view.release });
          return view.toolBinding;
        } catch (error) { await view.release(); throw error; }
      }
      if (q.default !== undefined && (q.default !== true || q.kind !== 'work_location_bind' || !lazy || q.key !== undefined)) throw denied();
      if (q.instructionDirectories !== undefined && (q.default !== true || !Array.isArray(q.instructionDirectories)
        || q.instructionDirectories.some(dir=>typeof dir !== 'string'))) throw denied();
      const instructionDirectories = [...new Set((q.instructionDirectories ?? []) as string[])].map(normalizeWorkspaceRelativePath).filter(Boolean).sort();
      if (q.refresh !== undefined && (q.kind !== 'work_locations' || typeof q.refresh !== 'boolean')) throw denied();
      const processInput = q.kind === 'work_location_bind' && (q.tool === 'process_write' || q.tool === 'process_resize');
      if (processInput && (!lazy || !nonempty(q.processId) || q.default !== undefined || q.key !== undefined)) throw denied();
      const listed = q.default === true || processInput ? {targets: [], unavailable: []}
        : q.kind === 'work_locations' && q.refresh !== true && q.device === undefined && q.path === undefined
          ? await (directory.describe?.(signal) ?? directory.list(signal))
          : await directory.list(signal);
      const rows = [...(listed.workspace?.locations ?? []), ...(listed.workspace?.projects ?? [])]
        .filter((row): row is Row => 'resourceOwner' in row && row.selection?.mode !== 'native_workspace');
      if (q.kind === 'work_locations') {
        if (q.query !== undefined && typeof q.query !== 'string') throw denied();
        if (q.device !== undefined || q.path !== undefined) {
          if (!object(q.device) || !nonempty(q.path) || !/^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(q.path)) throw denied();
          const target = listed.targets.find(t => isDeepStrictEqual(t.resourceOwner, q.device));
          if (!target) throw unavailable();
          const name = q.path.split(/[/\\]/).filter(Boolean).at(-1) || q.path;
          const { key } = await locate({ name, resourceOwner: target.resourceOwner, path: q.path }, signal);
          await admit(q, signal);
          return { locations: [{ name, path: key.path, device: device(target), key }], devices: [] };
        }
        const search = String(q.query ?? '').toLowerCase().trim();
        const results: Array<{name:string;device:string;path:string;key?:LocationDescription;unavailable?:string}> = [];
        for (const row of rows) {
          const target = listed.targets.find(t => isDeepStrictEqual(t.resourceOwner,row.resourceOwner));
          const label = target ? device(target) : 'Managed Host';
          if (!`${row.name}\n${row.path}\n${label}`.toLowerCase().includes(search)) continue;
          const presentation = {name:row.name,device:label,path:row.path};
          if (target?.resourceOwner.kind === 'managed_host' && !target.capabilities.includes('work-location-read')) {
            results.push({...presentation,unavailable:'Original Host requires an update'});
          } else if (target) {
            results.push({...presentation,key:{id:row.id,path:row.path,resourceOwner:row.resourceOwner,
              ...(row.workspaceId ? {workspaceId:row.workspaceId} : {})}});
          } else results.push({...presentation,unavailable:'Original Host is unavailable'});
          if (results.length === 32) break;
        }
        await admit(q, signal);
        return {locations:results, devices: listed.targets.map(target => ({ name: device(target), owner: target.resourceOwner }))};
      }
      if (!['work_location_bind', 'work_location_switch', 'work_location_transfer'].includes(String(q.kind)) || !nonempty(q.operationId)
        || !validToolOrigin(q.origin) || typeof q.callId !== 'string' || q.operationId !== toolOperationId(q.origin,q.callId)) throw denied();
      if (q.kind === 'work_location_transfer') {
        if (!options.transfer || !object(q.from) || !object(q.to) || typeof q.move !== 'boolean'
          || !object(q.from.key) || !object(q.to.key)) throw denied();
        const path = normalizeWorkspaceRelativePath(q.from.path), destinationPath = normalizeWorkspaceRelativePath(q.to.path);
        if (!path || !destinationPath) throw denied();
        const [from, to] = await Promise.all([resolveKey(q.from.key, listed, signal), resolveKey(q.to.key, listed, signal)]);
        await admit(q, signal);
        // Return the copy promise directly. Only failures in the preparation above
        // can attest to no dispatch; losing a result after handoff cannot.
        return options.transfer({
          key: q.operationId, move: q.move, path, destinationPath,
          source: { resourceOwner: from.key.resourceOwner, workspaceId: from.key.workspaceId, root: from.canonicalPath },
          destination: { resourceOwner: to.key.resourceOwner, workspaceId: to.key.workspaceId, root: to.canonicalPath },
        }, signal).then(result => ({
          copied: result.copied, removed: result.removed,
          ...(result.error ? { error: 'The file transfer did not complete. Check both locations before retrying.' } : {}),
          from: device(from.target), to: device(to.target), path, destinationPath,
        }), error => { throw safeLocationError(error, signal); });
      }
      if (!object(q.key) && q.default !== true && !processInput) throw denied();
      const locateTarget = async () => {
        if (processInput) {
          const original = await runtime.operation(q.processId as string, signal);
          const source = original.resource_source;
          if (original.run_id !== run.id || original.managed_process?.purpose.kind !== 'process_job' ||
              source?.mode !== 'live_root' || !source.live_root) throw denied();
          const path = source.live_root.canonicalRoot;
          const row = {name: 'Original process location', resourceOwner: source.resource_owner, path, workspaceId: source.workspace_id};
          return {row, target: {resourceOwner: row.resourceOwner, label: row.name, capabilities: []},
            key: {resourceOwner: row.resourceOwner, path, workspaceId: row.workspaceId}, canonicalPath: path};
        }
        if (q.default !== true || !lazy) return resolveKey(q.key as Record<string, unknown>, listed, signal);
        const row = {name: 'Default work location',path:lazy.path,resourceOwner:lazy.resource_owner,
          ...(lazy.workspace_id ? {workspaceId: lazy.workspace_id} : {})};
        // Resolve only the Catalog's original saved default. A client/query
        // cannot substitute a different owner, working directory or grant.
        const description = {resourceOwner:row.resourceOwner,label:row.name,capabilities:[]};
        return {row,target:description,...await locate(row,signal)};
      };
      const operationId = q.operationId;
      const prepareLocationOperation = async () => {
        const target = await locateTarget();
        const {key:actual,row,canonicalPath} = target;
        if (q.kind === 'work_location_switch') {
          const source = await prepareLocation(run, operationId, row, actual, canonicalPath, signal);
          await admit(q, signal);
          return { source: resourceSource(source), name: row.name, device: device(target.target), path: canonicalPath };
        }
        const tool = q.tool;
        if (typeof tool !== 'string' || (q.default === true || processInput
          ? !tools.some(schema => schema.name === tool) : !workLocationCapabilities(tool))) throw denied();
        if (q.default !== true && !processInput && target.target.resourceOwner.kind === 'managed_host'
          && !target.target.capabilities.includes(tool === 'file_read' ? 'work-location-read' : 'work-location')) throw unavailable();
        const key = keyFor(run.id,operationId);
        if (leases.has(key) || preparing.has(key)) throw changed();
        const lifecycle = new AbortController();
        preparing.set(key,lifecycle);
        const active = AbortSignal.any([signal,lifecycle.signal]);
        try {
          const source = await shareLocationPreparation(run,row,actual,canonicalPath,active);
          if (q.default === true && options.captureLocationContext) {
            const snapshot = await options.captureLocationContext(run, source, active, instructionDirectories);
            const context = workLocationContext(snapshot, resourceSource(source)!);
            await admit(q, active);
            if (context && context.revision !== q.resourceContext) return context;
          }
          const entry = await lease(run,operationId,tool,source,actual,active,q.default === true && deviceFileAccess);
          try {
            const current = await admit(q, active);
            if (current.run.epoch !== run.epoch || !isDeepStrictEqual(current.lazy,lazy)) throw changed();
            leases.set(key,entry);
            return entry.binding;
          } catch(error) { await entry.release(); throw error; }
        } finally { preparing.delete(key); }
      };
      return await (q.default === true && lazy && options.withSourceUse
        ? options.withSourceUse(lazy.resource_owner, prepareLocationOperation, signal)
        : prepareLocationOperation());
    } catch(error) {
      // Neither model nor execution transcripts should receive transport URLs,
      // credentials or raw target diagnostics, even on a malformed response.
      const failure = safeLocationError(error, signal);
      if (q.kind === 'work_location_transfer') {
        throw Object.assign(failure, { details: { admission: 'not_started' } });
      }
      throw failure;
    }
  };
  async function prepareScriptDefault(authority: ToolInvocationAuthority, contextRevision: string | undefined, signal: AbortSignal) {
    const { runId, threadId, operationId, callId, origin, executorOwner } = authority;
    if (authority.source !== null || authority.toolName !== 'script_open'
      || authority.configurationIdentity !== DORMANT_SCRIPT_IDENTITY || operationId !== toolOperationId(origin, callId)
      || !options.captureLocationContext) throw denied();
    const request = {kind:'script_open',runId,threadId,callId,origin};
    const original = async () => {
      const admitted = await admit(request, signal);
      const [operation, launch] = await Promise.all([runtime.operation(operationId,signal),runtime.launch(runId,signal)]);
      if (!admitted.lazy || operation.id !== operationId || operation.run_id !== runId
        || operation.phase !== 'running' || operation.cancel_requested || operation.executor !== 'script_open'
        || !isDeepStrictEqual(operation.execution_owner, executorOwner) || operation.managed_process
        || !launch?.selection.extension_bindings.some(binding => binding.extensionId === VARIN_BUILTIN_SCRIPT_EXTENSION_ID
          && binding.serviceId === 'varin.script.open' && binding.configurationIdentity === DORMANT_SCRIPT_IDENTITY
          && binding.tool.name === 'script_open')) throw denied();
      return { run: admitted.run, lazy: admitted.lazy };
    };
    const {run,lazy} = await original();
    const prepared = await prepareDefault(run,lazy,signal);
    if (prepared.liveRoot.canonicalRoot !== lazy.path) throw changed();
    if (!prepared.tools.includes('process_spawn')) throw denied();
    const source = resourceSource(prepared);
    if (!source || source.mode !== 'live_root') throw changed();
    const args = object(authority.arguments) ? authority.arguments : {};
    const directoryHint = typeof args.cwd === 'string' && args.cwd ? normalizeWorkspaceRelativePath(args.cwd) : '';
    const context = workLocationContext(await options.captureLocationContext(run,prepared,signal,directoryHint ? [directoryHint] : []),source);
    const current = await original();
    if (current.run.epoch !== run.epoch || !isDeepStrictEqual(current.lazy,lazy)) throw changed();
    if (context && context.revision !== contextRevision) return context;
    return { kind:'source' as const, source };
  }
  return {query, invocationFileSource, prepareScriptDefault, async releaseRun(runId?:string) {
    for (const [key, controller] of preparing) if (runId === undefined || JSON.parse(key)[0] === runId) controller.abort();
    await Promise.all([...leases].filter(([key])=>runId === undefined || JSON.parse(key)[0] === runId).map(([key,entry])=>releaseEntry(key,entry)));
  }};
}
