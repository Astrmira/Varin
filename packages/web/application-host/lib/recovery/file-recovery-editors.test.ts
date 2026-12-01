import { expect, it, vi } from 'vitest';
import { realpath } from 'node:fs/promises';
import type { KernelFileResourceBackend } from '../kernel/file-resource-backend.js';
import { restoreFilesWithEditors, type RecoveryEditors } from './file-recovery-editors.js';

it('takes a fresh draft barrier for the pending paths of the original restore', async () => {
  const root = await realpath('.');
  const barrier = { settle: vi.fn(), release: vi.fn() };
  const beginDirtyStateBarrier = vi.fn(async () => barrier);
  const documents = {
    listWorkspaceRegistrations: async () => [{ workspaceId: 'editors', canonicalPath: root, kind: 'directory' }],
    beginDirtyStateBarrier,
    inspectDirtyBuffers: async () => [{ resources: [{ resource: { resourceId: 'pending.txt' } }] }],
    invalidateRestoredFile: vi.fn(),
  } as unknown as RecoveryEditors;
  const recoveryFiles = vi.fn<KernelFileResourceBackend['recoveryFiles']>()
    .mockResolvedValueOnce({ resumable: true, files: [
      { path: 'done.txt', status: 'applied' }, { path: 'pending.txt', status: 'pending' },
    ] })
    .mockResolvedValueOnce({ status: 'pending', appliedPaths: ['done.txt'] });
  const identity = { authorityId: 'kernel', workspaceId: 'workspace', canonicalRoot: root, filesystemProfile: process.platform };
  const command = { operationId: 'original', threadId: 'thread', arguments: {} };
  await restoreFilesWithEditors(documents, { recoveryFiles } as unknown as KernelFileResourceBackend, identity, command);

  expect(recoveryFiles.mock.calls[0]?.[2].arguments).toEqual({ operation: 'original' });
  expect(beginDirtyStateBarrier).toHaveBeenCalledWith('editors', ['pending.txt'], expect.anything());
  expect(recoveryFiles.mock.calls[1]?.[2]).toEqual({
    ...command,
    arguments: { blockedPaths: { 'pending.txt': expect.stringContaining('unsaved') } },
  });
  expect(documents.invalidateRestoredFile).not.toHaveBeenCalled();
  expect(barrier.release).toHaveBeenCalledTimes(1);
});
