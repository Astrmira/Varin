import path from 'node:path';
import { createKernelProcessIdentityResolver } from '../kernel/process-identity.js';
import { createKernelProcessService } from '../kernel/process-service.js';
import { canonicalizePathIdentity, isPathWithinRoot } from '../workspace/path-safety.js';
import { ExternalAgentsService } from './service.js';

type ServiceOptions = ConstructorParameters<typeof ExternalAgentsService>[0];

/** Installation processes and sessions share one resolver for the Host-owned
 * program directory and the Documents workspace boundary. */
export function createHostExternalAgents(options: Omit<ServiceOptions,
  'directory' | 'spawn' | 'spawnAdmitted' | 'removeProgram' | 'fileContext' | 'resolveWorkspace'
> & {
  dataDir: string;
  hostId: string;
  documents: Parameters<typeof createKernelProcessIdentityResolver>[0]['documents'];
}) {
  const { dataDir, hostId, documents, ...deps } = options;
  const directory = path.join(dataDir, 'external-agents');
  const workspaceId = `external-agents:${hostId}`;
  const workspaceProcess = createKernelProcessIdentityResolver({ documents });
  const resolve = async (cwd: string): Promise<Awaited<ReturnType<typeof workspaceProcess>> & { programDirectory?: string }> => {
    const [canonicalRoot, canonicalCwd] = await Promise.all([
      canonicalizePathIdentity(directory),
      canonicalizePathIdentity(cwd),
    ]);
    return isPathWithinRoot(canonicalCwd, canonicalRoot)
      ? { workspaceId, executionWorkspaceId: workspaceId, canonicalRoot, programDirectory: canonicalCwd }
      : workspaceProcess(cwd);
  };
  const processes = createKernelProcessService({ client: deps.kernel, resolveIdentity: resolve });
  const service = new ExternalAgentsService({
    ...deps, directory,
    spawn: processes.spawn,
    spawnAdmitted: processes.spawnAdmitted,
    removeProgram: processes.removeProgram,
    fileContext: processes.fileContext,
    resolveWorkspace: async cwd => {
      const identity = await resolve(cwd);
      return { workspaceId: identity.workspaceId, root: identity.programDirectory ?? identity.canonicalRoot };
    },
  });
  return {
    service,
    directory,
    disposeProcesses: () => processes.dispose(),
  };
}
