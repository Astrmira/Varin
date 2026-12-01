import { useSyncExternalStore } from 'react';
import { createStore, useStore } from 'zustand';
import {
  getHostGitHttpClient,
  getHostSessionResource,
  getRuntimeEndpointGeneration,
  getRuntimeGitHttpClient,
  subscribeRuntimeEndpointChanged,
  type DiscoveredGitCredential,
  type GitIdentityProfile,
} from '@varin/application-client';
import { loadHostSettings, reportSettingsSaveState, saveHostSettings } from '@/lib/persistence';
import { getRegisteredRuntimeAPIs } from '@/lib/runtime-api/registry';

export type { GitIdentityAuthType, GitIdentityProfile, DiscoveredGitCredential } from '@varin/application-client';

interface GitIdentitiesStore {
  defaultGitIdentityId: string | null;
  profiles: GitIdentityProfile[];
  globalIdentity: GitIdentityProfile | null;
  discoveredCredentials: DiscoveredGitCredential[];
  loadProfiles: () => Promise<boolean>;
  loadGlobalIdentity: () => Promise<boolean>;
  loadDiscoveredCredentials: () => Promise<boolean>;
  loadDefaultGitIdentityId: () => Promise<boolean>;
  setDefaultGitIdentityId: (id: string | null) => Promise<boolean>;
  createProfile: (profile: Omit<GitIdentityProfile, 'id'> & { id?: string }) => Promise<boolean>;
  updateProfile: (id: string, updates: Partial<GitIdentityProfile>) => Promise<boolean>;
  deleteProfile: (id: string) => Promise<boolean>;
  getProfileById: (id: string) => GitIdentityProfile | undefined;
}

const gitIdentitiesOwner = Symbol('Host Git identities');

export function getGitIdentitiesStore() {
  return getHostSessionResource(gitIdentitiesOwner, signal => {
    const http = getHostGitHttpClient();
    const platform = getRegisteredRuntimeAPIs()?.git;
    const git = platform && platform !== getRuntimeGitHttpClient() ? platform : http;

    const read = <T,>(label: string, request: () => Promise<T>, apply: (result: T) => void) => {
      let inflight: Promise<boolean> | undefined;
      const load = (afterPending = false): Promise<boolean> => {
        if (signal.aborted) return Promise.resolve(false);
        if (inflight) return afterPending ? inflight.then(() => load()) : inflight;
        return inflight = Promise.resolve().then(() => {
          signal.throwIfAborted();
          return request();
        }).then(value => {
          if (signal.aborted) return false;
          apply(value);
          return true;
        }).catch(error => {
          if (!signal.aborted) console.error(`Failed to load ${label}:`, error);
          return false;
        }).finally(() => { inflight = undefined; });
      };
      return load;
    };

    return createStore<GitIdentitiesStore>((set, get) => {
      const loadProfiles = read('Git identity profiles', () => git.getGitIdentities(), profiles => set({ profiles }));

      async function mutate(request: () => Promise<unknown>) {
        if (signal.aborted) return false;
        reportSettingsSaveState('saving');
        try {
          await request();
          if (signal.aborted) return false;
          reportSettingsSaveState('saved');
          // Drain a read which may have started before the mutation settled.
          // A second read is only needed when that earlier query was in flight.
          await loadProfiles(true);
          return !signal.aborted;
        } catch (error) {
          if (!signal.aborted) {
            reportSettingsSaveState('error');
            console.error('Failed to save Git identity:', error);
          }
          return false;
        }
      }

      return {
        defaultGitIdentityId: null,
        profiles: [],
        globalIdentity: null,
        discoveredCredentials: [],
        loadProfiles,
        loadGlobalIdentity: read('global Git identity', () => git.getGlobalGitIdentity?.() ?? http.getGlobalGitIdentity(), identity => {
          const globalIdentity: GitIdentityProfile | null = identity?.userName && identity.userEmail ? {
            id: 'global',
            name: 'Global Identity',
            userName: identity.userName,
            userEmail: identity.userEmail,
            authType: identity.sshCommand ? 'ssh' : undefined,
            sshKey: identity.sshCommand?.replace('ssh -i ', '') ?? null,
            color: 'info',
            icon: 'fingerprint',
          } : null;
          set({ globalIdentity });
        }),
        loadDiscoveredCredentials: read('discovered Git credentials', () => git.discoverGitCredentials?.() ?? http.discoverGitCredentials(), discoveredCredentials => set({ discoveredCredentials })),
        loadDefaultGitIdentityId: async () => {
          if (signal.aborted) return false;
          const settings = await loadHostSettings();
          if (signal.aborted || !settings) return false;
          const value = settings.defaultGitIdentityId;
          set({ defaultGitIdentityId: typeof value === 'string' ? value.trim() || null : null });
          return true;
        },
        setDefaultGitIdentityId: async id => {
          if (signal.aborted) return false;
          const value = id?.trim() ?? '';
          const saved = await saveHostSettings({ defaultGitIdentityId: value });
          if (signal.aborted || !saved) return false;
          const accepted = saved.defaultGitIdentityId;
          set({ defaultGitIdentityId: (typeof accepted === 'string' ? accepted.trim() : value) || null });
          return true;
        },
        createProfile: profile => mutate(() => git.createGitIdentity({
          ...profile,
          id: profile.id || `profile-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`,
          color: profile.color || 'keyword',
          icon: profile.icon || 'branch',
        })),
        updateProfile: (id, updates) => {
          const existing = get().profiles.find(profile => profile.id === id);
          return existing ? mutate(() => git.updateGitIdentity(id, { ...existing, ...updates })) : Promise.resolve(false);
        },
        deleteProfile: id => mutate(() => git.deleteGitIdentity(id)),
        getProfileById: id => id === 'global' ? get().globalIdentity ?? undefined : get().profiles.find(profile => profile.id === id),
      };
    });
  });
}

export function useGitIdentitiesStore(): GitIdentitiesStore;
export function useGitIdentitiesStore<T>(selector: (state: GitIdentitiesStore) => T): T;
export function useGitIdentitiesStore<T>(selector?: (state: GitIdentitiesStore) => T) {
  useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  return useStore(getGitIdentitiesStore(), (state): GitIdentitiesStore | T => selector ? selector(state) : state);
}
