import { KERNEL_PROTOCOL_VERSION } from './protocol.generated.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { ApplicationExtensionRuntime } from '@varin/extension-host';
import { parseVarinExtensionManifest, VARIN_CREDENTIALS_CAPABILITY, VARIN_DEFERRED_EFFECT_CAPABILITY } from '@varin/extension-contract';
import { retainExtensionTool } from './extension-tool-owner.js';
import { createNestedToolOwner, VARIN_RUNTIME_TOOLS_CAPABILITY } from './nested-tool-owner.js';
import { createNestedMemoryHostFixture } from './nested-memory-host.test-helper.js';
import { ToolBridge, type HostToolCall, type PrivateToolFrame } from './tool-bridge.js';
import type { KernelClient } from './kernel-client.js';
import { toolOperationId, type ExecutorOwner, type HostJobPending, type NestedToolInvokeParams, type NestedToolReceipt, type ToolOrigin } from './protocol.generated.js';
import type { MemoryQuery } from './memory-owner.js';
import type { AgentRuntimeClient } from './agent-runtime-client.js';
import { PluginCredentialCapability } from '../extensions/credentials.js';
import { bindPluginInvocationPrincipal } from '../extensions/invocation-principal.js';
import { HostCredentialService, type SecretStore } from '../credentials/service.js';
import { AuthorizationFlows } from '../authorization-flows.js';
import { createDeferredExtensionEffects, type DeferredExtensionEffects } from './deferred-extension-effects.js';
import { permissionService, type PermissionScope } from './permission-service.js';

