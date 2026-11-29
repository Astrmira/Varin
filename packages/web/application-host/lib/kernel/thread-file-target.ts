import path from 'node:path';
import type { ThreadFileTarget } from '@varin/application-client';
import type { LaunchSource, LazyWorkLocation } from './protocol.generated.js';
import type { DocumentAuthority } from '../documents/authority.js';
import type { LiveSourceResolver } from './live-source.js';
import type { SourceDirectory } from './thread-sources.js';
import { admitMaterializedRoot, originalMaterializationLocation } from './source-launch.js';
import { assertAbsolutePathInWorkspace, resolveWorkspacePath, canonicalizePathIdentity, isPathWithinRoot, normalizeWorkspaceRelativePath } from '../workspace/path-safety.js';

export type ThreadFileTargetResolver = (runId: string, source: LaunchSource | LazyWorkLocation | null, file: string, signal?: AbortSignal) => Promise<ThreadFileTarget>;

function remoteResourceId(root: string, file: string): string {
  const windows = /^[a-z]:[\\/]|^[\\/]{2}[^\\/]/i.test(root);
  const flavor = windows ? path.win32 : path.posix;
  const normalized = windows ? file.replace(/^\/([a-z])\//i, '$1:/') : file;
  return normalizeWorkspaceRelativePath(flavor.isAbsolute(normalized) ? flavor.relative(root, normalized) : normalized);
}

/** User file navigation uses Documents admission; it does not acquire an Agent tool grant. */
export function createThreadFileTargetResolver(options: {
  storageRoot: string;
  documents: Pick<DocumentAuthority, 'resolveWorkspace' | 'admitWorkspaceRegistration' | 'ensureResourceRoot'>;
  validateLiveSource: LiveSourceResolver;
  resolveLocation?: SourceDirectory['resolve'];
  nativeWorkspaces?:import('./native-workspaces.js').NativeWorkspaceOwner|undefined;
}): ThreadFileTargetResolver {
  return async (runId, source, file, signal) => {
    signal?.throwIfAborted();
    if (!source) return { kind: 'unavailable', reason: 'no_source' };
    const lazy = !('mode' in source);
    if (!lazy && source.mode === 'fixed_branch') return { kind: 'unavailable', reason: 'fixed_source' };
    const owner = source.resource_owner;
    const live = lazy || source.mode === 'live_root';
    let root: string;
    if (lazy || owner.kind === 'managed_host') {
      if (!live || !options.resolveLocation) return { kind: 'unavailable', reason: lazy ? 'no_source' : 'managed_source' };
      const originalRoot = lazy ? source.path : source.live_root?.canonicalRoot;
      if (!originalRoot) return { kind: 'unavailable', reason: 'no_source' };
      const location = await options.resolveLocation({ resourceOwner: owner, path: originalRoot }, signal);
      const originalId = lazy ? source.workspace_id : source.execution_workspace_id;
      if (originalId && location.workspaceId !== originalId || !lazy && location.path !== originalRoot) throw new Error('The original file location changed');
      if (owner.kind === 'managed_host') return { kind: 'document', root: location.path, resourceId: remoteResourceId(location.path, file), workspaceId: location.workspaceId, resourceOwner: owner };
      root = location.path;
    } else if (source.mode === 'live_root') {
      if (!source.live_root) throw new Error('Original workspace is unavailable');
      await options.validateLiveSource({ workspaceId: source.workspace_id, executionWorkspaceId: source.execution_workspace_id, liveRoot: source.live_root }, signal);
      root = source.live_root.canonicalRoot;
    } else if(source.mode==='native_workspace'){
      if(!options.nativeWorkspaces)throw new Error('The original native source owner is unavailable');
      const entry=await options.nativeWorkspaces.open(source,signal);
      root=(await options.nativeWorkspaces.acquire(source,entry.grant,signal)).path;
    } else {
      const location = await originalMaterializationLocation(options.storageRoot, source.workspace_id, source.environment_run_id ?? runId);
      root = await admitMaterializedRoot(location.targetPath, signal);
    }
    const normalized = process.platform === 'win32' ? file.replace(/^\/([a-zA-Z])\//, '$1:/') : file;
    try {
      if (live) {
        const absolute = await canonicalizePathIdentity(path.resolve(root, normalized));
        if (!isPathWithinRoot(absolute, root)) {
          const resource = await options.documents.ensureResourceRoot(absolute, 'file');
          await options.documents.admitWorkspaceRegistration(resource.workspaceId, signal);
          return { kind: 'document', workspaceId: resource.workspaceId, root: absolute, resourceId: '' };
        }
      }
      const target = await (path.isAbsolute(normalized) ? assertAbsolutePathInWorkspace(normalized, { root }) : resolveWorkspacePath(normalized, { root }));
      const workspace = await options.documents.resolveWorkspace({ path: root });
      await options.documents.admitWorkspaceRegistration(workspace.workspaceId, signal);
      signal?.throwIfAborted();
      return { kind: 'document', workspaceId: workspace.workspaceId, root, resourceId: target.relativePath };
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException)?.code ?? '')) return { kind: 'unavailable', reason: 'missing_file' };
      throw error;
    }
  };
}
