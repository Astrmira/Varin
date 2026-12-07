import { createHostModelReferences } from './model-references.js';
import { originalToolOutput } from './model-reference.test-helper.js';
import { toolOperationId } from './protocol.generated.js';
import { guardProviderReply } from './provider-response.test-helper.js';
import { responsesMetadataText } from './responses-wire.test-helper.js';
import { responsesToolResult } from './provider-tool-result.test-helper.js';
import { remoteExternalReviewTarget } from './remote-external-review.test-helper.js';
import { createManagedSourceConsumers } from './managed-source-consumers.js';
import { resourceScopeFixture } from './resource-scope.test-helper.js';
import { bindFixtureMemory } from './bot-memory-fixture.test-helper.js';
import { createLiveSourceOwner } from './live-source.js';
import { createThreadContext } from './thread-context.js';
import { createAgentPersonalization } from '../memory/agent-personalization.js';
import { createModelWorkLocations } from './model-work-locations.js';
import { admitRunSourceAuthority, savedSourceLaunch } from './source-launch.js';
import { createBotWorkingDirectoryResolver, createConversationWorkLocation, listWorkLocations } from './default-work-location.js';
import { createThreadSourceDirectory, createThreadSourcePreparer } from './thread-sources.js';
import { createDocumentAuthority } from '../documents/authority.js';
import { createDocumentRootGuard } from '../documents/allowed-roots.js';
import { createWorkspaceConfig } from '../workspace/workspace-config.js';
import { createResourceFileTransfer } from '../workspace/resource-file-routes.js';
import { createResourceFilesOwner } from '../workspace/resource-files.js';
import { KernelFileResourceBackend } from './file-resource-backend.js';
import { bindDocumentTextCodec } from '../documents/inspect.js';
import { KernelStorageAdapter, createKernelWorkspaceWorkingStateAccess } from './storage-adapter.js';
import express from 'express';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { createThreadsHttpAPI, configureRuntimeUrlResolver, setRuntimeExtraHeaders } from '@varin/application-client';
import { createKernelClient } from './kernel-client.js';
import { AgentRuntimeClient } from './agent-runtime-client.js';
import { ExistingHostCredentialOwner } from './credential-owner.js';
import { ThreadAdapter } from './thread-adapter.js';
import { registerThreadRoutes } from './thread-routes.js';
import { registerCommonRequestMiddleware } from '../platform/core-routes.js';

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const kernelPath = process.env.VARIN_TEST_KERNEL_PATH ?? path.join(repository, 'kernel/target/release', process.platform === 'win32' ? 'varin-kernel.exe' : 'varin-kernel');
const buildVersion = (JSON.parse(await fs.readFile(path.join(repository, 'package.json'), 'utf8')) as { version: string }).version;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { setRuntimeExtraHeaders(null); configureRuntimeUrlResolver({ apiBaseUrl: '', realtimeBaseUrl: '' }); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture needs a TCP listener');
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });
  return `http://127.0.0.1:${address.port}`;
}
async function fixture(reply: (body: Record<string, unknown>, response: ServerResponse) => void | Promise<void>,
  { existingRoot, existingEndpoint, restricted = false }: { existingRoot?: string; existingEndpoint?: string; restricted?: boolean } = {}) {
  await fs.access(kernelPath);
  const root = existingRoot ?? await fs.mkdtemp(path.join(os.tmpdir(), 'varin-live-source-review-'));
  const kernel = createKernelClient({ hostId: 'live-source-review', storageRoot: root, buildVersion, kernelPath, allowCargoDevRunner: false });
  const releaseCodec = bindDocumentTextCodec(kernel);
  cleanups.push(async () => { releaseCodec(); await kernel.close(); if (!existingRoot) await fs.rm(root, { recursive: true, force: true }); });
  const secret = 'fake-http-provider-key-not-a-real-secret';
  const requests: Array<{ body: Record<string, unknown>; authorization?: string }> = [];
  const provider = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (bytes: Buffer) => chunks.push(bytes));
    request.on('end', guardProviderReply(response, () => {
      requests.push({ body: JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>, ...(request.headers.authorization ? { authorization: request.headers.authorization } : {}) });
      return reply(requests.at(-1)!.body, response);
    }));
  });
  const endpoint = existingEndpoint ?? `${await listen(provider)}/responses`;
  const owner = new ExistingHostCredentialOwner({ providerId: 'fixture-provider', providerFamily: 'openai-responses', endpoint,
    currentScope: async () => ({ reference: 'fixture-reference', authority: 'fixture-existing-owner', account: 'fixture-local-handle', generation: 1 }),
    runtime: { getAuth: async () => ({ auth: { apiKey: secret } }) },
  });
  const configuration = { providerFamily: 'openai-responses', model: 'fixture-model', endpoint, credentialEnvironment: null, allowAnonymous: false, configurationGeneration: 1, maxOutputTokens: 64 };
  const launchErrors: unknown[] = [];
  const workspace = path.join(root, 'workspace'); await fs.mkdir(workspace, { recursive: true });
  const workspaceConfig = createWorkspaceConfig({ env: restricted ? { VARIN_WORKSPACE_ROOT: workspace } : {} });
  const guard = createDocumentRootGuard({ fsPromises: fs, pathModule: path, workspace: workspaceConfig });
  const documents = createDocumentAuthority({ hostId: 'live-source-review', dataDir: path.join(root, 'documents'), isAllowedRoot: guard, isTrusted: guard });
  const storage = new KernelStorageAdapter({ client: kernel, hostId: 'live-source-review', storageRoot: root, resolveWorkspaceRoot: async id => (await documents.inspectWorkspace(id)).root });
  const workingStates = createKernelWorkspaceWorkingStateAccess(storage);
  const liveSources = createLiveSourceOwner({ documents, kernel });
  const resources = resourceScopeFixture(root, workingStates, documents, liveSources.validate, (input, consume) => storage.withResourceRead(input, consume));
  const prepare = createThreadSourcePreparer({ inspectInventory: async () => ({ kind: 'directory' }), sourceTools: mode => kernel.agentRuntimeRequest('runtime.source.tools', { mode }),  documents, workingStates, liveSources, prepareResources: resources.prepareSourceCapture });
  const personalization = createAgentPersonalization({ client: kernel, context: async () => ({ bot: false, projectId: 'selected-project' }) });
  const runtime = new AgentRuntimeClient(kernel, undefined, undefined, undefined, liveSources.validate);
  const prepareContext = createThreadContext({ personalization, resources, projectForWorkspace: async () => 'selected-project',
    botForThread: async id => {
      const { bot_id } = await runtime.thread(id);
      return bot_id ? { id: bot_id, name: 'QA Bot', instructions: null, revision: 1 } : null;
    } });
  const closeMemory = bindFixtureMemory(kernel, runtime, root, 'live-source-review', { personalization, prepareContext });
  let closed = false;
  const close = async () => { if (closed) return; closed = true;
    try { await closeMemory(); await storage.dispose(); await documents.dispose(); }
    finally { releaseCodec(); await kernel.close(); }
  };
  cleanups.push(close);

  const adapter = new ThreadAdapter(runtime, {
    resolveModel: async selection => {
      if (selection.providerId !== 'fixture-provider' || selection.modelId !== 'fixture-model') throw new Error('unselected model');
      return { configuration, credentialOwner: owner };
    },
    rebindModel: async () => owner,
  }, async (source, identity) => { if (source.mode === 'live_root') await liveSources.admit(source, identity.threadId); else { await documents.inspectWorkspace(source.workspaceId); await documents.inspectWorkspace(source.executionWorkspaceId); } }, (_runId, error) => { launchErrors.push(error); }, prepare, prepareContext);
  const submissionErrors: string[] = [];
  const submit = adapter.submit.bind(adapter);
  adapter.submit = async input => { try { return await submit(input); } catch (error) { submissionErrors.push(String(error)); throw error; } };
  const app = express();
  registerCommonRequestMiddleware(app, { express });
  registerThreadRoutes(app, adapter, (request, response, next) => {
    if (request.headers['x-fixture-auth'] !== 'fixture-client') { response.status(401).json({ error: 'authentication required' }); return; }
    next();
  });
  const hostUrl = await listen(createServer(app));
  configureRuntimeUrlResolver({ apiBaseUrl: hostUrl, realtimeBaseUrl: hostUrl });
  setRuntimeExtraHeaders({ 'x-fixture-auth': 'fixture-client' });
  return { liveSources, adapter, storage, prepare, prepareContext, submissionErrors, endpoint, personalization, workspace, workspaceConfig, guard, documents, workingStates, close, kernel, api: createThreadsHttpAPI(), runtime: adapter.runtime, hostUrl, secret, requests, launchErrors, root, closeKernel: () => kernel.close() };
}

