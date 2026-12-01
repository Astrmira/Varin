import { useSyncExternalStore } from 'react';
import { getRegisteredRuntimeAPIs } from '@/lib/runtime-api/registry';
import {
  createResourceFilesHttpAPI, getHostSessionResource, getRuntimeEndpointGeneration, subscribeRuntimeEndpointChanged,
  type FileSearchResult, type ResourceFileLocation,
} from '@varin/application-client';
import { assertFileEnumeration, projectAbsolutePath } from '@/lib/projectFileOperations';

const CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 40;
const DEFAULT_SEARCH_LIMIT = 60;

interface FileSearchCacheEntry {
  files: VarinFileSearchResults;
  timestamp: number;
}

interface FileSearchOptions {
  includeHidden?: boolean;
  respectGitignore?: boolean;
  type?: 'file' | 'directory';
  location?: ResourceFileLocation;
  signal?: AbortSignal;
}

export type VarinFileSearchResults = VarinFileSearchHit[] & { incomplete?: boolean };

export interface VarinFileSearchHit {
  extension?: string;
  name: string;
  path: string;
  relativePath: string;
}

const normalizePath = (value: string): string => value.replace(/\\/g, '/').replace(/\/+$/, '');

const toRelativePath = (directory: string, result: FileSearchResult): string => {
  const preview = result.preview?.[0];
  if (typeof preview === 'string' && preview.trim()) return normalizePath(preview.trim()).replace(/^\/+/, '');
  const path = normalizePath(result.path);
  const root = normalizePath(directory);
  return path.toLocaleLowerCase().startsWith(`${root.toLocaleLowerCase()}/`)
    ? path.slice(root.length + 1)
    : path;
};

const toFileHit = (directory: string, result: FileSearchResult): VarinFileSearchHit => {
  const path = normalizePath(result.path);
  const relativePath = toRelativePath(directory, result);
  const name = path.split('/').filter(Boolean).pop() || relativePath || path;
  return {
    name,
    path,
    relativePath,
    ...(name.includes('.') ? { extension: name.split('.').pop()?.toLowerCase() } : {}),
  };
};

const toDirectoryHits = (
  directory: string,
  results: FileSearchResult[],
  query: string,
  limit: number,
): VarinFileSearchResults => {
  const root = normalizePath(directory);
  const normalizedQuery = query.toLocaleLowerCase();
  const hits = new Map<string, VarinFileSearchHit>();
  for (const result of results) {
    const segments = toRelativePath(directory, result).split('/').filter(Boolean);
    segments.pop();
    for (let index = 1; index <= segments.length; index += 1) {
      const relativePath = segments.slice(0, index).join('/');
      if (normalizedQuery && !relativePath.toLocaleLowerCase().includes(normalizedQuery)) continue;
      const path = `${root}/${relativePath}`;
      hits.set(path.toLocaleLowerCase(), {
        name: segments[index - 1] ?? relativePath,
        path,
        relativePath,
      });
      if (hits.size >= limit) return [...hits.values()];
    }
  }
  return [...hits.values()];
};

const buildCacheKey = (
  directory: string,
  query: string,
  limit: number,
  includeHidden: boolean,
  respectGitignore: boolean,
  type: 'file' | 'directory',
  location?: ResourceFileLocation
) => {
  const normalizedDirectory = directory.trim();
  const normalizedQuery = query.trim().toLowerCase();
  return JSON.stringify([normalizedDirectory, normalizedQuery, limit, includeHidden, respectGitignore, type, location]);
};

const cacheKeyMatchesDirectory = (cacheKey: string, directory: string) => {
  try {
    const value: unknown = JSON.parse(cacheKey);
    return Array.isArray(value) && value[0] === directory;
  } catch {
    return false;
  }
};

const fileSearchOwner = Symbol('Host filename searches');

export const getFileSearch = () => getHostSessionResource(fileSearchOwner, hostSignal => {
  const cache = new Map<string, FileSearchCacheEntry>();
  const inFlight = new Map<string, { result: Promise<VarinFileSearchResults>; shared: boolean }>();
  const invalidateDirectory = (directory?: string | null): void => {
    const normalized = directory?.trim();
    if (!normalized) {
      cache.clear();
      inFlight.clear();
      return;
    }
    for (const key of cache.keys()) {
      if (cacheKeyMatchesDirectory(key, normalized)) cache.delete(key);
    }
    for (const key of inFlight.keys()) {
      if (cacheKeyMatchesDirectory(key, normalized)) inFlight.delete(key);
    }
  };
  hostSignal.addEventListener('abort', () => invalidateDirectory(), { once: true });
  const searchFiles = async (
    directory: string, query: string, limit = DEFAULT_SEARCH_LIMIT, options?: FileSearchOptions,
  ): Promise<VarinFileSearchResults> => {
    const signal = options?.signal ? AbortSignal.any([hostSignal, options.signal]) : hostSignal;
    signal.throwIfAborted();
    const normalizedDirectory = directory.trim();
    if (!normalizedDirectory) return [];

    const normalizedQuery = typeof query === 'string' ? query.trim() : '';
    const includeHidden = Boolean(options?.includeHidden);
    const respectGitignore = options?.respectGitignore ?? true;
    const type = options?.type === 'directory' ? 'directory' : 'file';
    const location = options?.location;
    const key = buildCacheKey(normalizedDirectory, normalizedQuery, limit, includeHidden, respectGitignore, type, location);
    const cached = cache.get(key);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) return cached.files;
    const pending = inFlight.get(key);
    if (pending?.shared && !options?.signal) return pending.result;

    const maxResults = type === 'directory' ? Math.max(limit * 4, limit) : limit;
    let incomplete = false;
    const filesRuntime = getRegisteredRuntimeAPIs()?.files;
    if (!filesRuntime && !location) throw new Error('Files runtime is unavailable');
    const request = location
      ? createResourceFilesHttpAPI().request({
          ...location,
          command: { kind: 'filename-search', path: '', query: normalizedQuery,
            ...(Number.isFinite(limit) ? { maxResults } : {}), includeHidden, respectGitignore },
        }, signal).then(result => {
          if (result.kind !== 'filename-search') throw new Error('Source file search is unavailable');
          assertFileEnumeration(result.enumerationStatus);
          incomplete = result.enumerationStatus === 'incomplete';
          return result.results.map(hit => ({ ...hit, path: projectAbsolutePath(location, hit.path), preview: [hit.path] }));
        })
      : filesRuntime!.search({ directory: normalizedDirectory, query: normalizedQuery, maxResults, includeHidden, respectGitignore }, { signal });

    const search = request.then(results => {
      signal.throwIfAborted();
      const files: VarinFileSearchResults = type === 'directory'
        ? toDirectoryHits(normalizedDirectory, results, normalizedQuery, limit)
        : results.map(result => toFileHit(normalizedDirectory, result)).slice(0, limit);
      if (incomplete) files.incomplete = true;
      if (inFlight.get(key)?.result === search) {
        cache.delete(key);
        cache.set(key, { files, timestamp: Date.now() });
        if (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
      }
      return files;
    }).finally(() => {
      if (inFlight.get(key)?.result === search) inFlight.delete(key);
    });
    inFlight.set(key, { result: search, shared: !options?.signal });
    return search;
  };

  return { searchFiles, invalidateDirectory };
});

export function useFileSearch() {
  useSyncExternalStore(subscribeRuntimeEndpointChanged, getRuntimeEndpointGeneration, getRuntimeEndpointGeneration);
  return getFileSearch().searchFiles;
}
