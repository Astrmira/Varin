import { expect, it, vi } from 'vitest';
import type { ApplicationExtensionRuntime, HostServiceBinding } from '@varin/extension-host';
import type { VarinExtensionPackageSource, VarinExtensionServiceProvision, VarinExtensionServiceRoutingContext, VarinHostServiceComposition } from '@varin/extension-contract';
import { OFFICE_TOOL_DECLARATIONS, SCRIPT_TOOL_DECLARATIONS } from '@varin/extension-builtins';
import { createExtensionTools, type ExtensionToolLease, type ExtensionToolOwnerOptions } from './extension-tool-owner.js';
import type { KernelClient } from './kernel-client.js';
import type { LaunchSource } from './protocol.generated.js';
import type { AgentRuntimeClient } from './agent-runtime-client.js';
import { createScriptRuntime } from './script-runtime.js';
import * as nodeBinding from './script-node-binding.js';

// Original declaration/routing/preparation/retention consumer. The provider snapshots
// and pins are controlled; this fixture does not execute tools or issue source grants.
function fixture(warm: boolean, configuration: Pick<ExtensionToolOwnerOptions, 'prepareConfiguration'> = {}, tools?: readonly VarinExtensionServiceProvision[]) {
  const descriptors: readonly VarinExtensionServiceProvision[] = tools ?? [undefined, 'source', 'physical', 'live'].map((dependency, index) => ({
    id: `example.source.${index}`, version: 1,
    tool: { name: `ordinary_${index}`, description: 'Source availability fixture', inputSchema: { type: 'object' },
      outputSchema: { type: 'object' }, operation: 'read', completion: 'result',
      ...(dependency ? { requirements: { source: dependency as 'source' | 'physical' | 'live', process: dependency === 'physical' } } : {}) },
  }));
  const extensionId = 'example.source';
  const packageSource: VarinExtensionPackageSource = { kind: 'local', display: extensionId, specifier: './fixture' };
  const composition: VarinHostServiceComposition = { schemaVersion: 1, root: 'source-composition', nodes: [{
    id: 'source-composition', extensionId, entrypointId: 'host', extensionVersion: '1.0.0',
    artifactIntegrity: 'fixture-artifact', activationConfiguration: null, grants: [], dependencies: [],
  }] };
  const providers = descriptors.map(descriptor => ({ providerId: descriptor.id, providerKey: `${extensionId}:host:${descriptor.id}@${descriptor.version}`,
    extensionId, extensionVersion: '1.0.0', entrypointId: 'host', generation: 1, status: 'active' }));
  const live = warm ? [...providers] : [];
  const signal = new AbortController().signal;
  let pins = 0;
  const routing: VarinExtensionServiceRoutingContext[] = [];
  const bind = (id: string): HostServiceBinding => {
    const provider = providers.find(candidate => candidate.providerId === id)!;
    return { ...provider, composition, release() {}, descriptor: descriptors.find(descriptor => descriptor.id === id)!, pin() {
      pins++;
      return { assertAvailable() {}, release() { pins--; }, revocationSignal: signal, async invoke() { throw new Error('Preparation must not execute'); } };
    } } as unknown as HostServiceBinding;
  };
  const prepareService = async (request: { serviceId: string; routing: VarinExtensionServiceRoutingContext }) => {
    routing.push(structuredClone(request.routing));
    const provider = providers.find(candidate => candidate.providerId === request.serviceId)!;
    if (!live.includes(provider)) live.push(provider);
    return bind(request.serviceId);
  };
  const runtime = {
    async state() { return { revision: 1, catalog: { authoritative: true, extensions: [{ desired: { enabled: true }, integrity: 'fixture-artifact', source: packageSource,
      manifest: { id: extensionId, entrypoints: { host: {} }, provides: { services: descriptors } } }] },
      routing: { authoritative: true, document: { schemaVersion: 1, revision: 0, rules: [], updatedAt: '2026-10-11T00:00:00Z' } },
      services: { providers: live, selections: {} } }; },
    services: { getSnapshot: () => ({ providers: live }), bind, bindPinned: bind },
    supervisor: { getRetainedArtifactIdentity: () => 'fixture-artifact', getRetainedComposition: () => composition },
    async resolveServiceCompositions(request: {serviceId:string; routing: VarinExtensionServiceRoutingContext}) {
      routing.push(structuredClone(request.routing));
      const provider = providers.find(candidate => candidate.providerId === request.serviceId)!;
      return {routingRevision:0,services:[{providerKey:provider.providerKey,
        descriptor:descriptors.find(descriptor=>descriptor.id===request.serviceId),composition}]};
    },
    prepareService,
    prepareDirectoryServices(slots: { serviceId: string }[], scope: VarinExtensionServiceRoutingContext) {
      return Promise.allSettled(slots.map(slot => prepareService({ serviceId: slot.serviceId, routing: scope })));
    },
    subscribe: () => () => {},
  } as unknown as ApplicationExtensionRuntime;
  return { providers: () => live.length, prepare: createExtensionTools({ runtime, kernel: {} as KernelClient, currentPolicy: async () => ({ mode: 'normal', rules: [] }), ...configuration }), pins: () => pins, routing };
}
const source = (mode: LaunchSource['mode']): LaunchSource => ({ resource_owner: {kind:'local'}, mode, workspace_id: 'workspace', execution_workspace_id: 'execution',
  branch_id: mode === 'live_root' ? null : 'branch', revision: mode === 'live_root' ? null : 1, environment_run_id: null,
  live_root: mode === 'live_root' ? { hostId: 'host', rootId: 'root', canonicalRoot: '/fixture' } : null });

