import { afterEach, expect, it, vi } from 'vitest';
import type { ThreadIdentity, ThreadPreparedSource, ThreadsAPI } from '@varin/application-client';
import { useThreadDraftStore } from '@/stores/useThreadDraftStore';
import { acknowledgeDirectoryImports, addDirectoryImport, prepareDirectoryImports, removeDirectoryImport } from './directoryImports';

const transport = vi.hoisted(() => ({ request: vi.fn(), uploadDirectoryBatch: vi.fn() }));
vi.mock(import('@varin/application-client'), async original => {
  const client = await original();
  return { ...client, createResourceFilesHttpAPI: () => ({ ...client.createResourceFilesHttpAPI(), ...transport }) };
});

const key = 'directory-import-draft';
const identity: ThreadIdentity = { runtime: 'agent', threadId: 'thread', branchId: 'branch' };
const target: ThreadPreparedSource = {
  path: '/work',
  source: { mode: 'live_root', resourceOwner: { kind: 'local' }, workspaceId: 'work', executionWorkspaceId: 'work',
    liveRoot: { canonicalRoot: '/work', hostId: 'host', rootId: 'root' }, tools: [] },
};

afterEach(() => {
  const imports = useThreadDraftStore.getState().drafts[key]?.directoryImports;
  acknowledgeDirectoryImports(key, imports?.map(job => job.id));
  useThreadDraftStore.getState().remove(key);
  vi.resetAllMocks();
});

function folder(pages: string[][]): FileSystemDirectoryEntry {
  return {
    name: 'reports',
    createReader() {
      let page = 0;
      return { readEntries(accept: (entries: unknown[]) => void) {
        accept((pages[page++] ?? []).map(name => ({
          name, isFile: true,
          file: (done: (file: File) => void) => done(new File([name], name)),
        })));
      } };
    },
  } as FileSystemDirectoryEntry;
}

it('keeps the draft after an interrupted batch and only publishes its directory after resuming', async () => {
  const directoryImportTarget = vi.fn(async () => target);
  const api = { sources: { directoryImportTarget } } as unknown as ThreadsAPI;
  addDirectoryImport(key, folder([['complete.txt'], ['remaining.txt']]));
  const items = () => useThreadDraftStore.getState().drafts[key]?.directoryImports ?? [];
  await vi.waitFor(() => expect(items()[0]?.status).toBe('selected'));
  const id = items()[0].id;
  transport.uploadDirectoryBatch.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Connection interrupted'));
  await expect(prepareDirectoryImports(api, key, identity, [id], undefined, 'Review this')).rejects.toThrow('Connection interrupted');
  expect(items()[0]).toMatchObject({ status: 'failed', count: 2, sentCount: 1 });
  expect(transport.request.mock.calls.filter(([input]) => input.command.kind === 'rename')).toHaveLength(0);

  const resumed = await prepareDirectoryImports(api, key, identity, [id], undefined, 'Review this');
  const publishedPath = `.varin/imports/${id}/reports`;
  expect(transport.uploadDirectoryBatch.mock.calls.map(([, , , batch]) => batch[0].path))
    .toEqual(['complete.txt', 'remaining.txt', 'remaining.txt']);
  expect(transport.request).toHaveBeenLastCalledWith(expect.objectContaining({ command: expect.objectContaining({ kind: 'rename', destination: publishedPath }) }), expect.any(AbortSignal));
  expect(resumed).toEqual({
    text: 'Review this\n@reports', source: target,
    references: [{ kind: 'directory', path: publishedPath, start: 12, end: 20 }],
  });
  expect(items()[0]?.status).toBe('ready');
  acknowledgeDirectoryImports(key, [id]);
  expect(items()).toEqual([]);
});

it('cancels an unfinished folder without publishing it or dropping other composer input', async () => {
  const api = { sources: { directoryImportTarget: async () => target } } as unknown as ThreadsAPI;
  const current = () => useThreadDraftStore.getState().drafts[key];
  useThreadDraftStore.getState().patch(key, { text: 'Keep my draft' });
  addDirectoryImport(key, folder([['document.txt']]));
  await vi.waitFor(() => expect(current()?.directoryImports?.[0]?.status).toBe('selected'));
  const id = current().directoryImports![0].id;
  transport.uploadDirectoryBatch.mockImplementation((_location, _stage, _id, _entries, signal: AbortSignal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));

  const sending = prepareDirectoryImports(api, key, identity, [id], undefined, current().text).catch(error => error);
  await vi.waitFor(() => expect(transport.uploadDirectoryBatch).toHaveBeenCalledOnce());
  await removeDirectoryImport(key, id);
  await expect(sending).resolves.toMatchObject({ name: 'AbortError' });
  expect(transport.request.mock.calls.map(([input]) => [input.command.kind, input.command.path]))
    .toEqual([['mkdir', `.varin-import-${id}`], ['remove', `.varin-import-${id}`]]);
  expect(current()).toMatchObject({ text: 'Keep my draft', directoryImports: [] });
});
