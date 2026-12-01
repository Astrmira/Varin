import { useSyncExternalStore } from 'react';
import { createStore, useStore } from 'zustand';
import type { GitHubPullRequestStatus, RuntimeAPIs } from '@varin/application-client';
import { getHostSessionResource, getRuntimeEndpointGeneration, getRuntimeKey, subscribeRuntimeEndpointChanged } from '@varin/application-client';

const PR_REVALIDATE_TTL_MS = 90_000;
const PR_REVALIDATE_INTERVAL_MS = 15_000;
const PR_DISCOVERY_INTERVAL_MS = 5 * 60_000;
const PR_BOOTSTRAP_RETRY_DELAYS_MS = [2_000, 5_000] as const;
const PR_OPEN_BUSY_INTERVAL_MS = 60_000;
const PR_OPEN_DEFAULT_INTERVAL_MS = 2 * 60_000;
const PR_OPEN_STABLE_INTERVAL_MS = 5 * 60_000;
const PR_CHECKS_REFRESH_MS = 35_000;
const PR_MAX_ENTRIES = 200;

const isTerminalPrState = (state: string | null | undefined): boolean => state === 'closed' || state === 'merged';
const isPendingChecks = (status: GitHubPullRequestStatus | null): boolean => {
  const checks = status?.checks;
  if (!checks) {
    return false;
  }
  return checks.state === 'pending' || checks.pending > 0;
};

const getOpenPrRefreshInterval = (status: GitHubPullRequestStatus | null): number => {
  if (isPendingChecks(status)) return PR_OPEN_BUSY_INTERVAL_MS;
  if (status?.checks && status.checks.state !== 'pending') return PR_OPEN_STABLE_INTERVAL_MS;
  return PR_OPEN_DEFAULT_INTERVAL_MS;
};

export const getGitHubPrStatusKey = (directory: string, branch: string, remoteName?: string | null): string => {
  return JSON.stringify([getRuntimeKey(), directory, branch, remoteName ?? 'auto']);
};

type RefreshOptions = {
  force?: boolean;
  onlyExistingPr?: boolean;
  silent?: boolean;
  markInitialResolved?: boolean;
};

type PrRuntimeParams = {
  runtimeKey?: string;
  directory: string;
  branch: string;
  remoteName: string | null;
  canShow: boolean;
  github?: RuntimeAPIs['github'];
  githubAuthChecked: boolean;
  githubConnected: boolean | null;
};

type PrEntryIdentity = {
  runtimeKey: string;
  directory: string;
  branch: string;
  remoteName: string | null;
};

type PrStatusEntry = {
  status: GitHubPullRequestStatus | null;
  isLoading: boolean;
  error: string | null;
  isInitialStatusResolved: boolean;
  lastRefreshAt: number;
  lastDiscoveryPollAt: number;
  watchers: number;
  params: PrRuntimeParams | null;
  identity: PrEntryIdentity | null;
  resolvedRemoteName: string | null;
  paramsRevision: number;
};

type GitHubPrStatusStore = {
  entries: Record<string, PrStatusEntry>;
  activeRequestCount: number;
  totalRequestCount: number;
  ensureEntry: (key: string) => void;
  setParams: (key: string, params: PrRuntimeParams) => void;
  startWatching: (key: string) => () => void;
  refresh: (key: string, options?: RefreshOptions) => Promise<void>;
  watchChecks: (key: string, refresh: () => void) => () => void;
  updateStatus: (key: string, updater: (prev: GitHubPullRequestStatus | null) => GitHubPullRequestStatus | null) => void;
};

// Keep HTTP/1.1 connections available for chat, diffs and other foreground reads.
const PR_STATUS_NETWORK_CONCURRENCY = 2;
const createEntry = (): PrStatusEntry => ({
  status: null,
  isLoading: false,
  error: null,
  isInitialStatusResolved: false,
  lastRefreshAt: 0,
  lastDiscoveryPollAt: 0,
  watchers: 0,
  params: null,
  identity: null,
  resolvedRemoteName: null,
  paramsRevision: 0,
});

