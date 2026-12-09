import { afterEach, expect, it, vi } from 'vitest';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createNativeProcessTestHarness } from '../process/native-process.test-helper.js';
import { createIsolatedTerminalSessionApi } from '../terminal/isolated-session-api.test-helper.js';
import { ExternalAgentsService } from './service.js';
import type { KernelManagedProcess } from '../kernel/process-service.js';
import { AgentRuntimeClient } from '../kernel/agent-runtime-client.js';
import { permissionService } from '../kernel/permission-service.js';
import { ConversationOrganizationService } from '../conversation-organization/service.js';
import { createNextStepService } from '../model-text/next-step.js';
import type { ExternalNativeJoinReceipt } from '@varin/application-client';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(options: { idle?: { preparedMs: number; conversationMs: number; sweepMs: number }; descendant?: boolean;
  terminal?: boolean } = {}) {
  const harness = createNativeProcessTestHarness();
  cleanups.push(() => harness.dispose());
  const native = await harness.get();
  const directory = path.join(native.root, 'external');
  await mkdir(directory);
  const script = path.join(directory, 'codex-fixture.mjs');
  await writeFile(
    script,
    `
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
if (process.argv.includes('--version')) { console.log('fixture 1'); process.exit(0); }
if (process.argv[2] === 'resume') {
  console.log('Resumed in terminal: ' + process.argv[3]);
  createInterface({ input: process.stdin }).once('line', () => process.exit(0));
}
else {
if (${options.descendant === true}) spawn(process.execPath, ['-e',
  'const fs = require("node:fs"); setInterval(() => fs.writeFileSync("descendant-heartbeat", String(Date.now())), 20)'], { stdio: 'ignore' });
let count = 0, active, session = 'native-thread';
const reply = (id, result) => send({jsonrpc:'2.0',id,result});
const event = (method, params) => send({jsonrpc:'2.0',method,params:{threadId:session,turnId:active,...params}});
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') reply(m.id, {userAgent:'fixture'});
  if (m.method === 'thread/start' || m.method === 'thread/resume') {
    session = m.params?.threadId ?? 'native-thread';
    reply(m.id,{thread:{id:session},model:'fixture-model',reasoningEffort:'high'});
  }
  const cwd = fileURLToPath(new URL('.', import.meta.url));
  const stored = id => ({id, cwd, name: 'Stored Codex session', status: {type: 'idle'},
    createdAt: 1000, updatedAt: 1299, path: fileURLToPath(new URL('./' + id + '.jsonl', import.meta.url))});
  if (m.method === 'thread/list') {
    if (existsSync(new URL('./hold-native-list', import.meta.url))) {
      writeFileSync(new URL('./native-list-started', import.meta.url), '');
    } else {
      const catalog = new URL('./batch-history.json', import.meta.url);
      const ids = existsSync(catalog) ? Object.keys(JSON.parse(readFileSync(catalog, 'utf8'))) : ['stored-thread'];
      reply(m.id, {data:ids.map(stored)});
    }
  }
  if (m.method === 'thread/read') reply(m.id, {thread:stored(m.params.threadId)});
  if (m.method === 'thread/turns/list') {
    const catalog = new URL('./batch-history.json', import.meta.url);
    if (existsSync(catalog)) {
      const turns = JSON.parse(readFileSync(catalog, 'utf8'))[m.params.threadId];
      appendFileSync(new URL('./native-reads', import.meta.url), JSON.stringify([process.pid,m.params.threadId,m.params.cursor ?? null])+'\\n');
      if (!turns) { send({jsonrpc:'2.0',id:m.id,error:{code:-32000,message:'Original session could not be read'}}); return; }
      const from = Number(m.params.cursor ?? 0), end = from + (m.params.limit ?? 50);
      reply(m.id, {data:turns.slice(from,end), ...(end < turns.length ? { nextCursor:String(end) } : {})});
      return;
    }
    const offline = new URL('./offline-history.json', import.meta.url);
    const added = m.params.threadId === 'stored-thread' && existsSync(offline) ? JSON.parse(readFileSync(offline, 'utf8')) : [];
    reply(m.id,{data:m.params.threadId === 'native-thread' ? [] : [
      ...added, {id:'checkpoint', status:'completed', items:[{id:'answer-existing', type:'agentMessage', text:'Saved reply'}]}
    ]});
  }
  if (m.method === 'thread/fork') {
    appendFileSync(new URL('./copy-requests', import.meta.url), JSON.stringify(m.params)+'\\n');
    reply(m.id, {thread:{...stored('copied-thread'),forkedFromId:m.params.threadId}});
  }
  if (m.method === 'thread/prediction/request') {
    reply(m.id, {});
    event('thread/prediction/updated', {sourceTurnId: 'wrong-turn', result: {type: 'completed', text: 'Wrong turn'}});
    event('thread/prediction/updated', {sourceTurnId: m.params.sourceTurnId, result: {type: 'completed', text: 'Open the next result'}});
  }
  if (m.method === 'thread/compact/start') {
    active = 'compact-' + ++count;
    event('turn/started', {turn:{id:active}});
    event('item/started', {item:{id:'compaction',type:'contextCompaction'}});
    event('item/completed', {item:{id:'compaction',type:'contextCompaction'}});
    event('turn/completed', {turn:{id:active,status:'completed'}});
    reply(m.id, {});
  }
  if (m.method === 'model/list') reply(m.id,{data:[{id:'fixture-model',model:'fixture-model',displayName:'Fixture'}]});
  if (m.method === 'collaborationMode/list' || m.method === 'permissionProfile/list') reply(m.id, {data:[]});
  if (m.method === 'turn/steer') {
    if (m.params.expectedTurnId === active && m.params.input[0].text === '补充到本轮') reply(m.id, { turnId: active });
    else send({jsonrpc:'2.0',id:m.id,error:{code:-32602,message:'Wrong supplement or Run'}});
  }
  if (m.method === 'turn/start') {
    active = 'turn-' + ++count;
    reply(m.id,{turn:{id:active}}); event('turn/started',{turn:{id:active}});
    const input = m.params.input[0].text;
    if (input === 'disconnect') { process.exit(1); return; }
    event('thread/tokenUsage/updated', {tokenUsage: {
      last:{totalTokens:250}, total:{inputTokens:500,outputTokens:25}, modelContextWindow:1000,
    }});
    event('item/started',{item:{id:'answer-'+count,type:'agentMessage',text:''}});
    event('item/agentMessage/delta',{itemId:'answer-'+count,delta:'收到：'+input});
    if (input === 'background') {
      event('item/completed', {item:{id:'spawn-child', type:'collabAgentToolCall', tool:'spawnAgent',
        senderThreadId:'native-thread', receiverThreadIds:['child'], agentsStates:{child:{status:'running'}}}});
      setTimeout(() => event('thread/status/changed', {threadId:'child', status:{type:'idle'}}), 250);
    }
    if (input === 'permission' || input === 'session-permission') send({jsonrpc:'2.0',id:'permission',method:'item/commandExecution/requestApproval',params:{threadId:session,turnId:active,command:'fixture',availableDecisions:['accept','acceptForSession','decline','cancel']}});
    else if (input === 'form') send({jsonrpc:'2.0',id:'form',method:'mcpServer/elicitation/request',params:{threadId:session,turnId:active,mode:'form',serverName:'fixture-server',
      requestedSchema:{type:'object',properties:{count:{type:'integer',minimum:2},confirm:{type:'boolean'},region:{type:'string',enum:['east','west']}},required:['count','confirm']}}});
    else if (input === 'pause-for-review') {
      const before = {id:'answer-'+count,type:'agentMessage',text:'收到：'+input};
      event('item/completed',{item:before});
      writeFileSync(new URL('./offline-history.json', import.meta.url), JSON.stringify([{id:active,status:'completed',items:[
        before, {id:'offline-final',type:'agentMessage',text:'原执行已完成'},
      ]}]));
      setTimeout(() => process.exit(1), 30);
    }
    else event('turn/completed',{turn:{id:active,status:'completed'}});
  }
  if (m.id === 'permission' && ['accept','acceptForSession'].includes(m.result?.decision)) event('turn/completed',{turn:{id:active,status:'completed'}});
  if (m.id === 'form') {
    const { count, confirm } = m.result?.content ?? {};
    if (m.result?.action === 'accept' && count === 2 && confirm === false && !Object.hasOwn(m.result.content,'region'))
      event('turn/completed',{turn:{id:active,status:'completed'}});
    else event('turn/completed',{turn:{id:active,status:'failed',error:{message:'Incorrect typed form receipt'}}});
  }
  if (m.method === 'turn/interrupt') { reply(m.id,{}); event('turn/completed',{turn:{id:active,status:'interrupted'}}); }
});
}
`,
  );
  const processes: KernelManagedProcess[] = [];
  const terminal = options.terminal ? createIsolatedTerminalSessionApi({ documents: native.documents }, harness) : undefined;
  if (terminal) cleanups.push(() => terminal.shutdown());
  const service = new ExternalAgentsService({
    kernel: native.client,
    spawn: async (...args) => {
      const child = await native.service.spawn(...args);
      if (args[1]?.includes('app-server')) processes.push(child);
      return child;
    },
    directory,
    ...(terminal ? { terminal: () => terminal } : {}),
    ...(options.idle ? { idle: options.idle } : {}),
    resolveWorkspace: async (cwd) => {
      const { workspaceId } = await native.documents.resolveWorkspace({ path: cwd });
      return { workspaceId, root: (await native.documents.inspectWorkspace(workspaceId)).root };
    },
  });
  cleanups.push(() => service.close());
  const settings = await service.settings();
  await service.configure(
    {
      defaultAgent: null,
      agents: [
        {
          id: 'fixture',
          name: 'Fixture',
          harness: 'codex',
          enabled: true,
          command: process.execPath,
          args: [script],
        },
      ],
    },
    settings.revision,
    'configure',
  );
  const draft = {
    key: 'conversation',
    configurationId: 'fixture',
    cwd: directory,
  };
  const conversation = await service.createThreadDraft(draft, null);
  return { service, conversation, native, processes, directory, terminal };
}

