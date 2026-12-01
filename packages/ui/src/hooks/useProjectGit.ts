import * as React from 'react';
import { useProjectsStore } from '@/stores/useProjectsStore';
import { useRuntimeAPIs } from './useRuntimeAPIs';
import { useEffectiveDirectory } from './useEffectiveDirectory';
import { projectGitDirectory, scopedProjectGit } from '@/lib/worktrees/projectGit';
import { getHostGitHttpClient, getRuntimeEndpointGeneration, getRuntimeGitHttpClient, projectGitDisplayPath, subscribeRuntimeEndpointChanged, type GitIdentityProfile, type GitIdentitySummary } from '@varin/application-client';
import { useGitIdentitiesStore } from '@/stores/useGitIdentitiesStore';

export function useProjectGit(directoryOverride?: string | null) {
  const generation = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  const local = useRuntimeAPIs().git;
  const localDirectory = useEffectiveDirectory();
  const project = useProjectsStore(state => state.projects.find(project => project.id === state.activeProjectId));
  const directory = React.useMemo(() => directoryOverride ?? (project?.source?.resourceOwner.kind === 'managed_host' ? projectGitDirectory(project) : localDirectory),
  [directoryOverride, project, localDirectory]);
  const lease = React.useMemo(() => {
    const key = directory;
    let controller: AbortController | undefined;
    return { key, signal: () => { if (!controller || controller.signal.aborted) controller = new AbortController(); return controller.signal; }, cancel: () => controller?.abort() };
  }, [directory, generation]);
  React.useEffect(() => () => lease.cancel(), [lease]);
  const remote = React.useMemo(() => scopedProjectGit(directory, lease.signal), [directory, lease]);
  const git = remote ?? (local === getRuntimeGitHttpClient() ? getHostGitHttpClient() : local);
  return { git, directory, generation, remote: Boolean(remote), displayDirectory: directory ? projectGitDisplayPath(directory) : undefined };
}

/** Remote profiles never occupy the coordinator's global identity store. */
export function useProjectGitIdentities(directory: string | null | undefined) {
  const local = useGitIdentitiesStore();
  const generation = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  const api = React.useMemo(() => scopedProjectGit(directory), [directory, generation]);
  const [snapshot, setSnapshot] = React.useState<{ api: typeof api; profiles: GitIdentityProfile[]; identity: GitIdentitySummary | null; defaultId: string | null; error?: string }>();
  const load = React.useMemo(() => {
    let active: Promise<boolean> | undefined;
    return () => {
      if (!api) return Promise.resolve(true);
      if (active) return active;
      active = Promise.all([api.getGitIdentities(), api.getGlobalGitIdentity!(), api.getDefaultGitIdentity()])
        .then(([profiles, identity, defaultId]) => {
          if (generation !== getRuntimeEndpointGeneration()) return false;
          setSnapshot({ api, profiles, identity, defaultId });
          return true;
        }, error => {
          if (generation === getRuntimeEndpointGeneration())
            setSnapshot({ api, profiles: [], identity: null, defaultId: null, error: error instanceof Error ? error.message : String(error) });
          return false;
        }).finally(() => { active = undefined; });
      return active;
    };
  }, [api, generation]);
  if (!api) return { ...local, error: undefined as string | undefined };
  const current = snapshot?.api === api ? snapshot : undefined;
  const globalIdentity: GitIdentityProfile | null = current?.identity ? { ...current.identity, id: 'global', name: 'Source Host identity', userName: current.identity.userName ?? '', userEmail: current.identity.userEmail ?? '' } : null;
  return { ...local, error: current?.error, profiles: current?.profiles ?? [], globalIdentity, defaultGitIdentityId: current?.defaultId ?? null,
    loadProfiles: load, loadGlobalIdentity: load, loadDefaultGitIdentityId: load };
}