const model = { providerId: 'fixture-provider', modelId: 'fixture-model' };
async function expectCompletion(f: Awaited<ReturnType<typeof fixture>>, runId: string) {
  await expect.poll(async () => (await f.api.run(runId)).state, { timeout: 15_000 }).toMatch(/completed|failed|cancelled/);
  const run = await f.api.run(runId);
  if (run.state !== 'completed') {
    const events = await f.runtime.events(0, 200);
    const failures = events.filter(event => event.subject === runId && event.kind.endsWith('failed'));
    throw new Error(JSON.stringify({ state: run.state, errors: f.launchErrors.map(String), failures }));
  }
}
const messages = (body: Record<string, unknown>) => body.input as Array<{ role?: string; content?: unknown }>;
const system = (body: Record<string, unknown>) => messages(body).filter(value => value.role === 'system');
function tool(response: ServerResponse, name: string, args: Record<string, unknown>, serial: number, callName = name) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`data: ${JSON.stringify({ type: 'response.completed', response: { output: [{ id: `item-${serial}`, type: 'function_call', call_id: `${callName}-${serial}`, name, arguments: JSON.stringify(args) }] } })}\n\n`);
}
let answerSerial = 0;
function done(response: ServerResponse) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`data: ${JSON.stringify({ type: 'response.completed', response: { output: [{ id: `answer-${++answerSerial}`, type: 'message', content: [{ type: 'output_text', text: 'live source completed' }] }] } })}\n\n`);
}
const lastOutput = (body: Record<string, unknown>) => (body.input as Array<Record<string, unknown>>).findLast(item => item.type === 'function_call_output');

it('accepts a Bot greeting and uses the restricted Host workspace for file and process tools on its next turn', async () => {
  let turn = 0, processId = '';
  const f = await fixture((body, response) => {
    const output = lastOutput(body);
    if (++turn === 1) return done(response);
    if (!output) return tool(response, 'file_read', { path: 'expense-handoff/receipts.csv' }, turn);
    const result = responsesToolResult(body)!;
    expect(result.error, JSON.stringify(result)).toBeUndefined();
    const call = String(output.call_id);
    if (call.startsWith('file_read-')) {
      expect(JSON.stringify(result.content)).toContain('train,18');
      return tool(response, 'file_write', { path: 'expense-handoff/summary.csv', content: 'category,total\ntrain,18\n' }, turn);
    }
    if (call.startsWith('file_write-')) return tool(response, 'tool_invoke', { name: 'process_spawn', arguments: { cwd: '', command: process.execPath,
      args: ['-e', 'const fs=require("node:fs"); fs.copyFileSync("expense-handoff/summary.csv","expense-handoff/checked.csv")'], mode: 'pipe' } }, turn, 'process_spawn');
    if (call.startsWith('process_spawn-')) {
      expect(result).toMatchObject({ kind: 'job_accepted', operation_id: expect.any(String) });
      processId = String(result.operation_id);
    } else if (!(result.content as { writerActive?: boolean }).writerActive) return done(response);
    return tool(response, 'tool_invoke', { name: 'process_inspect', arguments: { processId } }, turn, 'process_inspect');
  }, { restricted: true });
  const botId = 'qa', home = path.join(f.root, 'data', 'bots', botId);
  const project = path.join(f.workspace, 'expense-handoff');
  await fs.mkdir(home, { recursive: true });
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'receipts.csv'), 'category,amount\ntrain,18\n');
  await f.documents.resolveWorkspace({ path: project });
  const directory = createThreadSourceDirectory({ documents: f.documents });
  const resolveLocation = vi.spyOn(directory, 'resolve');
  const locations = createModelWorkLocations({
    kernel: f.kernel, runtime: f.runtime, references: createHostModelReferences(f.kernel), directory, prepare: f.prepare,
    openProcessView: (source, runId, processId, signal) => admitRunSourceAuthority(f.kernel, f.runtime,
      savedSourceLaunch(runId, source, ['process_inspect', 'process_read']),
      { operationId: processId, purpose: 'process_view', retention: 'caller', resolveLiveSource: f.liveSources.validate, signal }),
  });
  f.kernel.setModelWorkLocationOwner(locations.query);
  const botDirectory = createBotWorkingDirectoryResolver(f.workspaceConfig, f.guard);
  f.runtime.deviceFileAccess = !f.workspaceConfig.lockdown;
  f.runtime.principalCanUseHostResources = async () => true;
  f.adapter.bindSourceDirectory(directory);
  f.adapter.bindDefaultDeviceSource(createConversationWorkLocation({ agentRuntime: f.runtime, sourceDirectory: directory,
    prepare: f.prepare, servicePath: f.workspace, botWorkingDirectory: () => botDirectory(home), readWorkspaceSettings: async () => ({ projects: [] }) }));
  await f.kernel.agentRuntimeRequest('runtime.bot.gate.publish', { botId, profileRevision: 1, activityOperationId: null, permitted: true });
  const identity = { runtime: 'agent' as const, ...await f.runtime.createBotThread(botId, 'thread:bot:qa', 'branch:bot:qa') };
  await expect(f.api.sources.resolve(identity, { resourceOwner: { kind: 'local' }, path: home })).rejects.toMatchObject({
    code: 'path-escape', status: 403, message: expect.stringContaining('outside the workspace') });
  await expect(f.api.sources.resolve(identity, { resourceOwner: { kind: 'local' }, path: path.join(project, 'missing') })).rejects.toMatchObject({
    status: 404, message: expect.stringContaining('does not exist') });
  resolveLocation.mockClear();
  const first = await f.api.submit({ ...identity, key: 'hello', expectedHead: null, text: 'Hello', model });
  await expectCompletion(f, first.run_id);
  expect(resolveLocation).not.toHaveBeenCalled();
  expect((await f.runtime.launch(first.run_id))?.selection).toMatchObject({
    source:null,lazy_work_location:{resource_owner:{kind:'local'},path:f.workspace},
  });
  const head = (await f.runtime.thread(identity.threadId)).branches[0]!.head;
  const next = await f.api.submit({ ...identity, key: 'expenses', expectedHead: head, text: 'Summarize the receipts', model });
  await expectCompletion(f, next.run_id);
  expect(resolveLocation).toHaveBeenCalled();
  expect(await fs.readFile(path.join(project, 'checked.csv'), 'utf8')).toBe('category,total\ntrain,18\n');
  expect(await fs.readdir(home)).toEqual([]);
}, 45_000);