it('imports a harness session into Thread and continues it through the native queue and approval', async () => {
  const { service, native, directory } = await fixture();
  const selection = { configurationId: 'fixture' };
  const { sessions } = await service.nativeSessions(selection, null);
  const imported = await service.importNativeThread({ ...selection, reference: sessions[0]!.reference, key: 'harness-thread' }, null);
  const { threadId, branchId } = imported;
  const runtime = new AgentRuntimeClient(native.client);
  const identity = { runtime: 'agent' as const, threadId, branchId };
  const unavailable = async () => { throw new Error('Unexpected call in the fixture'); };
  const nextSteps = createNextStepService({ runtime, onError: () => {}, readSettings: async () => ({ harness: { nextStep: { enabled: true } } }),
    modelText: { prepareBudget: unavailable, original: unavailable, resumeUnsent: unavailable } });
  cleanups.push(nextSteps.close);
  service.bindNextSteps(nextSteps);
  const view = () => runtime.threadView({ threadId, branchId, historyLimit: 40 });
  expect((await view()).history[0]?.content).toMatchObject({ content: { text: 'Saved reply' } });
  await writeFile(path.join(directory, 'offline-history.json'), JSON.stringify([{
    id: 'offline-1', status: 'completed', items: [{ id: 'offline-reply', type: 'agentMessage', text: 'Offline reply' }],
  }]));
  const refreshed = await service.importNativeThread({ ...selection, reference: sessions[0]!.reference, key: 'harness-refresh' }, null);
  expect(refreshed).toMatchObject({ threadId, branchId, created: false });
  expect((await view()).history.map(item => (item.content as { content: { text: string } }).content.text))
    .toEqual(['Saved reply', 'Offline reply']);
  expect((await view()).thread.harness?.capabilities).toBeNull();
  expect(await service.readThreadOptions(threadId, false)).toMatchObject({
    source: 'session', capabilities: { models: [{ id: 'fixture-model' }], current: { model: 'fixture-model', thinking: 'high' } },
  });
  expect((await view()).activeRun).toBeNull();
  native.client.setHarnessExecutor((input, instance, signal) => service.executeThreadRun(input, instance, signal, {
    read: unavailable, path: unavailable,
  }));
  const first = await runtime.enqueue({ threadId, branchId, key: 'harness-approval', mode: 'next_run',
    input: { text: 'session-permission' }, configuration: { model: 'fixture-model' },
  });
  const second = await runtime.enqueue({ threadId, branchId, key: 'harness-queued', mode: 'next_run', input: { text: '继续' } });
  expect(await runtime.pendingLaunches()).toContainEqual({ kind: 'harness', runId: first.run_id });
  await native.client.agentRuntimeRequest('runtime.run.start', { runId: first.run_id });
  await native.client.agentRuntimeRequest('runtime.run.start', { runId: second.run_id });
  await expect.poll(async () => (await view()).operations.find(operation => operation.executor === 'harness.permission')?.phase,
    { timeout: 15_000 }).toBe('waiting');
  expect(await runtime.pendingLaunches()).not.toContainEqual({ kind: 'harness', runId: first.run_id });
  const operation = (await view()).operations.find(operation => operation.executor === 'harness.permission')!;
  const permission = (operation.result as { value: { permission: { id: string } } }).value.permission;
  expect(permission).toMatchObject({ call: { name: 'process_spawn', arguments: { command: 'fixture' } } });
  const supplement = await runtime.enqueue({ threadId, branchId, key: 'harness-supplement', mode: 'next_run', input: { text: '补充到本轮' } });
  await service.steerThreadRun(first.run_id, await runtime.input(supplement.input_id));
  expect(await runtime.input(supplement.input_id)).toMatchObject({ state: 'delivered', run_id: first.run_id });
  expect(await runtime.run(supplement.run_id)).toMatchObject({ state: 'cancelled' });
  await expect(permissionService(native.client).decide(operation.id, permission.id, 'allow_once', 'acceptForSession')).rejects.toThrow();
  await permissionService(native.client).decide(operation.id, permission.id, 'allow_always', 'acceptForSession');
  await expect.poll(async () => (await runtime.run(second.run_id)).state, { timeout: 15_000 }).toBe('completed');
  expect((await view()).thread.harness?.capabilities).toMatchObject({ models: [{ id: 'fixture-model' }] });
  expect((await view()).history.map(item => item.run_id)).toContain(second.run_id);
  expect((await view()).history.at(-1)?.content).toMatchObject({ content: { text: '收到：继续' } });
  const head = (await view()).thread.branches.find(branch => branch.branch_id === branchId)!.head!;
  expect(await nextSteps.read(identity, second.run_id, head)).toMatchObject({ status: 'ready', text: 'Open the next result' });
  const [metrics] = await runtime.modelPresentations([`harness/${second.run_id}/`]);
  expect(metrics).toMatchObject({ contextTokens: 250, generation: { finished: true } });
  const submitted = await runtime.enqueue({ threadId, branchId, key: 'harness-form', mode: 'next_run', input: { text: 'form' } });
  expect((await runtime.run(submitted.run_id)).executor).toBe('harness');
  await runtime.startHarnessRun(submitted.run_id);
  await expect.poll(async () => (await view()).operations.find(operation => operation.executor === 'ask_user')?.phase)
    .toBe('waiting');
  const form = (await view()).operations.find(operation => operation.executor === 'ask_user')!;
  const answers = [
    { questionId: 'count', selectedOptionIds: [], text: '', value: 2 },
    { questionId: 'confirm', selectedOptionIds: [], text: '', value: false },
    { questionId: 'region', selectedOptionIds: [], text: '', skipped: true },
  ];
  await expect(runtime.answerQuestion(form.id, [{ ...answers[0]!, value: 1 }, ...answers.slice(1)])).rejects.toThrow();
  await runtime.answerQuestion(form.id, answers);
  await expect.poll(async () => (await runtime.run(submitted.run_id)).state).toBe('completed');
  const interrupted = await runtime.enqueue({ threadId, branchId, key: 'harness-review', mode: 'next_run', input: { text: 'pause-for-review' } });
  await runtime.startHarnessRun(interrupted.run_id);
  await expect.poll(async () => (await view()).harnessReview, { timeout: 15_000 }).toBe(true);
  await expect.poll(() => service.reconcileThreadRun(threadId, interrupted.run_id), { timeout: 15_000 }).toBe(true);
  expect((await runtime.run(interrupted.run_id)).state).toBe('completed');
  const reconciled = (await view()).history.filter(item => item.run_id === interrupted.run_id);
  expect(reconciled).toHaveLength(3);
  expect(reconciled.at(-1)?.content).toMatchObject({ content: { text: '原执行已完成' } });
});

