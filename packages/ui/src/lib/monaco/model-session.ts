import { getEditorResourceWorkspace } from '@/lib/workbench/editors/resource-workspace';
import { getDocumentRegistry } from '@/lib/documents/session';
import { getHostSessionResource, getRuntimeKey } from '@varin/application-client';
import { listEditorGroups } from '@/lib/workbench/editors/groups';
import {
  listEditorWorkbenches,
  subscribeEditorWorkbench,
} from '@/lib/workbench/editors/session';
import { BUILTIN_EDITOR_PROVIDER_IDS } from '@/lib/workbench/editors/types';
import { FileEditorModelRegistry } from './model-registry';

const OFFICIAL_TEXT_PROVIDER_IDS = new Set<string>([
  BUILTIN_EDITOR_PROVIDER_IDS.text,
  BUILTIN_EDITOR_PROVIDER_IDS.markdown,
  BUILTIN_EDITOR_PROVIDER_IDS.json,
  BUILTIN_EDITOR_PROVIDER_IDS.html,
  BUILTIN_EDITOR_PROVIDER_IDS.drawio,
]);

const fileEditorModels = Symbol('file editor models');
const currentModels = () => getHostSessionResource(fileEditorModels, signal => {
  const state = {
    active: null as FileEditorModelRegistry | null,
    boundDocuments: null as ReturnType<typeof getDocumentRegistry> | null,
    unsubscribeWorkbench: null as (() => void) | null,
    ownedViewIds: new Set<string>(),
  };
  signal.addEventListener('abort', () => reset(state), { once: true });
  return state;
});
type ModelSession = ReturnType<typeof currentModels>;

const syncWorkbenchOwners = (state: ModelSession): void => {
  const { active } = state;
  if (!active) return;
  const nextOwners = new Set<string>();
  for (const workbench of listEditorWorkbenches()) {
    if (getEditorResourceWorkspace(workbench.workspaceId)) continue;
    for (const group of listEditorGroups(workbench.tree)) {
      for (const tab of group.tabs) {
        if (!OFFICIAL_TEXT_PROVIDER_IDS.has(tab.providerId)) continue;
        const ownerId = `tab:${workbench.workspaceId}:${tab.viewId}`;
        nextOwners.add(ownerId);
        active.acquire({ workspaceId: workbench.workspaceId, resourceId: tab.resourceId }, ownerId);
      }
    }
  }
  for (const ownerId of state.ownedViewIds) {
    if (!nextOwners.has(ownerId)) active.release(ownerId);
  }
  state.ownedViewIds = nextOwners;
};

const reset = (state: ModelSession): void => {
  state.unsubscribeWorkbench?.();
  state.unsubscribeWorkbench = null;
  state.active?.dispose();
  state.active = null;
  state.boundDocuments = null;
  state.ownedViewIds.clear();
};

export const getFileEditorModelRegistry = (): FileEditorModelRegistry => {
  const state = currentModels();
  const documents = getDocumentRegistry();
  if (state.active && state.boundDocuments === documents) return state.active;
  reset(state);
  state.boundDocuments = documents;
  state.active = new FileEditorModelRegistry({ documents, runtimeKey: getRuntimeKey() });
  state.unsubscribeWorkbench = subscribeEditorWorkbench(() => syncWorkbenchOwners(state));
  syncWorkbenchOwners(state);
  return state.active;
};
