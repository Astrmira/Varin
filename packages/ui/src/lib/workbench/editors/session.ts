import { getEditorResourceWorkspace } from './resource-workspace';
import { getHostSessionResource } from '@varin/application-client';
import { restoreEditorWorkbenchSnapshot } from './snapshot';
import {
  activeEditorTab,
  closeEditorGroup,
  closeEditorTab,
  closeEditorTabsByResourcePrefix,
  createEmptyEditorWorkbench,
  listEditorGroups,
  listOpenResourceIds,
  moveEditorTab,
  openEditor,
  pinEditorTab,
  renameEditorResourcePrefix,
  setActiveEditor,
  setEditorSplitRatio,
  splitEditorGroup,
  updateEditorViewState,
  type EditorIdFactory,
} from './groups';
import {
  lastGoodEditorWorkbench,
  readPersistedEditorWorkbench,
  rememberEditorViewState,
  rememberLastGoodEditorWorkbench,
  resetEditorWorkbenchPersistForTests,
  schedulePersistedEditorWorkbench,
} from './persist';
import { resetWorkbenchPanelsForRuntimeSwitch } from './panels';
import { resolveEditorProviderId } from './providers';
import type { EditorViewState, EditorWorkbenchState } from './types';
import { closeEmbeddedBrowserPageId } from '@/lib/browser-page';
import { getRegisteredRuntimeAPIs } from '@/lib/runtime-api/registry';
import { retainEditorWorkspace } from '@/lib/documents/workspace-retention';

const editorWorkbench = Symbol('editor workbench');
const editorSession = () => getHostSessionResource(editorWorkbench, signal => ({
  signal,
  byWorkspace: new Map<string, EditorWorkbenchState>(),
  activeWorkspaceId: undefined as string | undefined,
}));

const listeners = new Set<() => void>();
const viewStateListeners = new Set<() => void>();
const createId: EditorIdFactory = () => crypto.randomUUID();

const emit = (): void => {
  for (const listener of listeners) listener();
  for (const listener of viewStateListeners) listener();
};

/** Cursor/status consumers subscribe without rerendering the entire editor layout. */
export const subscribeEditorViewState = (listener: () => void): (() => void) => {
  viewStateListeners.add(listener);
  return () => { viewStateListeners.delete(listener); };
};

export const subscribeEditorWorkbench = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const peekEditorWorkbench = (workspaceId: string | undefined): EditorWorkbenchState | undefined => (
  workspaceId ? editorSession().byWorkspace.get(workspaceId) : undefined
);

export const listEditorWorkbenches = (): readonly EditorWorkbenchState[] => (
  [...editorSession().byWorkspace.values()]
);

const persistStructural = (state: EditorWorkbenchState): EditorWorkbenchState => {
  const session = editorSession();
  rememberLastGoodEditorWorkbench(state);
  schedulePersistedEditorWorkbench(state.workspaceId);
  const resource = getEditorResourceWorkspace(state.workspaceId);
  const documents=resource?.scope.api ?? getRegisteredRuntimeAPIs()?.documents;
  const documentWorkspaceId=resource?.documentWorkspaceId ?? state.workspaceId;
  if(documents){
    const retained=listOpenResourceIds(state.tree).length>0 || Boolean(resource && [...session.byWorkspace.values()].some(other => {
      if (other.workspaceId === state.workspaceId || !listOpenResourceIds(other.tree).length) return false;
      const context = getEditorResourceWorkspace(other.workspaceId);
      return context?.scope === resource.scope && context.documentWorkspaceId === documentWorkspaceId;
    }));
    // Enqueue the durable state before importing anything. A quick close/open
    // must preserve user order even when the first dynamic import is cold.
    const retention=retainEditorWorkspace(documents,documentWorkspaceId,retained);
    void (async()=>{
      if(!retained){
        const documents=await import('@/lib/documents/session');
        const current=session.byWorkspace.get(state.workspaceId);
        if (!session.signal.aborted && (!current || listOpenResourceIds(current.tree).length === 0)) {
          if (resource) resource.scope.documents.releaseClosedWorkspace(documentWorkspaceId);
          else documents.releaseClosedDocumentWorkspace(documentWorkspaceId);
        }
      }
      await retention;
    })().catch(error=>console.error('[Documents] Saved editor source retention failed:',error));
  }
  return state;
};

