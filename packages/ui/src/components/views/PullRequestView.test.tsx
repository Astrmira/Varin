import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { switchRuntimeEndpoint, type GitHubAPI, type GitRemote, type RuntimeAPIs } from '@varin/application-client';
import { RuntimeAPIContext } from '@/contexts/runtimeAPIContext';
import { I18nProvider } from '@/lib/i18n';
import { useDirectoryStore } from '@/stores/useDirectoryStore';
import { useGitHubAuthStore } from '@/stores/useGitHubAuthStore';
import { useGitStore } from '@/stores/useGitStore';
import { PullRequestView } from './PullRequestView';

const sessionDirectory = '/session-repo';
const selectedDirectory = '/selected-repo';
const sharedDirectory = '/shared-repo';
const urlFor = (repository: string) => `https://github.com/fixture/${repository}`;
const remote = (name: string): GitRemote => ({ name, fetchUrl: urlFor(name), pushUrl: urlFor(name) });
const fixtures = {
  [sessionDirectory]: { head: 'session-fix', base: 'session-trunk', remote: 'session-origin' },
  [selectedDirectory]: { head: 'selected-fix', base: 'selected-trunk', remote: 'selected-origin' },
  [sharedDirectory]: { head: 'shared-fix', base: 'shared-trunk', remote: 'new-origin' },
};
function repo(directory: string) {
  const info = fixtures[directory as keyof typeof fixtures];
  if (!info) throw new Error(`Unexpected test repository: ${directory}`);
  return info;
}

let root: Root | undefined;
let container: HTMLElement;
let previousDirectory: string;
let previousAuth: ReturnType<typeof useGitHubAuthStore.getState>;
const git = {
  checkIsGitRepository: async () => true,
  getGitStatus: async (directory: string) => ({
    current: repo(directory).head, tracking: null, ahead: 0, behind: 0, files: [], isClean: true,
  }),
  getGitBranches: async (directory: string) => ({
    all: [repo(directory).head, repo(directory).base], current: repo(directory).head,
    branches: {}, defaultBranches: { origin: repo(directory).base },
  }),
  getGitLog: async () => ({ all: [], latest: null, total: 0 }),
  getCurrentGitIdentity: async () => null,
  getRemotes: vi.fn(async (directory: string) => [remote(repo(directory).remote)]),
  getRemoteUrl: vi.fn(async (directory: string) => urlFor(repo(directory).remote)),
};
const github = {
  prStatus: vi.fn<GitHubAPI['prStatus']>(async (_directory, branch, name) => ({
    connected: true, branch, pr: null,
    ...(name ? { repo: { owner: 'fixture', repo: name, url: urlFor(name) } } : {}),
  })),
  prCreate: vi.fn<GitHubAPI['prCreate']>(async ({ title, head, base, draft, remote: name }) => ({
    number: 61, title, head, base, draft: draft ?? false, url: `${urlFor(name ?? 'unexpected')}/pull/61`, state: 'open',
  })),
};
const apis = { git, github } as unknown as RuntimeAPIs;
const host = (name: string) => switchRuntimeEndpoint({ apiBaseUrl: `https://${name}.invalid`, runtimeKey: name });
const render = (children: React.ReactNode) => act(async () => root!.render(
  <RuntimeAPIContext.Provider value={apis}><I18nProvider>{children}</I18nProvider></RuntimeAPIContext.Provider>,
));