it.each(['local','managed'] as const)('uses the original PTY for input and resize, and restores files on a dormant %s host', async placement => {
  let step = 0, processId = '';
  const outputs: Array<Record<string, unknown>> = [];
  const f = await fixture(async (body, response) => {
    const output = lastOutput(body);
    if (output) outputs.push(responsesToolResult(body)!);
    switch (++step) {
      case 1: return tool(response, 'file_write', { path: 'restore-me.txt', content: 'created this turn' }, step);
      case 2: return tool(response, 'tool_invoke', {name:'recovery_points',arguments:{point:'current:before',paths:['restore-me.txt']}}, step);
      case 3: return tool(response, 'tool_invoke', {name:'file_restore',arguments:{point:'current:before',paths:['restore-me.txt']}}, step);
      case 4: return tool(response, 'process_spawn', { command: process.execPath, mode: 'pty', waitMs: 300,
        args: ['-e', "require('node:readline').createInterface({input:process.stdin}).once('line',line=>{require('node:fs').writeFileSync('terminal.txt',line.trim());process.exit()})"] }, step);
      case 5:
        processId = String(outputs[3]?.operation_id);
        return tool(response, 'tool_invoke', {name:'process_resize', arguments:{processId, cols:96, rows:30}}, step);
      case 6: return tool(response, 'tool_invoke', {name:'process_write', arguments:{processId,text:'received-input',submit:true}}, step);
      default: return done(response);
    }
  });
  const target = placement === 'managed' ? await remoteExternalReviewTarget(f.root,{coordinatorHostId:'live-source-review',allowDelete:true}) : undefined;
  if (target) cleanups.push(() => target.close());
  const targetPath = target?.directory ?? f.workspace;
  const registry = target?.registry(f.kernel);
  if (registry) {
    f.runtime.bindManagedSources(registry);
    f.kernel.setManagedSourceOwner(owner=>f.runtime.managedSource(owner),()=>f.runtime.coordinatorHostId);
  }
  const remote = registry && createManagedSourceConsumers({coordinatorHostId:()=>f.runtime.coordinatorHostId,registry,
    withRunAuthority:(runId,source,consume,signal)=>f.runtime.withManagedSourceAuthority(runId,source,consume,signal)}).threads;
  const resourceOwner = registry ? (await registry.sourceTargets()).targets[0]!.resourceOwner : {kind:'local' as const};
  const directory = createThreadSourceDirectory({documents:f.documents,...(remote?{remote}:{})});
  f.kernel.setModelWorkLocationOwner(createModelWorkLocations({ kernel: f.kernel, runtime: f.runtime, references: createHostModelReferences(f.kernel), directory, prepare: remote?.prepare ?? f.prepare,
    openProcessView: (source, runId, id, signal) => admitRunSourceAuthority(f.kernel, f.runtime,
      savedSourceLaunch(runId, source, ['process_inspect','process_read']),
      { operationId: id, purpose: 'process_view', retention: 'caller', resolveLiveSource: f.liveSources.validate, signal }),
  }).query);
  f.runtime.principalCanUseHostResources = async () => true;
  f.adapter.bindDefaultDeviceSource(async () => ({lazyWorkLocation: {resourceOwner, path: targetPath}}));
  const identity = await f.api.create('on-demand-terminal-and-restore');
  const receipt = await f.api.submit({...identity, key:'tools', expectedHead:null, text:'use the terminal and restore the file', model});
  await expectCompletion(f, receipt.run_id).catch(async error => {
    const events = (await f.runtime.events(0,300)).filter(e=>e.kind.includes('interrupted') || e.kind.includes('failed'));
    throw new Error(JSON.stringify({step,outputs:outputs.map(o=>({kind:o.kind,error:o.error,reason:o.reason,content:o.kind==='job_accepted'?undefined:o.content})),events}), {cause:error});
  });
  expect(outputs.slice(4,6), JSON.stringify(outputs)).toMatchObject([
    {outcome:'succeeded',content:{state:'applied'}}, {outcome:'succeeded',content:{state:'applied'}},
  ]);
  await expect.poll(() => fs.readFile(path.join(targetPath, 'terminal.txt'), 'utf8')).toBe('received-input');
  expect(outputs[1], JSON.stringify(outputs[1])).toMatchObject({outcome:'succeeded'});
  expect(JSON.stringify(outputs[1])).toContain('restore-me.txt');
  expect(outputs[2], JSON.stringify(outputs[2])).toMatchObject({outcome:'succeeded',content:{status:'applied'}});
  await expect(fs.stat(path.join(targetPath, 'restore-me.txt'))).rejects.toMatchObject({code:'ENOENT'});
  if (target) await expect(fs.stat(path.join(f.workspace,'terminal.txt'))).rejects.toMatchObject({code:'ENOENT'});
}, 45_000);

