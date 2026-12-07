import { projectFolders, projectPathKey, projectResourceOwnerKey, type ProjectEntry } from '@varin/application-client';
import type { SourceResourceOwner } from '@varin/protocol';

/** Directory membership only chooses where the conversation appears. The native
 * session retains its working directory and original execution authority. */
export function nativeSessionProject(projects: readonly ProjectEntry[], cwd: string, owner?: SourceResourceOwner) {
  const ownerKey = owner?.kind === 'managed_host' ? JSON.stringify([owner.hostId, owner.connectionId, owner.endpointIdentity]) : 'local';
  const directory = projectPathKey(cwd);
  let match: ProjectEntry | undefined, length = -1;
  for (const project of projects) {
    if (projectResourceOwnerKey(project) !== ownerKey) continue;
    for (const folder of projectFolders(project)) {
      const root = projectPathKey(folder);
      if (root.length < length || directory !== root && !directory.startsWith(root === '/' ? '/' : `${root}/`)) continue;
      if (root.length > length) { match = project; length = root.length; }
      else if (match?.id !== project.id) match = undefined;
    }
  }
  return match;
}