it('offers the current Office writes for a live source or a Bot saved location, excluding fixed snapshots', async () => {
  const declarations = OFFICE_TOOL_DECLARATIONS.filter(tool => tool.version === 3);
  expect(declarations.map(tool => tool.tool?.name).sort()).toEqual(['office_export', 'office_write']);
  const location = { resource_owner: { kind: 'local' as const }, path: '/fixture' };
  for (const [selection, expected] of [
    [{ source: null, lazyWorkLocation: location, deferredProcessAvailable: false }, ['office_export', 'office_write']],
    [{ source: source('fixed_branch') }, []],
    [{ source: source('live_root') }, ['office_export', 'office_write']],
  ] as const) {
    const f = fixture(true, {}, declarations);
    const scope = await f.prepare({ runId: 'run', threadId: 'thread', branchId: 'branch', ...selection }, [], new AbortController().signal);
    try {
      expect(scope.initial.map(lease => lease.binding.tool.name).sort()).toEqual(expected);
    } finally {
      scope.close();
      for (const lease of scope.initial) lease.lease.release();
    }
  }
});

it('warm and cold/dynamic ordinary discovery project owning source dependencies without pinning unavailable tools', async () => {
  for (const warm of [true, false]) for (const selected of [null, source('fixed_branch'), source('materialized'), source('live_root')]) {
    const f = fixture(warm), leases: ExtensionToolLease[] = [];
    const expected = selected === null ? ['ordinary_0'] : selected.mode === 'fixed_branch' ? ['ordinary_0', 'ordinary_1']
      : selected.mode === 'materialized' ? ['ordinary_0', 'ordinary_1', 'ordinary_2'] : ['ordinary_0', 'ordinary_1', 'ordinary_2', 'ordinary_3'];
    const scope = await f.prepare({ runId: 'run', threadId: 'thread', branchId: 'history-branch', source: selected }, [], new AbortController().signal);
    leases.push(...scope.initial);
    try {
      expect(scope.initial.map(lease => lease.binding.tool.name).sort()).toEqual(expected);
      scope.start(async (_slot, lease) => { if (lease) leases.push(lease); });
      await vi.waitFor(() => expect(scope.inspect().filter(entry => entry.status === 'ready' || entry.status === 'unavailable')).toHaveLength(4));
      expect(scope.inspect().filter(entry => entry.status === 'ready').map(entry => entry.prepared!.tool.name).sort()).toEqual(expected);
      expect(f.pins()).toBe(expected.length);
      if (!warm) expect(f.providers()).toBe(expected.length);
      expect(f.routing.length).toBeGreaterThan(0);
      for (const context of f.routing) expect(context).toEqual({ threadId: 'thread', branchId: 'history-branch', sourceRunId: 'run' });
      for (const entry of scope.inspect().filter(entry => entry.status === 'unavailable')) expect(entry.error).toContain('extension_tool_source_unavailable');
      const physical = leases.find(lease => lease.binding.tool.name === 'ordinary_2');
      if (physical) await expect(f.prepare({ runId: 'explicit', threadId: 'thread', branchId: 'history-branch', source: null }, [physical.binding], new AbortController().signal)).rejects.toThrow('requires_physical');
    } finally { scope.close(); for (const lease of leases) lease.lease.release(); }
    expect(f.pins()).toBe(0);
  }
});

