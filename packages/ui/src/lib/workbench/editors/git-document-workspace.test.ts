import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DocumentsAPI } from '@varin/application-client';
const f = vi.hoisted(() => ({ request: vi.fn(), scope: { documents: {}, api: {}, models: {} } }));
vi.mock('@varin/application-client', async original => ({ ...await original<typeof import('@varin/application-client')>(), createResourceFilesHttpAPI: () => ({ request: f.request }) }));
vi.mock('@/lib/documents/resource-session', () => ({ retainResourceWorkspace: vi.fn(), getResourceDocumentScope: () => f.scope }));
import { projectGitAddress, switchRuntimeEndpoint } from '@varin/application-client';
import { resolveGitDocumentWorkspace } from './git-document-workspace';
const location = (hostId: string) => ({ projectId: 'project', path: '/same/root', source: { workspaceId: 'native', resourceOwner: { kind: 'managed_host' as const, hostId, connectionId: `pair-${hostId}`, endpointIdentity: `https://${hostId}.example` } }, selection: { mode: 'native_workspace' as const, workspaceId: 'native', executionWorkspaceId: 'actual-adopted-view', branchId: 'branch', adoptionOperationId: 'original-adoption' } });
const local = { resolveWorkspace: vi.fn(async () => ({ workspaceId: 'local-documents' })) } as unknown as DocumentsAPI;
const connect = (runtimeKey = 'editor-a') => switchRuntimeEndpoint({ apiBaseUrl: '', runtimeKey });
beforeEach(() => {
  const guardedFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    input === '/auth/url-token' && init?.method === 'POST'
      ? Promise.resolve(new Response(null, { status: 404 }))
      : guardedFetch(input, init));
  connect();
  f.request.mockReset();
  vi.mocked(local.resolveWorkspace).mockClear();
});
afterEach(() => vi.unstubAllGlobals());
it('opens the frozen native selection and keeps target Documents identity separate from the editor view', async () => {
  f.request.mockResolvedValue({ kind: 'opened', root: '/same/root', workspaceId: 'actual-adopted-view' });
  const a = await resolveGitDocumentWorkspace(projectGitAddress(location('a')), local);
  const b = await resolveGitDocumentWorkspace(projectGitAddress(location('b')), local);
  expect(f.request).toHaveBeenNthCalledWith(1, { resourceOwner: location('a').source.resourceOwner, selection: location('a').selection, command: { kind: 'open', path: '/same/root' } }, expect.any(AbortSignal));
  expect(a.workspaceId).toBe('actual-adopted-view');
  expect(a.editorWorkspaceId).not.toBe(a.workspaceId);
  expect(a.editorWorkspaceId).not.toBe(b.editorWorkspaceId);
  expect(a.scope).toBe(f.scope);
  expect(local.resolveWorkspace).not.toHaveBeenCalled();
  expect(await resolveGitDocumentWorkspace(projectGitAddress(location('a')), local)).toBe(a);
  expect(f.request).toHaveBeenCalledTimes(2);
});
it('rejects a late source resolution after a Host switch rather than reusing it', async () => {
  let resolve!: (value: unknown) => void;
  f.request.mockImplementation(() => new Promise(done => { resolve = done; }));
  const address = projectGitAddress(location('a'));
  const pending = resolveGitDocumentWorkspace(address, local);
  const failure = expect(pending).rejects.toThrow();
  connect('editor-b');
  connect('editor-a');
  f.request.mockResolvedValue({ kind: 'opened', root: '/same/root', workspaceId: 'new' });
  const current = await resolveGitDocumentWorkspace(address, local);
  resolve({ kind: 'opened', root: '/same/root', workspaceId: 'old' });
  await failure;
  expect(current.workspaceId).toBe('new');
  expect(await resolveGitDocumentWorkspace(address, local)).toBe(current);
});
it('keeps explicit local Git directories with their original Documents resolver', async () => {
  const workspace = await resolveGitDocumentWorkspace('/original/local', local);
  expect(local.resolveWorkspace).toHaveBeenCalledWith({ path: '/original/local' });
  expect(workspace).toEqual({ directory: '/original/local', workspaceId: 'local-documents', editorWorkspaceId: 'local-documents' });
  expect(f.request).not.toHaveBeenCalled();
});
