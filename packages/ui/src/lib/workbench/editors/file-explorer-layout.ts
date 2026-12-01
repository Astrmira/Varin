import { getHostSessionResource, getRuntimeKey } from '@varin/application-client';
import { createStore } from 'zustand/vanilla';
import { persist } from 'zustand/middleware';
import { createDeferredSafeJSONStorage } from '@/stores/utils/safeStorage';

type RootLayout = {
  sourceRoot: string;
  expandedPaths: string[];
  legacyOpenPaths?: string[];
  legacySelectedPath?: string | null;
};
type ByRoot = Record<string, RootLayout>;
type LayoutState = { runtimeSnapshots: Record<string, { byRoot: ByRoot }> };

const EMPTY_PATHS: readonly string[] = [];
const sessionKey = Symbol('file explorer layout');
const normalize = (value: string): string => {
  const raw = value.replace(/\\/g, '/');
  const path = (raw.startsWith('//') ? '/' : '') + raw.replace(/\/+/g, '/');
  return path === '/' || /^[A-Za-z]:\/$/.test(path) ? path : path.replace(/\/+$/, '');
};
const comparable = (value: string) => /^[A-Za-z]:\//.test(value) ? value.toLowerCase() : value;
const withSlash = (value: string) => value.endsWith('/') ? value : `${value}/`;
const contains = (root: string, path: string) => Boolean(root && path && (
  comparable(root) === comparable(path) || comparable(path).startsWith(comparable(withSlash(root)))
));

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function readLayout(value: unknown): LayoutState {
  const runtimeSnapshots: LayoutState['runtimeSnapshots'] = {};
  for (const [key, snapshot] of Object.entries(asRecord(asRecord(value).runtimeSnapshots))) {
    const byRoot: ByRoot = {};
    for (const [savedKey, saved] of Object.entries(asRecord(asRecord(snapshot).byRoot))) {
      const row = asRecord(saved);
      const root = normalize(typeof row.sourceRoot === 'string' ? row.sourceRoot : savedKey);
      if (!root || Object.keys(row).length === 0) continue;
      const paths = (input: unknown): string[] => Array.isArray(input)
        ? [...new Set(input.filter((item): item is string => typeof item === 'string')
          .map(normalize).filter(path => contains(root, path)))]
        : [];
      const legacyOpenPaths = paths(row.legacyOpenPaths ?? row.openPaths);
      const candidate = row.legacySelectedPath ?? row.selectedPath;
      const selected = typeof candidate === 'string' ? normalize(candidate) : '';
      const legacySelectedPath = contains(root, selected) ? selected : legacyOpenPaths[0] ?? null;
      byRoot[typeof row.sourceRoot === 'string' ? savedKey : root] = {
        sourceRoot: root, expandedPaths: paths(row.expandedPaths),
        ...(legacyOpenPaths.length > 0 && { legacyOpenPaths }),
        ...(legacySelectedPath && { legacySelectedPath }),
      };
    }
    runtimeSnapshots[key] = { byRoot };
  }
  return { runtimeSnapshots };
}

export const fileExplorerLayoutStore = createStore<LayoutState>()(persist(
  () => ({ runtimeSnapshots: {} }),
  {
    name: 'varin.filesExplorer.v1',
    storage: createDeferredSafeJSONStorage(),
    merge: persisted => readLayout(persisted),
  },
));

function createFileExplorerLayout(runtimeKey: string, signal: AbortSignal) {
  const store = fileExplorerLayoutStore;
  const partition = (state: LayoutState) => state.runtimeSnapshots[runtimeKey]?.byRoot;
  const update = (key: string, updater: (current: RootLayout | undefined) => RootLayout | undefined) => {
    if (signal.aborted) return;
    const state = store.getState();
    const byRoot = partition(state);
    const current = byRoot?.[key];
    const next = updater(current);
    if (!next || next === current) return;
    store.setState({ runtimeSnapshots: {
      ...state.runtimeSnapshots, [runtimeKey]: { byRoot: { ...byRoot, [key]: next } },
    } });
  };
  const changePaths = (rootValue: string, scopeKey: string | undefined, change: (paths: readonly string[], root: string) => string[]) => {
    const root = normalize(rootValue);
    if (!root) return;
    update(scopeKey ?? root, current => ({
      ...current, sourceRoot: root, expandedPaths: change(current?.expandedPaths ?? EMPTY_PATHS, root),
    }));
  };
  return {
    signal,
    subscribe(listener: () => void): () => void {
      return store.subscribe((state, previous) => {
        if (!signal.aborted && partition(state) !== partition(previous)) listener();
      });
    },
    expandedPaths(key: string): readonly string[] {
      return partition(store.getState())?.[key]?.expandedPaths ?? EMPTY_PATHS;
    },
    consumeLegacyEditorTabs(rootValue: string): { openPaths: string[]; selectedPath: string | null } {
      const root = normalize(rootValue);
      const current = partition(store.getState())?.[root];
      const openPaths = [...(current?.legacyOpenPaths ?? [])];
      const selectedPath = current?.legacySelectedPath ?? null;
      if (openPaths.length > 0 || selectedPath) {
        update(root, entry => entry && { sourceRoot: entry.sourceRoot, expandedPaths: entry.expandedPaths });
      }
      return { openPaths, selectedPath };
    },
    toggleExpandedPath(root: string, pathValue: string, scopeKey?: string): void {
      const path = normalize(pathValue);
      if (!contains(normalize(root), path)) return;
      changePaths(root, scopeKey, paths => paths.includes(path) ? paths.filter(item => item !== path) : [...paths, path]);
    },
    collapseAllExpandedPaths(root: string, scopeKey?: string): void {
      changePaths(root, scopeKey, () => []);
    },
    removeExpandedPathsByPrefix(root: string, prefixValue: string, scopeKey?: string): void {
      const prefix = normalize(prefixValue);
      if (!prefix) return;
      changePaths(root, scopeKey, paths => paths.filter(path => !contains(prefix, path)));
    },
    renameExpandedPathsByPrefix(rootValue: string, fromValue: string, toValue: string, scopeKey?: string): void {
      const root = normalize(rootValue), from = normalize(fromValue), to = normalize(toValue);
      if (!contains(root, from) || !contains(root, to)) return;
      changePaths(root, scopeKey, paths => paths.map(path => {
        if (!contains(from, path)) return path;
        return comparable(path) === comparable(from) ? to : withSlash(to) + path.slice(withSlash(from).length);
      }));
    },
  };
}

export const getFileExplorerLayout = () => getHostSessionResource(sessionKey, signal => createFileExplorerLayout(getRuntimeKey(), signal));
