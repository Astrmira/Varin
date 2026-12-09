import { DatabaseSync } from 'node:sqlite';
import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { kernel, until } from './invariant.test-helper.js';
import { AgentRuntimeClient } from './agent-runtime-client.js';

function sql(filename: string, statement: string) {
  const database = new DatabaseSync(filename);
  try { database.exec(statement); } finally { database.close(); }
}
function tool(response: ServerResponse, name: string, args: unknown, serial: number) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`data: ${JSON.stringify({ type: 'response.completed', response: { output: [{ id: `item-${serial}`, type: 'function_call', call_id: `call-${serial}`, name, arguments: JSON.stringify(args) }] } })}\n\n`);
}

test('a journaled file write is settled after Kernel loss without repeating it', { timeout: 40_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'varin-journal-recovery-'));
  const catalog = path.join(root, 'agent-runtime/conversation.sqlite');
  const first = kernel(root);
  const reopened = kernel(root);
  const sourceRegistration = async (id: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    assert.equal(id, 'workspace');
  };
  const runtime = (host: typeof first.client) => new AgentRuntimeClient(host, undefined, undefined, undefined, undefined, undefined, sourceRegistration);
  const runtimeClient = runtime(first.client);
  let providerError: unknown;
  let turn = 0;
  const observed: unknown[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(Buffer.from(chunk)));
    request.on('end', () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as { input: Array<Record<string, unknown>> };
        const last = body.input.findLast(item => item.type === 'function_call_output');
        if (last) {
          const text = (last.output as { text: string }[])[0]?.text;
          assert(text);
          observed.push(JSON.parse(text));
        }
        turn++;
        if (turn === 1) tool(response, 'file_read', { path: 'source.txt' }, turn);
        else if (turn === 2) {
          const read = observed.at(-1) as { content: { ref: string } };
          tool(response, 'file_write', { ref: read.content.ref, content: 'written exactly once\n' }, turn);
        } else {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.end(`data: ${JSON.stringify({ type: 'response.completed', response: { output: [{ id: 'final-answer', type: 'message', content: [{ type: 'output_text', text: 'recovered' }] }] } })}\n\n`);
        }
      } catch (error) {
        providerError = error;
        if (!response.headersSent) response.writeHead(500);
        response.end();
      }
    });
  });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing local address');
    await first.client.start();
    const actor = first.client.scoped(await first.client.issueGrant({ grantId: 'source-owner', owningWorkspace: 'workspace', executionWorkspace: 'workspace', capabilities: ['storage.read', 'storage.write'], pathScopes: [''] }));
    const bytes = Buffer.from('before\n');
    const blob = await actor.putBlob(bytes, 'source-blob');
    await actor.createBranch({ operationId: 'create-source', branchId: 'source', workspaceId: 'workspace', draftBasePaths: [], captureScopes: [], entries: [{ path: 'source.txt', state: { kind: 'regular-file', objectHash: blob.hash, byteLength: bytes.length, mode: 0o644 }, ownerId: blob.ownerId }] });
    const branch = await actor.readBranch({ branchId: 'source' });
    const published = await actor.publishBranch({ operationId: 'publish-source', branchId: 'source', expectedRoot: branch.root, expectedWriteRevision: branch.writeRevision });
    await runtimeClient.createThread('thread', 'conversation');
    // Install the fault before submitting work. Creating schema from a model
    // callback races the live Catalog writer and can fail before fault injection.
    sql(catalog, "CREATE TRIGGER lose_native_receipt BEFORE UPDATE OF receipt ON tool_calls WHEN NEW.call_id='call-2' AND NEW.receipt IS NOT NULL BEGIN SELECT RAISE(ABORT,'lost receipt'); END;");
    const run = await runtimeClient.submit({ key: 'input', threadId: 'thread', branchId: 'conversation', expectedHead: null, input: { text: 'write selected file' }, configuration: { providerFamily: 'openai-responses', model: 'fixture', endpoint: `http://127.0.0.1:${address.port}/responses`, allowAnonymous: true, configurationGeneration: 1, maxOutputTokens: 32 } });
    await runtimeClient.startFromSource({ runId: run.run_id, resourceOwner: { kind: 'local' as const }, workspaceId: 'workspace', executionWorkspaceId: 'workspace', branchId: 'source', revision: Number(published.revision), mode: 'materialized', tools: ['file_read', 'file_write'] });
    await until(async () => (await runtimeClient.run(run.run_id)).state, state => state === 'waiting');
    assert.ifError(providerError);
    const paths = await fs.readdir(path.join(root, 'managed/runs'));
    const materializedFile = path.join(root, 'managed/runs', paths[0]!, 'source.txt');
    assert.equal(await fs.readFile(materializedFile, 'utf8'), 'written exactly once\n');
    const before = await fs.stat(materializedFile, { bigint: true });
    const exited = once(first.child(), 'exit');
    first.child().kill('SIGKILL');
    await exited;
    sql(catalog, 'DROP TRIGGER lose_native_receipt;');
    const recovered = runtime(reopened.client);
    await recovered.rebindLaunch(run.run_id);
    await until(async () => (await recovered.run(run.run_id)).state, state => state === 'completed');
    assert.ifError(providerError);
    assert.partialDeepStrictEqual(observed.at(-1), { outcome: 'succeeded', effect: 'confirmed' });
    assert.equal(await fs.readFile(materializedFile, 'utf8'), 'written exactly once\n');
    assert.equal((await fs.stat(materializedFile, { bigint: true })).mtimeNs, before.mtimeNs);
    const results = (await recovered.history('conversation')).filter(item => JSON.stringify(item.content).includes('call-2') && item.source === 'tool');
    assert.equal(results.length, 1);
  } finally {
    await Promise.all([first.client.close(), reopened.client.close()]);
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(root, { recursive: true, force: true });
  }
});