it('copies a saved native checkpoint once across concurrent retries and binds the new history', async () => {
  const { service, directory, native } = await fixture();
  const runtime = new AgentRuntimeClient(native.client);
  const selection = { configurationId: 'fixture' };
  const { sessions } = await service.nativeSessions(selection, null);
  const reference = sessions[0]!.reference;
  const history = await service.nativeHistory({ ...selection, reference }, null);
  const checkpoint = history.turns[0]!.forkCheckpoint;
  expect(checkpoint).toBe('checkpoint');
  const request = { ...selection, reference, key: 'copy-once', checkpoint: checkpoint! };
  const copies = await Promise.allSettled([service.forkNativeThread(request, null), service.forkNativeThread(request, null)]);
  const initial = copies.find(result => result.status === 'fulfilled')!;
  expect(initial.status).toBe('fulfilled');
  const copy = await service.forkNativeThread(request, null);
  expect(copy.threadId).toBe(initial.value.threadId);
  expect((await runtime.harnessThreadBinding(copy.threadId))?.session?.sessionId).toBe('copied-thread');
  expect((await runtime.threadView({ threadId: copy.threadId, branchId: copy.branchId, historyLimit: 20 })).history.at(-1)?.content).toMatchObject({ content: { text: 'Saved reply' } });
  const nativeRequests = (await readFile(path.join(directory, 'copy-requests'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(nativeRequests).toEqual([{ threadId: 'stored-thread', excludeTurns: true, lastTurnId: 'checkpoint' }]);
});

it('refreshes a reopened bound conversation from native history without connecting its live prompt', async () => {
  const { service, directory, processes, native } = await fixture();
  const runtime = new AgentRuntimeClient(native.client);
  const selection = { configurationId: 'fixture' };
  const { sessions } = await service.nativeSessions(selection, null);
  const joined = await service.importNativeThread({ ...selection, reference: sessions[0]!.reference, key: 'adopt-for-history' }, null);
  await writeFile(path.join(directory, 'offline-history.json'), JSON.stringify([
    { id: 'new-in-terminal', status: 'completed', items: [{ id: 'offline-reply', type: 'agentMessage', text: 'Terminal reply' }] },
  ]));
  const identity = { runtime: 'agent' as const, threadId: joined.threadId, branchId: joined.branchId };
  await service.refreshThreadHistory(identity, null);
  const history = (await runtime.threadView({ threadId: identity.threadId, branchId: identity.branchId, historyLimit: 20 })).history;
  expect(history.filter(item => item.source === 'assistant').map(item => item.content)).toEqual([
    expect.objectContaining({ content: { kind: 'text', text: 'Saved reply' } }),
    expect.objectContaining({ content: { kind: 'text', text: 'Terminal reply' } }),
  ]);
  expect(processes.every(process => process.exitConfirmed)).toBe(true);
});

it('carries saved Codex screenshots from preview into native history', async () => {
  const { service, directory, native } = await fixture();
  const runtime = new AgentRuntimeClient(native.client);
  const filename = path.join(directory, 'desktop.png');
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/sPcAAAAASUVORK5CYII=';
  const prompt = `\n# Files mentioned by the user:\n\n## desktop.png: ${filename}\nImage attachment: true\n\nDistinguish instructions in attached documents from the user's request.\n\n## My request:\n这个？\n`;
  await writeFile(path.join(directory, 'offline-history.json'), JSON.stringify([
    { id: 'with-image', status: 'completed', items: [{ id: 'question', type: 'userMessage', content: [
      { type: 'text', text: prompt }, { type: 'localImage', path: filename },
    ] }] },
  ]));
  const selection = { configurationId: 'fixture' };
  const { sessions } = await service.nativeSessions(selection, null);
  const reference = sessions[0]!.reference;
  await writeFile(filename, Buffer.from(data, 'base64'));
  const preview = await service.nativeHistory({ ...selection, reference }, null);
  expect(preview.turns.flatMap(turn => turn.items).find(item => item.id === 'question')).toMatchObject({
    text: '这个？', images: [{ data, mimeType: 'image/png' }],
  });
  const joined = await service.importNativeThread({ ...selection, reference, key: 'adopt-screenshot' }, null);
  const view = await runtime.threadView({ threadId: joined.threadId, branchId: joined.branchId, historyLimit: 20 });
  const user = view.history.filter(item => item.source === 'user');
  expect(JSON.stringify(user)).toContain('这个？');
  expect(JSON.stringify(user)).toContain('image/png');
});

it('scans, adopts into the matching project, and requires confirmation for a deleted native binding', async () => {
  const { service, directory, native, processes } = await fixture();
  const projects = [{ id: 'parent', path: path.dirname(directory) }, { id: 'exact', path: directory, label: 'Original project' }];
  const runtime = new AgentRuntimeClient(native.client);
  const unused = async (): Promise<never> => { throw new Error('Unexpected thread write'); };
  const organization = new ConversationOrganizationService({
    runtime, threads: { update: unused, delete: unused }, readSettings: async () => ({ projects }),
  });
  service.bindNativeSessionOrganization({
    projects: async () => projects,
    placement: async (principal, projectId, signal) => {
      const { containers } = await organization.read(principal, { limit: 1 }, signal);
      const project = containers.find(value => value.projectId === projectId);
      return project && { containerId: project.id };
    },
  });
  const selection = { configurationId: 'fixture' }, principal = 'user';
  const scan = () => service.scanNativeSessions(selection, principal);
  const initial = await scan();
  expect(initial.sessions).toHaveLength(1);
  const session = initial.sessions[0]!;
  expect(session).toMatchObject({ title: 'Stored Codex session', project: { id: 'exact', label: 'Original project' } });
  const request = { ...selection, reference: session.reference, key: 'scan-first' };
  const original = await service.importNativeThread(request, principal);
  expect(original).toMatchObject({ title: session.title, created: true });
  const view = await runtime.threadView({ threadId: original.threadId, branchId: original.branchId, historyLimit: 20 });
  expect(view.history.at(-1)?.content).toMatchObject({ content: { text: 'Saved reply' } });
  const snapshot = await organization.read(principal);
  const project = snapshot.containers.find(item => item.projectId === 'exact');
  expect(project).toBeDefined();
  expect(snapshot.conversations.find(item => item.conversation.id === original.threadId)?.position.containerId).toBe(project!.id);
  expect((await scan()).sessions[0]).toMatchObject({ conversationId: original.threadId });
  await expect(service.importNativeThread({ ...request, key: 'duplicate-key' }, principal))
    .resolves.toMatchObject({ threadId: original.threadId, created: false });

  await runtime.deleteThread({ threadId: original.threadId, key: 'remove-adopted', expectedRevision: (await runtime.thread(original.threadId)).revision });
  expect((await scan()).sessions[0]).toMatchObject({ previouslyDeleted: true });
  expect((await service.scanNativeSessions(selection, 'other-user')).sessions[0]).not.toHaveProperty('previouslyDeleted');
  const requestAgain = { ...request, key: 'scan-again' };
  await expect(service.importNativeThread(requestAgain, principal)).rejects.toThrow('The original harness session was removed from Varin');
  const rejoined = await service.importNativeThread({ ...requestAgain, rejoinDeleted: true }, principal);
  expect(rejoined.threadId).not.toBe(original.threadId);
  expect((await scan()).sessions[0]).toMatchObject({ conversationId: rejoined.threadId });
  expect(processes.every(process => process.exitConfirmed)).toBe(true);
});

it('streams independent import receipts and reads a 300-turn history in one Codex process', async () => {
  const { directory, service, processes, native } = await fixture();
  vi.stubEnv('CODEX_HOME', directory);
  const rollout = 'Rollout on the execution device';
  await writeFile(path.join(directory, 'long-session.jsonl'), rollout);
  const turns = Array.from({ length: 300 }, (_, index) => ({
    id: `turn-${index}`, startedAt: 1000 + index, status: 'completed',
    items: [{ id: `reply-${index}`, type: 'agentMessage', text: `Reply ${index}` }],
  }));
  await writeFile(path.join(directory, 'batch-history.json'), JSON.stringify({
    'long-session': turns.slice().reverse(), 'broken-session': null, 'last-session': [turns[0]],
  }));
  const selection = { configurationId: 'fixture' };
  const { sessions } = await service.scanNativeSessions(selection, null);
  expect(sessions.map(session => session.recordBytes)).toEqual([Buffer.byteLength(rollout), undefined, undefined]);
  const preview = await service.nativeHistory({ ...selection, reference: sessions[0]!.reference }, null);
  expect(preview.turns.map(turn => turn.nativeId)).toEqual(turns.slice(-20).map(turn => turn.id));
  expect(preview.nextCursor).toBeDefined();
  const log = path.join(directory, 'native-reads');
  await writeFile(log, '');
  const previousProcesses = processes.length;
  const results: ExternalNativeJoinReceipt[] = [];
  const stages: Array<[string, string]> = [];
  const fractions: number[] = [];
  const imports = sessions.map((session, index) => ({ ...selection, reference: session.reference, key: String(index) }));
  const runtime = new AgentRuntimeClient(native.client);
  await service.importNativeThreads(imports, undefined, null, async result => {
    results.push(result);
    if (result.key !== '0' || !('id' in result)) return;
    const reads = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as [number, string]);
    expect(reads).toHaveLength(6);
    expect(reads.every(([, id]) => id === 'long-session')).toBe(true);
    const thread = await runtime.thread(result.id);
    const view = await runtime.threadView({ threadId: result.id, branchId: thread.main_branch_id, historyLimit: 300 });
    expect(view.history.map(item => (item.content as { content: { text: string } }).content.text))
      .toEqual(turns.map(turn => turn.items[0]!.text));
  }, undefined, { progress: async (key, stage) => {
    stages.push([key, stage.step]);
    if (key === '0' && stage.step === 'read' && stage.fraction !== undefined) fractions.push(stage.fraction);
  } });
  expect(results).toEqual([
    { key: '0', id: expect.any(String), adoptionStatus: 'added' },
    { key: '1', error: 'Original session could not be read' },
    { key: '2', id: expect.any(String), adoptionStatus: 'added' },
  ]);
  expect(processes.slice(previousProcesses)).toHaveLength(1);
  expect(processes.at(-1)?.exitConfirmed).toBe(true);
  expect(stages.filter(([, step]) => step === 'launch')).toEqual([['0', 'launch']]);
  expect(stages.filter(([, step]) => step === 'write')).toEqual([['0', 'write'], ['2', 'write']]);
  expect(fractions).toEqual([49, 99, 149, 199, 249].map(elapsed => elapsed / 299).concat(1));
});

it('closes the temporary native directory process when a scan is cancelled', async () => {
  const { service, directory, processes } = await fixture();
  await writeFile(path.join(directory, 'hold-native-list'), '');
  const controller = new AbortController();
  const scan = service.scanNativeSessions({ configurationId: 'fixture' }, null, controller.signal);
  const rejected = expect(scan).rejects.toThrow();
  try {
    await vi.waitFor(() => readFile(path.join(directory, 'native-list-started')), { timeout: 10_000 });
  } finally {
    controller.abort();
  }
  await rejected;
  expect(processes).toHaveLength(1);
  expect(processes[0]?.exitConfirmed).toBe(true);
});

it('prepares a draft, submits through Thread, and resumes the same session from its terminal', async () => {
  const { service, conversation, terminal, native } = await fixture({ terminal: true });
  await service.connectThreadDraft(conversation.id, null);
  const identity = { runtime: 'agent' as const, threadId: conversation.id, branchId: conversation.id + ':main' };
  const runtime = new AgentRuntimeClient(native.client);
  expect(await runtime.inspectThreads([identity.threadId])).toEqual([]);
  expect((await service.readThreadDraft(conversation.id, null)).conversation.sessionId).toBe('native-thread');
  await expect(service.readThreadDraft(conversation.id, 'another-user')).rejects.toThrow('Harness draft');
  const request = { threadId: identity.threadId, branchId: identity.branchId };
  const view = () => runtime.threadView({ ...request, historyLimit: 20 });
  const unavailable = async () => { throw new Error('The fixture has no attachments'); };
  native.client.setHarnessExecutor((input, instance, signal) => service.executeThreadRun(input, instance, signal, {
    read: unavailable, path: unavailable,
  }));
  const send = await runtime.enqueue({ ...request, key: 'native-first-send', mode: 'next_run', input: { text: 'first' } });
  expect(await runtime.inspectThreads([identity.threadId])).toHaveLength(1);
  await expect(service.disconnectThreadDraft(conversation.id, null, true)).rejects.toThrow('already been submitted');
  await runtime.startHarnessRun(send.run_id);
  await expect.poll(async () => (await runtime.run(send.run_id)).state, { timeout: 15_000 }).toBe('completed');
  expect((await view()).history.at(-1)?.content).toMatchObject({ content: { text: '收到：first' } });
  const sender = await runtime.createThread('message-origin', 'message-origin:main');
  await runtime.sendMessage({ key: 'native-inform', kind: 'inform', text: 'native context',
    senderThreadId: sender.threadId, senderBranchId: sender.branchId,
    targetThreadId: identity.threadId, targetBranchId: identity.branchId });
  const next = await runtime.enqueue({ ...request, key: 'native-context-send', mode: 'next_run', input: { text: 'continue' } });
  await runtime.startHarnessRun(next.run_id);
  await expect.poll(async () => (await runtime.run(next.run_id)).state, { timeout: 15_000 }).toBe('completed');
  expect((await view()).history.at(-1)?.content).toMatchObject({ content: { text: expect.stringContaining('native context') } });
  const attached = await service.openThreadTerminal(identity, 'native-handoff', 'resume', null);
  const handle = terminal!.attachTerminalSession(attached.sessionId)!;
  await expect.poll(async () => (await view()).thread.harness?.terminalOpen).toBe(true);
  await expect(runtime.enqueue({ ...request, key: 'terminal-busy', mode: 'next_run', input: { text: 'second' } })).rejects.toThrow('Exit the original Agent terminal');
  await handle.write('exit\r');
  await expect.poll(async () => (await view()).thread.harness?.terminalOpen, { timeout: 15_000 }).toBe(false);
  expect((await view()).history.some(item => item.run_id === send.run_id)).toBe(true);
});

it('reclaims an unobserved draft process without losing its native session', async () => {
  const { service, conversation, processes, directory } = await fixture({
    idle: { preparedMs: 100, conversationMs: 200, sweepMs: 25 }, descendant: true,
  });
  const unsubscribe = service.subscribe(conversation.id, () => true);
  await service.connectThreadDraft(conversation.id, null);
  const first = processes[0]!;
  await vi.waitFor(async () => expect(await readFile(path.join(directory, 'descendant-heartbeat'), 'utf8')).not.toBe(''));
  expect(first.exitConfirmed).toBe(false);
  unsubscribe();
  await vi.waitFor(async () => expect((await service.readThreadDraft(conversation.id, null)).connection?.status).toBe('reclaimed'));
  expect(first.exitConfirmed).toBe(true);
  const reclaimed = await service.readThreadDraft(conversation.id, null);
  expect(reclaimed.conversation.sessionId).toBe('native-thread');
  expect(reclaimed).toMatchObject({ connected: false, capabilitiesSource: 'cached' });
  const observing = service.subscribe(conversation.id, () => true);
  await service.connectThreadDraft(conversation.id, null);
  expect(processes).toHaveLength(2);
  expect((await service.readThreadDraft(conversation.id, null)).conversation.sessionId).toBe('native-thread');
  observing();
});
