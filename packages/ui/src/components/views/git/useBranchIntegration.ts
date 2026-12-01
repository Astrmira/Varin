import * as React from 'react';
import type { GitAPI, GitRemote, GitStatus } from '@varin/application-client';
import { toast } from '@/components/ui';
import { useI18n } from '@/lib/i18n';
import type { OperationLogEntry } from './BranchIntegrationSection';

type Operation = 'merge' | 'rebase';
type Conflict = { operation: Operation; files: string[]; open: boolean };
type StashRetry = { operation: Operation; branch: string; open: boolean };
const EMPTY_CONFLICT: Conflict = { operation: 'merge', files: [], open: false };
const EMPTY_RETRY: StashRetry = { operation: 'merge', branch: '', open: false };

type NamedRemote = Pick<GitRemote, 'name'>;

function integrationTarget(branch: string, remotes: readonly NamedRemote[], remoteBranches: readonly string[]) {
  const name = branch.trim();
  const slash = name.indexOf('/');
  const prefix = name.slice(0, slash);
  if (slash > 0 && name.slice(slash + 1) && remotes.some(remote => remote.name === prefix)) {
    return { branch: name, remote: prefix, remoteBranch: name.slice(slash + 1) };
  }
  const remote = remotes.find(candidate => remoteBranches.includes(`${candidate.name}/${name}`));
  return remote
    ? { branch: `${remote.name}/${name}`, remote: remote.name, remoteBranch: name }
    : { branch: name, remote: null, remoteBranch: null };
}

const isUncommittedChangesError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  return ['uncommitted changes', 'local changes', 'please commit your changes or stash them',
    'cannot rebase: you have unstaged changes', 'error: cannot pull with rebase'].some(text => message.includes(text));
};

const isStaged = ({ index }: GitStatus['files'][number]) => {
  const value = index?.trim();
  return Boolean(value && value !== '?');
};

