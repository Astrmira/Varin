import { renameWorkbenchResourcePrefix } from '@/lib/workbench/editors/session';
import type { DocumentsAPI } from '@varin/application-client';
import { getHostSessionResource, registerRuntimeEndpointSwitchBlocker } from '@varin/application-client';
import { getAgentEditorSession } from '@/lib/agent-editor/session';
import { DocumentRegistry } from './registry';

const documentRegistry = Symbol('local document registry');
const currentRegistry = () => getHostSessionResource(documentRegistry, signal => {
  const state = { signal, registry: null as DocumentRegistry | null, api: null as DocumentsAPI | null };
  signal.addEventListener('abort', () => disposeRegistry(state), { once: true });
  return state;
});

function disposeRegistry(state: ReturnType<typeof currentRegistry>): void {
  void state.registry?.dispose();
  state.registry = null;
  state.api = null;
}
let lifecycleBound = false;

const flushRecovery = (): void => {
  void peekDocumentRegistry()?.flushRecoveryJournals().catch((error) => {
    console.error('[Documents] Failed to flush recovery journals:', error);
  });
};

const bindRecoveryLifecycle = (): void => {
  if (lifecycleBound || typeof window === 'undefined' || typeof document === 'undefined') return;
  lifecycleBound = true;
  window.addEventListener('pagehide', flushRecovery);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushRecovery();
  });
  registerRuntimeEndpointSwitchBlocker(async () => {
    await peekDocumentRegistry()?.flushRecoveryJournals();
  });
};

export const bindDocumentRegistry = (documents: DocumentsAPI): DocumentRegistry => {
  const state = currentRegistry();
  if (state.registry && state.api === documents) return state.registry;
  disposeRegistry(state);
  const editorSession = getAgentEditorSession();
  const registry = new DocumentRegistry({
    documents,
    hostSignal: state.signal,
    hasAgentFileHint: identity => Boolean(editorSession.peekHint(identity)),
  });
  registry.subscribeResourceMoves((from, to) => {
    if (from.workspaceId === to.workspaceId) renameWorkbenchResourcePrefix(from.workspaceId, from.resourceId, to.resourceId);
  });
  state.registry = registry;
  state.api = documents;
  bindRecoveryLifecycle();
  return registry;
};

export const getDocumentRegistry = (): DocumentRegistry => {
  const registry = peekDocumentRegistry();
  if (!registry) throw new Error('Document registry is not bound');
  return registry;
};
export const getDocumentRegistryAPI = (): DocumentsAPI => {
  const api = currentRegistry().api;
  if (!api) throw new Error('Document registry is not bound');
  return api;
};
export const peekDocumentRegistry = () => currentRegistry().registry;
export const releaseClosedDocumentWorkspace = (workspaceId: string): void => peekDocumentRegistry()?.releaseClosedWorkspace(workspaceId);

export const resetDocumentRegistry = (): void => disposeRegistry(currentRegistry());
