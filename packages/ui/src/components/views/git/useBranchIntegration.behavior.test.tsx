import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { expect, it, vi } from 'vitest';
import type { GitAPI } from '@varin/application-client';
import { useBranchIntegration } from './useBranchIntegration';

vi.mock('@/components/ui', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it.each([false, true])('keeps remote fetch and merge on their original Host (retired: %s)', async (retired) => {
  const { document } = parseHTML('<html><body></body></html>');
  const storage = new Map<string, string>();
  vi.stubGlobal('window', { localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  } });
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const host = new AbortController();
  let finishFetch!: () => void;
  const gitFetch = vi.fn(() => new Promise<void>(resolve => { finishFetch = resolve; }));
  const merge = vi.fn(async () => ({ conflict: true, conflictFiles: ['README.md'] }));
  const git = { gitFetch, merge } as unknown as GitAPI;
  const refresh = vi.fn(async () => {});
  let view!: ReturnType<typeof useBranchIntegration>;
  function Probe() {
    view = useBranchIntegration({ directory: '/repo', git, signal: host.signal, storageKey: 'repo-conflict',
      status: null, remotes: [{ name: 'origin' }], remoteBranches: ['origin/main'], refresh,
      bumpIndexRevision: vi.fn() });
    return null;
  }
  const root = createRoot(document.body);
  try {
    await act(async () => root.render(<Probe />));
    let work!: Promise<void>;
    await act(async () => { work = view.merge('main'); });
    expect(gitFetch).toHaveBeenCalledWith('/repo', { remote: 'origin', branch: 'main' });
    if (retired) host.abort();
    await act(async () => { finishFetch(); await work; });
    if (retired) {
      expect(merge).not.toHaveBeenCalled();
      expect(storage.size).toBe(0);
    } else {
      expect(merge).toHaveBeenCalledWith('/repo', { branch: 'origin/main' });
      expect(view.conflict).toEqual({ open: true, operation: 'merge', files: ['README.md'] });
      expect(JSON.parse(storage.get('repo-conflict')!)).toMatchObject({ operation: 'merge', conflictFiles: ['README.md'] });
    }
    expect(refresh).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