const getIdentityFromEntry = (entry: PrStatusEntry | null | undefined): PrEntryIdentity | null => {
  if (entry?.params?.directory && entry.params.branch) {
    return {
      directory: entry.params.directory,
      branch: entry.params.branch,
      runtimeKey: entry.params.runtimeKey ?? entry.identity?.runtimeKey ?? getRuntimeKey(),
      remoteName: entry.params.remoteName ?? entry.resolvedRemoteName ?? entry.identity?.remoteName ?? null,
    };
  }
  if (!entry?.identity?.directory || !entry.identity.branch) {
    return null;
  }
  return entry.identity;
};

const getSignatureFromEntry = (entry: PrStatusEntry | null | undefined): string | null => {
  const identity = getIdentityFromEntry(entry);
  if (!identity?.directory || !identity.branch) {
    return null;
  }
  return JSON.stringify([identity.runtimeKey, identity.directory, identity.branch, identity.remoteName ?? 'auto']);
};

const parseStatusKey = (key: string): { runtimeKey: string; directory: string; branch: string; remote: string } | null => {
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 4 || parsed.some((part) => typeof part !== 'string')) {
      return null;
    }
    const [runtimeKey, directory, branch, remote] = parsed as [string, string, string, string];
    return { runtimeKey, directory, branch, remote };
  } catch {
    return null;
  }
};

/**
 * Best already-resolved entry for the same directory+branch under a different
 * remote key. Used to seed a freshly created entry so switching remote keys
 * (e.g. 'auto' -> 'origin') shows the known PR immediately instead of a
 * "checking status" flash; the entry's own refresh remains authoritative.
 */
const findResolvedSiblingEntry = (
  entries: Record<string, PrStatusEntry>,
  key: string,
): PrStatusEntry | null => {
  const target = parseStatusKey(key);
  if (!target) {
    return null;
  }

  let fallback: PrStatusEntry | null = null;
  for (const [entryKey, entry] of Object.entries(entries)) {
    if (entryKey === key || !entry.isInitialStatusResolved || !entry.status) {
      continue;
    }
    const parsed = parseStatusKey(entryKey);
    if (!parsed
      || parsed.runtimeKey !== target.runtimeKey
      || parsed.directory !== target.directory
      || parsed.branch !== target.branch) {
      continue;
    }
    const resolvedRemote = entry.resolvedRemoteName ?? entry.status.resolvedRemoteName ?? null;
    if (target.remote !== 'auto' && resolvedRemote && resolvedRemote !== target.remote) {
      continue;
    }
    if (parsed.remote === 'auto') {
      return entry;
    }
    fallback = fallback ?? entry;
  }

  return fallback;
};

/**
 * Freshest known status for a directory+branch across ALL remote-keyed
 * entries. Passive readers (e.g. the git-view PR chip) should use this
 * instead of a single key: the entry being actively watched/refreshed may be
 * keyed by a concrete remote while the 'auto' entry goes stale.
 */
export const getFreshestPrStatusForBranch = (
  entries: Record<string, PrStatusEntry>,
  directory: string,
  branch: string,
): GitHubPullRequestStatus | null => {
  const runtimeKey = getRuntimeKey();
  let best: PrStatusEntry | null = null;
  for (const [key, entry] of Object.entries(entries)) {
    if (!entry.status) {
      continue;
    }
    const parsed = parseStatusKey(key);
    if (!parsed
      || parsed.runtimeKey !== runtimeKey
      || parsed.directory !== directory
      || parsed.branch !== branch) {
      continue;
    }
    if (!best || entry.lastRefreshAt > best.lastRefreshAt) {
      best = entry;
    }
  }
  return best?.status ?? null;
};

const getKeysBySignature = (entries: Record<string, PrStatusEntry>, signature: string): string[] => {
  return Object.entries(entries)
    .filter(([, entry]) => getSignatureFromEntry(entry) === signature)
    .map(([key]) => key);
};

