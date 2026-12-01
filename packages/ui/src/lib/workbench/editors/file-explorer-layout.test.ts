import { afterEach, expect, test, vi } from 'vitest';
import { getRuntimeKey, switchRuntimeEndpoint } from '@varin/application-client';
import { fileExplorerLayoutStore, getFileExplorerLayout } from './file-explorer-layout';

afterEach(() => { vi.unstubAllGlobals(); });

test('restores old layouts and consumes legacy tabs once', async () => {
  const worker = getRuntimeKey();
  const source = JSON.stringify(['host', '/repo']);
  const persisted = { runtimeSnapshots: { [worker]: { byRoot: {
    '/repo/': { expandedPaths: ['/repo/src', '/other'], openPaths: ['/repo/a.ts'], selectedPath: '/repo/a.ts' },
    [source]: { sourceRoot: '/repo/', expandedPaths: ['/repo/scoped'] },
  } } } };
  vi.spyOn(fileExplorerLayoutStore.persist.getOptions().storage!, 'getItem').mockImplementationOnce(
    () => ({ state: persisted as unknown as ReturnType<typeof fileExplorerLayoutStore.getState>, version: 0 }),
  );
  await fileExplorerLayoutStore.persist.rehydrate();
  const layout = getFileExplorerLayout();
  expect(layout.expandedPaths('/repo')).toEqual(['/repo/src']);
  expect(layout.expandedPaths(source)).toEqual(['/repo/scoped']);
  expect(layout.consumeLegacyEditorTabs('/repo')).toEqual({ openPaths: ['/repo/a.ts'], selectedPath: '/repo/a.ts' });
  expect(layout.consumeLegacyEditorTabs('/repo')).toEqual({ openPaths: [], selectedPath: null });
  expect(layout.expandedPaths('/repo')).toEqual(['/repo/src']);
});

test('late actions from a retired connection cannot change another Host or a new connection to the same Host', () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  const endpoint = (runtimeKey: string) => switchRuntimeEndpoint({ apiBaseUrl: '', runtimeKey });
  const source = JSON.stringify(['resource-owner', 'C:/Repo']);
  endpoint('explorer-a');
  const original = getFileExplorerLayout();
  original.toggleExpandedPath('C:\\Repo', 'C:\\Repo\\src', source);
  endpoint('explorer-b');
  const other = getFileExplorerLayout();
  other.toggleExpandedPath('C:\\Repo', 'C:\\Repo\\other', source);
  original.renameExpandedPathsByPrefix('C:/Repo', 'C:/Repo/src', 'C:/Repo/stale', source);
  expect(other.expandedPaths(source)).toEqual(['C:/Repo/other']);
  endpoint('explorer-a');
  original.collapseAllExpandedPaths('C:/Repo', source);
  expect(getFileExplorerLayout().expandedPaths(source)).toEqual(['C:/Repo/src']);
});
