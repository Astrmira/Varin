import React from 'react';
import { createResourceFilesHttpAPI, getActiveHostSession, getHostSessionResource, projectGitLocation, subscribeRuntimeEndpointChanged, type DocumentsAPI } from '@varin/application-client';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { retainResourceWorkspace, type ResourceDocumentScope } from '@/lib/documents/resource-session';
import { resolveProjectEditorWorkspace, type ProjectEditorFileLocation } from './resource-workspace';

export interface GitDocumentWorkspace {
  directory: string;
  workspaceId: string;
  editorWorkspaceId: string;
  scope?: ResourceDocumentScope;
  location?: ProjectEditorFileLocation;
}
const gitWorkspaceResolutions = Symbol('Git Documents workspaces');

/** Resolve the exact Git view, not whichever project is currently selected. */
export function resolveGitDocumentWorkspace(directory: string, documents: DocumentsAPI): Promise<GitDocumentWorkspace> {
  const { resolutions, signal } = getHostSessionResource(gitWorkspaceResolutions, signal => ({
    signal, resolutions: new Map<string, Promise<GitDocumentWorkspace>>(),
  }));
  const existing = resolutions.get(directory);
  if (existing) return existing;
  const promise = (async () => {
    const source = projectGitLocation(directory);
    if (!source) {
      const workspace = await documents.resolveWorkspace({ path: directory });
      signal.throwIfAborted();
      return { directory, workspaceId: workspace.workspaceId, editorWorkspaceId: workspace.workspaceId };
    }
    const result = await createResourceFilesHttpAPI().request({ resourceOwner: source.source.resourceOwner,
      selection: source.selection, command: { kind: 'open', path: source.path } }, signal);
    signal.throwIfAborted();
    if (result.kind !== 'opened') throw new Error('The original Git source did not resolve a file workspace');
    const location = { projectId: source.projectId, resourceOwner: source.source.resourceOwner, selection: source.selection,
      root: result.root, workspaceId: result.workspaceId };
    const workspace = resolveProjectEditorWorkspace(location);
    return { directory: result.root, workspaceId: workspace.documentWorkspaceId, editorWorkspaceId: workspace.workspaceId, scope: workspace.scope, location };
  })().catch(error => {
    resolutions.delete(directory);
    throw error;
  });
  resolutions.set(directory, promise);
  return promise;
}

export function useGitDocumentWorkspace(directory: string | null | undefined) {
  const documents = useRuntimeAPIs().documents;
  const session = React.useSyncExternalStore(subscribeRuntimeEndpointChanged, getActiveHostSession, getActiveHostSession);
  const [snapshot, setSnapshot] = React.useState<{ directory: string; session: typeof session; workspace?: GitDocumentWorkspace; error?: string }>();
  React.useEffect(() => {
    if (!directory) return;
    let current = true;
    void resolveGitDocumentWorkspace(directory, documents).then(workspace => {
      if (current && !session.controller.signal.aborted) setSnapshot({ directory, session, workspace });
    }).catch(error => {
      if (current && !session.controller.signal.aborted) setSnapshot({ directory, session, error: error instanceof Error ? error.message : String(error) });
    });
    return () => { current = false; };
  }, [directory, documents, session]);
  const selection = snapshot?.directory === directory && snapshot?.session === session ? snapshot : undefined;
  const workspace = selection?.workspace;
  React.useEffect(() => workspace?.scope ? retainResourceWorkspace(workspace.scope, workspace.workspaceId) : undefined, [workspace]);
  return { workspace, error: selection?.error };
}