const mergeParams = (entry: PrStatusEntry, next: PrRuntimeParams): PrStatusEntry => {
  const runtimeKey = next.runtimeKey ?? getRuntimeKey();
  const remoteName = next.remoteName ?? entry.params?.remoteName ?? entry.resolvedRemoteName ?? entry.identity?.remoteName ?? null;
  const paramsChanged = !entry.params
    || entry.params.runtimeKey !== runtimeKey
    || entry.params.directory !== next.directory
    || entry.params.branch !== next.branch
    || entry.params.remoteName !== remoteName
    || entry.params.canShow !== next.canShow
    || entry.params.github !== next.github
    || entry.params.githubAuthChecked !== next.githubAuthChecked
    || entry.params.githubConnected !== next.githubConnected;
  return {
    ...entry,
    paramsRevision: paramsChanged ? entry.paramsRevision + 1 : entry.paramsRevision,
    ...(paramsChanged ? { isLoading: false, error: null } : {}),
    params: entry.params
      ? {
        ...entry.params,
        ...next,
        runtimeKey,
        remoteName,
      }
      : {
        ...next,
        runtimeKey,
        remoteName,
      },
    identity: {
      runtimeKey,
      directory: next.directory,
      branch: next.branch,
      remoteName,
    },
  };
};

const getFetchableParams = (entry: PrStatusEntry | null | undefined): PrRuntimeParams | null => {
  if (!entry?.params?.canShow || !entry.params.github?.prStatus) {
    return null;
  }
  return {
    ...entry.params,
    remoteName: entry.params.remoteName ?? entry.resolvedRemoteName ?? entry.identity?.remoteName ?? null,
  };
};

const pickFetchParamsForSignature = (
  entries: Record<string, PrStatusEntry>,
  signature: string,
  preferredKey: string,
): PrRuntimeParams | null => {
  const keys = getKeysBySignature(entries, signature);
  const candidates = keys
    .map((key) => getFetchableParams(entries[key]))
    .filter((params): params is PrRuntimeParams => Boolean(params));

  if (candidates.length === 0) {
    return null;
  }

  const preferred = getFetchableParams(entries[preferredKey]);
  if (preferred && getSignatureFromEntry(entries[preferredKey]) === signature) {
    return preferred;
  }

  const withResolvedRemote = keys
    .map((key) => entries[key])
    .find((entry) => Boolean(entry?.resolvedRemoteName && getFetchableParams(entry)));
  if (withResolvedRemote) {
    return getFetchableParams(withResolvedRemote);
  }

  const withRemote = candidates.find((params) => Boolean(params.remoteName));
  if (withRemote) {
    return withRemote;
  }

  return candidates[0] ?? null;
};

const boundEntries = (entries: Record<string, PrStatusEntry>): Record<string, PrStatusEntry> => {
  const all = Object.entries(entries);
  if (all.length <= PR_MAX_ENTRIES) return entries;
  return Object.fromEntries(all
    .sort(([, left], [, right]) => {
      const leftProtected = left.watchers > 0 || left.isLoading;
      const rightProtected = right.watchers > 0 || right.isLoading;
      if (leftProtected !== rightProtected) return leftProtected ? -1 : 1;
      return Math.max(right.lastRefreshAt, right.lastDiscoveryPollAt)
        - Math.max(left.lastRefreshAt, left.lastDiscoveryPollAt);
    })
    .slice(0, PR_MAX_ENTRIES));
};

