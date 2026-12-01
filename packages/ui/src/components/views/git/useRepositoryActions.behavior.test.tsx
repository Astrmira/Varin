import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { expect, it, vi } from 'vitest';
import type { GitAPI } from '@varin/application-client';
import { useRepositoryActions } from './useRepositoryActions';

vi.mock('@/components/ui', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

it.each([false, true])('does not start a pull or push after the original Host retires (retired: %s)', async retired => {
  const { document } = parseHTML('<html><body></body></html>');
  vi.stubGlobal('window', document.defaultView);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = new AbortController();
  let completeFetch!: () => void;
  const gitFetch = vi.fn(() => new Promise<void>(resolve => { completeFetch = resolve; }));
  const getGitStatus = vi.fn()
    .mockResolvedValueOnce({ tracking: 'origin/main', behind: 1, ahead: 1, files: [] })
    .mockResolvedValueOnce({ tracking: 'origin/main', behind: 0, ahead: 1, files: [] });
  const gitPull = vi.fn(async () => ({ files: ['notes.md'] }));
  const gitPush = vi.fn(async () => ({ pushed: [{ remote: 'origin' }] }));
  const createGitCommit = vi.fn(async () => {});
  const refresh = vi.fn(async () => {});
  const onCommit = vi.fn();
  const onPublished = vi.fn();
  const git = { gitFetch, getGitStatus, gitPull, gitPush, createGitCommit } as unknown as GitAPI;
  let actions!: ReturnType<typeof useRepositoryActions>;
  function Probe() {
    actions = useRepositoryActions({ directory: '/repo', signal: host.signal, git, tracking: 'origin/main',
      remotes: [{ name: 'origin' }], refresh, onCommit, onPublished });
    return null;
  }
  const root = createRoot(document.body);
  try {
    await act(async () => root.render(<Probe />));
    let pending!: Promise<void>;
    await act(async () => { pending = actions.commit('Fix notes', ['notes.md'], true); });
    expect(createGitCommit).toHaveBeenCalledOnce();
    expect(onCommit).toHaveBeenCalledWith('Fix notes');
    expect(gitFetch).toHaveBeenCalledWith('/repo', { remote: 'origin' });
    if (retired) host.abort();
    await act(async () => { completeFetch(); await pending; });
    if (retired) {
      expect(getGitStatus).not.toHaveBeenCalled();
      expect(gitPull).not.toHaveBeenCalled();
      expect(gitPush).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      expect(onPublished).not.toHaveBeenCalled();
    } else {
      expect(gitPull).toHaveBeenCalledWith('/repo', { remote: 'origin', branch: 'main', rebase: true });
      expect(gitPush).toHaveBeenCalledWith('/repo');
      expect(refresh).toHaveBeenCalledOnce();
      expect(onPublished).toHaveBeenCalledOnce();
      expect(actions.commitAction).toBeNull();
    }
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
