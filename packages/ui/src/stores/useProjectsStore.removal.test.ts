import { beforeEach, expect, test, vi } from 'vitest';
import { switchRuntimeEndpoint } from '@varin/application-client';
const f = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn(), read: vi.fn(), project: vi.fn(), home: vi.fn(), calls: [] as string[] }));
vi.mock('@/lib/persistence', () => ({ fetchWebSettings: f.load, updateDesktopSettings: f.save }));
vi.mock('@/lib/runtime-api/registry', () => ({ getRegisteredRuntimeAPIs: () => ({ conversationOrganization: { read: f.read, project: f.project } }) }));
vi.mock('./useDirectoryStore', () => ({ useDirectoryStore: { getState: () => ({ homeDirectory: '', goHome: f.home, setDirectory: vi.fn() }) } }));
import { useProjectsStore } from './useProjectsStore';
beforeEach(() => {
  vi.clearAllMocks(); f.calls = [];
  f.read.mockResolvedValue({ rootRevision: 3, containers: [{ id: 'project-node', projectId: 'project', parentId: null, revision: 4, childrenRevision: 5 }] });
  f.save.mockImplementation(async () => { f.calls.push('settings'); return true; });
  f.project.mockImplementation(async () => { f.calls.push('catalog'); return { registered: false, navigation: 'completed' }; });
  useProjectsStore.setState({ projects: [{ id: 'project', path: '/project' }], activeProjectId: null, manualProjectOrder: [] });
});
test('project removal commits the original Settings owner before dissolving navigation, never deleting files', async () => {
  await useProjectsStore.getState().removeProject('project');
  expect(f.calls).toEqual(['settings', 'catalog']);
  expect(useProjectsStore.getState().projects).toEqual([]);
  expect(f.project.mock.calls[0]![0]).toMatchObject({ projectId: 'project', command: { operation: { action: 'dissolve', id: 'project-node', expectedRevision: 4 } } });
});
test('unconfirmed Settings removal leaves the visible project and never claims navigation success', async () => {
  f.save.mockResolvedValue(false);
  await expect(useProjectsStore.getState().removeProject('project')).rejects.toThrow('outcome is unknown');
  expect(useProjectsStore.getState().projects).toHaveLength(1);
  expect(f.project).not.toHaveBeenCalled();
});
test('partial removal retains the Catalog command for retry without recreating the removed registration', async () => {
  f.project.mockResolvedValueOnce({ registered: false, navigation: 'pending', failure: { code: 'unavailable', message: 'offline' } });
  await expect(useProjectsStore.getState().removeProject('project')).rejects.toThrow('navigation cleanup is pending');
  expect(useProjectsStore.getState().projects).toEqual([]);
  const command = f.project.mock.calls[0]![0].command;
  await useProjectsStore.getState().removeProject('project');
  expect(f.project.mock.calls[1]![0].command).toBe(command);
  expect(useProjectsStore.getState().projects).toEqual([]);
});

test('an old project removal stops before the settings write after a same-address reconnect', async () => {
  const previousFetch = globalThis.fetch;
  const mintUrlToken = vi.fn<typeof fetch>(async () => new Response(null, { status: 404 }));
  globalThis.fetch = mintUrlToken;
  try {
    switchRuntimeEndpoint({ apiBaseUrl: 'http://host.test', runtimeKey: 'first' });
    useProjectsStore.setState({ projects: [{ id: 'project', path: '/first' }] });
    const original = useProjectsStore.getState();
    let answer!: (snapshot: { rootRevision: number; containers: [] }) => void;
    f.read.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
    const pending = original.removeProject('project');
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });

    switchRuntimeEndpoint({ apiBaseUrl: 'http://host.test', runtimeKey: 'second' });
    expect(useProjectsStore.getState().projects).toEqual([]);
    answer({ rootRevision: 0, containers: [] });
    await rejected;
    original.synchronizeFromSettings({ projects: [] });
    expect(f.save).not.toHaveBeenCalled();
    expect(f.project).not.toHaveBeenCalled();
    f.load.mockResolvedValueOnce({ projects: [{ id: 'project', path: '/second' }] });
    const source = { resourceOwner: { kind: 'managed_host' as const, hostId: 'source', connectionId: 'pair', endpointIdentity: 'endpoint' }, workspaceId: 'workspace' };
    await useProjectsStore.getState().addProject('/new', { id: 'new', source });
    expect(f.save).toHaveBeenCalledWith(expect.objectContaining({
      projects: [expect.objectContaining({ id: 'project', path: '/second' }), expect.objectContaining({ id: 'new', path: '/new' })],
    }));
    for (const [url, options] of mintUrlToken.mock.calls) {
      expect(url).toBe('http://host.test/auth/url-token');
      expect(options?.method).toBe('POST');
    }
  } finally {
    globalThis.fetch = previousFetch;
  }
});
