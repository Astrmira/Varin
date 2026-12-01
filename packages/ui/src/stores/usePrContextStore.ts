import { useSyncExternalStore } from 'react';
import { createStore, useStore } from 'zustand';
import { getHostSessionResource, getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged } from '@varin/application-client';
import type {
  GitHubAPI,
  GitHubPullRequestContextResult,
  GitHubRepoSelector,
} from '@varin/application-client';

const PR_CONTEXT_TTL_MS = 30_000;
const PR_CONTEXT_MAX_ENTRIES = 20;

export const getPrContextKey = (directory: string, number: number, sourceRepo?: GitHubRepoSelector | null): string =>
  JSON.stringify([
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

const boundEntries = (entries: Record<string, PrContextEntry>): Record<string, PrContextEntry> => {
  const all = Object.entries(entries);
  if (all.length <= PR_CONTEXT_MAX_ENTRIES) return entries;
  return Object.fromEntries(all
    .sort(([, left], [, right]) => right.fetchedAt - left.fetchedAt)
    .slice(0, PR_CONTEXT_MAX_ENTRIES));
};

const createPrContextStore = (signal: AbortSignal) => {
  const inFlight = new Map<string, PrContextRequest>();
  const store = createStore<PrContextStoreState>()((set, get) => ({
    entries: {},

    ensure: async (github, directory, number, options) => {
      if (signal.aborted) return null;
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
      if (signal.aborted) return;
      const owner = sourceRepo?.owner.toLowerCase() ?? null;
      const repo = sourceRepo?.repo.toLowerCase() ?? null;
      const matches = (key: string): boolean => {
        const [cachedDirectory, cachedNumber, cachedOwner, cachedRepo] = JSON.parse(key);
        return cachedDirectory === directory && (number == null || cachedNumber === number)
          && (sourceRepo === undefined || (owner === cachedOwner && repo === cachedRepo));
      };
      for (const key of inFlight.keys()) if (matches(key)) inFlight.delete(key);
      set((state) => ({ entries: Object.fromEntries(Object.entries(state.entries).filter(([key]) => !matches(key))) }));
    },
  }));
  signal.addEventListener('abort', () => {
    inFlight.clear();
    store.setState({ entries: {} });
  }, { once: true });
  return store;
};

const contextOwner = Symbol('Host pull request context');
const getPrContextStore = () => getHostSessionResource(contextOwner, createPrContextStore);
export const usePrContextStore = Object.assign(function usePrContext<T>(selector: (state: PrContextStoreState) => T): T {
  useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  return useStore(getPrContextStore(), selector);
}, { getState: () => getPrContextStore().getState() });