// Recheck after React/model subscribers have observed the structural change.
// Separate workbenches may expose aliases for the same physical file.
async function releaseClosedResources(session: ReturnType<typeof editorSession>, workspaceId: string, removed: string[]) {
  const { peekDocumentRegistry } = await import('@/lib/documents/session');
  if (session.signal.aborted) return;
  const resource = getEditorResourceWorkspace(workspaceId);
  const registry = resource?.scope.documents ?? peekDocumentRegistry();
  if (!registry) return;
  const stillOpen = new Set<string>();
  for (const workbench of session.byWorkspace.values()) {
    const other = getEditorResourceWorkspace(workbench.workspaceId);
    if ((other?.scope.documents ?? peekDocumentRegistry()) !== registry) continue;
    const workspaceId = other?.documentWorkspaceId ?? workbench.workspaceId;
    for (const resourceId of listOpenResourceIds(workbench.tree)) stillOpen.add(registry.keyFor({ workspaceId, resourceId }));
  }
  for (const resourceId of removed) {
    const identity = { workspaceId: resource?.documentWorkspaceId ?? workspaceId, resourceId };
    if (!stillOpen.has(registry.keyFor(identity))) registry.releaseClosedDocument(identity);
  }
}

export const replaceEditorWorkbench = (
  state: EditorWorkbenchState,
  options?: { persist?: boolean; notify?: boolean },
): EditorWorkbenchState => {
  const session = editorSession();
  const previous = session.byWorkspace.get(state.workspaceId);
  if (previous && previous.tree !== state.tree) {
    const open = new Set(listOpenResourceIds(state.tree));
    const closed = listOpenResourceIds(previous.tree).filter(id => !open.has(id));
    if (closed.length) void releaseClosedResources(session, state.workspaceId, closed)
      .catch(error => console.error('[Documents] Failed to release closed documents:', error));
    const retainedPages = new Set(listEditorGroups(state.tree).flatMap(group => group.tabs.map(tab => tab.viewState.browserPageId)));
    for (const tab of listEditorGroups(previous.tree).flatMap(group => group.tabs)) {
      const pageId = tab.viewState.browserPageId;
      if (pageId && !tab.viewState.browserBinding && !retainedPages.has(pageId)) closeEmbeddedBrowserPageId(pageId);
    }
  }
  session.byWorkspace.set(state.workspaceId, state);
  rememberLastGoodEditorWorkbench(state);
  if (options?.persist !== false) persistStructural(state);
  if (options?.notify !== false) emit();
  return state;
};

export const ensureEditorWorkbench = (
  workspaceId: string,
  hydrate?: { resourceIds: string[]; selectedResourceId?: string },
): EditorWorkbenchState => {
  const session = editorSession();
  const existing = session.byWorkspace.get(workspaceId);
  if (existing) return existing;

  const persisted = readPersistedEditorWorkbench(workspaceId);
  if (persisted.status === 'ready') {
    session.byWorkspace.set(workspaceId, persisted.state);
    rememberLastGoodEditorWorkbench(persisted.state);
    if (persisted.migrated) schedulePersistedEditorWorkbench(workspaceId);
    emit();
    return persisted.state;
  }

  const preservePersist = persisted.status === 'failure' || persisted.status === 'malformed';
  if (preservePersist) {
    const lastGood = lastGoodEditorWorkbench(workspaceId);
    if (lastGood) {
      session.byWorkspace.set(workspaceId, lastGood);
      emit();
      return lastGood;
    }
  }

  let created = createEmptyEditorWorkbench(workspaceId, createId);
  if (hydrate?.resourceIds.length) {
    for (const resourceId of hydrate.resourceIds) {
      created = openEditor(created, {
        resourceId,
        providerId: resolveEditorProviderId(resourceId),
      }, createId);
    }
    if (hydrate.selectedResourceId) {
      const group = created.tree.type === 'group' ? created.tree : undefined;
      const tab = group?.tabs.find((candidate) => candidate.resourceId === hydrate.selectedResourceId);
      if (group && tab) {
        created = setActiveEditor(created, group.groupId, tab.tabId);
      }
    }
  }
  session.byWorkspace.set(workspaceId, created);
  if (!preservePersist) {
    rememberLastGoodEditorWorkbench(created);
    if (created.tree.type === 'group' && created.tree.tabs.length > 0) {
      persistStructural(created);
    }
  }
  emit();
  return created;
};