it('failed Node configuration is local to actual scripts and leaves unrelated source-less tools ready', async () => {
  const scripts = createScriptRuntime({ kernel: {} as KernelClient,
    runtime: { onEvent: () => () => {}, onReady: () => () => {} } as unknown as AgentRuntimeClient,
    resolveLiveSource: async () => { throw new Error('Preparation cannot resolve a source'); }, onError: error => { throw error; } });
  const original = Object.getOwnPropertyDescriptor(process, 'execPath')!;
  try {
    // Invalid only in this test process. No installed Node file is changed.
    Object.defineProperty(process, 'execPath', { ...original, value: '' });
    const resolver = await scripts.prepareConfiguration(() => 'ordinary-configuration', null);
    expect(() => resolver(SCRIPT_TOOL_DECLARATIONS[0]!)).toThrow();
    expect(() => resolver(SCRIPT_TOOL_DECLARATIONS[0]!, 'required-original-node')).toThrow();
    const f = fixture(true, { prepareConfiguration: async () => resolver });
    const scope = await f.prepare({ runId: 'unrelated', threadId: 'thread', branchId: 'history-branch', source: null }, [], new AbortController().signal);
    try {
      expect(scope.initial.map(lease => lease.binding.tool.name)).toEqual(['ordinary_0']);
      expect(scope.initial[0]!.binding.configurationIdentity).toBe('ordinary-configuration');
    } finally { scope.close(); for (const lease of scope.initial) lease.lease.release(); }
    expect(f.pins()).toBe(0);
  } finally { Object.defineProperty(process, 'execPath', original); await scripts.dispose(); }
});

it('does not hash any evaluator for cold or fixed launches, and restores only the Catalog version when physical', async () => {
  const restored = { executable: '/fixture/node', worker_path: '/fixture/worker.js', worker_identity: 'hash', configuration_identity: 'saved' };
  const fresh = vi.spyOn(nodeBinding, 'resolveScriptNodeBinding').mockResolvedValue({ ...restored, configuration_identity: 'fresh' });
  const restore = vi.spyOn(nodeBinding, 'restoreScriptNodeBinding').mockResolvedValue(restored);
  const remote = vi.fn(() => { throw new Error('An absent or fixed Source cannot probe its Host'); });
  const scripts = createScriptRuntime({ kernel: {} as KernelClient,
    runtime: { onEvent: () => () => {}, onReady: () => () => {}, managedSource: remote } as unknown as AgentRuntimeClient,
    resolveLiveSource: async () => { throw new Error('Preparation cannot acquire a Source'); }, onError: error => { throw error; } });
  const declaration = SCRIPT_TOOL_DECLARATIONS[0]!;
  const required = [{ extensionId: 'varin.builtin.scripts', serviceId: declaration.id, serviceVersion: declaration.version, configurationIdentity: 'saved' }] as never;
  try {
    for (const selected of [null, source('fixed_branch'), {
      ...source('fixed_branch'),
      resource_owner: { kind: 'managed_host' as const, hostId: 'fixed', connectionId: 'connection', endpointIdentity: 'endpoint' },
    }]) {
      const resolve = await scripts.prepareConfiguration(() => 'unrelated', selected, required);
      expect(() => resolve(declaration, 'saved')).toThrow('Original script Node binding is unavailable');
    }
    expect(fresh).not.toHaveBeenCalled(); expect(restore).not.toHaveBeenCalled(); expect(remote).not.toHaveBeenCalled();
    const resumed = await scripts.prepareConfiguration(() => 'unrelated', source('live_root'), required);
    expect(resumed(declaration, 'saved')).toBe('saved');
    expect(restore).toHaveBeenCalledExactlyOnceWith('saved');
    expect(fresh).not.toHaveBeenCalled();
    const opened = await scripts.prepareConfiguration(() => 'unrelated', source('live_root'));
    expect(opened(declaration)).toBe('fresh');
    expect(fresh).toHaveBeenCalledTimes(1);
  } finally { fresh.mockRestore(); restore.mockRestore(); await scripts.dispose(); }
});
