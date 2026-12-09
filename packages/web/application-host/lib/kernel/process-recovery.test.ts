import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { kernel, until } from './invariant.test-helper.js';

test('Kernel recovery settles an interrupted command without launching it again', { timeout: 35_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'varin-process-recovery-'));
  const workspace = path.join(root, 'work');
  const storage = path.join(root, 'storage');
  const first = kernel(storage);
  const reopened = kernel(storage);
  const workspaceId = 'workspace';
  const scope = { owningWorkspace: workspaceId, executionWorkspace: workspaceId, pathScopes: [''],
    capabilities: ['storage.read', 'storage.write', 'process', 'process.maintenance'] };
  try {
    await fs.mkdir(path.join(workspace, 'command'), { recursive: true });
    const actor = first.client.scoped(await first.client.issueGrant({ ...scope, grantId: 'original' }));
    const { rootId } = await actor.fileRootRegister({ workspaceId, executionWorkspaceId: workspaceId, canonicalRoot: workspace });
    const marker = path.join(workspace, 'command', 'executions.txt');
    const processId = 'once';
    const env = Object.entries(process.env).flatMap(([name, value]) => value === undefined ? [] : [{ name, value }]);
    await actor.processSpawn({ workspaceId, rootId, processId, cwd: 'command', mode: 'pipe', command: process.execPath, env,
      args: ['-e', 'require("node:fs").appendFileSync("executions.txt", "once\\n"); setInterval(() => {}, 1000)'] });
    await until(() => fs.readFile(marker, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    }), value => value.length > 0);
    const exited = once(first.child(), 'exit');
    first.child().kill('SIGKILL');
    await exited;
    const maintenance = reopened.client.scoped(await reopened.client.issueGrant({ ...scope, grantId: 'maintenance' }));
    await until(() => maintenance.processInspect({ workspaceId, processId }), value => value.writerActive === false);
    assert.equal(await fs.readFile(marker, 'utf8'), 'once\n');
  } finally {
    await Promise.all([first.client.close(), reopened.client.close()]);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