export const getEditorWorkbench = (workspaceId: string): EditorWorkbenchState => (
  ensureEditorWorkbench(workspaceId)
);

export const restoreEditorWorkbench = (workspaceId: string, raw: unknown): EditorWorkbenchState => {
  const session = editorSession();
  const restored = restoreEditorWorkbenchSnapshot(raw, workspaceId);
  if (restored.status === 'ready') {
    return replaceEditorWorkbench(restored.state);
  }
  const current = session.byWorkspace.get(workspaceId);
  if (current && restored.status === 'failure') return current;
  const lastGood = lastGoodEditorWorkbench(workspaceId);
  if (lastGood && restored.status === 'failure') {
    session.byWorkspace.set(workspaceId, lastGood);
    emit();
    return lastGood;
  }
  const created = createEmptyEditorWorkbench(workspaceId, createId);
  session.byWorkspace.set(workspaceId, created);
  emit();
  return created;
};

export const openWorkbenchEditor = (
  workspaceId: string,
  resourceId: string,
  providerId?: string,
  options?: { preview?: boolean; newView?: boolean; groupId?: string; viewState?: EditorViewState },
): EditorWorkbenchState => {
  const next = openEditor(ensureEditorWorkbench(workspaceId), {
    resourceId,
    providerId: providerId ?? resolveEditorProviderId(resourceId),
    // An explicit provider is authoritative; a resolved default stays open to re-resolution.
    ...(providerId ? { providerPinned: true } : {}),
    ...(options?.preview === true ? { preview: true } : {}),
    ...(options?.newView === true ? { newView: true } : {}),
    ...(options?.groupId ? { groupId: options.groupId } : {}),
  }, createId);
  const opened = replaceEditorWorkbench(next);
  if (!options?.viewState) return opened;
  const tab = activeEditorTab(opened);
  if (!tab) return opened;
  return replaceEditorWorkbench(updateEditorViewState(opened, tab.viewId, options.viewState));
};

export const closeWorkbenchEditor = (workspaceId: string, tabId: string): EditorWorkbenchState => (
  replaceEditorWorkbench(closeEditorTab(ensureEditorWorkbench(workspaceId), tabId))
);

export const closeWorkbenchEditorsByResourcePrefix = (
  workspaceId: string,
  prefix: string,
): EditorWorkbenchState => replaceEditorWorkbench(
  closeEditorTabsByResourcePrefix(ensureEditorWorkbench(workspaceId), prefix),
);

export const renameWorkbenchResourcePrefix = (
  workspaceId: string,
  from: string,
  to: string,
): EditorWorkbenchState => replaceEditorWorkbench(
  renameEditorResourcePrefix(ensureEditorWorkbench(workspaceId), from, to, resolveEditorProviderId),
);

export const pinWorkbenchEditor = (workspaceId: string, tabId: string, pinned = true): EditorWorkbenchState => (
  replaceEditorWorkbench(pinEditorTab(ensureEditorWorkbench(workspaceId), tabId, pinned))
);

export const setActiveWorkbenchEditor = (
  workspaceId: string,
  groupId: string,
  tabId?: string,
): EditorWorkbenchState => (
  replaceEditorWorkbench(setActiveEditor(ensureEditorWorkbench(workspaceId), groupId, tabId))
);