beforeEach(() => {
  const { window, document } = parseHTML('<!doctype html><html><body></body></html>');
  Object.assign(window, {
    location: new URL('https://pr-host-a.invalid/'), innerWidth: 1280, innerHeight: 800,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  for (const [name, value] of Object.entries({ window, document, Element: window.Element, HTMLElement: window.HTMLElement,
    CustomEvent: window.CustomEvent, Event: window.Event,
    ResizeObserver: class { observe() {} disconnect() {} },
    IS_REACT_ACT_ENVIRONMENT: true })) {
    vi.stubGlobal(name, value);
  }
  // LinkeDOM does not compute layout; real tabs need finite geometry after PR creation.
  const createElement = document.createElement.bind(document);
  vi.spyOn(document, 'createElement').mockImplementation((...args) => Object.assign(createElement(...args), {
    offsetLeft: 0, offsetTop: 0, offsetWidth: 80, offsetHeight: 24,
  }));
  const guard = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.hostname === 'pr-host-a.invalid' || url.hostname === 'pr-host-b.invalid') {
      if (url.pathname === '/auth/url-token' && init?.method === 'POST') return Promise.resolve(new Response(null, { status: 404 }));
      if (url.pathname === '/api/git/primary-root' || url.pathname === '/api/git/toplevel') {
        return Promise.resolve(Response.json({ root: url.searchParams.get('directory') }));
      }
    }
    return guard(input, init);
  });
  host('pr-host-a');
  previousDirectory = useDirectoryStore.getState().currentDirectory;
  previousAuth = useGitHubAuthStore.getState();
  useDirectoryStore.setState({ currentDirectory: sessionDirectory });
  useGitHubAuthStore.getState().setStatus({ connected: true });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  useDirectoryStore.setState({ currentDirectory: previousDirectory });
  useGitHubAuthStore.setState(previousAuth);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const panel = (name: string) => container.querySelector<HTMLElement>(`[aria-label="${name}"]`)!;
const repoLinks = (node: HTMLElement) => [...node.querySelectorAll('a[href]')].map(a => a.getAttribute('href'));
const createButton = (node: HTMLElement) => [...node.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.trim() === 'Create PR');

it('shows separate repository workflows and creates a PR in the selected repository, not the session directory', async () => {
  // An already open Git panel knows each repository's branch metadata before opening PRs.
  const { ensureAll } = useGitStore.getState();
  await Promise.all([sessionDirectory, selectedDirectory].map(directory => ensureAll(directory, apis.git)));
  await render(<>
    <section aria-label="Session repository"><PullRequestView /></section>
    <section aria-label="Selected repository"><PullRequestView directoryOverride={selectedDirectory} navigationDirectory={sessionDirectory} /></section>
  </>);

  const session = panel('Session repository'), selected = panel('Selected repository');
  expect(repoLinks(session)).toEqual([urlFor('session-origin')]);
  expect(repoLinks(selected)).toEqual([urlFor('selected-origin')]);
  expect(session.textContent).toContain('session-fix');
  expect(session.textContent).toContain('session-trunk');
  expect(selected.textContent).toContain('selected-fix');
  expect(selected.textContent).toContain('selected-trunk');

  const button = createButton(selected);
  expect(button?.disabled).toBe(false);
  await act(async () => button!.click());
  expect(github.prCreate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    directory: selectedDirectory, head: 'selected-fix', base: 'selected-trunk', remote: 'selected-origin',
  }));
});

it('deduplicates remote reads for two panels and keeps the new Host repository after a retired response', async () => {
  let finishRetiredRead!: (remotes: GitRemote[]) => void;
  git.getRemotes.mockReturnValueOnce(new Promise(resolve => { finishRetiredRead = resolve; }));

  const pair = (isActive: boolean) => <>
    <section aria-label="First shared panel"><PullRequestView directoryOverride={sharedDirectory} isActive={isActive} /></section>
    <section aria-label="Second shared panel"><PullRequestView directoryOverride={sharedDirectory} isActive={isActive} /></section>
  </>;
  await render(pair(false));
  expect(git.getRemotes).not.toHaveBeenCalled();
  expect(git.getRemoteUrl).not.toHaveBeenCalled();
  await render(pair(true));
  expect(git.getRemotes.mock.calls).toEqual([[sharedDirectory]]);
  expect(git.getRemoteUrl.mock.calls).toEqual([[sharedDirectory]]);

  await act(async () => host('pr-host-b'));
  const panels = [panel('First shared panel'), panel('Second shared panel')];
  for (const node of panels) expect(repoLinks(node)).toEqual([urlFor('new-origin')]);
  expect(git.getRemotes.mock.calls).toEqual([[sharedDirectory], [sharedDirectory]]);
  expect(git.getRemoteUrl.mock.calls).toEqual([[sharedDirectory], [sharedDirectory]]);

  await act(async () => finishRetiredRead([remote('retired-origin')]));
  for (const node of panels) expect(repoLinks(node)).toEqual([urlFor('new-origin')]);
  expect(github.prStatus.mock.calls.some(([, , name]) => name === 'retired-origin')).toBe(false);
});