it('explicit live source reads current disk and shares actual root with list, search, conditional edits and processes', async () => {
  const outputs: string[] = []; let serial = 0; let processId = '';
  const f = await fixture((body, response) => {
    const output = lastOutput(body);
    if (output) outputs.push(responsesMetadataText(output.output));
    const result = output ? JSON.parse(responsesMetadataText(output.output)) : undefined;
    if (!output) tool(response, 'file_read', { path: 'source.txt' }, ++serial);
    else if (String(output.call_id).startsWith('file_read-')) tool(response, 'file_write', { ref: result.content.ref, content: 'conditional live edit' }, ++serial);
    else if (String(output.call_id).startsWith('file_write-')) tool(response, 'process_spawn', { cwd: '', command: process.execPath, args: ['-e', 'const fs=require("node:fs");fs.writeFileSync("process.txt",fs.readFileSync("source.txt","utf8")+" process same root")'], mode: 'pipe' }, ++serial);
    else if (String(output.call_id).startsWith('process_spawn-')) { processId = result.operation_id; tool(response, 'process_inspect', { processId }, ++serial); }
    else if (String(output.call_id).startsWith('process_inspect-')) {
      if (result.content.writerActive) tool(response, 'process_inspect', { processId }, ++serial);
      else tool(response, 'file_list', {}, ++serial);
    } else if (String(output.call_id).startsWith('file_list-')) tool(response, 'file_search', { query: 'process same root', fixedStrings: true }, ++serial);
    else done(response);
  });
  await fs.writeFile(path.join(f.workspace, 'source.txt'), 'at preparation');
  const identity = await f.api.create('live-all-consumers');
  const prepared = await f.api.prepareSource({ ...identity, key: 'live-root', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' });
  expect(prepared.source).toMatchObject({ mode: 'live_root', liveRoot: { hostId: 'live-source-review', canonicalRoot: await fs.realpath(f.workspace) } });
  expect(prepared.source).not.toHaveProperty('branchId');
  expect(prepared.source).not.toHaveProperty('revision');
  await fs.writeFile(path.join(f.workspace, 'source.txt'), 'changed after preparation');
  const receipt = await f.api.submit({ ...identity, key: 'live-all-input', expectedHead: null, text: 'use the explicitly selected live source', model, source: prepared.source });
  await expect.poll(async () => (await f.api.run(receipt.run_id)).state, { timeout: 15_000 }).toBe('completed');
  expect(outputs[0]).toContain('changed after preparation');
  expect(outputs.at(-2)).toContain('process.txt');
  expect(outputs.at(-1)).toContain('conditional live edit process same root');
  if (prepared.source.mode !== 'live_root') throw new Error('expected live source');
  expect(JSON.parse(outputs[0]!).content.ref).toMatch(/^file:/);
  expect(JSON.parse(outputs[0]!).content).not.toHaveProperty('source');
  const originalRead = await originalToolOutput<{ source: unknown }>(f.runtime, identity.branchId, 'file_read-1', receipt.run_id);
  expect(originalRead.data.source).toEqual({ mode: 'live_root', rootId: prepared.source.liveRoot.rootId, liveRoot: prepared.source.liveRoot });
  // Native paged discovery identifies the physical source by its registered root;
  // the durable launch retains the complete live-source admission below.
  for (const output of [outputs.at(-2), outputs.at(-1)]) {
    expect(JSON.parse(output!).content.source).toEqual({ rootId: prepared.source.liveRoot.rootId });
  }
  expect(await fs.readFile(path.join(f.workspace, 'source.txt'), 'utf8')).toBe('conditional live edit');
  expect(await fs.readFile(path.join(f.workspace, 'process.txt'), 'utf8')).toBe('conditional live edit process same root');
  expect((await f.runtime.launch(receipt.run_id))?.selection.source).toMatchObject({ mode: 'live_root', live_root: prepared.source.mode === 'live_root' ? prepared.source.liveRoot : null, branch_id: null, revision: null, environment_run_id: null });
  await expect(fs.access(path.join(f.root, 'managed/runs'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(f.launchErrors).toEqual([]);
}, 45_000);

it('reads same-named files in one request and writes through the original location reference without switching the Run', async () => {
  let location = '', alternateRef = '', turn = 0;
  const results: Record<string,string> = {};
  const f = await fixture((body, response) => {
    for (const out of (body.input as Array<Record<string,unknown>>).filter(item => item.type === 'function_call_output')) {
      results[String(out.call_id)] = responsesMetadataText(out.output);
    }
    switch (++turn) {
      case 1: return tool(response, 'work_locations', { query: 'test machine' }, turn);
      case 2: {
        location = JSON.parse(results['work_locations-1']!).content.locations[0].location;
        response.writeHead(200, { 'content-type':'text/event-stream' });
        const output = [['alternate', {location, path:'same.txt'}], ['default', {path:'same.txt'}]].map(([id,args]) =>
          ({type:'function_call', id:`item-${id}`, call_id:`read-${id}`, name:'file_read', arguments:JSON.stringify(args)}));
        response.end(`data: ${JSON.stringify({type:'response.completed',response:{output}})}\n\n`);
        return;
      }
      case 3:
        alternateRef = JSON.parse(results['read-alternate']!).content.ref;
        return tool(response, 'file_read', {ref:alternateRef}, turn);
      case 4: return tool(response, 'file_read', {location, ref:alternateRef}, turn);
      case 5: return tool(response, 'file_read', {location, path:'../workspace/same.txt'}, turn);
      case 6: return tool(response, 'file_write', {ref:alternateRef, content:'UPDATED-TEST-CONTENT'}, turn);
      default: return done(response);
    }
  });
  const other = path.join(f.root,'other'), local = {kind:'local' as const};
  await fs.mkdir(other);
  await fs.writeFile(path.join(f.workspace,'same.txt'),'ORIGINAL-DEV-CONTENT');
  await fs.writeFile(path.join(other,'same.txt'),'ORIGINAL-TEST-CONTENT');
  const target = await f.documents.resolveWorkspace({path:other});
  const saved = { workspaceLocations: [{kind:'folder',id:'private-id',name:'Test machine logs',path:other,
    resourceOwner:local,workspaceId:target.workspaceId}] };
  const directory = createThreadSourceDirectory({documents:f.documents,localLabel:'Native device',
    workspace:async()=>listWorkLocations(saved,[],f.workspace)});
  f.runtime.principalCanUseHostResources = async principal => principal == null;
  const owner = createModelWorkLocations({kernel:f.kernel,runtime:f.runtime,references: createHostModelReferences(f.kernel), directory,prepare:f.prepare});
  f.kernel.setModelWorkLocationOwner(owner.query);
  const identity = await f.api.create('two-live-locations');
  const prepared = await f.api.prepareSource({...identity,key:'default-dev',resourceOwner:local,
    workspaceId:(await f.documents.resolveWorkspace({path:f.workspace})).workspaceId,
    mode:'live_root',content:{mode:'saved-files'},captureScopes:[]});
  const receipt = await f.api.submit({...identity,key:'read-both',expectedHead:null,text:'Compare both logs',model,source:prepared.source});
  await expect.poll(async()=>(await f.api.run(receipt.run_id)).state,{timeout:15_000}).toBe('completed');
  expect(location).toMatch(/^obs:/);
  expect(results['work_locations-1']).not.toContain('private-id');
  expect(results['read-alternate']).toContain('ORIGINAL-TEST-CONTENT');
  expect(results['read-default']).toContain('ORIGINAL-DEV-CONTENT');
  expect(results['file_read-3']).toContain('ORIGINAL-TEST-CONTENT');
  expect(results['file_read-4']).toContain('work_location_conflict');
  expect(results['file_read-5']).toContain('work_location_unavailable');
  expect(JSON.parse(results['file_write-6']!)).toMatchObject({ outcome: 'succeeded', content: { status: 'applied' } });
  // The Thread view doesn't list completed reads. Address each durable Operation
  // by the request and call identity retained in its original tool result.
  const reads = (await f.runtime.history(identity.branchId)).flatMap(item => {
    if (item.run_id !== receipt.run_id || item.source !== 'tool') return [];
    const { result } = (item.content as { content: { result?: { request_id: string; call_id: string } } }).content;
    return result && (result.call_id === 'read-alternate' || result.call_id === 'read-default') ? [result] : [];
  });
  expect(reads.map(read => read.call_id).sort()).toEqual(['read-alternate', 'read-default']);
  expect(new Set(reads.map(read => read.request_id)).size).toBe(1);
  for (const { request_id, call_id } of reads) {
    const op = await f.runtime.operation(toolOperationId({ kind: 'model_step', request_id }, call_id));
    const isDefault = call_id === 'read-default';
    expect(op).toMatchObject({
      run_id: receipt.run_id, phase: 'terminal', outcome: 'succeeded',
      resource_source: {
        resource_owner: local, workspace_id: isDefault ? prepared.source.workspaceId : target.workspaceId,
        live_root: { canonicalRoot: await fs.realpath(isDefault ? f.workspace : other) },
      },
    });
  }
  expect((await f.runtime.launch(receipt.run_id))?.selection.source?.workspace_id).toBe(prepared.source.workspaceId);
  expect(await fs.readFile(path.join(other,'same.txt'),'utf8')).toBe('UPDATED-TEST-CONTENT');
  expect(await fs.readFile(path.join(f.workspace,'same.txt'),'utf8')).toBe('ORIGINAL-DEV-CONTENT');
}, 45_000);

it('copies with two saved location references on the next turn and rejects their use in another conversation', async () => {
  let step = 0;
  let locations: { name: string; location: string }[] = [];
  let device: string, destination: string;
  const f = await fixture((body, response) => {
    const selected = (name: string) => locations.find(row => row.name === name)!.location;
    const copy = (filename: string, target = selected('Transfer destination')) => ({ from: { location: selected('Transfer source'), path: 'payload.txt' },
      to: { location: target, path: filename } });
    const transfer = (args: ReturnType<typeof copy>) => tool(response, 'tool_invoke', { name: 'work_location_transfer', arguments: args }, step);
    const receipt = () => responsesToolResult(body, 'work_location_transfer');
    switch (++step) {
      case 1: return tool(response, 'work_locations', { query: 'Transfer' }, step);
      case 2: {
        const directory = responsesToolResult(body, 'work_locations')?.content as { locations: typeof locations; devices: { device: string }[] };
        locations = directory.locations;
        device = directory.devices[0]!.device;
        expect(locations).toHaveLength(2);
        return done(response);
      }
      case 3: return transfer(copy('copied.txt'));
      case 4:
        expect(receipt()).toMatchObject({ outcome: 'succeeded', content: { copied: 1, removed: 0 } });
        return transfer(copy('same-root.txt', selected('Transfer source')));
      case 5:
        expect(receipt()).toMatchObject({ outcome: 'succeeded', content: { copied: 1, removed: 0 } });
        return transfer(copy('invalid-device.txt', device));
      case 6:
        expect(receipt()).toMatchObject({ kind: 'not_dispatched' });
        expect(JSON.stringify(receipt())).toContain('to.location refers to a device');
        return transfer(copy('../outside.txt'));
      case 7:
        expect(receipt()).toMatchObject({ kind: 'not_dispatched' });
        expect(JSON.stringify(receipt())).toContain('to.path must be relative');
        return transfer(copy('.'));
      case 8:
        expect(receipt()).toMatchObject({ kind: 'not_dispatched' });
        return tool(response, 'work_locations', { device, path: destination }, step);
      case 9: {
        const directory = responsesToolResult(body, 'work_locations')?.content as { locations: typeof locations };
        return transfer(copy('resolved.txt', directory.locations[0]!.location));
      }
      case 10:
        expect(receipt()).toMatchObject({ outcome: 'succeeded', content: { copied: 1, removed: 0 } });
        return done(response);
      case 11: return transfer(copy('unrelated.txt'));
      default:
        expect(receipt()).toMatchObject({ kind: 'not_dispatched' });
        expect(JSON.stringify(receipt())).toContain('different conversation');
        return done(response);
    }
  });
  const local = { kind: 'local' as const };
  destination = path.join(f.root, 'transfer-destination');
  await fs.mkdir(destination);
  const payload = 'Original bytes remain at the source.\n';
  await fs.writeFile(path.join(f.workspace, 'payload.txt'), payload);
  const project = await f.documents.resolveWorkspace({ path: f.workspace });
  const other = await f.documents.resolveWorkspace({ path: destination });
  const directory = createThreadSourceDirectory({ documents: f.documents, workspace: async () => ({
    servicePath: f.workspace, defaultId: null, locations: [
      { id: 'source', name: 'Transfer source', resourceOwner: local, path: f.workspace, workspaceId: project.workspaceId },
      { id: 'destination', name: 'Transfer destination', resourceOwner: local, path: destination, workspaceId: other.workspaceId },
    ],
  }) });
  const files = new KernelFileResourceBackend(f.storage, { authorityPurpose: 'recovery-maintenance', authorityCapabilities: ['recovery.maintenance'] });
  const transfer = createResourceFileTransfer({ local: createResourceFilesOwner(f.documents, files),
    remote: async () => { throw new Error('Unexpected remote source'); }, runtime: f.runtime });
  f.runtime.principalCanUseHostResources = async () => true;
  f.kernel.setModelWorkLocationOwner(createModelWorkLocations({ kernel: f.kernel, runtime: f.runtime,
    references: createHostModelReferences(f.kernel), directory, prepare: f.prepare, transfer }).query);
  f.adapter.bindDefaultDeviceSource(async () => ({ lazyWorkLocation: { resourceOwner: local, path: f.workspace } }));
  const identity = await f.api.create('transfer-scope');
  const first = await f.api.submit({ ...identity, key: 'discover', expectedHead: null, text: 'Find both locations', model });
  await expectCompletion(f, first.run_id);
  const head = (await f.api.snapshot(identity)).historyPage.head;
  const next = await f.api.submit({ ...identity, key: 'copy', expectedHead: head, text: 'Copy the file between those locations', model });
  await expectCompletion(f, next.run_id);
  expect(await fs.readFile(path.join(destination, 'copied.txt'), 'utf8')).toBe(payload);
  expect(await fs.readFile(path.join(destination, 'resolved.txt'), 'utf8')).toBe(payload);
  expect(await fs.readFile(path.join(f.workspace, 'same-root.txt'), 'utf8')).toBe(payload);
  expect(await fs.readFile(path.join(f.workspace, 'payload.txt'), 'utf8')).toBe(payload);
  const unrelated = await f.api.create('unrelated-transfer-scope');
  const rejected = await f.api.submit({ ...unrelated, key: 'unrelated', expectedHead: null, text: 'Try the other conversation locations', model });
  await expectCompletion(f, rejected.run_id);
  await expect(fs.access(path.join(destination, 'unrelated.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
}, 45_000);

it('rejects forged host, root, path and execution owner before durable input or context admission', async () => {
  const f = await fixture((_body, response) => done(response));
  const identity = await f.api.create('live-forgery');
  const prepared = await f.api.prepareSource({ ...identity, key: 'source-a', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' });
  if (prepared.source.mode !== 'live_root') throw new Error('expected live source');
  const otherRoot = path.join(f.root, 'other-workspace'); await fs.mkdir(otherRoot);
  await fs.writeFile(path.join(otherRoot, 'AGENTS.md'), 'UNAUTHORIZED WRONG ROOT INSTRUCTIONS');
  const other = await f.api.prepareSource({ ...identity, key: 'source-b', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: otherRoot })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' });
  if (other.source.mode !== 'live_root') throw new Error('expected second live source');
  const source = prepared.source;
  const cases = [
    { ...source, liveRoot: { ...source.liveRoot, hostId: 'other-host-same-path' } },
    { ...source, liveRoot: { ...source.liveRoot, canonicalRoot: otherRoot } },
    { ...source, liveRoot: { ...source.liveRoot, rootId: other.source.liveRoot.rootId } },
    { ...source, executionWorkspaceId: other.source.workspaceId },
    { ...source, liveRoot: other.source.liveRoot },
    { ...source, branchId: 'pretend-live-is-fixed', revision: 0 },
  ];
  for (const [index, forged] of cases.entries()) {
    const response = await fetch(`${f.hostUrl}/api/threads/submit`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-fixture-auth': 'fixture-client' }, body: JSON.stringify({ ...identity, key: `forged-${index}`, expectedHead: null, text: 'must not be admitted', model, source: forged }) });
    expect(response.status).toBe(400);
    expect((await f.api.snapshot(identity)).history).toEqual([]);
    expect((await f.api.snapshot(identity)).context.checkpoint).toBeNull();
  }
  expect(f.requests).toHaveLength(0);
}, 30_000);

it('freezes actual Documents AGENTS revision at first context while live reads and later turns remain current', async () => {
  let serial = 0; const outputs: string[] = [];
  const f = await fixture((body, response) => {
    if ((body.input as Array<Record<string, unknown>>).filter(item => item.role !== 'system').at(-1)?.type !== 'function_call_output') tool(response, 'file_read', { path: 'AGENTS.md' }, ++serial);
    else { outputs.push(responsesMetadataText(lastOutput(body)!.output)); done(response); }
  });
  const identity = await f.api.create('live-context');
  await fs.writeFile(path.join(f.workspace, 'AGENTS.md'), 'BEFORE LIVE PREPARATION');
  const prepared = await f.api.prepareSource({ ...identity, key: 'live-context-source', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' });
  await fs.writeFile(path.join(f.workspace, 'AGENTS.md'), 'AT FIRST ADMISSION');
  const document = await f.documents.readSnapshot({ workspaceId: prepared.source.workspaceId, resourceId: 'AGENTS.md' });
  if (document.status !== 'ready') throw new Error('expected real document snapshot');
  const first = await f.api.submit({ ...identity, key: 'first', expectedHead: null, text: 'read instructions as file data', model, source: prepared.source });
  await expect.poll(async () => (await f.api.run(first.run_id)).state).toBe('completed');
  const snapshot = await f.api.snapshot(identity);
  const frozen = snapshot.context.checkpoint!;
  expect(JSON.stringify(system(f.requests[0]!.body))).toContain('AT FIRST ADMISSION');
  expect(frozen.resources?.snapshot.instructions.some(entry => entry.reference.path === 'AGENTS.md' && entry.reference.version === document.revision)).toBe(true);
  expect(frozen.proposal.instruction_sources).toContain(frozen.resources!.snapshot.id);
  expect(outputs[0]).toContain('AT FIRST ADMISSION');
  await fs.writeFile(path.join(f.workspace, 'AGENTS.md'), 'LATER LIVE FILE CONTENT');
  const second = await f.api.submit({ ...identity, key: 'second', expectedHead: snapshot.historyPage.head, text: 'read again', model });
  await expect.poll(async () => (await f.api.run(second.run_id)).state).toMatch(/completed|failed/);
  expect((await f.api.run(second.run_id)).state, JSON.stringify({ errors: f.launchErrors.map(String), outputs })).toBe('completed');
  expect(outputs[1]).toContain('LATER LIVE FILE CONTENT');
  expect(JSON.stringify(system(f.requests.at(-1)!.body))).toContain('AT FIRST ADMISSION');
  expect(JSON.stringify(system(f.requests.at(-1)!.body))).not.toContain('LATER LIVE FILE CONTENT');
  expect((await f.api.snapshot(identity)).context.checkpoint?.proposal.instruction_sources).toEqual(frozen.proposal.instruction_sources);
  expect((await f.runtime.launch(second.run_id))?.selection.source).toEqual((await f.runtime.launch(first.run_id))?.selection.source);
  expect(f.launchErrors).toEqual([]);
}, 30_000);

it('live preparation does not capture a branch and failed fixed preparation never downgrades to live', async () => {
  const f = await fixture((_body, response) => done(response));
  const identity = await f.api.create('no-live-fallback');
  const capture = vi.spyOn(f.workingStates, 'withBranchStore').mockRejectedValue(new Error('fixture immutable capture unavailable'));
  const live = await f.api.prepareSource({ ...identity, key: 'live', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' });
  expect(live.source.mode).toBe('live_root');
  expect(capture).not.toHaveBeenCalled();
  await expect(f.api.prepareSource({ ...identity, key: 'fixed', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'fixed_branch' })).rejects.toMatchObject({ status: 400 });
  expect(capture).toHaveBeenCalledTimes(1);
  expect((await f.api.snapshot(identity)).history).toEqual([]);
  expect(f.requests).toHaveLength(0);
  capture.mockRestore();
});

it('queued live selection reopens with fresh authority and reads changed disk without acquiring immutable lineage', async () => {
  let serial = 0; let output = '';
  const reply = (body: Record<string, unknown>, response: ServerResponse) => {
    if (!JSON.stringify(body.input).includes('queued live request')) {
      response.writeHead(200, { 'content-type': 'text/event-stream' }); response.write(': waiting for test cancellation\n\n'); return;
    }
    const last = lastOutput(body);
    if (!last) tool(response, 'file_read', { path: 'source.txt' }, ++serial);
    else { output = responsesMetadataText(last.output); done(response); }
  };
  const f = await fixture(reply);
  await fs.writeFile(path.join(f.workspace, 'source.txt'), 'before queue');
  const identity = await f.api.create('live-queued-restart');
  const prepared = await f.api.prepareSource({ ...identity, key: 'live', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' });
  const first = await f.api.submit({ ...identity, key: 'held', expectedHead: null, text: 'hold first model request', model, source: prepared.source });
  await expect.poll(() => f.requests.length).toBe(1);
  // Leave the admitted successor unprepared, as if its first Host callback was interrupted.
  const next = await f.runtime.enqueue({ threadId: identity.threadId, branchId: identity.branchId, key: 'queued', mode: 'next_run', input: { text: 'queued live request' } });
  const selection = (await f.runtime.launch(next.run_id))!.selection.source;
  const epoch = f.kernel.kernelEpoch;
  await f.close();
  await fs.writeFile(path.join(f.workspace, 'source.txt'), 'changed while Host was closed');
  const reopened = await fixture(reply, { existingRoot: f.root, existingEndpoint: f.endpoint });
  const grants = vi.spyOn(reopened.kernel, 'issueGrant');
  await reopened.adapter.retryPreparation(next.run_id);
  expect(reopened.kernel.kernelEpoch).not.toBe(epoch);
  await reopened.runtime.cancelRun(first.run_id);
  await expect.poll(async () => (await reopened.api.run(next.run_id)).state, { timeout: 15_000 }).toBe('completed');
  expect(output).toContain('changed while Host was closed');
  expect((await reopened.runtime.launch(next.run_id))!.selection.source).toEqual(selection);
  expect(selection).toMatchObject({ mode: 'live_root', branch_id: null, revision: null, environment_run_id: null });
  expect(grants.mock.calls.some(([grant]) => grant.runId === next.run_id && grant.grantId.startsWith('source:'))).toBe(true);
  expect(reopened.launchErrors).toEqual([]);
}, 45_000);

it('registered canonical-root retarget is rejected on rebind and cannot read a same-name replacement environment', async () => {
  const f = await fixture((_body, response) => done(response));
  const identity = await f.api.create('live-root-retarget');
  const prepared = await f.api.prepareSource({ ...identity, key: 'live', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' });
  if (prepared.source.mode !== 'live_root') throw new Error('expected live source');
  const selected = prepared.source;
  const run = await f.runtime.submit({ key: 'retarget-input', threadId: identity.threadId, branchId: identity.branchId, expectedHead: null, input: { text: 'do not read a redirected root' },
    configuration: { providerFamily: 'openai-responses', model: 'fixture-model', endpoint: f.endpoint, allowAnonymous: true, configurationGeneration: 1, maxOutputTokens: 32 },
    launch: { source: { mode: 'live_root', resourceOwner: { kind: 'local' as const }, workspaceId: selected.workspaceId, executionWorkspaceId: selected.executionWorkspaceId, branchId: null, revision: null, liveRoot: selected.liveRoot }, enabledTools: ['file_read'] } });
  const preserved = path.join(f.root, 'preserved-original');
  const other = path.join(f.root, 'replacement');
  await fs.mkdir(other); await fs.writeFile(path.join(other, 'source.txt'), 'WRONG ROOT MUST NOT BE READ');
  await fs.rename(f.workspace, preserved);
  await fs.symlink(other, f.workspace, process.platform === 'win32' ? 'junction' : 'dir');
  const before = (await f.runtime.launch(run.run_id))!.selection.source;
  await expect(f.runtime.rebindLaunch(run.run_id)).rejects.toThrow();
  expect(f.requests).toHaveLength(0);
  expect((await f.runtime.launch(run.run_id))!.selection.source).toEqual(before);
  expect(await fs.readFile(path.join(other, 'source.txt'), 'utf8')).toBe('WRONG ROOT MUST NOT BE READ');
  await f.runtime.cancelRun(run.run_id);
}, 30_000);

it('cancelling during live owner validation never issues executable authority or publishes a model request', async () => {
  const f = await fixture((_body, response) => done(response));
  const identity = await f.api.create('live-cancel-validation');
  const prepared = await f.api.prepareSource({ ...identity, key: 'live', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' });
  let release!: () => void;
  let entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const runtime = new AgentRuntimeClient(f.kernel, undefined, undefined, undefined, async (source, signal) => {
    entered = true; await gate; await f.liveSources.validate(source, signal);
  });
  const pending = await runtime.submit({ key: 'cancel-validation', threadId: identity.threadId, branchId: identity.branchId, expectedHead: null, input: { text: 'cancel before authority' },
    configuration: { providerFamily: 'openai-responses', model: 'fixture', endpoint: f.endpoint, allowAnonymous: true, configurationGeneration: 1, maxOutputTokens: 32 } });
  const grants = vi.spyOn(f.kernel, 'issueGrant');
  const launch = runtime.startFromSource({ ...prepared.source, runId: pending.run_id });
  const rejected = expect(launch).rejects.toThrow();
  await expect.poll(() => entered).toBe(true);
  await runtime.cancelRun(pending.run_id);
  release();
  await rejected;
  expect(grants.mock.calls.filter(([grant]) => grant.grantId.startsWith('source:'))).toHaveLength(0);
  expect(await runtime.launch(pending.run_id)).toBeNull();
  expect((await runtime.run(pending.run_id)).state).toBe('cancelled');
  expect(f.requests).toHaveLength(0);
}, 30_000);

it('cancelling after actual live-root registration revokes the fresh grant before a late registration reply can start work', async () => {
  const f = await fixture((_body, response) => done(response));
  const identity = await f.api.create('live-cancel-registration');
  const prepared = await f.api.prepareSource({ ...identity, key: 'live', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' });
  const pending = await f.runtime.submit({ key: 'cancel-registration', threadId: identity.threadId, branchId: identity.branchId, expectedHead: null, input: { text: 'cancel registered root launch' },
    configuration: { providerFamily: 'openai-responses', model: 'fixture', endpoint: f.endpoint, allowAnonymous: true, configurationGeneration: 1, maxOutputTokens: 32 } });
  let release!: () => void;
  let entered = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const original = f.kernel.fileRootRegister.bind(f.kernel);
  const registration = vi.spyOn(f.kernel, 'fileRootRegister').mockImplementation(async (...args) => {
    const result = await original(...args); entered = true; await gate; return result;
  });
  const grants = vi.spyOn(f.kernel, 'issueGrant');
  const revocations = vi.spyOn(f.kernel, 'revokeGrant');
  const launch = f.runtime.startFromSource({ ...prepared.source, runId: pending.run_id });
  const rejected = expect(launch).rejects.toThrow();
  await expect.poll(() => entered).toBe(true);
  await f.runtime.cancelRun(pending.run_id);
  release();
  await rejected;
  const issued = grants.mock.calls.find(([grant]) => grant.grantId.startsWith('source:'))![0].grantId;
  await expect.poll(() => revocations.mock.calls.some(([grantId]) => grantId === issued)).toBe(true);
  await revocations.mock.results[revocations.mock.calls.findIndex(([grantId]) => grantId === issued)]!.value;
  const grant = await grants.mock.results[grants.mock.calls.findIndex(([value]) => value.grantId === issued)]!.value;
  await expect(f.kernel.scoped(grant).fileRootRegister({ workspaceId: prepared.source.workspaceId, executionWorkspaceId: prepared.source.executionWorkspaceId, canonicalRoot: f.workspace })).rejects.toThrow(/revoked|no longer active/i);
  expect((await f.runtime.run(pending.run_id)).state).toBe('cancelled');
  expect(f.requests).toHaveLength(0);
  registration.mockRestore();
}, 30_000);

it('confined live read and discovery do not authorize a returned path that escapes its registered root', async () => {
  const returned: Array<Record<string, unknown>> = []; let serial = 0;
  const f = await fixture((body, response) => {
    const output = lastOutput(body); if (output) returned.push(JSON.parse(responsesMetadataText(output.output)) as Record<string, unknown>);
    serial++;
    if (serial === 1) tool(response, 'file_read', { path: 'outside/private.txt' }, serial);
    else if (serial === 2) tool(response, 'file_search', { query: 'UNAUTHORIZED OUTSIDE CONTENT', fixedStrings: true }, serial);
    else done(response);
  });
  // Deployment lockdown keeps the registered directory as the file boundary.
  f.runtime.deviceFileAccess = false;
  const outside = path.join(f.root, 'not-selected'); await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'private.txt'), 'UNAUTHORIZED OUTSIDE CONTENT');
  await fs.symlink(outside, path.join(f.workspace, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  const identity = await f.api.create('live-containment');
  const prepared = await f.api.prepareSource({ ...identity, key: 'live', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' });
  const receipt = await f.api.submit({ ...identity, key: 'containment', expectedHead: null, text: 'verify selected root access', model, source: prepared.source });
  await expect.poll(async () => (await f.api.run(receipt.run_id)).state, { timeout: 15_000 }).toBe('completed');
  expect(returned).toHaveLength(2);
  expect(returned[0]).not.toMatchObject({ outcome: 'succeeded' });
  expect(JSON.stringify(returned)).not.toContain('UNAUTHORIZED OUTSIDE CONTENT');
  expect(await fs.readFile(path.join(outside, 'private.txt'), 'utf8')).toBe('UNAUTHORIZED OUTSIDE CONTENT');
}, 30_000);

it.each(['explicit', 'on demand'] as const)('%s local sources allow device reads through links and outside search paths', async placement => {
  const returned: Array<Record<string, unknown>> = []; let serial = 0;
  const f = await fixture((body, response) => {
    const output = lastOutput(body); if (output) returned.push(JSON.parse(responsesMetadataText(output.output)) as Record<string, unknown>);
    serial++;
    if (serial === 1) tool(response, 'file_read', { path: 'outside/device.txt' }, serial);
    else if (serial === 2) tool(response, 'file_search', { paths: [outside], query: 'AUTHORIZED DEVICE CONTENT', fixedStrings: true }, serial);
    else done(response);
  });
  const outside = path.join(f.root, 'other-device-directory'); await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'device.txt'), 'AUTHORIZED DEVICE CONTENT');
  await fs.symlink(outside, path.join(f.workspace, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  const identity = await f.api.create('live-device-access');
  const directory = createThreadSourceDirectory({ documents: f.documents });
  const locations = createModelWorkLocations({ kernel: f.kernel, runtime: f.runtime, references: createHostModelReferences(f.kernel), directory, prepare: f.prepare });
  f.kernel.setModelWorkLocationOwner(locations.query);
  f.runtime.principalCanUseHostResources = async () => true;
  f.adapter.bindDefaultDeviceSource(async () => ({ lazyWorkLocation: { resourceOwner: { kind: 'local' }, path: f.workspace } }));
  const prepared = placement === 'explicit' ? await f.api.prepareSource({ ...identity, key: 'live', resourceOwner: { kind: 'local' }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' }) : undefined;
  const receipt = await f.api.submit({ ...identity, key: 'device-access', expectedHead: null, text: 'read the device file and search the selected directory', model, ...(prepared ? {source: prepared.source} : {}) });
  await expectCompletion(f, receipt.run_id);
  expect(returned).toHaveLength(2);
  for (const result of returned) {
    expect(result, JSON.stringify(result)).toMatchObject({ outcome: 'succeeded' });
    expect(JSON.stringify(result)).toContain('AUTHORIZED DEVICE CONTENT');
  }
  expect(JSON.stringify(returned[1])).toContain('device.txt');
  expect(await fs.readFile(path.join(outside, 'device.txt'), 'utf8')).toBe('AUTHORIZED DEVICE CONTENT');
}, 30_000);

it('fixed branch commands use an isolated execution view even when the binding includes a valid live root', async () => {
  let serial = 0; let processId = ''; let read: { outcome: string; content: { ref: string } } | undefined; let readCallId = '';
  const f = await fixture((body, response) => {
    const output = lastOutput(body);
    const result = output ? JSON.parse(responsesMetadataText(output.output)) : undefined;
    if (!output) tool(response, 'process_spawn', { cwd: '', command: process.execPath,
      args: ['-e', 'const fs=require("node:fs");fs.writeFileSync("generated.txt",fs.readFileSync("source.txt","utf8")+" isolated command")'], mode: 'pipe' }, ++serial);
    else if (String(output.call_id).startsWith('process_spawn-')) {
      processId = result.operation_id;
      tool(response, 'process_inspect', { processId }, ++serial);
    } else if (String(output.call_id).startsWith('process_inspect-')) {
      if (result.content.writerActive) tool(response, 'process_inspect', { processId }, ++serial);
      else tool(response, 'file_read', { path: 'generated.txt' }, ++serial);
    } else { read = result; readCallId = String(output?.call_id); done(response); }
  });
  await fs.writeFile(path.join(f.workspace, 'source.txt'), 'immutable baseline');
  const identity = await f.api.create('fixed-process-isolation');
  const prepared = await f.api.prepareSource({ ...identity, key: 'fixed', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'fixed_branch' });
  if (prepared.source.mode !== 'fixed_branch') throw new Error('expected fixed branch');
  const source = prepared.source;
  await fs.writeFile(path.join(f.workspace, 'source.txt'), 'later live contents');
  const pending = await f.runtime.submit({ key: 'fixed-process', threadId: identity.threadId, branchId: identity.branchId, expectedHead: null, input: { text: 'execute only the selected fixed source' },
    configuration: { providerFamily: 'openai-responses', model: 'fixture', endpoint: f.endpoint, allowAnonymous: true, configurationGeneration: 1, maxOutputTokens: 32 } });
  const grant = await f.kernel.issueGrant({ grantId: 'fixed-process-attempt', owningWorkspace: source.workspaceId, executionWorkspace: source.executionWorkspaceId, threadId: identity.threadId, runId: pending.run_id,
    capabilities: ['storage.read', 'storage.write', 'process'], pathScopes: [''] });
  const registered = await f.kernel.scoped(grant).fileRootRegister({ workspaceId: source.workspaceId, executionWorkspaceId: source.executionWorkspaceId, canonicalRoot: f.workspace });
  await f.runtime.startRun(pending.run_id, undefined, { resourceOwner: { kind: 'local' }, grantId: grant.grantId, runId: pending.run_id, threadId: identity.threadId,
    workspaceId: source.workspaceId, executionWorkspaceId: source.executionWorkspaceId, sourceMode: 'fixed_branch', rootId: registered.rootId,
    fileSource: { branchId: source.branchId, revision: source.revision }, enabledTools: ['process_spawn', 'process_inspect', 'file_read'], executionEnvironment: await f.runtime.executionEnvironment() });
  await expect.poll(async () => (await f.runtime.run(pending.run_id)).state).toBe('completed');
  expect(read).toMatchObject({ outcome: 'succeeded', content: { ref: expect.stringMatching(/^file:/) } });
  const originalRead = await originalToolOutput<{ source: { rootId: string } }>(f.runtime, identity.branchId, readCallId, pending.run_id);
  expect(originalRead.data).toMatchObject({ source: { mode: 'materialized', base: { branchId: source.branchId, revision: source.revision } } });
  expect(JSON.stringify(read)).toContain('immutable baseline isolated command');
  expect(JSON.stringify(read)).not.toContain('later live contents');
  expect(originalRead.data.source.rootId).not.toBe(registered.rootId);
  expect(await fs.readFile(path.join(f.workspace, 'source.txt'), 'utf8')).toBe('later live contents');
  await expect(fs.access(path.join(f.workspace, 'generated.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  await f.kernel.revokeGrant(grant.grantId);
}, 30_000);

it('source preparation exposes code retrieval without retired language tools for every admitted source mode', async () => {
  const f = await fixture((_body, response) => done(response));
  await fs.writeFile(path.join(f.workspace, 'source.ts'), 'export const value = 1;\n');
  const identity = await f.api.create('language-source-selection');
  const sourceTools = ['file_read', 'file_list', 'file_search', 'code_retrieval', 'process_spawn'];
  const live = await f.api.prepareSource({ ...identity, key: 'live-language', resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode: 'live_root' });
  expect(live.source.mode).toBe('live_root');
  expect(live.source.tools).toEqual(expect.arrayContaining(sourceTools));
  expect(live.source.tools.some(tool => tool.startsWith('language_'))).toBe(false);
  for (const mode of ['fixed_branch', 'materialized'] as const) {
    const prepared = await f.api.prepareSource({ ...identity, key: `switch-${mode}`, resourceOwner: { kind: 'local' as const }, workspaceId: (await f.documents.resolveWorkspace({ path: f.workspace })).workspaceId, content: { mode: 'saved-files' }, captureScopes: [], mode });
    expect(prepared.source.mode).toBe(mode);
    expect(prepared.source.tools).toEqual(expect.arrayContaining(sourceTools));
    expect(prepared.source.tools.some(tool => tool.startsWith('language_'))).toBe(false);
    expect(prepared.source.tools.includes('file_write')).toBe(mode === 'materialized');
  }
  expect(f.requests).toHaveLength(0);
}, 30_000);
