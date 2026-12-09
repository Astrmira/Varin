import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { kernel } from './invariant.test-helper.js';

test('a stale editor save cannot overwrite the newer file on disk', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'varin-save-'));
  const { client: host } = kernel(path.join(root, 'storage'));
  try {
    const workspace = path.join(root, 'work');
    await fs.mkdir(workspace);
    const file = path.join(workspace, 'notes.txt');
    await fs.writeFile(file, 'original\n');
    const workspaceId = 'workspace';
    const actor = host.scoped(await host.issueGrant({ grantId: 'writer', owningWorkspace: workspaceId, executionWorkspace: workspaceId,
      capabilities: ['storage.read', 'storage.write'], pathScopes: [''] }));
    const { rootId } = await actor.fileRootRegister({ workspaceId, executionWorkspaceId: workspaceId, canonicalRoot: workspace });
    const target = { workspaceId, rootId, path: 'notes.txt', leaseId: 'edit' };
    const revision = `d1_${createHash('sha256').update('original\n').digest('base64url')}`;
    await actor.fileLeaseAcquire({ workspaceId, rootId, leaseId: 'edit', resources: [{ path: target.path, scope: 'exact' }] });
    const save = { ...target, expectedRevision: revision, content: 'first edit\n', targetFormat: { encoding: 'utf-8' } };
    assert.equal((await actor.fileWriteText({ ...save, operationId: 'first' })).status, 'applied');
    assert.equal(await fs.readFile(file, 'utf8'), 'first edit\n');
    assert.equal((await actor.fileWriteText({ ...save, operationId: 'stale', content: 'stale edit\n' })).status, 'conflict');
    assert.equal(await fs.readFile(file, 'utf8'), 'first edit\n');
  } finally {
    await host.close();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
