import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { ThreadIdentity, ThreadSnapshot } from '@varin/application-client';
import { createRemoteClientAuthRuntime } from '../client-auth/remote-clients.js';
import { kernelPath, repository, until } from './invariant.test-helper.js';

test('HTTP routes protect another principal’s conversation and its registered resources', { timeout: 60_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'varin-route-isolation-'));
  const data = path.join(root, 'data');
  const workspace = path.join(root, 'workspace');
  const outside = path.join(root, 'outside');
  await Promise.all([fs.mkdir(data), fs.mkdir(workspace), fs.mkdir(outside)]);
  const provider = createServer((request, response) => {
    request.resume().on('end', () => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const call = { index: 0, id: 'question', type: 'function', function: {
        name: 'ask_user', arguments: JSON.stringify({ questions: [{ id: 'confirm', question: 'Proceed?' }] }),
      } };
      response.end(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`);
    });
  }).listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  assert(address && typeof address === 'object');
  for (const name of Object.keys(process.env)) if (name.startsWith('VARIN_')) delete process.env[name];
  Object.assign(process.env, { VARIN_DATA_DIR: data, VARIN_KERNEL_PATH: kernelPath,
    VARIN_WORKSPACE_ROOT: workspace, VARIN_WORKSPACE_LOCKDOWN: 'true', VARIN_UI_PASSWORD: 'http-fixture' });
  await fs.writeFile(path.join(data, 'ui-principals.json'), JSON.stringify({ version: 1, ownerId: 'alice',
    principals: [{ id: 'alice', disabled: false }, { id: 'bob', disabled: false }] }));
  await fs.writeFile(path.join(data, 'models.json'), JSON.stringify({ channels: [{ id: 'fixture', name: 'Fixture', enabled: true,
    type: 'openai-compatible', baseUrl: `http://127.0.0.1:${address.port}/v1`, authentication: { kind: 'none' }, parameters: {},
    models: [{ id: 'local', name: 'Local', enabled: true, operations: ['chat'] }],
  }] }));
  await fs.writeFile(path.join(data, 'agent-settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'local' }));
  const clients = createRemoteClientAuthRuntime({ crypto, fsPromises: fs, path, storePath: path.join(data, 'remote-clients.json') });
  const { token: alice } = await clients.createClient({ principalId: 'alice', allowedDirectories: [workspace] });
  const { token: bob } = await clients.createClient({ principalId: 'bob', allowedDirectories: [workspace] });
  await clients.dispose();
  const entry = pathToFileURL(path.join(repository, 'packages/web/server/index.js')).href;
  const { startWebUiServer } = await import(entry) as typeof import('../../index.js');
  const host = await startWebUiServer({ host: '127.0.0.1', port: 0 });
  try {
    const request = (route: string, token: string, body?: unknown, method = 'POST') => fetch(`http://127.0.0.1:${host.getPort()}${route}`, {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const post = (route: string, token: string, body: unknown) => request(`/api/threads/${route}`, token, body);
    const own = async <T>(route: string, body: unknown, token = alice): Promise<T> => {
      const response = await post(route, token, body);
      const result = await response.json();
      assert.equal(response.status, 200, `${route}: ${JSON.stringify(result)}`);
      return result as T;
    };
    const { threadId, branchId } = await own<ThreadIdentity>('create', { key: 'protected-conversation' });
    const identity = { runtime: 'agent', threadId, branchId };
    await own('snapshot', identity);
    await own('submit', { ...identity, key: 'run', text: 'A protected prompt', expectedHead: null,
      model: { providerId: 'fixture', modelId: 'local', thinkingLevel: 'off' } });
    const snapshot = await until(() => own<ThreadSnapshot>('snapshot', identity),
      value => value.operations.some(operation => operation.executor === 'ask_user'));
    const runId = snapshot.activeRun?.id;
    const operationId = snapshot.operations.find(operation => operation.executor === 'ask_user')?.id;
    assert(runId && operationId);
    await own('enqueue', { ...identity, key: 'queued', mode: 'next_run', text: 'Protected follow-up' });
    const queued = await until(() => own<ThreadSnapshot>('snapshot', identity), value => value.inputs.length > 0);
    const inputId = queued.inputs[0]?.id;
    assert(inputId);

    const layers = host.expressApp.router.stack as unknown as Array<{ route?: { path: string; methods: { post?: boolean } } }>;
    const routes = layers.flatMap(({ route }) =>
      route?.methods.post && route.path.startsWith('/api/threads/') ? [route.path.slice('/api/threads/'.length)] : []);
    const collectionRoutes = new Set(['create', 'list', 'models', 'attention', 'events', 'observe/interests', 'source/draft-files', 'resources/draft-skills']);
    const denials: string[] = [];
    const deny = async (route: string, body: unknown) => {
      const result = await post(route, bob, body);
      if (result.status !== 403) denials.push(`${route}: ${result.status} ${await result.text()}`);
    };
    for (const route of routes) {
      if (collectionRoutes.has(route) || route === 'attachments/upload') continue;
      const body: Record<string, unknown> = { ...identity };
      if (['update', 'delete', 'read'].includes(route)) delete body.branchId;
      if (route === 'inspectMany') { await deny(route, { threadIds: [threadId] }); continue; }
      if (route === 'run' || route.startsWith('run/')) { await deny(route, { runId }); continue; }
      if (route === 'operation' || route.startsWith('operation/')) { await deny(route, { operationId }); continue; }
      if (route.startsWith('input/')) { await deny(route, { inputId }); continue; }
      if (route === 'child/dispatch') Object.assign(body, { runId, key: 'dispatch', expectedHead: null, text: 'fixture', model: 'local', projectId: null, workMode: 'shared' });
      if (route === 'computer/stop') body.runId = runId;
      if (route === 'computer/decide') Object.assign(body, { requestId: 'request', expectedRevision: 1, decision: 'grant', key: 'decision' });
      await deny(route, body);
    }
    assert(routes.includes('snapshot') && routes.includes('submit'));
    const query = new URLSearchParams({ ...identity, ref: 'attachment:missing' });
    for (const route of ['/api/threads/attachments/read', '/api/threads/attachments/preview', '/api/interactive-ui/view/observe']) {
      assert.equal((await request(`${route}?${query}`, bob, undefined, 'GET')).status, 403, route);
    }
    const upload = await fetch(`http://127.0.0.1:${host.getPort()}/api/threads/attachments/upload?${query}`, {
      method: 'POST', headers: { Authorization: `Bearer ${bob}`, 'Content-Type': 'application/octet-stream' }, body: 'payload',
    });
    assert.equal(upload.status, 403);

    const other = await own<ThreadIdentity>('create', { key: 'other-conversation' }, bob);
    const ownedByBob = { runtime: 'agent', threadId: other.threadId, branchId: other.branchId };
    for (const [route, fields] of [
      ['messages/send', { request: { targetThreadId: threadId } }],
      ['messages/exchanges/control', { request: { operationId } }],
      ['family/read', { request: { threadId: other.threadId, runId } }],
      ['media/read', { holder: { kind: 'input', inputId } }],
      ['submit', { references: [{ kind: 'thread', threadId }] }],
    ] as const) {
      await deny(route, { ...ownedByBob, ...fields });
    }
    assert.deepEqual(denials, []);

    const alias = path.join(workspace, 'outside-link');
    await fs.symlink(outside, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const resolve = (directory: string) => request('/api/documents/workspace/resolve', alice, { path: directory });
    assert.equal((await resolve(workspace)).status, 200);
    for (const directory of [outside, alias]) {
      assert.equal((await resolve(directory)).status, 403, directory);
    }
  } finally {
    provider.closeAllConnections();
    provider.close();
    await host.stop({ exitProcess: false });
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
