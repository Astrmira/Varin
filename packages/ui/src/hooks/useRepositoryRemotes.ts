import * as React from 'react';
import { getHostSessionResource, getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged, type GitAPI, type GitRemote } from '@varin/application-client';
import { scopedProjectGit } from '@/lib/worktrees/projectGit';

const repositoryRemotes = Symbol('Repository remotes');
const empty: { remotes: GitRemote[]; remoteUrl: string | null } = { remotes: [], remoteUrl: null };

function createRemoteQuery(directory: string, signal: AbortSignal) {
  const listeners = new Set<() => void>();
  let snapshot = empty;
  let pending: Promise<void> | undefined;

  const refresh = (git: GitAPI, afterMutation = false): Promise<void> => {
    if (signal.aborted) return Promise.resolve();
    if (!afterMutation && pending) return pending;
    const read = Promise.allSettled([
      Promise.resolve().then(() => signal.aborted ? undefined : git?.getRemotes?.(directory)),
      Promise.resolve().then(() => signal.aborted ? undefined : git?.getRemoteUrl?.(directory)),
    ]).then(([remotes, remoteUrl]) => {
      if (signal.aborted || pending !== read) return;
      snapshot = {
        remotes: remotes.status === 'fulfilled' ? remotes.value ?? [] : snapshot.remotes,
        remoteUrl: remoteUrl.status === 'fulfilled' ? remoteUrl.value ?? null : snapshot.remoteUrl,
      };
      for (const listener of listeners) listener();
    }).finally(() => { if (pending === read) pending = undefined; });
    pending = read;
    return read;
  };

  return {
    snapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    refresh,
  };
}

const inactive = { snapshot: () => empty, subscribe: () => () => {} };

export function useRepositoryRemotes(directory: string | null | undefined, git: GitAPI, active: boolean) {
  React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  const owner = getHostSessionResource(repositoryRemotes, signal => ({ signal, queries: new Map<string, ReturnType<typeof createRemoteQuery>>() }));
  const { queries, signal } = owner;
  let query = directory ? queries.get(directory) : undefined;
  if (!query && directory) {
    query = createRemoteQuery(directory, signal);
    queries.set(directory, query);
  }
  const current = query ?? inactive;
  const snapshot = React.useSyncExternalStore(current.subscribe, current.snapshot, current.snapshot);
  // The query belongs to the Host, so a single consuming panel's lease cannot cancel it.
  const reader = React.useMemo(() => scopedProjectGit(directory) ?? git, [directory, git, owner]);
  React.useEffect(() => { if (active) void query?.refresh(reader); }, [active, query, reader]);
  const refreshRemotes = React.useCallback(() => query?.refresh(reader, true) ?? Promise.resolve(), [query, reader]);
  return { ...snapshot, refreshRemotes };
}
