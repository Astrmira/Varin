import type { KernelRecoveryStore } from '../kernel/kernel-recovery-store.js';
import { createKernelRecoveryDirectFacade } from '../kernel/kernel-recovery-store.js';
import type { DocumentAuthority } from '../documents/authority.js';
import { createWorkspaceRecoveryEngine, type CreateWorkspaceRecoveryEngineOptions } from './engine.js';

/** The Host has one recovery coordinator. Its queues, cancellation observers
 * and startup fences belong to the affected workspace, including calls made
 * through an extension capability. */
export function createHostRecovery(
  options: Omit<CreateWorkspaceRecoveryEngineOptions, 'documents' | 'durableRecoveryStore'> & {
    documents: Pick<DocumentAuthority, keyof CreateWorkspaceRecoveryEngineOptions['documents']
      | 'bindDurableMutationStorage' | 'listWorkspaceRegistrations'>;
    store: KernelRecoveryStore;
  },
) {
  const engine = createKernelRecoveryDirectFacade(
    createWorkspaceRecoveryEngine({
      ...options,
      durableRecoveryStore: options.store,
      get managedRecovery() { return options.managedRecovery; },
    }),
    options.store,
    {
      authorityId: options.authorityId,
      listWorkspaceRegistrations: () => options.documents.listWorkspaceRegistrations(),
      ...(options.resolveDirectoryApplyContext && { resolveDirectoryApplyContext: options.resolveDirectoryApplyContext }),
    },
  );
  options.documents.bindDurableMutationStorage((workspaceId, operation) => engine.withWorkspaceStorage(
    workspaceId, { mode: 'shared', purpose: 'document-workspace-edit', create: true }, operation,
  ));
  return engine;
}
