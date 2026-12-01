import type { StartWebUiServerOptions } from '../../public-contract.js';
import type { AgentRuntimeClient } from '../kernel/agent-runtime-client.js';
import { createComputerRuntime } from '../kernel/computer-runtime.js';
import { KernelClientError } from '../kernel/kernel-client.js';
import { botScopeId, threadScopeId } from '../knowledge/owner-scope.js';
import { ComputerError } from './computer-error.js';
import { createComputerService, LOCAL_DESKTOP_ID, type ComputerServiceOptions } from './computer-service.js';

type ComputerHostOptions = Pick<ComputerServiceOptions,
  'client' | 'hostId' | 'dataDir' | 'appVersion' | 'vmProviders' | 'registerVmGuest' | 'removeVmGuest'
  | 'cancelExecutor' | 'remoteHosts' | 'providerHosts'> & {
  desktop: Pick<StartWebUiServerOptions, 'onComputerControlsReady' | 'onComputerGesture' | 'onComputerControl' | 'computerControlWindows'>;
  emit(event: Record<string, unknown>): void;
};

export function createHostComputers({ desktop, emit, ...options }: ComputerHostOptions) {
  let execution: ReturnType<typeof createComputerRuntime> | undefined;
  let runtime: AgentRuntimeClient | undefined;
  const requireExecution = () => {
    if (!execution) throw new ComputerError('computer-owner-unavailable', 'The Agent Computer owner is unavailable');
    return execution;
  };
  const holderId = `desktop:${options.hostId}`;
  const service = createComputerService({
    ...options,
    localControlHolder: desktop.onComputerControlsReady ? holderId : undefined,
    controlWindows: desktop.computerControlWindows,
    resolveActor: async work => (await requireExecution().resolve(work)).actor,
    resolveScope: async work => (await requireExecution().resolve(work)).scope,
    resolveWork: async work => {
      if (!runtime) throw new ComputerError('computer-owner-unavailable', 'The Agent Computer work owner is unavailable');
      const thread = await runtime.thread(work.threadId).catch(error => {
        if (error instanceof KernelClientError && error.code === 'not-found') return null;
        throw error;
      });
      if (!thread || !thread.branches.some(branch => branch.branch_id === work.branchId)) return null;
      return { scopeId: thread.bot_id ? botScopeId(thread.bot_id) : threadScopeId(thread.thread_id), threadId: thread.thread_id };
    },
    onControlEvent: async event => { await requireExecution().acceptControlEvent(event); },
    onControlEventCancel: async command => requireExecution().cancelControlEvents(command),
    onAutomationInvalidated: event => emit({ type: 'varin:computer-automation-invalidated', properties: event }),
    onAutomationChange: state => {
      // An older Run can release input after its successor starts. Read the current root.
      void service.automation.snapshot(state.rootWork).then(current => {
        emit({ type: 'varin:computer-automation', properties: current });
      }).catch(error => console.error('[Computer] State projection failed:', error instanceof Error ? error.message : String(error)));
    },
    onActivityChange: entry => emit({ type: 'varin:computer-activity', properties: entry }),
    onGesture: (gesture, local) => { if (local) desktop.onComputerGesture?.(gesture); },
    onControlChange: control => desktop.onComputerControl?.(control),
  });
  return {
    service,
    requireExecution,
    bindRuntime: (owner: AgentRuntimeClient, enabled: (runId: string) => Promise<boolean>) => {
      runtime = owner;
      execution = createComputerRuntime({ kernel: options.client, runtime: owner, computers: service, enabled });
      return execution;
    },
    publishDesktopControls: () => desktop.onComputerControlsReady?.({
      holderId,
      takeover: async () => { await service.takeover({ desktopId: LOCAL_DESKTOP_ID, holderId }); },
      handback: async () => { await service.handback({ desktopId: LOCAL_DESKTOP_ID, holderId }); },
      cancel: async () => { await service.automation.cancelDesktop(LOCAL_DESKTOP_ID); },
    }),
  };
}
