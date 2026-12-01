import { create } from 'zustand';
import { getHostSessionResource, getRuntimeEndpointGeneration, getRuntimeKey } from '@varin/application-client';
import type {
  GitHubAPI,
  GitHubPullRequestContextResult,
  GitHubRepoSelector,
} from '@varin/application-client';

const PR_CONTEXT_TTL_MS = 30_000;
const PR_CONTEXT_MAX_ENTRIES = 20;
const PR_CHECKS_REFRESH_MS = 35_000;

export const getPrContextKey = (directory: string, number: number, sourceRepo?: GitHubRepoSelector | null): string =>
  JSON.stringify([
    getRuntimeEndpointGeneration(),
    getRuntimeKey(),
    directory,
    number,
    sourceRepo?.owner.toLowerCase(),
    sourceRepo?.repo.toLowerCase(),
  ]);

type PrContextEntry = {
  result: GitHubPullRequestContextResult | null;
  /** Whether `result` was fetched with check details included. */
  hasCheckDetails: boolean;
  fetchedAt: number;
  isLoading: boolean;
  error: string | null;
};

type EnsureOptions = {
  includeCheckDetails?: boolean;
  sourceRepo?: GitHubRepoSelector | null;
  force?: boolean;
};

interface PrContextStoreState {
  entries: Record<string, PrContextEntry>;
  /**
   * Fetch (or reuse) the PR context for directory#number. Deduplicates
   * concurrent callers and serves a fresh-enough cached result; a
   * details-inclusive result satisfies detail-free requests.
   */
  ensure: (
    github: GitHubAPI,
    directory: string,
    number: number,
    options?: EnsureOptions,
  ) => Promise<GitHubPullRequestContextResult | null>;
  invalidate: (directory: string, number?: number, sourceRepo?: GitHubRepoSelector | null) => void;
  watchChecks: (github: GitHubAPI, directory: string, number: number, sourceRepo?: GitHubRepoSelector | null) => () => void;
  resetForRuntimeSwitch: () => void;
}

const createEntry = (): PrContextEntry => ({
  result: null,
  hasCheckDetails: false,
  fetchedAt: 0,
  isLoading: false,
  error: null,
});

type PrContextRequest = {
  includeCheckDetails: boolean;
  promise: Promise<GitHubPullRequestContextResult | null>;
};

const prQueries = Symbol('Repository pull request queries');
const getQueries = () => getHostSessionResource(prQueries, signal => {
  const inFlight = new Map<string, PrContextRequest>();
  const checksWatchers = new Map<string, { count: number; timer: number }>();
  const clear = () => {
    for (const { timer } of checksWatchers.values()) window.clearInterval(timer);
    checksWatchers.clear();
    inFlight.clear();
  };
  signal.addEventListener('abort', clear, { once: true });
  return { inFlight, checksWatchers, clear, signal };
});

const boundEntries = (entries: Record<string, PrContextEntry>): Record<string, PrContextEntry> => {
  const all = Object.entries(entries);
  if (all.length <= PR_CONTEXT_MAX_ENTRIES) return entries;
  return Object.fromEntries(all
    .sort(([, left], [, right]) => right.fetchedAt - left.fetchedAt)
    .slice(0, PR_CONTEXT_MAX_ENTRIES));
};

export const usePrContextStore = create<PrContextStoreState>()((set, get) => ({
  entries: {},

  ensure: async (github, directory, number, options) => {
    const { inFlight, signal } = getQueries();
    const sourceRepo = options?.sourceRepo ?? null;
    const key = getPrContextKey(directory, number, sourceRepo);
    const includeCheckDetails = options?.includeCheckDetails ?? false;

    const existing = get().entries[key];
    const isFresh = existing
      && existing.result
      && Date.now() - existing.fetchedAt < PR_CONTEXT_TTL_MS
      && (existing.hasCheckDetails || !includeCheckDetails);
    if (!options?.force && isFresh) {
      return existing.result;
    }

    const pending = inFlight.get(key);
    if (pending) {
      if (pending.includeCheckDetails || !includeCheckDetails) return pending.promise;
      await pending.promise;
      if (signal.aborted) return null;
      return get().ensure(github, directory, number, options);
    }

    const isCurrent = (): boolean =>
      !signal.aborted && inFlight.get(key) === request;
    const load = async (): Promise<GitHubPullRequestContextResult | null> => {
      try {
        if (!isCurrent()) return null;
        set((state) => ({
          entries: {
            ...state.entries,
            [key]: { ...(state.entries[key] ?? createEntry()), isLoading: true, error: null },
          },
        }));
        const result = await github.prContext(directory, number, {
          includeDiff: false,
          includeCheckDetails,
          sourceRepo,
        });
        if (!isCurrent()) return null;
        set((state) => ({
          entries: boundEntries({
            ...state.entries,
            [key]: {
              result,
              hasCheckDetails: includeCheckDetails,
              fetchedAt: Date.now(),
              isLoading: false,
              error: null,
            },
          }),
        }));
        return result;
      } catch (error) {
        if (!isCurrent()) return null;
        const message = error instanceof Error ? error.message : 'Failed to load pull request context';
        set((state) => ({
          entries: {
            ...state.entries,
            [key]: { ...(state.entries[key] ?? createEntry()), isLoading: false, error: message },
          },
        }));
        return null;
      } finally {
        if (inFlight.get(key) === request) inFlight.delete(key);
      }
    };

    const request: PrContextRequest = { includeCheckDetails, promise: Promise.resolve().then(load) };
    inFlight.set(key, request);
    return request.promise;
  },

  invalidate: (directory, number, sourceRepo) => {
    const { inFlight } = getQueries();
    const generation = getRuntimeEndpointGeneration();
    const runtimeKey = getRuntimeKey();
    const owner = sourceRepo?.owner.toLowerCase() ?? null;
    const repo = sourceRepo?.repo.toLowerCase() ?? null;
    const matches = (key: string): boolean => {
      const [cachedGeneration, cachedRuntime, cachedDirectory, cachedNumber, cachedOwner, cachedRepo] = JSON.parse(key);
      return cachedGeneration === generation && cachedRuntime === runtimeKey
        && cachedDirectory === directory && (number == null || cachedNumber === number)
        && (sourceRepo === undefined || (owner === cachedOwner && repo === cachedRepo));
    };
    for (const key of inFlight.keys()) if (matches(key)) inFlight.delete(key);
    set((state) => ({ entries: Object.fromEntries(Object.entries(state.entries).filter(([key]) => !matches(key))) }));
  },

  watchChecks: (github, directory, number, sourceRepo) => {
    const { checksWatchers, signal } = getQueries();
    const key = getPrContextKey(directory, number, sourceRepo);
    let watcher = checksWatchers.get(key);
    if (!watcher) {
      const timer = window.setInterval(() => {
        if (document.visibilityState === 'hidden' || signal.aborted) return;
        void get().ensure(github, directory, number, { includeCheckDetails: true, sourceRepo, force: true });
      }, PR_CHECKS_REFRESH_MS);
      watcher = { count: 0, timer };
      checksWatchers.set(key, watcher);
    }
    watcher.count++;
    return () => {
      if (checksWatchers.get(key) !== watcher) return;
      watcher.count--;
      if (watcher.count > 0) return;
      window.clearInterval(watcher.timer);
      checksWatchers.delete(key);
    };
  },

  resetForRuntimeSwitch: () => {
    getQueries().clear();
    set({ entries: {} });
  },
}));