export const setActiveWorkbenchEditorView = (
  workspaceId: string,
  viewId: string,
): EditorWorkbenchState => {
  const state = ensureEditorWorkbench(workspaceId);
  for (const group of listEditorGroups(state.tree)) {
    const tab = group.tabs.find((candidate) => candidate.viewId === viewId);
    if (tab) return replaceEditorWorkbench(setActiveEditor(state, group.groupId, tab.tabId));
  }
  return state;
};

export const splitActiveEditor = (
  workspaceId: string,
  direction: 'horizontal' | 'vertical',
): EditorWorkbenchState => (
  replaceEditorWorkbench(splitEditorGroup(ensureEditorWorkbench(workspaceId), { direction }, createId))
);

export const moveWorkbenchEditor = (
  workspaceId: string,
  tabId: string,
  targetGroupId: string,
  index?: number,
): EditorWorkbenchState => (
  replaceEditorWorkbench(moveEditorTab(ensureEditorWorkbench(workspaceId), tabId, targetGroupId, index))
);

export const closeWorkbenchEditorGroup = (workspaceId: string, groupId: string): EditorWorkbenchState => (
  replaceEditorWorkbench(closeEditorGroup(ensureEditorWorkbench(workspaceId), groupId))
);

export const setWorkbenchSplitRatio = (
  workspaceId: string,
  splitId: string,
  ratio: number,
): EditorWorkbenchState => (
  replaceEditorWorkbench(setEditorSplitRatio(ensureEditorWorkbench(workspaceId), splitId, ratio))
);

export const patchEditorViewState = (
  workspaceId: string,
  viewId: string,
  viewState: EditorViewState,
  options?: { notify?: boolean },
): void => {
  const session = editorSession();
  const current = session.byWorkspace.get(workspaceId);
  if (!current) return;
  const previousInfo = listEditorGroups(current.tree).flatMap(group => group.tabs)
    .find(tab => tab.viewId === viewId)?.viewState.editorInfo;
  const nextInfo = viewState.editorInfo;
  if (previousInfo && nextInfo && previousInfo.line === nextInfo.line && previousInfo.column === nextInfo.column
    && previousInfo.languageId === nextInfo.languageId && previousInfo.languageName === nextInfo.languageName
    && previousInfo.tabSize === nextInfo.tabSize && previousInfo.insertSpaces === nextInfo.insertSpaces) {
    viewState = { ...viewState, editorInfo: previousInfo };
  }
  const next = updateEditorViewState(current, viewId, viewState);
  session.byWorkspace.set(workspaceId, next);
  if (next === current) return;
  rememberEditorViewState(next);
  if (options?.notify) { schedulePersistedEditorWorkbench(workspaceId); emit(); }
  else for (const listener of viewStateListeners) listener();
};

export const setEditorPreviewMode = (
  workspaceId: string,
  viewId: string,
  previewMode: NonNullable<EditorViewState['previewMode']>,
): EditorWorkbenchState => replaceEditorWorkbench(
  updateEditorViewState(ensureEditorWorkbench(workspaceId), viewId, { previewMode }),
);

export const listWorkbenchOpenResourceIds = (workspaceId: string): string[] => {
  const state = editorSession().byWorkspace.get(workspaceId);
  return state ? listOpenResourceIds(state.tree) : [];
};

export const setActiveWorkbenchWorkspaceId = (workspaceId: string | undefined): void => {
  editorSession().activeWorkspaceId = workspaceId;
};

export const getActiveWorkbenchWorkspaceId = (): string | undefined => editorSession().activeWorkspaceId;

export const resetEditorWorkbenchForTests = (): void => {
  resetEditorWorkbenchPersistForTests();
  resetWorkbenchPanelsForRuntimeSwitch();
  const session = editorSession();
  session.byWorkspace.clear();
  session.activeWorkspaceId = undefined;
};

export const resetEditorWorkbenchForRuntimeSwitch = (): void => {
  resetWorkbenchPanelsForRuntimeSwitch();
  emit();
};
