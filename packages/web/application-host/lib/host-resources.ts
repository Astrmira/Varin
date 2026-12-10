import { createShutdownCollector, type ShutdownDeadline } from './shutdown-runtime.js';

type Stop = (deadline: ShutdownDeadline | undefined) => unknown;

/** Register each owner as it is acquired, including before the listener exists. */
export function createHostResourceScope<const Name extends string>(order: readonly (Name | readonly Name[])[]) {
  const owners = new Map<Name, Stop>();
  let closing: Promise<void> | undefined;
  return {
    get empty() { return owners.size === 0; },
    get closing() { return closing; },
    own(name: Name, stop: Stop): void {
      owners.set(name, stop);
    },
    stop(deadline?: ShutdownDeadline): Promise<void> {
      return closing ??= (async () => {
        const shutdown = createShutdownCollector({ ...(deadline && { deadline }), stopOnFailure: true });
        const release = async (name: Name) => {
          const stop = owners.get(name);
          if (!stop) return;
          await shutdown.run(name, () => stop(deadline));
          owners.delete(name);
        };
        for (const phase of order) {
          if (typeof phase === 'string') {
            await release(phase);
          } else {
            const results = await Promise.allSettled(phase.map(release));
            for (const result of results) if (result.status === 'rejected') throw result.reason;
          }
        }
      })();
    },
  };
}

// Keep producers ahead of the services and stores that accept their final
// receipts. A partially assembled Host follows the same order on failure.
const order = [
  "listener.startup",
  "supervisorParking.detach",
  "supervisorInbox.close",
  "legacyTunnel.close",
  "externalIngress.close",
  "remoteClientAuthRuntime.dispose",
  "unsubscribeTokenizerKernel",
  "stopTokenizerCollection?.",
  "unsubscribeProjectTrust",
  "managedMcpOwner.current?.close",
  "scriptRuntimeOwner.current?.dispose",
  "environmentForwardJobs.dispose",
  "environmentForwards.dispose",
  "computerExecution.stop",
  "threadNotifications.dispose",
  "contentMaintenance.dispose",
  "runObservers.stop",
  "collaboration.stop",
  "fileObservations.stop",
  "scheduledTasksRuntime.stop",
  "botPresence.dispose",
  "botGroupChats.stop",
  "botService.dispose",
  "pluginEventTransport.close",
  "pluginEventSources.close",
  "deferredExtensionEffects.dispose",
  "pluginCredentials.close",
  "unregisterRuntimeContractCapability",
  "unregisterExtensionPackageCapability",
  "unregisterToolConfirmationCapability",
  "unregisterNestedToolCapability",
  "unregisterRunDriverCapability",
  "unregisterComputerCapability",
  "unregisterBotGroupCapability",
  "unregisterSettingsCapability",
  "unregisterEnvironmentForwardCapability",
  "unregisterScriptCapability",
  "unregisterResearchCapability",
  "researchRuntime.dispose",
  "codeExchangeQueue.dispose",
  "managedMcpInteractions.dispose",
  "mcpInteractionRuntime.dispose",
  "mcpResourceRuntime.dispose",
  "mcpTaskRuntime.dispose",
  "managedTarget.dispose",
  "targetMcpService.close",
  "targetScheduleReceipts.dispose",
  "userIntegrations.dispose",
  "experimentService.detachObservers",
  "unregisterWorkbenchLayoutService",
  "extensionRuntime.stop",
  "sandboxRelay.close",
  "unregisterMaterialToolCapability",
  "unregisterWebCapability",
  "unregisterOfficeCapability",
  "unregisterBrowserCapability",
  "unregisterImagesCapability",
  "unregisterResearchDiscoveryCapability",
  "unregisterInteractiveUiCapability",
  "interactiveUi.close",
  "unregisterChildIntegrationCapability",
  "unregisterCodeExchangeCapability",
  "unregisterScheduleCapability",
  "unregisterDocumentsCapability",
  "unregisterWorkspaceRecoveryCapability",
  "unregisterSearchCapability",
  "unregisterLanguageCapability",
  "unregisterTasksCapability",
  "unregisterDebugCapability",
  "unregisterTestCapability",
  "terminalCommandSubscription.dispose",
  "terminalCommandProjector.close",
  "observeEnvironmentGitStatus.close",
  "environmentObservations.dispose",
  "contextObservationPublication.close",
  "memoryOrganizer.dispose",
  "unsubscribeNextStepSettings",
  "nextSteps.close",
  "threadTitles.close",
  "modelText.close",
  "unsubscribeKnowledgeEmbedding",
  "localKnowledgeComponent.dispose",
  "knowledgeEmbedding.close",
  "delegationModels.close",
  "webRuntime.close",
  "webRetrievalAssistance.close",
  "webFetch.dispose",
  "browserResources.dispose",
  "semanticInference.close",
  "externalAgents.close",
  "process:targetSourceQuery",
  [
    "process:terminalRuntime",
    "process:languageSupervisor",
    "process:managedLanguageServers",
    "process:runRuntime",
    "process:computerService",
    "process:connections",
  ],
  "mcpSettings.close",
  "mcpCompositions.close",
  "mcpAuthority.close",
  "globalMcpProcesses.dispose",
  "languageToolProcesses.dispose",
  "documentProcesses.dispose",
  "externalAgentProcesses.dispose",
  "kernelProcesses.dispose",
  "unsubscribeModelSettings",
  "unsubscribeMessageTime",
  "unsubscribeModels",
  "stopModelDirectory",
  "modelsService.authorizations.close",
  "searchConnectionSettings.close",
  "unsubscribeModelKernel",
  "modelExtensions.close",
  "recovery.dispose",
  "documentsAuthority.dispose",
  "kernelCompute.dispose",
  "kernelStorageAdapter.dispose",
  "catalog.park-checkpoint",
  "kernelClient?.close",
  "knowledgeVectors?.close",
  "knowledgeContextRuntime.dispose",
  "knowledge.stores.close",
  "egress.close",
  "http.observations.close",
  "realtimeProxyRuntime.stop",
  "previewProxyRuntime.stop",
  "connectionProxy.stop",
  "desktopMedia.stop",
  "serviceForward.stop",
  "relayService.stop",
  "dictationRuntime?.stop?.",
  "observations.stop",
  "listener.close",
] as const;

export const createHostResources = () => createHostResourceScope(order);
export type HostResources = ReturnType<typeof createHostResources>;

export const createResourceNodeResources = () => createHostResourceScope([
  'listener.close',
  'managedTarget.dispose',
  'worktreeBootstraps.drain',
  'sourceQuery.dispose',
  'mcp.unsubscribeKernel',
  'mcp.target.close',
  'mcp.compositions.close',
  'mcp.authority.close',
  'terminal.shutdown',
  'language.supervisor.dispose',
  'language.servers.dispose',
  'language.tools.dispose',
  'external.installer.close',
  'external.programs.close',
  'external.processes.dispose',
  'documents.processes.dispose',
  'kernelProcesses.dispose',
  'kernelCompute.dispose',
  'documents.dispose',
  'storage.dispose',
  'textCodec.unbind',
  'auth.dispose',
  'clients.dispose',
  'kernel.close',
] as const);
