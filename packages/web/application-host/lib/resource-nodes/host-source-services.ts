import type { DocumentAuthority } from '../documents/authority.js';
import type { HostResources } from '../host-resources.js';
import type { KernelRecoveryStore } from '../kernel/kernel-recovery-store.js';
import { createManagedChildSourceService } from '../kernel/managed-source-collaboration.js';
import { createManagedCodeExchangeService } from '../kernel/managed-code-exchange.js';
import { createManagedIntegrationService } from '../kernel/managed-source-integration.js';
import { createManagedRecoveryService } from '../kernel/managed-recovery-service.js';
import { createKernelManagedScheduleReceipts, createManagedScheduleService, type ManagedScheduleServiceOptions } from '../kernel/managed-schedule-service.js';
import { createSourceQueryService, type SourceQueryServiceOptions } from '../kernel/source-query-service.js';
import { createManagedCodeExchangeReader, createThreadCodeExchangeReader } from '../kernel/thread-code-exchange.js';
import { createThreadIntegrations, createUserIntegrationService } from '../kernel/thread-integrations.js';
import { createManagedMcpTarget } from '../mcp/managed-mcp-target.js';
import type { createHostRecovery } from '../recovery/host-recovery.js';
import type { ManagedSourceServiceOptions } from './managed-source-service.js';

type SourceServicesOptions = {
  hostId: string;
  resources: HostResources;
  owners: Omit<Parameters<typeof createThreadIntegrations>[0], 'onError'> & {
    documents: DocumentAuthority;
    recovery: ReturnType<typeof createHostRecovery>;
    metadataReader: KernelRecoveryStore;
  };
  query: Pick<SourceQueryServiceOptions, 'resourceOwners' | 'languageSupervisor' | 'structureSource' | 'captureAbsoluteAttachment'>;
  childCapture: Parameters<typeof createManagedChildSourceService>[0]['capture'];
  exchangeJournal: Parameters<typeof createManagedCodeExchangeReader>[0];
  mcp: Omit<Parameters<typeof createManagedMcpTarget>[0], 'hostId' | 'kernel' | 'documents' | 'onError'>;
  scheduledTasks: ManagedScheduleServiceOptions['service'];
  deviceFileAccess: boolean;
  compareOfficePages?: ReturnType<typeof import('../office/page-comparison.js').createOfficePageComparison>;
};

/** Assemble the full Host's Source services over the same local authorities
 * that serve native Threads. The resource-only role selects its own subset. */
export function createHostSourceServices(options: SourceServicesOptions) {
  const { hostId, resources, owners, exchangeJournal } = options;
  const { kernel, documents, storage, runtime, recovery, metadataReader, resolveLiveSource } = owners;
  const validateLiveSource = resolveLiveSource;
  const query = createSourceQueryService({ ...options.query, kernel, documents, storage, validateLiveSource });
  resources.own('process:targetSourceQuery', () => query.dispose());

  const child = createManagedChildSourceService({ storage, capture: options.childCapture });
  const integration = createManagedIntegrationService(owners);
  const codeExchange = createManagedCodeExchangeService(owners);
  const userIntegration = createUserIntegrationService(owners);
  const userIntegrations = createThreadIntegrations({ ...owners,
    onError: () => console.error('[Integration] Original source cleanup requires attention') });
  resources.own('userIntegrations.dispose', () => userIntegrations.dispose());

  const targetRecovery = createManagedRecoveryService({ hostId, kernel, documents, storage, recovery,
    store: metadataReader, validateLiveSource, deviceFileAccess: options.deviceFileAccess,
    ...(options.compareOfficePages ? { compareOfficePages:options.compareOfficePages } : {}) });
  const receipts = createKernelManagedScheduleReceipts(kernel,
    operationId => console.error('[Schedules] Original target receipt publication requires attention:', operationId));
  resources.own('targetScheduleReceipts.dispose', () => receipts.dispose());
  const schedule = createManagedScheduleService({ hostId, service: options.scheduledTasks, receipts,
    workspaceRoot: async workspaceId => (await documents.admitWorkspaceRegistration(workspaceId)).canonicalPath,
    onReceiptError: operationId => console.error('[Schedules] Original target receipt publication is pending:', operationId) });
  const targetMcpService = createManagedMcpTarget({ ...options.mcp, hostId, kernel, documents,
    onError: () => console.error('[MCP] Original target process observation is unavailable') });
  const unsubscribe = kernel.subscribeExit(() => {
    void targetMcpService.close().catch(() => console.error('[MCP] Original target did not drain after kernel exit'));
  });
  resources.own('targetMcpService.close', () => {
    unsubscribe();
    return targetMcpService.close();
  });

  const sourceServices: Pick<ManagedSourceServiceOptions, 'serviceOperation' | 'releaseSource' | 'cleanupSource' | 'readCodeExchange' | 'recovery'> =
    {
      recovery: targetRecovery.handle,
      readCodeExchange: createManagedCodeExchangeReader(exchangeJournal),
      releaseSource: async (scope, retention) => {
        const [, mcp] = await Promise.all([query.release(scope), targetMcpService.release(scope, retention), receipts.flush(scope)]);
        return { mcpExecutorStopped: mcp.executorStopped, mcpTaskControlsDrained: mcp.taskControlsDrained };
      },
      cleanupSource: async scope => {
        await receipts.flush(scope);
        await query.cleanup(scope);
      },
      serviceOperation: (scope, operation, signal) => {
        switch (operation.kind) {
          case 'mcp': return targetMcpService.request(scope, operation.action, signal);
          case 'child_refresh_capture': case 'child_prepare': case 'child_result_prepare':
          case 'child_result_publish': case 'child_result_read': case 'child_release': case 'child_unaccepted_release':
            return child(scope, operation, signal);
          case 'integration': return integration(scope, operation, signal);
          case 'code_capture': case 'code_apply': case 'external_code_inspect': case 'code_release':
            return codeExchange(scope, operation, signal);
          case 'user_integration': return userIntegration(scope, operation, signal);
          case 'schedule': return schedule(scope, operation, signal);
          default: return query(scope, operation, signal);
        }
      },
    };
  return {
    sourceServices: { ...sourceServices, ...targetMcpService.continuations },
    targetRecovery, targetMcpService, userIntegrations,
    readThreadCodeExchange: createThreadCodeExchangeReader({ ...exchangeJournal, runtime }),
  };
}
