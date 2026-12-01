import * as React from 'react';
import type { GitAPI, GitRemote, GitStatus } from '@varin/application-client';
import { toast } from '@/components/ui';
import { useI18n } from '@/lib/i18n';

type SyncAction = 'fetch' | 'pull' | 'push' | 'sync';
type CommitAction = 'commit' | 'commitAndPush';
type Remote = Pick<GitRemote, 'name'>;

interface RepositoryActionsOptions {
  directory: string | null | undefined;
  signal: AbortSignal;
  git: GitAPI;
  tracking?: GitStatus['tracking'];
  remotes: readonly Remote[];
  refresh(): Promise<void>;
  onCommit(message: string): void;
  onPublished?(): void;
}

export function useRepositoryActions({
  directory, signal, git, tracking, remotes, refresh, onCommit, onPublished,
}: RepositoryActionsOptions) {
  const { t } = useI18n();
  const [syncAction, setSyncAction] = React.useState<SyncAction | null>(null);
  const [commitAction, setCommitAction] = React.useState<CommitAction | null>(null);
  const active = React.useRef<AbortController | null>(null);
  const running = React.useRef(false);
  React.useLayoutEffect(() => {
    const view = new AbortController();
    active.current = view;
    return () => {
      view.abort();
      active.current = null;
    };
  }, [directory, signal]);

  const requireRemote = (remote?: Remote) => {
    if (!remote) throw new Error(t('mobile.changes.noRemote'));
    return remote;
  };
  const pullOptions = ({ name }: Remote) => ({
    remote: name,
    branch: tracking?.startsWith(`${name}/`) ? tracking.slice(name.length + 1) : undefined,
    rebase: true,
  });
  const pushedTo = (result: Awaited<ReturnType<GitAPI['gitPush']>>, remote?: Remote) =>
    result.pushed[0]?.remote || tracking?.split('/')[0] || remote?.name
      || remotes.find(candidate => candidate.name === 'origin')?.name || remotes[0]?.name || 'origin';
  const pulledFrom = (count: number, name: string) =>
    t(count === 1 ? 'gitView.toast.pulledFilesSingle' : 'gitView.toast.pulledFilesPlural', { count, name });

  const synchronize = async (path: string, remote: Remote, scope: AbortSignal) => {
    await git.gitFetch(path, { remote: remote.name });
    scope.throwIfAborted();
    let status = await git.getGitStatus(path);
    scope.throwIfAborted();
    let pulled = 0;
    if ((status.behind ?? 0) > 0) {
      if ((status.files?.length ?? 0) > 0) {
        toast.error(t('gitView.toast.commitOrStashBeforeSync'));
        return false;
      }
      pulled = (await git.gitPull(path, pullOptions(remote))).files.length;
      scope.throwIfAborted();
      status = await git.getGitStatus(path);
      scope.throwIfAborted();
    }
    if ((status.ahead ?? 0) > 0) {
      const pushed = await git.gitPush(path);
      scope.throwIfAborted();
      const name = pushedTo(pushed, remote);
      toast.success(pulled
        ? t(pulled === 1 ? 'gitView.toast.syncedPulledSingleAndPushed' : 'gitView.toast.syncedPulledPluralAndPushed', { count: pulled, name })
        : t('gitView.toast.pushedToUpstream', { name }));
      return true;
    }
    toast.success(pulled ? pulledFrom(pulled, remote.name) : t('gitView.toast.alreadyUpToDate'));
    return false;
  };

  const run = async (
    operation: (path: string, scope: AbortSignal) => Promise<void>,
    reportError: (error: unknown) => string,
  ) => {
    if (!directory || !active.current || signal.aborted || running.current) return;
    const scope = AbortSignal.any([signal, active.current.signal]);
    running.current = true;
    try {
      await operation(directory, scope);
    } catch (error) {
      if (!scope.aborted) toast.error(reportError(error));
    } finally {
      running.current = false;
      if (!scope.aborted) {
        setCommitAction(null);
        setSyncAction(null);
      }
    }
  };

  const sync = (action: SyncAction, remote?: Remote) => run(async (path, scope) => {
    setSyncAction(action);
    try {
      if (action === 'sync') {
        await synchronize(path, requireRemote(remote), scope);
      } else if (action === 'push') {
        const result = await git.gitPush(path);
        scope.throwIfAborted();
        toast.success(t('gitView.toast.pushedToUpstream', { name: pushedTo(result) }));
      } else {
        const target = requireRemote(remote);
        if (action === 'pull') {
          const result = await git.gitPull(path, pullOptions(target));
          scope.throwIfAborted();
          toast.success(pulledFrom(result.files.length, target.name));
        } else {
          await git.gitFetch(path, { remote: target.name });
          scope.throwIfAborted();
          toast.success(t('gitView.toast.fetchedFromRemote', { name: target.name }));
        }
      }
    } finally {
      if (!scope.aborted) await refresh();
    }
  }, error => error instanceof Error ? error.message
    : t('gitView.toast.syncActionFailed', { action: action === 'sync' ? t('gitView.sync.syncChanges') : action }));

  const commit = (message: string, files: string[], pushAfter: boolean) => run(async (path, scope) => {
    if (!message.trim()) throw new Error(t('gitView.toast.enterCommitMessage'));
    if (!files.length) throw new Error(t('gitView.toast.stageFileToCommit'));
    setCommitAction(pushAfter ? 'commitAndPush' : 'commit');
    try {
      await git.createGitCommit(path, message.trim(), { files: [...files].sort(), stageFiles: [] });
      scope.throwIfAborted();
      onCommit(message);
      toast.success(t('gitView.toast.commitCreated'));
      if (pushAfter) {
        setSyncAction('sync');
        const remote = remotes.find(candidate => tracking?.startsWith(`${candidate.name}/`)) ?? remotes[0];
        if (await synchronize(path, requireRemote(remote), scope) && !scope.aborted) onPublished?.();
      }
    } finally {
      if (!scope.aborted) await refresh();
    }
  }, error => error instanceof Error ? error.message : t('gitView.toast.createCommitFailed'));

  return { sync, commit, syncAction, commitAction };
}
