import { getHostSessionResource, getRuntimeKey } from '@varin/application-client';
import { restoreEditorWorkbenchSnapshot, serializeEditorWorkbenchSnapshot } from './snapshot';
import type { EditorWorkbenchState, SnapshotRestoreResult } from './types';

type PersistBackend = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

const memory = new Map<string, string>();
let backendOverride: PersistBackend | undefined;
const editorPersistence = Symbol('editor persistence');
const currentPersistence = () => getHostSessionResource(editorPersistence, signal => {
  const state = {
    runtimeKey: getRuntimeKey(),
    timers: new Map<string, ReturnType<typeof setTimeout>>(),
    lastGood: new Map<string, EditorWorkbenchState>(),
    dirty: new Set<string>(),
  };
  signal.addEventListener('abort', () => flush(state), { once: true });
  return state;
});
type EditorPersistence = ReturnType<typeof currentPersistence>;

const defaultBackend = (): PersistBackend => {
  if (backendOverride) return backendOverride;
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    // Restricted storage falls back to memory.
  }
  return {
    getItem: (key) => memory.get(key) ?? null,
    setItem: (key, value) => {
      memory.set(key, value);
    },
    removeItem: (key) => {
      memory.delete(key);
    },
  };
};

export const setEditorWorkbenchPersistBackendForTests = (backend?: PersistBackend): void => {
  backendOverride = backend;
};

export const editorWorkbenchPersistKey = (workspaceId: string, runtimeKey = getRuntimeKey()): string => (
  `varin.editor-workbench:${runtimeKey}:${workspaceId}`
);

export const rememberLastGoodEditorWorkbench = (state: EditorWorkbenchState): void => {
  currentPersistence().lastGood.set(state.workspaceId, state);
};

export const rememberEditorViewState = (state: EditorWorkbenchState): void => {
  const current = currentPersistence();
  current.lastGood.set(state.workspaceId, state);
  current.dirty.add(state.workspaceId);
};

export const readPersistedEditorWorkbench = (workspaceId: string): SnapshotRestoreResult => {
  const key = editorWorkbenchPersistKey(workspaceId, currentPersistence().runtimeKey);
  try {
    const raw = defaultBackend().getItem(key);
    return restoreEditorWorkbenchSnapshot(raw, workspaceId);
  } catch (error) {
    return {
      status: 'failure',
      errorMessage: error instanceof Error ? error.message : String(error),
    };
  }
};

const write = (owner: EditorPersistence, workspaceId: string): void => {
  const state = owner.lastGood.get(workspaceId);
  if (!state) return;
  const key = editorWorkbenchPersistKey(workspaceId, owner.runtimeKey);
  try {
    defaultBackend().setItem(key, JSON.stringify(serializeEditorWorkbenchSnapshot(state)));
    owner.dirty.delete(workspaceId);
  } catch {
    // Keep last-good in memory; a failed write must not clear it.
  }
};

export const schedulePersistedEditorWorkbench = (workspaceId: string): void => {
  const owner = currentPersistence();
  owner.dirty.add(workspaceId);
  clearTimeout(owner.timers.get(workspaceId));
  owner.timers.set(workspaceId, setTimeout(() => flush(owner, workspaceId), 400));
};

function flush(owner: EditorPersistence, workspaceId?: string): void {
  for (const id of workspaceId ? [workspaceId] : owner.dirty) {
    clearTimeout(owner.timers.get(id));
    owner.timers.delete(id);
    write(owner, id);
  }
}

export const flushPersistedEditorWorkbench = (workspaceId?: string): void => flush(currentPersistence(), workspaceId);

export const lastGoodEditorWorkbench = (workspaceId: string): EditorWorkbenchState | undefined => (
  currentPersistence().lastGood.get(workspaceId)
);

export const resetEditorWorkbenchPersistForTests = (): void => {
  const owner = currentPersistence();
  for (const timer of owner.timers.values()) clearTimeout(timer);
  owner.timers.clear();
  owner.lastGood.clear();
  owner.dirty.clear();
  memory.clear();
};

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => flushPersistedEditorWorkbench(), { capture: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPersistedEditorWorkbench();
  });
  document.addEventListener('freeze', () => flushPersistedEditorWorkbench());
}