const createPrStatusStore = (signal: AbortSignal) => {
  const runtimeKey = getRuntimeKey();
  const stopTimers = new Map<string, () => void>();
  const detailWatchers = new Map<string, Set<() => void>>();
  const inFlight = new Map<string, symbol>();
  const lastRefresh = new Map<string, number>();
  const waiters: Array<(acquired: boolean) => void> = [];
  let active = 0;

  const acquire = (): Promise<boolean> => {
    if (signal.aborted) return Promise.resolve(false);
    if (active >= PR_STATUS_NETWORK_CONCURRENCY) return new Promise(resolve => waiters.push(resolve));
    active += 1;
    return Promise.resolve(true);
  };
  const release = () => {
    const next = waiters.shift();
    if (next) next(true);
    else active -= 1;
  };

  const store = createStore<GitHubPrStatusStore>()((set, get) => ({
    entries: {},
    activeRequestCount: 0,
    totalRequestCount: 0,

    ensureEntry: (key) => {
      if (signal.aborted) return;
      set((state) => {
        if (state.entries[key]) {
          return state;
        }
        const sibling = findResolvedSiblingEntry(state.entries, key);
        const seeded: PrStatusEntry = sibling
          ? {
              ...createEntry(),
              status: sibling.status,
              isInitialStatusResolved: true,
              resolvedRemoteName: sibling.resolvedRemoteName ?? sibling.status?.resolvedRemoteName ?? null,
            }
          : createEntry();
        return {
          entries: boundEntries({
            ...state.entries,
            [key]: seeded,
          }),
        };
      });
    },

    setParams: (key, params) => {
      if (signal.aborted) return;
      set((state) => {
        const current = state.entries[key] ?? createEntry();
        return {
          entries: {
            ...state.entries,
            [key]: mergeParams(current, params),
          },
        };
      });
    },

    startWatching: (key) => {
      if (signal.aborted) return () => {};
      set((state) => {
        const current = state.entries[key] ?? createEntry();
        return {
          entries: {
            ...state.entries,
            [key]: {
              ...current,
              watchers: current.watchers + 1,
            },
          },
        };
      });

      const stopWatching = () => {
        if (signal.aborted) return;
        set((state) => {
          const current = state.entries[key];
          if (!current || current.watchers === 0) return state;
          return { entries: { ...state.entries, [key]: { ...current, watchers: current.watchers - 1 } } };
        });
        if (get().entries[key]?.watchers) return;
        stopTimers.get(key)?.();
        stopTimers.delete(key);
      };
      if (stopTimers.has(key)) return stopWatching;

      const bootstrapTimers = PR_BOOTSTRAP_RETRY_DELAYS_MS.map((delayMs) =>
        window.setTimeout(() => {
          if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
            return;
          }
          const entry = get().entries[key];
          if (!entry || entry.watchers <= 0) {
            return;
          }
          if (entry.status?.pr) {
            return;
          }
          void get().refresh(key, { force: true, silent: true, markInitialResolved: true });
        }, delayMs));

      let lastChecksRefreshAt = Date.now();
      const timerId = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
          return;
        }

        const entry = get().entries[key];
        if (!entry || entry.watchers <= 0) {
          return;
        }

        const hasPr = Boolean(entry.status?.pr);
        if (!hasPr) {
          const now = Date.now();
          if (now - entry.lastDiscoveryPollAt < PR_DISCOVERY_INTERVAL_MS) {
            return;
          }
          set((state) => {
            const current = state.entries[key];
            if (!current) {
              return state;
            }
            return {
              entries: {
                ...state.entries,
                [key]: {
                  ...current,
                  lastDiscoveryPollAt: now,
                },
              },
            };
          });
          void get().refresh(key, { force: true, silent: true, markInitialResolved: true });
          return;
        }

        if (isTerminalPrState(entry.status?.pr?.state)) {
          return;
        }

        const now = Date.now();
        const details = detailWatchers.get(key);
        if (details?.size && isPendingChecks(entry.status) && now - lastChecksRefreshAt >= PR_CHECKS_REFRESH_MS) {
          lastChecksRefreshAt = now;
          for (const refresh of details) refresh();
        }
        const elapsed = now - entry.lastRefreshAt;
        const nextInterval = details?.size && isPendingChecks(entry.status)
          ? PR_OPEN_DEFAULT_INTERVAL_MS
          : getOpenPrRefreshInterval(entry.status);
        if (elapsed < nextInterval) {
          return;
        }

        void get().refresh(key, { force: true, onlyExistingPr: true, silent: true, markInitialResolved: true });
      }, PR_REVALIDATE_INTERVAL_MS);

      stopTimers.set(key, () => {
        window.clearInterval(timerId);
        bootstrapTimers.forEach((id) => window.clearTimeout(id));
      });
      void get().refresh(key, { force: true, silent: true, markInitialResolved: true });
      return stopWatching;
    },

    watchChecks: (key, refresh) => {
      if (signal.aborted) return () => {};
      let watchers = detailWatchers.get(key);
      if (!watchers) detailWatchers.set(key, watchers = new Set());
      const listener = () => refresh();
      watchers.add(listener);
      const stop = get().startWatching(key);
      return () => {
        watchers.delete(listener);
        if (!watchers.size) detailWatchers.delete(key);
        stop();
      };
    },

    refresh: async (key, options) => {
      const state = get();
      const entry = state.entries[key];
      const signature = getSignatureFromEntry(entry);

      if (!entry || !signature || signal.aborted) {
        return;
      }
      const signatureKeys = getKeysBySignature(state.entries, signature);
      const revisions = new Map(signatureKeys.map(candidate => [candidate, state.entries[candidate].paramsRevision]));
      const unchanged = (candidate: string, current: PrStatusEntry | undefined): current is PrStatusEntry =>
        current !== undefined && revisions.get(candidate) === current.paramsRevision;
      const hasExistingPr = signatureKeys.some((signatureKey) => Boolean(state.entries[signatureKey]?.status?.pr));
      if (options?.onlyExistingPr && !hasExistingPr) {
        return;
      }
      const lastRefreshAt = lastRefresh.get(signature) ?? 0;
      if (!options?.force && Date.now() - lastRefreshAt < PR_REVALIDATE_TTL_MS) {
        return;
      }
      if (inFlight.has(signature)) {
        return;
      }

      const params = pickFetchParamsForSignature(state.entries, signature, key);
      if (!params) {
        return;
      }

      const requestToken = Symbol(signature);
      const paramsRevision = entry.paramsRevision;
      const isCurrent = () => (
        !signal.aborted
        && inFlight.get(signature) === requestToken
        && get().entries[key]?.paramsRevision === paramsRevision
      );
      inFlight.set(signature, requestToken);

      set((prev) => {
        const nextEntries = { ...prev.entries };
        signatureKeys.forEach((signatureKey) => {
          const current = nextEntries[signatureKey];
          if (!unchanged(signatureKey, current)) {
            return;
          }
          nextEntries[signatureKey] = {
            ...current,
            isLoading: options?.silent ? current.isLoading : true,
            error: null,
          };
        });
        return {
          entries: nextEntries,
        };
      });

      if (params.githubAuthChecked && params.githubConnected === false) {
        if (!isCurrent()) return;
        set((prev) => {
          const nextEntries = { ...prev.entries };
          signatureKeys.forEach((signatureKey) => {
            const current = nextEntries[signatureKey];
            if (!unchanged(signatureKey, current)) {
              return;
            }
            nextEntries[signatureKey] = {
              ...current,
              status: { connected: false },
              error: null,
              isLoading: options?.silent ? current.isLoading : false,
              isInitialStatusResolved: options?.markInitialResolved === false ? current.isInitialStatusResolved : true,
            };
          });
          return {
            entries: nextEntries,
          };
        });
        if (inFlight.get(signature) === requestToken) inFlight.delete(signature);
        return;
      }

      if (!params.github?.prStatus) {
        if (!isCurrent()) return;
        set((prev) => {
          const nextEntries = { ...prev.entries };
          signatureKeys.forEach((signatureKey) => {
            const current = nextEntries[signatureKey];
            if (!unchanged(signatureKey, current)) {
              return;
            }
            nextEntries[signatureKey] = {
              ...current,
              status: null,
              error: 'GitHub runtime API unavailable',
              isLoading: options?.silent ? current.isLoading : false,
              isInitialStatusResolved: options?.markInitialResolved === false ? current.isInitialStatusResolved : true,
            };
          });
          return {
            entries: nextEntries,
          };
        });
        if (inFlight.get(signature) === requestToken) inFlight.delete(signature);
        return;
      }

      try {
        set((prev) => ({
          ...prev,
          activeRequestCount: prev.activeRequestCount + 1,
          totalRequestCount: prev.totalRequestCount + 1,
        }));
        if (!await acquire()) return;
        let next: GitHubPullRequestStatus;
        try {
          if (!isCurrent()) return;
          // Failed requests need the same non-forced cooldown as successful
          // refreshes. Record only work that reaches the network slot so a
          // stale queued request cannot suppress its replacement.
          lastRefresh.set(signature, Date.now());
          next = await params.github.prStatus(params.directory, params.branch, params.remoteName ?? undefined, { force: options?.force });
        } finally {
          release();
        }
        if (!isCurrent()) return;
        set((prev) => {
          const nextEntries = { ...prev.entries };
          signatureKeys.forEach((signatureKey) => {
            const current = nextEntries[signatureKey];
            if (!unchanged(signatureKey, current)) {
              return;
            }

            // Freshness guard: the server may serve this response from its
            // cache. If we already hold newer data (e.g. checks derived
            // from a fresher pulls/context fetch), keep it and only clear
            // the loading flag — never regress to an older snapshot.
            const currentFetchedAt = current.status?.fetchedAt;
            const nextFetchedAt = next.fetchedAt;
            if (typeof currentFetchedAt === 'number'
              && typeof nextFetchedAt === 'number'
              && nextFetchedAt < currentFetchedAt) {
              nextEntries[signatureKey] = {
                ...current,
                error: null,
                isLoading: options?.silent ? current.isLoading : false,
                isInitialStatusResolved: options?.markInitialResolved === false ? current.isInitialStatusResolved : true,
                lastRefreshAt: Date.now(),
              };
              return;
            }

            const prevPr = current.status?.pr;
            const nextPr = next.pr;
            const shouldCarryBody = Boolean(
              nextPr
              && prevPr
              && nextPr.number === prevPr.number
              && (!nextPr.body || !nextPr.body.trim())
              && typeof prevPr.body === 'string'
              && prevPr.body.trim().length > 0,
            );

            const status = shouldCarryBody && nextPr && prevPr?.body
              ? {
                ...next,
                pr: {
                  ...nextPr,
                  body: prevPr.body,
                },
              }
              : next;

            const resolvedRemoteName = status.resolvedRemoteName ?? current.resolvedRemoteName ?? params.remoteName ?? null;
            const identity = getIdentityFromEntry(current) ?? {
              runtimeKey,
              directory: params.directory,
              branch: params.branch,
              remoteName: params.remoteName ?? null,
            };

            nextEntries[signatureKey] = {
              ...current,
              status,
              error: null,
              isLoading: options?.silent ? current.isLoading : false,
              isInitialStatusResolved: options?.markInitialResolved === false ? current.isInitialStatusResolved : true,
              lastRefreshAt: Date.now(),
              resolvedRemoteName,
              identity: {
                ...identity,
                remoteName: resolvedRemoteName ?? identity.remoteName ?? null,
              },
            };
          });

          return {
            entries: nextEntries,
          };
        });
      } catch (error) {
        if (!isCurrent()) return;
        const message = error instanceof Error ? error.message : String(error);
        set((prev) => {
          const nextEntries = { ...prev.entries };
          signatureKeys.forEach((signatureKey) => {
            const current = nextEntries[signatureKey];
            if (!unchanged(signatureKey, current)) {
              return;
            }
            nextEntries[signatureKey] = {
              ...current,
              error: message || 'Failed to load PR status',
              isLoading: options?.silent ? current.isLoading : false,
              isInitialStatusResolved: options?.markInitialResolved === false ? current.isInitialStatusResolved : true,
            };
          });
          return {
            entries: nextEntries,
          };
        });
      } finally {
        if (inFlight.get(signature) === requestToken) inFlight.delete(signature);
        if (!signal.aborted) {
          set((prev) => ({ ...prev, activeRequestCount: Math.max(0, prev.activeRequestCount - 1) }));
        }
      }
    },

    updateStatus: (key, updater) => {
      if (signal.aborted) return;
      set((state) => {
        const current = state.entries[key] ?? createEntry();
        return {
          entries: {
            ...state.entries,
            [key]: {
              ...current,
              status: updater(current.status),
            },
          },
        };
      });
    },
  }));
  signal.addEventListener('abort', () => {
    for (const stop of stopTimers.values()) stop();
    stopTimers.clear();
    detailWatchers.clear();
    inFlight.clear();
    lastRefresh.clear();
    for (const waiter of waiters.splice(0)) waiter(false);
    store.setState({ entries: {}, activeRequestCount: 0 });
  }, { once: true });
  return store;
};

const statusOwner = Symbol('Host pull request status');
const getPrStatusStore = () => getHostSessionResource(statusOwner, createPrStatusStore);
export const useGitHubPrStatusStore = Object.assign(function usePrStatus<T>(selector: (state: GitHubPrStatusStore) => T): T {
  useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  return useStore(getPrStatusStore(), selector);
}, { getState: () => getPrStatusStore().getState() });
