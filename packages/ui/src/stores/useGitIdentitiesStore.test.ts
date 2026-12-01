import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { switchRuntimeEndpoint, type GitIdentityProfile, type RuntimeAPIs } from '@varin/application-client';
import { getRegisteredRuntimeAPIs } from '@/lib/runtime-api/registry';
import { getGitIdentitiesStore } from './useGitIdentitiesStore';

vi.mock('@/lib/runtime-api/registry', () => ({ getRegisteredRuntimeAPIs: vi.fn() }));
vi.mock('@/lib/persistence', () => ({
  loadHostSettings: vi.fn(),
  reportSettingsSaveState: vi.fn(),
  saveHostSettings: vi.fn(),
}));

const profile = (id: string): GitIdentityProfile => ({ id, name: id, userName: id, userEmail: `${id}@example.invalid` });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

const select = (name: string, git: Partial<RuntimeAPIs['git']>) => {
  vi.mocked(getRegisteredRuntimeAPIs).mockReturnValue({ git } as RuntimeAPIs);
  switchRuntimeEndpoint({ apiBaseUrl: `https://${name}.invalid` });
  return getGitIdentitiesStore();
};

beforeEach(() => {
  const guardedFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === 'string' && /^https:\/\/[^/]+\.invalid\/auth\/url-token$/.test(input) && init?.method === 'POST') {
      return Promise.resolve(new Response(null, { status: 404 }));
    }
    return guardedFetch(input, init);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('keeps profiles and late mutations with the original Host', async () => {
  const read = deferred<GitIdentityProfile[]>();
  const deleted = deferred<void>();
  const oldRead = vi.fn(() => read.promise);
  const oldDelete = vi.fn(() => deleted.promise);
  const mutateSuccessor = vi.fn();
  const old = select('old', { getGitIdentities: oldRead, deleteGitIdentity: oldDelete }).getState();
  const loading = old.loadProfiles();
  const deletion = old.deleteProfile('shared-id');
  await Promise.resolve();
  const next = select('next', { getGitIdentities: async () => [profile('next')], deleteGitIdentity: mutateSuccessor });
  expect(next.getState().profiles).toEqual([]);
  await next.getState().loadProfiles();
  read.resolve([profile('old')]);
  deleted.resolve();
  await expect(loading).resolves.toBe(false);
  await expect(deletion).resolves.toBe(false);
  await expect(old.deleteProfile('shared-id')).resolves.toBe(false);
  expect(oldRead).toHaveBeenCalledOnce();
  expect(oldDelete).toHaveBeenCalledOnce();
  expect(mutateSuccessor).not.toHaveBeenCalled();
  expect(next.getState().profiles).toEqual([profile('next')]);
});

it('refreshes after a concurrent profile read that started before the mutation', async () => {
  const before = deferred<GitIdentityProfile[]>();
  const getGitIdentities = vi.fn<RuntimeAPIs['git']['getGitIdentities']>()
    .mockReturnValueOnce(before.promise).mockResolvedValueOnce([profile('new')]);
  const store = select('editing', { getGitIdentities, deleteGitIdentity: async () => {} });
  const loading = store.getState().loadProfiles();
  expect(store.getState().loadProfiles()).toBe(loading);
  const deleting = store.getState().deleteProfile('removed');
  before.resolve([profile('removed'), profile('new')]);
  await expect(deleting).resolves.toBe(true);
  expect(getGitIdentities).toHaveBeenCalledTimes(2);
  expect(store.getState().profiles).toEqual([profile('new')]);
});