it('installed nested-tools uses actual SDK, broker scope, runtime capability and original Host memory owner', async () => {
  const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'varin-nested-installed-'));
  const memory = createNestedMemoryHostFixture();
  let runtime: ApplicationExtensionRuntime | undefined;
  let bridge: ToolBridge | undefined;
  try {
    const source = path.join(repository, 'examples/extensions/nested-tools'), example = path.join(root, 'example');
    await fs.mkdir(path.join(example, 'dist'), { recursive: true });
    for (const file of ['package.json', 'varin.extension.json']) await fs.copyFile(path.join(source, file), path.join(example, file));
    // Reuse already-built workspace packages; no registry install or empty dependency marker.
    // esbuild bundles their runtime code, while the local artifact retains actual dependencies.
    for (const name of ['extension-sdk', 'extension-contract']) {
      const dependency = path.join(example, 'node_modules/@varin', name);
      await fs.mkdir(dependency, { recursive: true });
      await fs.copyFile(path.join(repository, 'packages', name, 'package.json'), path.join(dependency, 'package.json'));
      await fs.cp(path.join(repository, 'packages', name, 'dist'), path.join(dependency, 'dist'), { recursive: true });
    }

    const manifest = parseVarinExtensionManifest(JSON.parse(await fs.readFile(path.join(example, 'varin.extension.json'), 'utf8')));
    const descriptor = manifest.provides!.services![0]!;
    const { build } = createRequire(path.join(repository, 'packages/extension-builtins/package.json'))('esbuild');
    await build({ entryPoints: [path.join(source, 'host.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: path.join(example, 'dist/host.cjs'),
      alias: { '@varin/extension-sdk': path.join(repository, 'packages/extension-sdk/dist/index.js'), '@varin/extension-contract': path.join(repository, 'packages/extension-contract/dist/index.js') } });
    runtime = await ApplicationExtensionRuntime.create({ dataDir: path.join(root, 'extensions'), varinVersion: '0.9.25',
      brokerScript: path.join(repository, 'packages/extension-host/broker/broker-child.mjs') });
    let invocation!: HostToolCall;
    const requests: NestedToolInvokeParams[] = [], queries: MemoryQuery[] = [];
    // Explicit management/Kernel dispatch fixture for this Host segment. The native counterpart
    // runs actual RunAssembly/MemoryTools against this same Host memory fixture over private frames.
    // Neither segment claims product socket IPC in an environment that denies listeners.
    const kernel = { agentRuntimeRequest: async (method: string, params: unknown) => {
      if (method === 'runtime.operation.inspect') return { id: invocation.operationId, run_id: invocation.runId, phase: 'running', cancel_requested: false,
        execution_owner: executionOwner, intent: { origin: invocation.origin, call: { call_id: invocation.callId, name: invocation.name,
          schema_version: invocation.schemaVersion, arguments: invocation.arguments } } };
      if (method === 'runtime.run.inspect') return { id: invocation.runId, thread_id: 'thread', cancel_requested: false };
      if (method === 'runtime.launch.inspect') return { run_id: invocation.runId, selection: { source: null } };
      if (method !== 'runtime.tools.invoke') throw new Error(`unexpected management query: ${method}`);
      const input = params as NestedToolInvokeParams;
      expect(input.parentOperationId).toBe(invocation.operationId); expect(input.executorOwner).toEqual(executionOwner);
      expect(Object.keys(input.call).sort()).toEqual(['arguments', 'callId', 'name']);
      expect(input.call.name).toBe('memory'); requests.push(structuredClone(input));
      const operationId = toolOperationId({ kind: 'nested_call', parent_operation_id: invocation.operationId }, input.call.callId);
      const query: MemoryQuery = { action: 'tool', runId: invocation.runId, scope: { mode: 'agent', threadId: 'thread', projectId: null },
        origin: `run:${invocation.runId}:${operationId}`, arguments: input.call.arguments as NonNullable<MemoryQuery['arguments']> };
      queries.push(query);
      const response = await memory.dispatch({ v: 1, kind: 'memory-request', id: `memory-${requests.length}`, kernelEpoch: 'epoch', query });
      expect(response.result.status).toBe('ready');
      return { operationId, completion: { kind: 'result', outcome: 'succeeded', effect: query.arguments!.action === 'read' ? 'none' : 'confirmed', content: { data: response.result, parts: [] } } } satisfies NestedToolReceipt;
    } } as unknown as KernelClient;
    runtime.capabilities.register(VARIN_RUNTIME_TOOLS_CAPABILITY, createNestedToolOwner(kernel));
    await runtime.start();
    await runtime.installOrStage({ source: { kind: 'local', display: 'Nested example', specifier: example }, expectedRevision: (await runtime.catalog.snapshot()).revision });
    await runtime.reviewCapabilities({ extensionId: manifest.id, expectedRevision: (await runtime.catalog.snapshot()).revision,
      decisions: [{ capability: VARIN_RUNTIME_TOOLS_CAPABILITY, realm: 'host', granted: true }] });
    await runtime.setEnabled(manifest.id, true, (await runtime.catalog.snapshot()).revision);
    const selected = await runtime.prepareService({ serviceId: descriptor.id, version: descriptor.version, method: 'execute', args: [], routing: { threadId: 'thread' } });
    const retained = await retainExtensionTool({ runtime, kernel, currentPolicy: async () => ({ mode: 'normal', rules: [{ tool: descriptor.tool!.name, decision: 'allow' }] }) }, selected);
    const frames: PrivateToolFrame[] = [];
    bridge = new ToolBridge(() => 'epoch', async frame => {
      frames.push(frame);
      if (frame.kind === 'host-tool-receipt') queueMicrotask(() => bridge!.consume({ v: 1, kind: 'host-tool-receipt-ack', kernelEpoch: 'epoch', id: frame.id, accepted: true }));
    }, () => { throw new Error('fixture tool transport failed'); });
    const live = bridge.register('run', retained.lease);
    const executionOwner: ExecutorOwner = { kind: 'external', identity: retained.binding.providerKey, epoch: live.ownerId };
    bridge.consume({ v: 1, kind: 'host-tool-binding-retain', kernelEpoch: 'epoch', runId: 'run', ownerId: live.ownerId, holderId: 'holder' });
    for (const kind of ['model', 'policy'] as const) {
      const origin: ToolOrigin = kind === 'model' ? { kind: 'model_step', request_id: 'request' } : { kind: 'policy_action', action_id: 'action', node_id: 'outer' };
      const revision = (await memory.personalization.catalog()).revision;
      invocation = { runId: 'run', origin, callId: 'outer', operationId: toolOperationId(origin, 'outer'), name: descriptor.tool!.name, schemaVersion: retained.binding.tool.version,
        arguments: { memory: { action: 'save', scope: 'currentThread', content: `explicit nested ${kind}`, revision } } };
      const send = (phase: 'authorize' | 'execute') => bridge!.consume({ v: 1, kind: 'host-tool-request', id: `${kind}:${phase}`, kernelEpoch: 'epoch', phase,
        binding: { ownerId: live.ownerId, reference: retained.binding.providerKey, generation: retained.generation, holderId: 'holder' }, call: invocation });
      send('authorize');
      await expect.poll(() => frames.find(frame => frame.kind === 'host-tool-response' && frame.id === `${kind}:authorize`)).toMatchObject({ ok: true });
      send('execute');
      const nestedId = toolOperationId({ kind: 'nested_call', parent_operation_id: invocation.operationId }, 'memory');
      await expect.poll(() => frames.find(frame => frame.kind === 'host-tool-response' && frame.id === `${kind}:execute`)).toMatchObject({ executor_stopped: true,
        completion: { kind: 'result', outcome: 'succeeded', content: { data: { memory: { operationId: nestedId, completion: { kind: 'result', outcome: 'succeeded', effect: 'confirmed',
          content: { data: { memoryReceipt: { origin: `run:run:${nestedId}`, revision: revision + 1 } }, parts: [] } } }, read: { status: 'not_requested' } }, parts: [] } } });
      expect((await memory.personalization.context('thread')).memories).toContainEqual(expect.objectContaining({ content: `explicit nested ${kind}` }));
      const writes = memory.writes();
      const originalQuery = queries.at(-1)!;
      expect(await memory.owner({ ...originalQuery, action: 'receipt' }, new AbortController().signal)).toEqual(memory.pairs.at(-1)!.response.result);
      expect(memory.writes()).toBe(writes);
    }
    expect(requests).toHaveLength(2); expect(memory.writes()).toBe(2);
  } finally {
    bridge?.close(); memory.close(); await runtime?.stop(); await fs.rm(root, { recursive: true, force: true });
  }
});