export function useBranchIntegration({ directory, git, signal, storageKey, status, remotes, remoteBranches, refresh, bumpIndexRevision }: {
  directory: string | null | undefined;
  git: GitAPI;
  signal: AbortSignal;
  storageKey: string | null;
  status: GitStatus | null | undefined;
  remotes: readonly NamedRemote[];
  remoteBranches: readonly string[];
  refresh: () => Promise<void>;
  bumpIndexRevision: (directory: string) => void;
}) {
  const { t } = useI18n();
  const [conflict, setConflict] = React.useState(EMPTY_CONFLICT);
  const [retry, setRetry] = React.useState(EMPTY_RETRY);
  const [running, setRunning] = React.useState<Operation | null>(null);
  const [logs, setLogs] = React.useState<OperationLogEntry[]>([]);

  const closeOperation = React.useCallback(() => { setRunning(null); setLogs([]); }, []);
  const setConflictOpen = React.useCallback((open: boolean) => setConflict(current => ({ ...current, open })), []);
  const setRetryOpen = React.useCallback((open: boolean) => setRetry(current => ({ ...current, open })), []);
  const clearConflict = React.useCallback(() => {
    if (storageKey) window.localStorage.removeItem(storageKey);
  }, [storageKey]);
  const showConflict = React.useCallback((operation: Operation, files: string[], persist = true) => {
    if (signal.aborted) return;
    setConflict({ operation, files, open: true });
    if (persist && storageKey) window.localStorage.setItem(storageKey, JSON.stringify({ directory, operation, conflictFiles: files }));
  }, [directory, signal, storageKey]);

  React.useEffect(() => {
    if (!storageKey) return;
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return;
    try {
      const stored: { directory: string; operation: Operation; conflictFiles: string[] } = JSON.parse(raw);
      if (stored.directory === directory) {
        showConflict(stored.operation ?? 'merge', stored.conflictFiles ?? [], false);
        return;
      }
    } catch { /* discard unreadable persisted state */ }
    clearConflict();
  }, [clearConflict, directory, showConflict, storageKey]);

  const addLog = React.useCallback((message: string) => {
    setLogs(current => [...current, { message, status: 'running', timestamp: Date.now() }]);
  }, []);
  const settleLog = React.useCallback((status: 'done' | 'error', message: string) => {
    setLogs(current => current.length ? [...current.slice(0, -1), { ...current[current.length - 1], status, message }] : current);
  }, []);

  const integrate = React.useCallback(async (operation: Operation, branch: string) => {
    if (!directory || signal.aborted) return;
    setRunning(operation);
    setLogs([]);
    const target = integrationTarget(branch, remotes, remoteBranches);
    const current = status?.current;
    try {
      if (target.remote && target.remoteBranch) {
        addLog(`Fetching ${target.branch}...`);
        await git.gitFetch(directory, { remote: target.remote, branch: target.remoteBranch });
        signal.throwIfAborted();
        settleLog('done', `Fetched ${target.branch}`);
      }

      const merging = operation === 'merge';
      addLog(merging ? `Merging ${target.branch} into ${current}...` : `Rebasing ${current} onto ${target.branch}...`);
      const result = await (merging ? git.merge(directory, { branch: target.branch }) : git.rebase(directory, { onto: target.branch }));
      signal.throwIfAborted();
      if (result.conflict) {
        settleLog('error', merging ? 'Merge conflicts detected' : 'Rebase conflicts detected');
        showConflict(operation, result.conflictFiles ?? []);
        return;
      }
      settleLog('done', merging ? `Merged ${target.branch} into ${current}` : `Rebased ${current} onto ${target.branch}`);
      clearConflict();
      addLog('Refreshing repository status...');
      await refresh();
      if (!signal.aborted) settleLog('done', 'Repository status updated');
    } catch (error) {
      if (signal.aborted) return;
      if (isUncommittedChangesError(error)) {
        settleLog('error', 'Uncommitted changes detected');
        setRetry({ operation, branch: target.branch, open: true });
      } else {
        settleLog('error', error instanceof Error ? error.message : `Failed to ${operation} ${target.branch}`);
      }
    }
  }, [addLog, clearConflict, directory, git, refresh, remotes, remoteBranches, settleLog, showConflict, signal, status?.current]);

  const merge = React.useCallback((branch: string) => integrate('merge', branch), [integrate]);
  const rebase = React.useCallback((branch: string) => integrate('rebase', branch), [integrate]);

  const abort = React.useCallback(async (operation: Operation) => {
    if (!directory || signal.aborted) return;
    try {
      await (operation === 'merge' ? git.abortMerge(directory) : git.abortRebase(directory));
      signal.throwIfAborted();
      toast.success(t(operation === 'merge' ? 'gitView.toast.mergeAborted' : 'gitView.toast.rebaseAborted'));
      clearConflict();
      await refresh();
    } catch (error) {
      if (!signal.aborted) toast.error(error instanceof Error ? error.message : t('gitView.toast.abortOperationFailed'));
    }
  }, [clearConflict, directory, git, refresh, signal, t]);

  const inProgress = status?.mergeInProgress?.head ? 'merge'
    : status?.rebaseInProgress?.headName || status?.rebaseInProgress?.onto ? 'rebase' : null;
  const abortOperation = React.useCallback(() => abort(inProgress ?? 'rebase'), [abort, inProgress]);
  const abortConflict = React.useCallback(() => abort(conflict.operation), [abort, conflict.operation]);

  const continueOperation = React.useCallback(async () => {
    if (!directory || !inProgress || signal.aborted) return;
    const merging = inProgress === 'merge';
    try {
      const result = await (merging ? git.continueMerge(directory) : git.continueRebase(directory));
      signal.throwIfAborted();
      if (result.conflict) {
        showConflict(inProgress, result.conflictFiles ?? []);
        toast.error(t(merging ? 'gitView.toast.mergeConflictsDetected' : 'gitView.toast.rebaseConflictsDetected'));
      } else {
        clearConflict();
        toast.success(t(merging ? 'gitView.toast.mergeCompleted' : 'gitView.toast.rebaseStepCompleted'));
        await refresh();
      }
    } catch (error) {
      if (!signal.aborted) toast.error(error instanceof Error ? error.message : t('gitView.toast.continueOperationFailed'));
    }
  }, [clearConflict, directory, git, inProgress, refresh, showConflict, signal, t]);

  const resolveWithAI = React.useCallback(() => {
    if (!directory || signal.aborted) return;
    const files = status?.files.filter(file => file.index === 'U' || file.working_dir === 'U').map(file => file.path);
    setConflict(current => ({ operation: inProgress ?? 'rebase', files: files?.length ? files : current.files, open: true }));
  }, [directory, inProgress, signal, status]);
  const conflictCount = React.useMemo(() => (status?.files ?? []).filter(file =>
    file.index === 'U' || file.working_dir === 'U' ||
    (file.index === file.working_dir && (file.index === 'A' || file.index === 'D'))).length, [status?.files]);

  const stashAndRetry = React.useCallback(async (restoreAfter: boolean) => {
    if (!directory || signal.aborted) return;
    const { operation, branch } = retry;
    try {
      await git.stash(directory, { message: `Auto-stash before ${operation} with ${branch}`, includeUntracked: true });
      signal.throwIfAborted();
      if (status?.files.some(isStaged)) bumpIndexRevision(directory);
    } catch (error) {
      if (!signal.aborted) toast.error(error instanceof Error ? error.message : 'Failed to stash changes');
      return;
    }
    const restore = async () => {
      await git.stashPop(directory);
      signal.throwIfAborted();
      bumpIndexRevision(directory);
    };
    const merging = operation === 'merge';
    try {
      const result = await (merging ? git.merge(directory, { branch }) : git.rebase(directory, { onto: branch }));
      signal.throwIfAborted();
      if (result.conflict) {
        showConflict(operation, result.conflictFiles ?? []);
        if (restoreAfter) toast.info(t('gitView.toast.restoreStashManually'));
      } else {
        toast.success(t(merging ? 'gitView.toast.mergedIntoBranch' : 'gitView.toast.rebasedOntoBranch', { branch, currentBranch: status?.current || '' }));
        if (restoreAfter) {
          try {
            await restore();
            toast.success(t('gitView.toast.stashedRestored'));
          } catch (error) {
            if (!signal.aborted) toast.error(error instanceof Error ? error.message : t('gitView.toast.restoreStashFailed'));
          }
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      if (restoreAfter) await restore().catch(() => {});
      throw error;
    }
    if (!signal.aborted) await refresh();
  }, [bumpIndexRevision, directory, git, refresh, retry, showConflict, signal, status, t]);

  return { conflict, retry, running, logs, conflictCount, closeOperation, setConflictOpen, setRetryOpen,
    clearConflict, showConflict, merge, rebase, abortConflict, abortOperation, continueOperation, resolveWithAI, stashAndRetry };
}