it('keeps the original Operation key and maps installed plugin reports without guessing their effect', async () => {
  const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'varin-effect-tool-'));
  const descriptor = parseVarinExtensionManifest({
    schemaVersion: 1, id: 'example.effect-report', displayName: 'Effect report', version: '1.0.0',
    engines: { varin: '*' },
    entrypoints: { host: { file: 'host.cjs', mode: 'brokered', activation: ['service-request'] } },
    capabilities: { host: [VARIN_RUNTIME_TOOLS_CAPABILITY] },
    provides: { services: [{
      id: 'example.external.write', version: 1, tool: {
        name: 'external_write', description: 'Write to the selected external object.',
        operation: 'effect', completion: 'result', resultMode: 'effect-report',
        inputSchema: { enum: ['message', 'issue', 'document', 'timeout', 'malformed-data', 'malformed-report'] },
        outputSchema: { type: 'object', required: ['key'], properties: { key: { type: 'string' } } },
      },
    }] },
  });
  const service = descriptor.provides!.services![0]!;
  let runtime: ApplicationExtensionRuntime | undefined;
  let retained: Awaited<ReturnType<typeof retainExtensionTool>> | undefined;
  try {
    const example = path.join(root, 'plugin');
    await fs.mkdir(example);
    await fs.writeFile(path.join(example, 'package.json'), JSON.stringify({ name: descriptor.id, version: descriptor.version }));
    await fs.writeFile(path.join(example, 'varin.extension.json'), JSON.stringify(descriptor));
    const { build } = createRequire(path.join(repository, 'packages/extension-builtins/package.json'))('esbuild');
    await build({ stdin: { resolveDir: repository, contents: `
      import { defineHostExtension, provideEffectTool } from '@varin/extension-sdk';
      export default defineHostExtension({ activate(ctx) {
        provideEffectTool(ctx, ${JSON.stringify(service)}, (target, call) => {
          if (target === 'malformed-report') return { data: { key: call.operationId } };
          const status = { message: 'applied', issue: 'rejected', document: 'partial', 'malformed-data': 'applied' }[target];
          return { status: status ?? 'unknown', data: target === 'malformed-data' ? {} : { key: call.operationId } };
        });
      } });
    ` }, bundle: true, platform: 'node', format: 'cjs', outfile: path.join(example, 'host.cjs'),
    alias: { '@varin/extension-sdk': path.join(repository, 'packages/extension-sdk/dist/index.js') } });
    runtime = await ApplicationExtensionRuntime.create({ dataDir: path.join(root, 'extensions'), varinVersion: '0.9.58',
      brokerScript: path.join(repository, 'packages/extension-host/broker/broker-child.mjs') });
    const owner: ExecutorOwner = { kind: 'external', identity: 'fixture', epoch: 'epoch' };
    let invocation!: HostToolCall;
    const kernel = { agentRuntimeRequest: async (method: string) => {
      if (method === 'runtime.operation.inspect') return {
        id: invocation.operationId, run_id: 'run', phase: 'running', cancel_requested: false, execution_owner: owner,
        intent: { origin: invocation.origin, call: { call_id: invocation.callId, name: invocation.name,
          schema_version: invocation.schemaVersion, arguments: invocation.arguments } },
      };
      if (method === 'runtime.run.inspect') return { id: 'run', thread_id: 'thread', cancel_requested: false };
      if (method === 'runtime.launch.inspect') return { run_id: 'run', selection: { source: null } };
      throw new Error(`Unexpected query: ${method}`);
    } } as unknown as KernelClient;
    runtime.capabilities.register(VARIN_RUNTIME_TOOLS_CAPABILITY, createNestedToolOwner(kernel));
    await runtime.start();
    await runtime.installOrStage({ source: { kind: 'local', display: 'Effect report', specifier: example },
      expectedRevision: (await runtime.catalog.snapshot()).revision });
    await runtime.reviewCapabilities({ extensionId: descriptor.id, expectedRevision: (await runtime.catalog.snapshot()).revision,
      decisions: [{ capability: VARIN_RUNTIME_TOOLS_CAPABILITY, realm: 'host', granted: true }] });
    await runtime.setEnabled(descriptor.id, true, (await runtime.catalog.snapshot()).revision);
    const selected = await runtime.prepareService({ serviceId: service.id, version: 1, method: 'execute', args: [], routing: { threadId: 'thread' } });
    retained = await retainExtensionTool({ runtime, kernel,
      currentPolicy: async () => ({ mode: 'normal', rules: [{ tool: 'external_write', decision: 'allow' }] }) }, selected);
    const signal = new AbortController().signal;
    for (const [target, outcome, effect, error] of [
      ['message', 'succeeded', 'confirmed'], ['issue', 'failed', 'none'], ['document', 'failed', 'partial'],
      ['timeout', 'indeterminate', 'unknown'], ['malformed-data', 'failed', 'confirmed', 'extension_tool_output_schema_invalid'],
      ['malformed-report', 'indeterminate', 'unknown', 'extension_tool_effect_report_invalid'],
    ] as const) {
      const origin: ToolOrigin = { kind: 'model_step', request_id: 'request' };
      invocation = { runId: 'run', origin, operationId: toolOperationId(origin, target), callId: target,
        name: 'external_write', schemaVersion: retained.binding.tool.version, arguments: target };
      await retained.lease.authorize(invocation, signal);
      const receipt = await retained.lease.execute(invocation, signal, owner);
      expect(receipt.completion).toMatchObject({ outcome, effect,
        content: { data: error ? { error } : { key: invocation.operationId } } });
    }
  } finally {
    retained?.lease.release();
    await runtime?.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('delivers frozen content through an installed plugin and reconciles a claimed Job without redispatching it', async () => {
  const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'varin-deferred-installed-'));
  const manifest = parseVarinExtensionManifest({
    schemaVersion: 1, id: 'example.deferred', displayName: 'Deferred delivery', version: '1.0.0',
    engines: { varin: '*' },
    entrypoints: { host: { file: 'host.cjs', mode: 'brokered', activation: ['service-request'] } },
    capabilities: { host: [VARIN_DEFERRED_EFFECT_CAPABILITY, VARIN_CREDENTIALS_CAPABILITY] },
    provides: { services: [{ id: 'example.final.publish', version: 1, tool: {
      name: 'publish_final', description: 'Publish the final reply to the selected destination.',
      operation: 'effect', completion: 'job', lifetime: 'thread', resultMode: 'effect-report',
      afterRun: { includeReply: true, credentials: 'required', artifacts: 'selected', reconcile: true },
      inputSchema: { type: 'object', required: ['target'], additionalProperties: false,
        properties: { target: { type: 'string', title: 'Destination' } } }, outputSchema: true,
    } }] },
  });
  const service = manifest.provides!.services![0]!;
  const owner: ExecutorOwner = { kind: 'external', identity: 'fixture', epoch: 'epoch' };
  const origin: ToolOrigin = { kind: 'model_step', request_id: 'request' };
  const finalParts = [
    { kind: 'text', text: 'Final reply' },
    { kind: 'attachment', attachment: { ref: 'attachment:allowed', filename: 'report.txt', mimeType: 'text/plain', byteLength: 3 } },
    { kind: 'media', media: { media_type: 'image/png', content_ref: { content_object: 'original-image' }, source: { kind: 'history' } } },
  ];
  let runtime: ApplicationExtensionRuntime | undefined;
  let retained: Awaited<ReturnType<typeof retainExtensionTool>> | undefined;
  let effects: DeferredExtensionEffects | undefined;
  let invoked: HostToolCall;
  let job: HostJobPending | undefined;
  let original: unknown;
  let binding: HostJobPending['binding'];
  let receipt: Record<string, unknown> | undefined;
  let credentialOwner: PluginCredentialCapability | undefined;
  let permission: { permissionId: string; scope: PermissionScope } | undefined;
  const draft = { tool: 'read_thread', arguments: { threadId: 'thread', branchId: 'branch', query: { kind: 'item', itemId: 'draft-1' } }, view: { anchor: {} } };
  const fixedFile = { ref: 'attachment:selected', filename: 'draft.txt', mimeType: 'text/plain', byteLength: 3 };
  const savedRule = vi.fn();
  let state = 'runnable', claimed = false, cancelled = false;
  const terminal = vi.fn();
  const claim = vi.fn(() => { claimed = true; return true; });
  let notify = (_frame: Parameters<Parameters<AgentRuntimeClient['onEvent']>[0]>[0]) => {};
  const wake = () => notify({ v: KERNEL_PROTOCOL_VERSION, kind: 'runtime-event', kernelEpoch: 'epoch', stream: 'durable', cursor: 1, deferredEffects: true });
  const output = { data: {}, parts: finalParts };
  const kernel = {
    handshake: {}, subscribeExit: () => () => {},
    agentRuntimeRequest: async (method: string, params: Record<string, unknown>) => {
      switch (method) {
        case 'runtime.permission.open': permission = params as typeof permission; return {};
        case 'runtime.permission.decide':
        case 'runtime.permission.consume': return {};
        case 'runtime.operation.inspect': return {
          id: invoked.operationId, run_id: 'run', phase: receipt ? 'terminal' : 'running', execution_owner: owner, cancel_requested: cancelled,
          effect: receipt?.effect, external_receipt: receipt,
          intent: { origin, call: { call_id: invoked.callId, name: invoked.name, schema_version: invoked.schemaVersion, arguments: invoked.arguments } },
          host_job: { binding, deferredEffect: { claimed, reconciles: true } },
        };
        case 'runtime.run.inspect': return { id: 'run', thread_id: 'thread', branch_id: 'branch', principal_id: 'principal', state };
        case 'runtime.launch.inspect': return { run_id: 'run', selection: { source: null } };
        case 'runtime.host_job.deferred.accept': {
          if (params.rule) {
            savedRule(params.rule);
            return { binding: params.binding, runId: 'run', accepted: true };
          }
          original = params.request;
          binding = params.binding as HostJobPending['binding'];
          job = { binding, runId: 'run', accepted: true } as HostJobPending;
          return job;
        }
        case 'runtime.host_job.deferred.pending': return job && (state === 'completed' || state === 'failed' || cancelled) ? [{ job, cancelled }] : [];
        case 'runtime.host_job.deferred.request': return { kind: 'result', content: { data: original, parts: [] } };
        case 'runtime.model_reference.resolve': return params.kind === 'item' ? { owner: 'history', target: draft } : { target: { path: 'draft.txt' } };
        case 'runtime.host_job.deferred.artifacts.restore': {
          expect(params.selections).toEqual([draft]);
          return [{ ...draft.arguments, anchor: 'restored-cut' }];
        }
        case 'runtime.host_job.deferred.claim': return claim();
        case 'runtime.host_job.terminal': {
          terminal(params);
          receipt = { effect: params.effect, outcome: params.outcome, result: params.content, executor_stopped: true };
          job = undefined;
          return {};
        }
        default: throw new Error(`Unexpected request: ${method}`);
      }
    },
  } as unknown as KernelClient;
  const readChunk = vi.fn(async () => ({ bytesBase64: 'YWJj', nextOffset: 3, eof: true }));
  const mediaRead = vi.fn(async () => ({ bytesBase64: 'aW1n', chunkIndex: 0, chunkCount: 1, totalBytes: 3 }));
  const reportError = vi.fn();
  const agent = {
    operation: (operationId: string) => kernel.agentRuntimeRequest('runtime.operation.inspect', { operationId }),
    run: (runId: string) => kernel.agentRuntimeRequest('runtime.run.inspect', { runId }),
    familyRead: async () => ({ anchor: 'anchor', items: [
      { id: 'comment', runId: 'run', source: 'assistant', kind: 'text', assistantPhase: 'commentary', body: { content: { kind: 'text', text: 'Private progress' } } },
      { id: 'final', runId: 'run', source: 'assistant', kind: 'output', assistantPhase: 'final_answer', body: { content: { kind: 'output', output } } },
    ] }),
    familyItem: async (selection: { anchor: string; itemId: string; runId: string }) => {
      expect(selection).toMatchObject({ itemId: 'draft-1', anchor: 'restored-cut' });
      return { source: 'assistant', kind: 'text', text: JSON.stringify({ content: { kind: 'text', text: 'Original draft' } }), nextOffset: null };
    },
    mediaRead, onEvent(listener: typeof notify) { notify = listener; return () => { notify = () => {}; }; },
    onReady: () => () => {}, onExit: () => () => {},
  } as unknown as AgentRuntimeClient;
  try {
    const plugin = path.join(root, 'plugin');
    await fs.mkdir(plugin);
    await fs.writeFile(path.join(plugin, 'package.json'), JSON.stringify({ name: manifest.id, version: manifest.version }));
    await fs.writeFile(path.join(plugin, 'varin.extension.json'), JSON.stringify(manifest));
    const { build } = createRequire(path.join(repository, 'packages/extension-builtins/package.json'))('esbuild');
    await build({ stdin: { resolveDir: repository, contents: `
      import { defineHostExtension, provideDeferredEffectTool, credentials } from '@varin/extension-sdk';
      export default defineHostExtension({ activate(ctx) {
        provideDeferredEffectTool(ctx, ${JSON.stringify(service)}, async (input, call) => {
          const [text, file, media] = call.reply;
          const allowed = await call.readAttachment(file.attachment.ref);
          const inline = await call.readMedia(media.media.ref, 0);
          const selected = await call.readAttachment(call.artifacts[1].parts[0].attachment.ref);
          const blocked = await call.readAttachment('attachment:other').then(() => false, () => true);
          const credential = (await credentials(call.capabilities, call.connection.connectionId, call.connection.accountId).resolve()).key;
          return { status: 'applied', data: { target: input.target, operationId: call.operationId,
            text: text.text, draft: call.artifacts[0].parts[0].text, attachment: allowed.bytesBase64, selected: selected.bytesBase64,
            media: inline.bytesBase64, blocked,
            originalCredential: credential === 'fixture-key' } };
        }, (input, call) => {
          return { status: 'applied', data: { target: input.target, operationId: call.operationId, checkedOriginal: call.receipt.code } };
        });
      } });
    ` }, bundle: true, platform: 'node', format: 'cjs', outfile: path.join(plugin, 'host.cjs'),
    alias: { '@varin/extension-sdk': path.join(repository, 'packages/extension-sdk/dist/index.js') } });
    const runtimeOptions = { dataDir: path.join(root, 'extensions'), varinVersion: '0.9.58',
      brokerScript: path.join(repository, 'packages/extension-host/broker/broker-child.mjs') };
    runtime = await ApplicationExtensionRuntime.create(runtimeOptions);
    await runtime.start();
    await runtime.installOrStage({ source: { kind: 'local', display: 'Deferred delivery', specifier: plugin }, expectedRevision: (await runtime.catalog.snapshot()).revision });
    await runtime.reviewCapabilities({ extensionId: manifest.id, expectedRevision: (await runtime.catalog.snapshot()).revision,
      decisions: [VARIN_DEFERRED_EFFECT_CAPABILITY, VARIN_CREDENTIALS_CAPABILITY].map(capability => ({ capability, realm: 'host', granted: true })) });
    await runtime.setEnabled(manifest.id, true, (await runtime.catalog.snapshot()).revision);
    const options = { kernel, currentPolicy: async () => ({ mode: 'normal' as const, rules: [{ tool: 'publish_final', decision: 'allow' as const }] }) };
    const storedSecrets = new Map<string, string>();
    const secretStore: SecretStore = {
      read: async key => storedSecrets.get(key) ?? null,
      modify: async (key, mutation) => { const value = mutation(storedSecrets.get(key) ?? null); if (value === null) storedSecrets.delete(key); else storedSecrets.set(key, value); },
    };
    const createWorker = (runtime: ApplicationExtensionRuntime) => {
      credentialOwner = new PluginCredentialCapability(runtime, new HostCredentialService('fixture', secretStore), new AuthorizationFlows());
      credentialOwner.start();
      return createDeferredExtensionEffects({ ...options, runtime, agent, reportError,
        attachments: { readChunk, prepareForRun: async () => [fixedFile] } as never, credentials: credentialOwner });
    };
    effects = createWorker(runtime);
    const selected = await runtime.prepareService({ serviceId: service.id, version: 1, method: 'execute', args: [], routing: { threadId: 'thread' } });
    retained = await retainExtensionTool({ ...options, runtime, deferredEffects: () => effects }, selected);
    const signal = new AbortController().signal;
    const scope = { id: 'fixture-setup', value: null };
    const unbind = bindPluginInvocationPrincipal(scope, 'principal');
    const context = { signal, invocation: scope, owner: retained.deferred!.owner };
    await credentialOwner!.call('put', { connectionId: 'chosen', key: 'fixture-key' }, context);
    unbind();
    invoked = { runId: 'run', origin, operationId: toolOperationId(origin, 'publish'), callId: 'publish',
      name: 'publish_final', schemaVersion: retained.binding.tool.version, arguments: { input: { target: 'approved' },
        delivery: { connection: 'chosen', artifacts: ['item:draft', 'file:draft'] } } };
    const once = invoked;
    invoked = { ...once, callId: 'rule', operationId: toolOperationId(origin, 'rule'), arguments: { input: { target: 'approved' },
      delivery: { mode: 'rule', connection: 'chosen', artifacts: ['item:draft', 'file:draft'] } } };
    const authorize = retained.lease.authorize(invoked, signal);
    const expectedReview = { mode: 'rule', connection: 'chosen', includeReply: true, artifacts: ['Original draft', 'draft.txt'],
      fields: [{ label: 'Destination', value: 'approved' }] };
    await expect.poll(() => permission?.scope).toMatchObject({ confirmation: 'always', delivery: expectedReview });
    await permissionService(kernel).decide(invoked.operationId, permission!.permissionId, 'allow_once');
    await authorize;
    expect(await retained.lease.execute(invoked, signal, owner)).toMatchObject({ executor_stopped: true, completion: { content: { data: { status: 'rule_saved' } } } });
    expect(savedRule).toHaveBeenCalledWith(expect.objectContaining(expectedReview));
    expect(job).toBeUndefined();
    permission = undefined;
    invoked = once;
    await retained.lease.authorize(invoked, signal);
    expect(permission).toBeUndefined();
    expect((await retained.lease.execute(invoked, signal, owner)).completion).toMatchObject({ kind: 'job_accepted', operation_id: invoked.operationId });
    expect(claim).not.toHaveBeenCalled();
    const acceptedJob = job!;
    await effects.dispose();
    credentialOwner?.close();
    retained.lease.release(); retained = undefined;
    await runtime.stop();
    runtime = await ApplicationExtensionRuntime.create(runtimeOptions);
    await runtime.start();
    effects = createWorker(runtime);
    state = 'completed'; wake();
    await expect.poll(() => terminal.mock.calls[0]?.[0]).toMatchObject({ outcome: 'succeeded', effect: 'confirmed', content: { data: {
      target: 'approved', operationId: invoked.operationId, text: 'Final reply', draft: 'Original draft', attachment: 'YWJj', selected: 'YWJj', media: 'aW1n', blocked: true, originalCredential: true,
    } } });
    expect(readChunk).toHaveBeenCalledTimes(2);
    expect(mediaRead).toHaveBeenCalledWith(expect.objectContaining({ holder: { kind: 'family', threadId: 'thread', branchId: 'branch',
      runId: 'run', anchor: 'anchor', itemId: 'final' }, partIndex: 2, expectedContentRef: 'original-image' }), expect.any(AbortSignal));
    await effects.dispose();
    credentialOwner?.close();
    job = acceptedJob; claimed = true; receipt = undefined;
    effects = createWorker(runtime);
    await expect.poll(() => terminal.mock.calls[1]?.[0]).toMatchObject({ outcome: 'indeterminate', effect: 'unknown' });
    expect((await effects.reconcile(await agent.operation(invoked.operationId))).effect).toBe('confirmed');
    expect(terminal.mock.calls[2]?.[0]).toMatchObject({ outcome: 'succeeded', effect: 'confirmed', content: { data: {
      operationId: invoked.operationId, checkedOriginal: 'deferred_effect_interrupted_after_claim',
    } } });
    job = acceptedJob; claimed = false; cancelled = true; receipt = undefined; wake();
    await expect.poll(() => terminal.mock.calls[3]?.[0]).toMatchObject({ outcome: 'cancelled', effect: 'none' });
    job = acceptedJob; cancelled = false; state = 'failed'; receipt = undefined; wake();
    await expect.poll(() => terminal.mock.calls[4]?.[0]).toMatchObject({ outcome: 'failed', effect: 'none' });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(reportError).not.toHaveBeenCalled();
  } finally {
    await effects?.dispose();
    credentialOwner?.close();
    retained?.lease.release();
    await runtime?.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 20_000);
