import { closeManagedExternalTransport, openManagedExternalTransport, type ExternalTransportReceipt, type ManagedExternalOwner } from './managed-transport.js';
import { randomUUID, createHash, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  encodeManagedTerminalRef,
  EXTERNAL_IDLE_DEFAULT_MINUTES,
  ExternalAgentError,
  harnessHistoryEntry,
  harnessReplyText,
  type ExternalAgentConfiguration,
  type ExternalAgentSettings,
  type ExternalAgentSettingsInput,
  type ExternalConnectionInfo,
  type ExternalConnectionState,
  type ExternalConversation,
  type ExternalConversationSnapshot,
  type ExternalItem,
  type ExternalNativeHistoryPage,
  type ExternalNativeHistorySelection,
  type ExternalNativeJoinInput,
  type ExternalNativeJoinReceipt,
  type ExternalNativeJoinStage,
  type ExternalNativeSessionPage,
  type ExternalNativeSessionScan,
  type ProjectEntry,
  type ExternalTurn,
  type ExternalObservation,
  type ExternalObservationChange,
} from '@varin/application-client';
import { releaseExternalCaptures } from './attachment-capture.js';
import type { KernelClient } from '../kernel/kernel-client.js';
import type { createKernelProcessService } from '../kernel/process-service.js';
import { createPlatformEnvironmentRuntime } from '../platform/environment-runtime.js';
import { ManagedResponseError } from '../resource-nodes/managed-remote-client.js';
import { HarnessProtocolError, HarnessTransport, record, text } from './transport.js';
import type { HarnessConnection } from './adapter.js';
import { createHarnessSessionEvents, HarnessSteeringRejected, observeHarnessInput } from './adapter.js';
import { EXTERNAL_AGENT_PROFILES, getExternalAgentProfile } from './profiles.js';
import { ExternalAgentInstaller } from './installations.js';
import { createAcpFileAccess } from './acp-files.js';
import { createExternalPrograms, externalProgramConfigurations, validateExternalProgramSettings } from './programs.js';
import { removePrivateExternalWorkspace } from './private-workspace.js';
import { cacheableCapabilities, capabilityConfiguration } from './capability-cache.js';
import { connectCodex } from './codex.js';
import { NATIVE_SESSION_READERS, nativeSessionStore, requireNativeSessionReader, type NativeHistoryBatchReader, type NativeHistoryRead,
  type NativeHistoryResult, type NativeSessionMetadata, type NativeSessionQuery, type NativeSessionReader, type NativeSessionResult, type NativeTerminalSession } from './native-sessions.js';
import { managedTerminalSessionId } from '../terminal/managed-owner.js';
import { connectPi } from './pi.js';
import { connectAcp } from './acp.js';
import { connectClaude } from './claude.js';
import type { QueuedInput } from '../kernel/protocol.generated.js';
import { prepareHarnessInput, type ExternalAttachmentOwner } from './attachments.js';
import type { ExternalAgentDeploymentPolicy } from '../deployment/policy.js';
import type { SourceResourceOwner } from '@varin/protocol';
import { ExternalConversationLifecycle } from './conversation-lifecycle.js';
import { nativeSessionProject } from './native-session-projects.js';
import { askHarnessQuestion, prepareHarnessImportTurn, type HarnessRunInput, type HarnessThreadBinding, type HarnessMessageEdit } from './thread-owner.js';
import type { DriverRunOutcome } from '../kernel/protocol.generated.js';
import type { ThreadAttachmentOwner } from '../kernel/thread-attachments.js';
import { permissionService } from '../kernel/permission-service.js';
import { programOrigin, releaseVersion, replacementIdentity } from './program-origin.js';

type HarnessDraftInput = { key: string; configurationId: string; source?: {resourceOwner:import("@varin/protocol").SourceResourceOwner;path:string;expectedWorkspaceId?:string}; cwd?: string; title?: string; organization?: import('@varin/application-client').ConversationOrganizationPlacement };
function claudeReportsSuggestions(version?: string): boolean {
  // Agent SDK 0.2.49 documents the prompt_suggestion message for Claude Code 2.1.49.
  const match = version?.match(/\b(\d+)\.(\d+)\.(\d+)\b/u);
  if (!match) return true;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major! > 2 || major === 2 && (minor! > 1 || minor === 1 && patch! >= 49);
}
type Spawn = ReturnType<typeof createKernelProcessService>['spawn'];
type SelectedNativeSession = Pick<NativeHistoryRead, 'namespace' | 'nativeId' | 'cwd'> & { projectId?: string };
type HarnessImportReceipt = { threadId: string; branchId: string; head: string | null; created: boolean };
type HarnessImportTarget = { threadId: string; branchId: string; principalId: string | null; binding: HarnessThreadBinding;
  organization?: import('@varin/application-client').ConversationOrganizationPlacement; rejoinDeleted?: true };
type HarnessImportAnchor = { anchor: string | null; restoreImages?: boolean };
function boundConversation(id: string, binding: HarnessThreadBinding): ExternalConversation {
  return {
    id, revision: 0, configurationId: binding.configurationId, profileId: binding.profileId, harness: binding.harness,
    cwd: binding.cwd, title: '', createdAt: 0, updatedAt: 0, archived: false, pinned: false, deleted: false,
    ...(binding.session ? { sessionId: binding.session.sessionId, nativeNamespace: binding.session.namespace } : {}),
    ...(binding.source ? { executionSource: binding.source, workspaceId: binding.source.workspace_id } : {}),
  };
}
interface ThreadConnection {
  conversation: ExternalConversation;
  signal?: AbortSignal;
  optionsOnly?: true;
  promptSuggestions?: boolean;
  bind(sessionId: string, namespace: string, capabilities: import('@varin/application-client').ExternalAgentCapabilities, cwd: string): Promise<void>;
}
interface Live {
  cwd: string;
  namespace: string;
  optionsOnly?: boolean;
  promptSuggestions?: boolean;
  attachments?: ExternalAttachmentOwner;
  remoteAttachments?: <T extends Pick<ExternalAttachmentOwner, 'readExternal' | 'externalPath'>>(owner: T) => T;
  configuration: ExternalAgentConfiguration;
  agentVersion?: string;
  capabilityGeneration: number | null;
  programKey?: string;
  programDirectory?: string;
  lastActivity: number;
  resourceOwner?: SourceResourceOwner;
  closing?: boolean;
  failure?: Error;
  dispose: Array<() => void>;
  launchKey: string;
  connection: HarnessConnection;
  events: ReturnType<typeof createHarnessSessionEvents>;
  peer: HarnessTransport;

}
class AgentStartupExit extends Error {
  constructor(readonly exitCode: number | null, readonly stderr: string, cause: unknown) {
    super('The external Agent exited before connecting', { cause });
  }
}
const launchKey = (launch: (Pick<ExternalAgentConfiguration, 'command' | 'args'> & {configurationIdentity?:string})) =>
  JSON.stringify([launch.command, launch.args]);

type TerminalObservation = { cwd: string; status: 'running' | 'exited' | 'error' };
type RemoteProgramObserver = { state?: import('@varin/application-client').ExternalAgentInstallations; users: number; controller: AbortController };
interface ExternalTerminalOwner {
  reference: string;
  inspect(signal?: AbortSignal): Promise<TerminalObservation | undefined>;
  launch(native: NativeTerminalSession): Promise<string>;
  waitForExit(signal?: AbortSignal): Promise<boolean>;
}

export class ExternalAgentsService {
  private nextSteps?: Pick<import('../model-text/next-step.js').NextStepService, 'nativeEnabled' | 'trackNative' | 'cancelNative'>;
  bindNextSteps(owner: NonNullable<ExternalAgentsService['nextSteps']>): void { this.nextSteps = owner; }
  private readonly historyReferenceKey = randomBytes(32);
  private readonly installer: ExternalAgentInstaller;
  private readonly programs: ReturnType<typeof createExternalPrograms>;
  private readonly lifecycle = new ExternalConversationLifecycle();
  activity() {
    const { opening, stopping, running } = this.lifecycle.counts();
    return {
      sessions: this.connections.size,
      opening: this.connecting.size + opening,
      running,
      stopping,
      installations: this.installer.activeOperations(),
    };
  }
  async connectProgramGateway(configuration: ExternalAgentConfiguration, launch: { command: string; args: string[]; env: NodeJS.ProcessEnv }, signal?: AbortSignal) {
    return this.programs.connectProgramGateway(configuration, launch, signal);
  }
  private readonly connections = new Map<string, Live>();
  private readonly messageEdits = new Set<string>();
  private readonly threadSteering = new Map<string, (input: QueuedInput, signal?: AbortSignal) => Promise<void>>();
  private readonly connecting = new Map<string, Promise<Live>>();
  private readonly executing = new Map<string, Promise<DriverRunOutcome>>();
  private readonly terminalObservers = new Map<string, AbortController>();
  private readonly connectionControllers = new Map<string, AbortController>();
  private readonly observers = new Map<string, Set<(event: ExternalObservation) => boolean>>();
  private readonly observationEpoch = randomUUID();
  private readonly revisions = new Map<string, number>();
  private readonly detectionGenerations = new Map<string, number>();
  private readonly detections = new Map<string, { configuration: string; result: import('@varin/application-client').ExternalAgentDetection }>();
  private stopping = false;
  private readonly connectionStates = new Map<string, ExternalConnectionState>();
  private readonly connectionObservers = new Map<string, Set<(binding?: HarnessThreadBinding) => boolean>>();
  private readonly remotePrograms = new Map<string, RemoteProgramObserver>();
  private readonly reconnecting = new Map<string, Promise<Live>>();
  private readonly authenticationRequired = new Map<string, import('@varin/application-client').ExternalAuthentication>();
  private readonly cacheWrites = new Set<Promise<void>>();
  private readonly idleTimer: ReturnType<typeof setInterval>;
  private sweeping: Promise<void> | undefined;
  private nativeOrganization?: {
    projects(): Promise<ProjectEntry[]>;
    placement(principal: string | null, projectId: string, signal?: AbortSignal): Promise<import('@varin/application-client').ConversationOrganizationPlacement | undefined>;
  };
  bindNativeSessionOrganization(organization: NonNullable<ExternalAgentsService['nativeOrganization']>) {
    this.nativeOrganization = organization;
  }
  constructor(
    private readonly deps: {
      managed?: () => ManagedExternalOwner;
      defaultWorkspace?(principal: string | null): Promise<{ resourceOwner: Extract<SourceResourceOwner, { kind: 'managed_host' }>; path: string } | undefined>;
      kernel: KernelClient;
      terminal?(): import('../terminal/session-api.js').TerminalSessionApi | null;
      spawn: Spawn;
      spawnAdmitted?: ReturnType<typeof createKernelProcessService>['spawnAdmitted'];
      directory: string;
      environment?: ReturnType<typeof createPlatformEnvironmentRuntime>;
      deployment?: ExternalAgentDeploymentPolicy;
      fetch?: import('./installations.js').ExternalAgentDownload;
      removeProgram?: (directory: string) => Promise<void>;
      fileContext?: ReturnType<typeof createKernelProcessService>['fileContext'];
      resolveWorkspace(cwd: string): Promise<{ workspaceId: string; root: string }>;
      prepareDraftLiveRoot?(workspaceId: string, threadId: string, signal?: AbortSignal): Promise<import('@varin/protocol').LiveRoot>;
      onError?(operationId: string, error: unknown): void;
      /** Host policy defaults, injectable without changing the durable input contract. */
      idle?: { conversationMs?: number; sweepMs?: number };
    },
  ) {
    this.programs = createExternalPrograms({ directory: deps.directory, spawn: deps.spawn,
      environment: deps.environment ?? createPlatformEnvironmentRuntime() });
    this.installer = new ExternalAgentInstaller({
      directory: deps.directory, spawn: deps.spawn, fetch: deps.fetch ?? fetch,
      settings: () => this.settings(), configure: (value, revision, key) => this.configure(value, revision, key),
      executable: this.programs.executable,
      detect: (config, signal) => this.detectLocal(config, signal),
      allowed: config => !this.executionDenial(config) && this.deps.deployment?.managedInstalls !== false,
      retireIdle: (key, signal, waiting) => this.retireIdleProgram(key, signal, waiting),
      changed: id => {
        for (const [threadId, listeners] of this.connectionObservers) {
          if (listeners.size && (this.connections.get(threadId)?.configuration.id === id || !this.connections.has(threadId))) this.notifyConnection(threadId);
        }
      },
      removeProgram: async directory => {
        if (!deps.removeProgram) throw new ExternalAgentError('process_owner_unavailable', 'Program process ownership is unavailable');
        await deps.removeProgram(directory);
      },
    });
    this.idleTimer = setInterval(() => {
      void this.sweepIdle().catch(error => this.deps.onError?.('external-idle', error));
    }, deps.idle?.sweepMs ?? 60_000);
    this.idleTimer.unref();
    this.installer.startChecks(error => this.deps.onError?.('external-updates', error));
  }
  private command<T>(command: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return this.deps.kernel.agentRuntimeRequest<T, 'runtime.external.command'>('runtime.external.command', { command }, signal);
  }
  private notify(id: string, catalog = false, change: ExternalObservationChange = { kind: 'refresh' }) {
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
    const revision = this.revisions.get(id)!;
    if (catalog && id !== '*') this.revisions.set('*', (this.revisions.get('*') ?? 0) + 1);
    for (const listener of this.observers.get(id) ?? [])
      if (!listener({ ...change, epoch: this.observationEpoch, revision }))
        this.removeObserver(id, listener);
    if (catalog && id !== '*')
      for (const listener of this.observers.get('*') ?? [])
        if (!listener({ kind: 'refresh', epoch: this.observationEpoch, revision: this.revisions.get('*')! }))
          this.observers.get('*')?.delete(listener);
  }
  private removeObserver(id: string, listener: (event: ExternalObservation) => boolean) {
    const listeners = this.observers.get(id);
    if (!listeners?.delete(listener)) return;
    if (!listeners.size) this.observers.delete(id);
  }
  private touchActivity(id: string) {
    const live = this.connections.get(id);
    if (live) live.lastActivity = performance.now();
  }
  subscribe(id: string, listener: (event: ExternalObservation) => boolean): () => void {
    const listeners = this.observers.get(id) ?? new Set();
    this.observers.set(id, listeners);
    listeners.add(listener);
    if (!listener({ kind: 'refresh', epoch: this.observationEpoch, revision: this.revisions.get(id) ?? 0 }))
      this.removeObserver(id, listener);
    return () => this.removeObserver(id, listener);
  }
  private connectionInfo(id: string, binding: HarnessThreadBinding): ExternalConnectionInfo {
    const live = this.connections.get(id);
    const state = this.connectionStates.get(id);
    const canResume = (live?.connection.capabilities ?? binding.capabilities)?.resume;
    const detection = this.detections.get(binding.configurationId)?.result;
    const resourceOwner = binding.source?.resource_owner;
    const update = resourceOwner?.kind === 'managed_host'
      ? this.remotePrograms.get(resourceOwner.connectionId)?.state?.updates?.[binding.configurationId]
      : this.installer.update(binding.configurationId);
    const installedVersion = update?.installedVersion ?? (resourceOwner?.kind !== 'managed_host'
      ? releaseVersion(detection?.version) ?? detection?.managed?.version : undefined);
    const runningVersion = releaseVersion(live?.agentVersion) ?? live?.agentVersion;
    const connected = live && !live.closing && !live.failure && !live.peer.disconnected;
    const contextUsage = connected ? live.connection.contextUsage : undefined;
    return { state: !state || (state.status === 'connected' && !live)
      ? { status: binding.session ? 'sleeping' : 'disconnected' } : state,
      name: live?.configuration.name ?? getExternalAgentProfile(binding.profileId)?.name ?? binding.configurationId,
      cwd: live?.cwd ?? binding.cwd,
      ...(binding.session ? { sessionId: live?.connection.sessionId ?? binding.session.sessionId } : {}),
      ...(canResume !== undefined ? { canResume } : {}),
      program: { configurationId: binding.configurationId, ...(resourceOwner?.kind === 'managed_host' ? { resourceOwner } : {}),
        ...(runningVersion ? { version: runningVersion } : {}), ...(installedVersion ? { installedVersion } : {}),
        ...(update?.rollback ? { rollback: update.rollback } : {}) },
      ...(connected ? { capabilities: live.connection.capabilities } : {}),
      ...(contextUsage ? { contextUsage } : {}) };
  }
  async subscribeBoundConnection(id: string, listener: (event: ExternalObservation) => boolean) {
    const initial = await this.command<HarnessThreadBinding | null>({ action: 'harness_thread_binding', threadId: id });
    if (!initial?.session) throw new ExternalAgentError('harness-session-unavailable', 'The original Agent session is unavailable', 404);
    let binding = initial;
    const remoteOwner = initial.source?.resource_owner;
    const releaseProgram = remoteOwner?.kind === 'managed_host' ? this.watchRemotePrograms(remoteOwner) : undefined;
    const emit = (updated?: HarnessThreadBinding) => {
      binding = updated ?? binding;
      return listener({ kind: 'connection', info: this.connectionInfo(id, binding),
        epoch: this.observationEpoch, revision: this.revisions.get(id) ?? 0 });
    };
    const listeners = this.connectionObservers.get(id) ?? new Set<typeof emit>();
    const close = () => { listeners.delete(emit); if (!listeners.size) this.connectionObservers.delete(id); releaseProgram?.(); };
    this.connectionObservers.set(id, listeners);
    listeners.add(emit);
    if (!emit()) close();
    return close;
  }
  private setConnectionState(id: string, state: ExternalConnectionState) {
    this.connectionStates.set(id, state);
    this.notify(id);
    this.notifyConnection(id);
  }
  private notifyConnection(id: string, binding?: HarnessThreadBinding) {
    const listeners = this.connectionObservers.get(id);
    if (!listeners) return;
    for (const send of listeners) if (!send(binding)) listeners.delete(send);
    if (!listeners.size) this.connectionObservers.delete(id);
  }
  private async closeLive(id: string, live: Live) {
    live.closing = true;
    await live.connection.close();
    for (const dispose of live.dispose) dispose();
    if (this.connections.get(id) === live) this.connections.delete(id);
    if (live.programDirectory && !this.stopping) void this.configuration(live.configuration.id)
      .then(config => this.installer.retireUnused(config)).catch(error => this.deps.onError?.('external-retired-program', error));
  }

  programProcesses() { return this.installer; }

  private watchRemotePrograms(resource: Extract<SourceResourceOwner, { kind: 'managed_host' }>) {
    const key = resource.connectionId;
    let observer = this.remotePrograms.get(key);
    if (!observer) {
      const controller = new AbortController();
      const watch: RemoteProgramObserver = { controller, users: 0 };
      this.remotePrograms.set(key, watch);
      observer = watch;
      void (async () => {
        const owner = this.deps.managed?.();
        if (!owner) return;
        for (;;) {
          controller.signal.throwIfAborted();
          try {
            const client = await owner.source(resource, controller.signal);
            const after = watch.state?.revision;
            watch.state = await client.externalInstallations({ coordinatorHostId: owner.coordinatorHostId,
              input: after ? { action: 'watch', after } : { action: 'state' } }, controller.signal);
            for (const [threadId, live] of this.connections) if (live.resourceOwner?.kind === 'managed_host' && live.resourceOwner.connectionId === key)
              this.retireRemoteIfWaiting(threadId);
            for (const threadId of this.connectionObservers.keys()) this.notifyConnection(threadId);
          } catch (error) {
            if (controller.signal.aborted || error instanceof ManagedResponseError && [403, 404, 501].includes(error.status ?? 0) ||
              ['source_authority_denied', 'source_unavailable'].includes(String((error as { code?: unknown })?.code))) return;
            await delay(1500, undefined, { signal: controller.signal });
          }
        }
      })().catch(() => {});
    }
    observer.users++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--observer.users === 0) { observer.controller.abort(); this.remotePrograms.delete(key); }
    };
  }

  private retireRemoteIfWaiting(threadId: string) {
    const live = this.connections.get(threadId);
    if (!live || live.resourceOwner?.kind !== 'managed_host' || this.idleBlocked(threadId, live)) return;
    const owner = live.resourceOwner.connectionId;
    const waiting = () => this.remotePrograms.get(owner)?.state?.operations.some(job =>
      job.status === 'running' && job.stage === 'waiting' && job.programKey === live.programKey);
    if (!live.programKey || !waiting()) return;
    void this.lifecycle.transition(threadId, 'reclaim', async () => {
      if (this.lifecycle.inUse(threadId) || live.connection.backgroundTasks || !waiting() || this.connections.get(threadId) !== live) return;
      await this.closeLive(threadId, live);
      this.setConnectionState(threadId, { status: 'sleeping' });
    }).catch(error => this.deps.onError?.(threadId, error));
  }

  /** Package managers replace mutable files in place. Let admitted work finish,
   * then retire only resumable sessions before handing control to the manager. */
  private async retireIdleProgram(key: string, signal: AbortSignal, waiting: () => void) {
    while (true) {
      signal.throwIfAborted();
      const sessions = [...this.connections].filter(([, live]) => live.resourceOwner?.kind !== 'managed_host' && live.programKey === key);
      if (!sessions.length) return;
      for (const [id, live] of sessions) {
        if (this.idleBlocked(id, live)) continue;
        await this.lifecycle.transition(id, 'reclaim', async () => {
          if (this.lifecycle.inUse(id) || live.connection.backgroundTasks || this.connections.get(id) !== live) return;
          await this.closeLive(id, live);
          this.setConnectionState(id, { status: 'sleeping' });
        });
      }
      if (sessions.some(([id, live]) => this.connections.get(id) === live)) {
        waiting();
        await delay(300, undefined, { signal });
      }
    }
  }
  private connectionFailure(error: unknown): ExternalConnectionState {
    const cause = error instanceof AggregateError ? error.errors[0] : error;
    const protocolDetail = cause instanceof Error && cause.cause instanceof HarnessProtocolError
      ? { error: cause.cause.message } : {};
    if (cause instanceof AgentStartupExit)
      return { status: 'failed', reason: 'agent_exit', exitCode: cause.exitCode, stderr: cause.stderr, ...protocolDetail };
    if (cause instanceof ExternalAgentError || cause instanceof ManagedResponseError) {
      const authentication = cause instanceof ExternalAgentError ? cause.details?.authentication : undefined;
      if (cause.code === 'authentication_required')
        return { status: 'failed', reason: 'authentication_required', ...(authentication ? { authentication } : {}), ...protocolDetail };
      if (cause.code === 'program_missing') return { status: 'failed', reason: 'program_missing' };
      if (cause.code === 'agent_disabled' || cause.code === 'agent_missing' || cause.code === 'backend_changed')
        return { status: 'failed', reason: 'configuration_changed' };
      if (cause.code === 'harness-resume-rejected') return { status: 'failed', reason: 'resume_rejected', error: cause.message };
      if (cause.code === 'resume_unsupported') return { status: 'failed', reason: 'resume_rejected' };
    }
    if (cause instanceof HarnessProtocolError) {
      const resuming = ['thread/resume', 'session/load', 'session/resume'].includes(cause.method);
      return { status: 'failed', reason: resuming ? 'resume_rejected' : 'connection_error', error: cause.message };
    }
    return { status: 'failed', reason: 'connection_error' };
  }
  private async claimCapabilities(configuration: ExternalAgentConfiguration) {
    return this.command<number | null>({ action: 'claim_capabilities', configurationId: configuration.id,
      configuration: capabilityConfiguration(configuration) });
  }
  private cacheCapabilities(live: Live): Promise<void> {
    const capabilities = live.connection.capabilities;
    const agentVersion = live.agentVersion ?? capabilities.protocol?.agentVersion;
    // Failed discovery and unknown program versions are not reusable capability catalogs.
    if (live.closing || live.failure || live.capabilityGeneration === null) return Promise.resolve();
    const work = this.command<void>({ action: 'cache_capabilities', configurationId: live.configuration.id,
      configuration: capabilityConfiguration(live.configuration), agentVersion, generation: live.capabilityGeneration,
      ...(agentVersion && !capabilities.modelsError ? { capabilities: cacheableCapabilities(capabilities) } : {}) })
      .then(() => this.notify('*'))
      .catch(error => this.deps.onError?.('external-capabilities', error))
      .finally(() => this.cacheWrites.delete(work));
    this.cacheWrites.add(work);
    return work;
  }
  /** A native operation may begin after its connection has finished preparing. */
  private async withLiveUse<T>(id: string, work: () => Promise<T>): Promise<T> {
    if (this.stopping) throw new ExternalAgentError('conversation_busy', 'Application Host is stopping');
    this.touchActivity(id);
    try {
      return await this.lifecycle.use(id, work);
    } finally {
      this.touchActivity(id);
      this.retireRemoteIfWaiting(id);
    }
  }
  private idleBlocked(id: string, live: Live): boolean {
    // A retained binding cannot be replaced with a new native session. Keep a non-resumable
    // connection alive: automatic reclamation would otherwise destroy the only continuation.
    return Boolean(!live.connection.capabilities.resume || this.stopping || live.closing || live.failure || live.peer.disconnected || live.connection.failure ||
      this.lifecycle.inUse(id) || this.connecting.has(id) || this.lifecycle.activeTurns(id) || this.lifecycle.current(id) ||
      live.connection.backgroundTasks);
  }
  /** Reclamation is a process-owner close, never observer cancellation or binding deletion. */
  private sweepIdle(): Promise<void> {
    if (this.sweeping) return this.sweeping;
    const work = (async () => {
      const durations = new Map<string, Promise<number>>();
      for (const [id, live] of this.connections) {
        this.retireRemoteIfWaiting(id);
        if (live.failure && live.peer.outputEnded && !live.closing) {
          // The protocol pipe ended. Clean up a process that kept running with its pipe closed.
          void this.closeLive(id, live).catch(error => this.deps.onError?.(id, error));
          continue;
        }
        if (this.idleBlocked(id, live)) continue;
        const activity = live.lastActivity;
        const owner = live.resourceOwner;
        const key = owner?.kind === 'managed_host' ? owner.connectionId : '';
        let duration = durations.get(key);
        if (!duration) {
          duration = this.settings(undefined, owner).then(({ idleMinutes }) => idleMinutes === 0 ? Infinity
            : idleMinutes === undefined && this.deps.idle?.conversationMs !== undefined ? this.deps.idle.conversationMs
              : (idleMinutes ?? EXTERNAL_IDLE_DEFAULT_MINUTES) * 60_000);
          durations.set(key, duration);
        }
        const timeout = await duration.catch(() => Infinity);
        if (this.connections.get(id) !== live || this.idleBlocked(id, live) || live.lastActivity !== activity ||
          performance.now() - activity < timeout) continue;
        await this.lifecycle.transition(id, 'reclaim', async () => {
          if (this.stopping || this.lifecycle.inUse(id) || live.connection.backgroundTasks || live.lastActivity !== activity || live.failure) return;
          await this.closeLive(id, live);
          this.setConnectionState(id, { status: 'sleeping' });
        }).catch(error => {
          this.setConnectionState(id, { status: 'failed', reason: 'connection_error' });
          this.deps.onError?.(id, error);
        });
      }
    })().finally(() => { if (this.sweeping === work) this.sweeping = undefined; });
    this.sweeping = work;
    return work;
  }
  async settings(signal?: AbortSignal, resourceOwner?: import('@varin/protocol').SourceResourceOwner, discover = false): Promise<ExternalAgentSettings> {
    if(resourceOwner?.kind==='managed_host'){
      if(!this.deps.managed)throw new Error('Managed external Source transport is unavailable');
      const owner = this.deps.managed();
      const settings = await (await owner.source(resourceOwner, signal)).externalSettings({
        coordinatorHostId: owner.coordinatorHostId, ...(discover ? { discover } : {}),
      }, signal);
      return this.projectSettings(settings, resourceOwner);
    }
    const value = await this.command<ExternalAgentSettings>({ action: 'settings' }, signal);
    const agents = externalProgramConfigurations(value.agents);
    const savedDetections = new Map((await this.installer.cachedDetections(agents)).map(result => [result.id, result]));
    const detections = agents.flatMap(agent => {
      const cached = this.detections.get(agent.id);
      const result = cached?.configuration === JSON.stringify(capabilityConfiguration(agent)) ? cached.result : savedDetections.get(agent.id);
      return result ? [result] : [];
    });
    return this.projectSettings({
      ...value,
      profiles: [...EXTERNAL_AGENT_PROFILES],
      nativeSessionReaders: [...NATIVE_SESSION_READERS],
      host: { platform: process.platform, architecture: process.arch },
      agents, ...(detections.length ? { detections } : {}),
      ...(discover ? { discoveredAgentIds: await this.programs.discoverPrograms(agents.filter(agent => !this.executionDenial(agent)), signal) } : {}),
    }, resourceOwner);
  }
  async configure(value: ExternalAgentSettingsInput, expectedRevision: number, key: string, resourceOwner?: SourceResourceOwner) {
    validateExternalProgramSettings(value);
    let result: ExternalAgentSettings;
    if (resourceOwner?.kind === 'managed_host') {
      if (!this.deps.managed) throw new Error('Managed external Source transport is unavailable');
      const owner = this.deps.managed();
      result = await (await owner.source(resourceOwner)).externalConfigure({ coordinatorHostId: owner.coordinatorHostId, value, expectedRevision, key });
    } else {
      result = await this.command<ExternalAgentSettings>({ action: 'configure', value, expectedRevision, key });
      this.notify('*');
    }
    if (value.idleMinutes !== undefined) void Promise.resolve(this.sweeping).then(() => this.sweepIdle())
      .catch(error => this.deps.onError?.('external-idle', error));
    return result;
  }
  async installations(input: import('@varin/application-client').ExternalAgentInstallationRequest, signal?: AbortSignal, resourceOwner?: import('@varin/protocol').SourceResourceOwner) {
    if (input.action !== 'state' && input.action !== 'watch' && input.action !== 'cancel') {
      if (this.deps.deployment?.managedInstalls === false) this.deny('disables managed program installation and update checks');
      if (this.deps.deployment && 'id' in input) await this.configuration(input.id, resourceOwner);
    }
    if (resourceOwner?.kind === 'managed_host') {
      if (!this.deps.managed) throw new Error('Managed external Source transport is unavailable');
      const owner = this.deps.managed();
      return (await owner.source(resourceOwner, signal)).externalInstallations({ coordinatorHostId: owner.coordinatorHostId, input }, signal);
    }
    return this.installer.request(input, signal);
  }
  async installationLog(id: string, signal?: AbortSignal, resourceOwner?: import('@varin/protocol').SourceResourceOwner) {
    if (resourceOwner?.kind === 'managed_host') {
      if (!this.deps.managed) throw new Error('Managed external Source transport is unavailable');
      const owner = this.deps.managed();
      return (await owner.source(resourceOwner, signal)).externalInstallationLog({ coordinatorHostId: owner.coordinatorHostId, id }, signal);
    }
    return this.installer.log(id);
  }
  private async configuration(id: string,resourceOwner?:import('@varin/protocol').SourceResourceOwner) {
    this.requirePlacement(resourceOwner);
    const config = (await this.settings(undefined,resourceOwner)).agents.find((a) => a.id === id);
    if (!config) throw new ExternalAgentError('agent_missing', 'External Agent configuration is unavailable');
    return this.requireProfile(config);
  }
  private deny(reason: string): never {
    throw new ExternalAgentError('deployment-policy-denied', `Deployment policy externalAgents ${reason}`, 403);
  }
  private placementDenied(owner?: SourceResourceOwner) {
    return this.deps.deployment?.placement === 'managed' && owner?.kind !== 'managed_host';
  }
  private requirePlacement(owner?: SourceResourceOwner) {
    if (this.placementDenied(owner)) this.deny('requires a managed execution resource');
  }
  private profileDenied(config: ExternalAgentConfiguration) {
    return this.deps.deployment?.profiles?.includes(config.profileId ?? config.id) === false;
  }
  private requireProfile(config: ExternalAgentConfiguration | undefined) {
    if (!config) throw new ExternalAgentError('agent_missing', 'External Agent configuration is unavailable');
    if (this.profileDenied(config)) this.deny('disallows this profile');
    return config;
  }
  private executionDenial(config: ExternalAgentConfiguration, owner?: SourceResourceOwner) {
    if (this.placementDenied(owner)) return 'requires a managed execution resource';
    if (this.profileDenied(config)) return 'disallows this profile';
  }
  private projectSettings(settings: ExternalAgentSettings, owner?: SourceResourceOwner): ExternalAgentSettings {
    if (!this.deps.deployment) return settings;
    const denied = settings.agents.flatMap(agent => {
      const reason = this.executionDenial(agent, owner);
      return reason ? [{ id: agent.id, code: 'deployment-policy-denied', status: 'failed' as const,
        message: `Deployment policy externalAgents ${reason}` }] : [];
    });
    if (!denied.length) return settings;
    const unavailable = new Set(denied.map(entry => entry.id));
    return { ...settings, defaultAgent: settings.defaultAgent && unavailable.has(settings.defaultAgent) ? null : settings.defaultAgent,
      detections: [...(settings.detections ?? []).filter(entry => !unavailable.has(entry.id)), ...denied],
      ...(settings.discoveredAgentIds && { discoveredAgentIds: settings.discoveredAgentIds.filter(id => !unavailable.has(id)) }) };
  }
  async detect(id: string, signal?: AbortSignal, resourceOwner?:import('@varin/protocol').SourceResourceOwner): Promise<import('@varin/application-client').ExternalAgentDetection> {
    if (resourceOwner?.kind === 'managed_host') {
      if (this.deps.deployment?.profiles) await this.configuration(id, resourceOwner);
      if (!this.deps.managed) throw new Error('Managed external Source transport is unavailable');
      const owner = this.deps.managed();
      return (await owner.source(resourceOwner, signal)).externalDetect({coordinatorHostId:owner.coordinatorHostId,configurationId:id}, signal);
    }
    return this.detectLocal(await this.configuration(id), signal);
  }
  private async detectLocal(config: ExternalAgentConfiguration, signal?: AbortSignal): Promise<import('@varin/application-client').ExternalAgentDetection> {
    const id = config.id;
    const detectionGeneration = (this.detectionGenerations.get(id) ?? 0) + 1;
    this.detectionGenerations.set(id, detectionGeneration);
    const saveDetection = (result: import('@varin/application-client').ExternalAgentDetection) => {
      if (this.detectionGenerations.get(id) === detectionGeneration)
        this.detections.set(id, { configuration: JSON.stringify(capabilityConfiguration(config)), result });
    };
    try {
      const launch = await this.programs.executable(config);
      const profile = getExternalAgentProfile(config.profileId ?? config.id);
      const version = await this.programs.probeVersion(launch, signal, profile);
      const managed = await this.installer.inspect(config);
      const origin = managed ? { kind: profile?.installation?.kind === 'npm' ? 'legacy-npm' as const : 'archive' as const }
        : await programOrigin(launch.executable, launch.env, profile);
      const result = { id, status: 'available' as const, executable: launch.executable, origin, ...(version ? { version } : {}), ...(managed ? { managed } : {}), checkedAt: Date.now() };
      saveDetection(result);
      return result;
    } catch (error) {
      if (signal?.aborted) throw error;
      const managed = await this.installer.inspect(config);
      const result = {
        id, checkedAt: Date.now(), code: error instanceof ExternalAgentError ? error.code : 'detection_failed', ...(managed ? { managed } : {}),
        status:
          error instanceof ExternalAgentError && error.code === 'program_missing'
            ? ('missing' as const)
            : ('failed' as const),
        message: error instanceof Error ? error.message : String(error),
      };
      saveDetection(result);
      return result;
    }
  }
  /** Report observed sign-in requirements without initializing a harness. */
  async inspectExecutor(id: string, refresh = false, signal?: AbortSignal, resourceOwner?:import('@varin/protocol').SourceResourceOwner): Promise<import('@varin/application-client').ExternalExecutorInspection> {
    if (resourceOwner?.kind === 'managed_host') {
      if (this.deps.deployment?.profiles) await this.configuration(id, resourceOwner);
      if (!this.deps.managed) throw new Error('Managed external Source transport is unavailable');
      const owner = this.deps.managed();
      return (await owner.source(resourceOwner, signal)).externalInspect({coordinatorHostId:owner.coordinatorHostId,configurationId:id,refresh}, signal);
    }
    const config = await this.configuration(id);
    const cached = this.detections.get(id);
    // Disabled configurations stay passive unless detect was explicitly requested.
    const known = cached?.configuration === JSON.stringify(capabilityConfiguration(config)) ? cached.result : undefined;
    const detection = !refresh && known ? known : !refresh && !config.enabled ? undefined : await this.detect(id, signal);
    const live = [...this.connections.values()].find(live => live.configuration.id === id && JSON.stringify(capabilityConfiguration(live.configuration)) === JSON.stringify(capabilityConfiguration(config)) && !live.closing && !live.failure);
    const capabilityCache = (await this.settings(signal)).capabilityCache?.[id];
    const auth = this.authenticationRequired.get(JSON.stringify(capabilityConfiguration(config)));
    const instructions = auth ?? live?.connection.capabilities.authentication ?? capabilityCache?.capabilities.authentication;
    return { configurationId:id, name:config.name, harness:config.harness, availability:config.availability ?? (config.enabled ? 'enabled' : 'disabled'),
      installation: detection ? { status:detection.status === 'available' ? 'installed' : detection.status, ...(detection.checkedAt === undefined ? {} : {checkedAt:detection.checkedAt}), ...(detection.version ? {version:detection.version} : {}), ...(detection.status === 'missing' ? {message:'Program was not found on this execution Host'} : detection.status === 'failed' ? {message:'Program detection failed on this execution Host'} : {}) } : {status:'unknown'},
      defaults:config.defaults ?? {}, connection:live ? 'connected' : 'not_connected',
      authentication: live ? 'connected' : auth ? 'required' : 'unknown',
      ...(instructions ? { authenticationInstructions: instructions } : {}),
      ...(live ? {capabilities:live.connection.capabilities,capabilitySource:'connection'} : capabilityCache ? {capabilities:capabilityCache.capabilities,capabilitySource:'cache',capabilitiesCheckedAt:capabilityCache.cachedAt} : {capabilitySource:'unknown'}) };
  }
  private nativeReference(namespace: string, configurationId: string, principal: string | null, nativeId: string, cwd?: string, projectId?: string) {
    const payload = Buffer.from(JSON.stringify([namespace, configurationId, principal, nativeId, cwd, projectId])).toString('base64url');
    return `${payload}.${createHmac('sha256', this.historyReferenceKey).update(payload).digest('base64url')}`;
  }
  private resolveNativeReference(reference: string, configurationId: string, principal: string | null): SelectedNativeSession {
    const [payload, signature, extra] = reference.split('.');
    if (payload && signature && extra === undefined) {
      const expected = createHmac('sha256', this.historyReferenceKey).update(payload).digest();
      const received = Buffer.from(signature, 'base64url');
      if (received.length === expected.length && timingSafeEqual(expected, received)) {
        const [store, configuration, owner, nativeId, cwd, projectId] = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (typeof store === 'string' && configuration === configurationId && owner === principal && typeof nativeId === 'string')
          return { namespace: store, nativeId, ...(typeof cwd === 'string' ? { cwd } : {}),
            ...(typeof projectId === 'string' ? { projectId } : {}) };
      }
    }
    throw new ExternalAgentError('native_reference_expired', 'Refresh the session list to get its current reference', 409);
  }
  managedNativeSessions: NativeSessionReader = async (id, query, hostId, canRead, signal) => {
    const config = await this.configuration(id);
    const managed = await this.installer.inspect(config);
    return this.programs.nativeSessions(config, query, hostId, canRead, signal, managed?.directory);
  };
  managedNativeHistoryBatch: NativeHistoryBatchReader = async (id, reads, hostId, canRead, report, signal) => {
    const config = await this.configuration(id);
    const managed = await this.installer.inspect(config);
    return this.programs.nativeHistoryBatch(config, reads, hostId, canRead, report, signal, managed?.directory);
  };
  private async nativeSessionHostId() {
    await this.deps.kernel.start();
    const hostId = this.deps.kernel.handshake?.hostId;
    if (!hostId) throw new Error('The native session Host identity is unavailable');
    return hostId;
  }
  private async withManagedNativeSessions<T>(resource: Extract<SourceResourceOwner, { kind: 'managed_host' }>,
    work: (client: Awaited<ReturnType<ManagedExternalOwner['source']>>, coordinatorHostId: string) => Promise<T>, signal?: AbortSignal) {
    if (!this.deps.managed) throw new ExternalAgentError('native_history_unsupported', 'Native session browsing is unavailable on this execution Host');
    const owner = this.deps.managed();
    const read = async () => work(await owner.source(resource, signal), owner.coordinatorHostId);
    return owner.withSourceUse ? owner.withSourceUse(resource, read, signal) : read();
  }
  private async queryNativeSessions(selection: ExternalNativeHistorySelection, query: NativeSessionQuery, signal?: AbortSignal, config?: ExternalAgentConfiguration) {
    if (selection.resourceOwner?.kind === 'managed_host') {
      // Apply coordinator profile policy as well as the target's own program policy.
      if (this.deps.deployment?.profiles && !config) await this.configuration(selection.configurationId, selection.resourceOwner);
      return this.withManagedNativeSessions(selection.resourceOwner, (client, coordinatorHostId) =>
        client.externalNativeSessions({ configurationId: selection.configurationId, coordinatorHostId, query }, signal), signal);
    }
    const hostId = await this.nativeSessionHostId();
    if (!config) return this.managedNativeSessions(selection.configurationId, query, hostId, async () => true, signal);
    const managed = await this.installer.inspect(config);
    return this.programs.nativeSessions(config, query, hostId, async () => true, signal, managed?.directory);
  }
  private async projectNativeSessions(sessions: NativeSessionMetadata[], namespace: string, configurationId: string,
    principal: string | null, signal?: AbortSignal, projectFor?: (cwd: string) => ProjectEntry | undefined) {
    if (!sessions.length) return [];
    type Bindings = Record<string, { conversationId?: string; previouslyDeleted?: true }>;
    const requested = { namespace, sessionIds: sessions.map(v => v.nativeId), principalId: principal };
    const bound = await this.command<Bindings>({ action: 'harness_thread_lookup', ...requested }, signal);
    return sessions.map(({ nativeId, createdAt: _createdAt, ...session }) => {
      const project = projectFor?.(session.cwd);
      return { ...session, reference: this.nativeReference(namespace, configurationId, principal, nativeId, session.cwd, project?.id),
        ...(Object.hasOwn(bound, nativeId) ? bound[nativeId] : {}),
        ...(project ? { project: { id: project.id, label: project.label || project.path } } : {}),
      };
    });
  }
  async nativeSessions(input: ExternalNativeHistorySelection & { cwd?: string; search?: string; cursor?: string }, principal: string | null, signal?: AbortSignal): Promise<ExternalNativeSessionPage> {
    const { configurationId, resourceOwner: _owner, ...filters } = input;
    const page = await this.queryNativeSessions(input, { action: 'list', ...filters }, signal);
    if (page.action !== 'list') throw new Error('Invalid native session list');
    return { nextCursor: page.nextCursor, sessions: await this.projectNativeSessions(page.sessions, page.namespace, configurationId, principal, signal) };
  }
  async scanNativeSessions(selection: ExternalNativeHistorySelection, principal: string | null, signal?: AbortSignal): Promise<ExternalNativeSessionScan> {
    const page = await this.queryNativeSessions(selection, { action: 'list', scan: true }, signal);
    if (page.action !== 'list') throw new Error('Invalid native session list');
    const resumable = page.sessions.filter(session => session.canResume !== false);
    const projects = await this.nativeOrganization?.projects() ?? [];
    const byDirectory = new Map<string, ProjectEntry | undefined>();
    const sessions = await this.projectNativeSessions(resumable, page.namespace, selection.configurationId, principal, signal, cwd => {
      if (!byDirectory.has(cwd)) byDirectory.set(cwd, nativeSessionProject(projects, cwd, selection.resourceOwner));
      return byDirectory.get(cwd);
    });
    return { unavailableCount: page.sessions.length - resumable.length, sessions };
  }
  private async readNativeHistory(selection: ExternalNativeHistorySelection, query: NativeHistoryRead, signal?: AbortSignal, config?: ExternalAgentConfiguration) {
    const result = await this.queryNativeSessions(selection, query, signal, config);
    return this.validateNativeHistory(query, result);
  }
  private validateNativeHistory(query: NativeHistoryRead, result: NativeSessionResult): NativeHistoryResult {
    if (result.action !== 'read' || result.session.nativeId !== query.nativeId)
      throw new Error('The native history belongs to another session');
    if (query.complete && result.nextCursor !== undefined)
      throw new ExternalAgentError('native_history_incomplete', 'Update the execution device to read the complete session history', 409);
    return result;
  }
  private readBoundHistory(binding: HarnessThreadBinding, session: NonNullable<HarnessThreadBinding['session']>,
    options: Pick<NativeHistoryRead, 'through' | 'editBoundary'>, signal?: AbortSignal) {
    const resourceOwner = binding.source?.resource_owner;
    return this.readNativeHistory({ configurationId: binding.configurationId, ...(resourceOwner ? { resourceOwner } : {}) },
      { action: 'read', namespace: session.namespace, nativeId: session.sessionId, cwd: binding.cwd, complete: true,
        ...options }, signal);
  }
  async nativeHistory(input: ExternalNativeHistorySelection & { reference: string; cursor?: string }, principal: string | null, signal?: AbortSignal): Promise<ExternalNativeHistoryPage> {
    const { projectId: _project, ...selected } = this.resolveNativeReference(input.reference, input.configurationId, principal);
    const { session, namespace, turns, nextCursor } = await this.readNativeHistory(input, { action: 'read', ...selected,
      ...(input.cursor ? { cursor: input.cursor } : {}) }, signal);
    return { turns, nextCursor, session: (await this.projectNativeSessions([session], namespace, input.configurationId, principal, signal))[0]! };
  }
  async importNativeThread(input: ExternalNativeJoinInput & Pick<ExternalNativeHistorySelection, 'resourceOwner'>, principal: string | null, signal?: AbortSignal) {
    const selected = this.resolveNativeReference(input.reference, input.configurationId, principal);
    const config = await this.configuration(input.configurationId, input.resourceOwner);
    const place = this.nativeAdoptionPlacement(principal, input.resourceOwner, signal);
    return (await this.importOneNativeHistory(config, input.resourceOwner, this.fullNativeRead(selected), history =>
      this.nativeAdoptionTarget(input, config, history, principal, () => place(selected, history.session.cwd), signal), signal))!;
  }
  private fullNativeRead({ namespace, nativeId, cwd }: SelectedNativeSession): NativeHistoryRead {
    return { action: 'read', namespace, nativeId, complete: true, stream: true, ...(cwd ? { cwd } : {}) };
  }
  private async readNativeHistoryBatch(config: ExternalAgentConfiguration, resourceOwner: SourceResourceOwner | undefined,
    reads: NativeHistoryRead[], report: Parameters<NativeHistoryBatchReader>[4], signal?: AbortSignal, stopped = () => false) {
    if (resourceOwner?.kind === 'managed_host') {
      return this.withManagedNativeSessions(resourceOwner, async (client, coordinatorHostId) => {
        if (!stopped()) await client.externalNativeHistoryBatch({ configurationId: config.id, coordinatorHostId, reads, batchId: randomUUID() }, report, signal);
      }, signal);
    }
    const managed = await this.installer.inspect(config);
    const hostId = await this.nativeSessionHostId();
    if (!stopped()) await this.programs.nativeHistoryBatch(config, reads, hostId, async () => true, report, signal, managed?.directory);
  }
  private async importOneNativeHistory(config: ExternalAgentConfiguration, resourceOwner: SourceResourceOwner | undefined,
    query: NativeHistoryRead, target: (history: NativeHistoryResult) => Promise<HarnessImportTarget | undefined>,
    signal?: AbortSignal, known?: HarnessImportAnchor) {
    const writer = this.nativeHistoryWriter(query, target, signal, known);
    let result: (HarnessImportReceipt & { title: string }) | undefined;
    let finished = false;
    try {
      await this.readNativeHistoryBatch(config, resourceOwner, [query], async receipt => {
        if ('page' in receipt) await writer.append(receipt.page);
        else if ('history' in receipt) {
          result = await writer.commit(receipt.history);
          finished = true;
        } else if ('error' in receipt) {
          throw receipt.code ? new ExternalAgentError(receipt.code, receipt.error, receipt.status) : new Error(receipt.error);
        }
      }, signal);
      if (!finished) throw new Error('The Agent did not return the requested session');
      return result;
    } finally {
      await writer.abort();
    }
  }
  async importNativeThreads(sessions: ExternalNativeJoinInput[], resourceOwner: SourceResourceOwner | undefined, principal: string | null,
    report: (receipt: ExternalNativeJoinReceipt) => Promise<void>, signal?: AbortSignal,
    { stopped = () => false, progress }: { stopped?(): boolean; progress?(key: string, stage: ExternalNativeJoinStage): Promise<void> } = {}) {
    type Selection = { input: ExternalNativeJoinInput; selected: SelectedNativeSession };
    const groups = new Map<string, Selection[]>();
    const failure = (key: string, error: unknown) => report({ key, error: error instanceof Error ? error.message : String(error) });
    const place = this.nativeAdoptionPlacement(principal, resourceOwner, signal);
    for (const input of sessions) {
      signal?.throwIfAborted();
      if (stopped()) return;
      try {
        const selected = this.resolveNativeReference(input.reference, input.configurationId, principal);
        const group = groups.get(input.configurationId) ?? [];
        group.push({ input, selected });
        groups.set(input.configurationId, group);
      } catch (error) { await failure(input.key, error); }
    }
    for (const [configurationId, group] of groups) {
      if (stopped()) break;
      const pending = new Set(group.keys());
      let current: number | undefined;
      let writer: ReturnType<ExternalAgentsService['nativeHistoryWriter']> | undefined;
      let writeError: string | undefined;
      try {
        const config = await this.configuration(configurationId, resourceOwner);
        if (stopped()) break;
        const reads = group.map(({ selected }) => this.fullNativeRead(selected));
        const onRead: Parameters<NativeHistoryBatchReader>[4] = async receipt => {
          const row = group[receipt.index];
          if (!row || !pending.has(receipt.index)) throw new Error('Invalid native history receipt');
          const { input, selected } = row;
          if ('stage' in receipt) {
            current = receipt.index;
            await progress?.(input.key, receipt.stage);
            return;
          }
          writer ??= this.nativeHistoryWriter(reads[receipt.index]!, history =>
            this.nativeAdoptionTarget({ ...input, ...(resourceOwner ? { resourceOwner } : {}) },
              config, history, principal, () => place(selected, history.session.cwd), signal), signal);
          if ('page' in receipt) {
            if (writeError === undefined) {
              try { await writer.append(receipt.page); }
              catch (error) {
                signal?.throwIfAborted();
                writeError = error instanceof Error ? error.message : String(error);
                await writer.abort();
              }
            }
            return;
          }
          pending.delete(receipt.index);
          current = undefined;
          let outcome: ExternalNativeJoinReceipt;
          try {
            if ('error' in receipt) {
              outcome = { key: input.key, error: writeError ?? receipt.error };
            } else if (writeError !== undefined) {
              outcome = { key: input.key, error: writeError };
            } else {
              await progress?.(input.key, { step: 'write' });
              const imported = (await writer.commit(receipt.history))!;
              outcome = { key: input.key, id: imported.threadId, adoptionStatus: imported.created ? 'added' : 'existing' };
            }
          } catch (error) {
            signal?.throwIfAborted();
            outcome = { key: input.key, error: error instanceof Error ? error.message : String(error) };
          } finally {
            await writer.abort();
            writer = undefined;
            writeError = undefined;
          }
          await report(outcome);
          return !stopped();
        };
        await this.readNativeHistoryBatch(config, resourceOwner, reads, onRead, signal, stopped);
        if (!stopped() && pending.size) throw new Error('The Agent did not return all requested sessions');
      } catch (error) {
        signal?.throwIfAborted();
        for (const index of pending) {
          if (stopped() && index !== current) continue;
          await failure(group[index]!.input.key, error);
        }
      } finally {
        await writer?.abort();
      }
    }
  }
  private nativeAdoptionPlacement(principal: string | null, resourceOwner?: SourceResourceOwner, signal?: AbortSignal) {
    const organization = this.nativeOrganization;
    let projects: Promise<Map<string, ProjectEntry>> | undefined;
    const byDirectory = new Map<string, string | undefined>();
    const placements = new Map<string, ReturnType<NonNullable<ExternalAgentsService['nativeOrganization']>['placement']>>();
    return async (selected: SelectedNativeSession, cwd: string) => {
      if (!organization) return undefined;
      const registered = await (projects ??= organization.projects().then(entries => new Map(entries.map(project => [project.id, project]))));
      const hint = selected.cwd === cwd && selected.projectId ? registered.get(selected.projectId) : undefined;
      if (!byDirectory.has(cwd)) {
        const project = hint && nativeSessionProject([hint], cwd, resourceOwner) || nativeSessionProject([...registered.values()], cwd, resourceOwner);
        byDirectory.set(cwd, project?.id);
      }
      const projectId = byDirectory.get(cwd);
      if (!projectId) return undefined;
      let placement = placements.get(projectId);
      if (!placement) { placement = organization.placement(principal, projectId, signal); placements.set(projectId, placement); }
      return placement;
    };
  }
  private async nativeAdoptionTarget(input: Pick<ExternalNativeJoinInput, 'key' | 'rejoinDeleted'> & Pick<ExternalNativeHistorySelection, 'resourceOwner'>,
    config: ExternalAgentConfiguration, history: NativeHistoryResult, principal: string | null,
    place: () => ReturnType<NonNullable<ExternalAgentsService['nativeOrganization']>['placement']>, signal?: AbortSignal) {
    const { session, namespace } = history;
    if (session.state === 'active' || session.canResume === false)
      throw new ExternalAgentError('native_session_unavailable', 'Stop the original Agent and choose a session it can resume', 409);
    const harness = requireNativeSessionReader(config);
    const digest = createHash('sha256').update(JSON.stringify(['harness-thread', principal, input.key])).digest('hex');
    const threadId = 'thread:' + digest;
    const branchId = 'branch:' + digest;
    const placement = await this.prepareNativeSessionSource(threadId, session.cwd, input.resourceOwner, signal);
    const source = 'executionSource' in placement ? placement.executionSource
      : placement.nativeWorkspace as HarnessThreadBinding['source'] ?? null;
    const binding: HarnessThreadBinding = {
      configurationId: config.id, profileId: config.profileId ?? config.id, harness, cwd: session.cwd, source,
      session: { namespace, sessionId: session.nativeId }, capabilities: null,
    };
    const organization = await place();
    return { threadId, branchId, principalId: principal, binding,
      ...(organization ? { organization } : {}),
      ...(input.rejoinDeleted ? { rejoinDeleted: true as const } : {}) };
  }
  private nativeHistoryWriter(query: NativeHistoryRead, target: (history: NativeHistoryResult) => Promise<HarnessImportTarget | undefined>,
    signal?: AbortSignal, known?: HarnessImportAnchor) {
    const completeHistory = !known || known.anchor === null || known.restoreImages === true;
    let destination: Promise<HarnessImportTarget | undefined> | undefined;
    let importId: string | undefined;
    let reachedAnchor = false;
    const begin = async (spec: HarnessImportTarget, title: string) => {
      if (importId) return importId;
      importId = randomUUID();
      await this.command({ action: 'harness_thread_import_begin', importId, input: { ...spec, title, completeHistory } }, signal);
      return importId;
    };
    const append = async (history: NativeHistoryResult) => {
      this.validateNativeHistory(query, history);
      const spec = await (destination ??= target(history));
      if (!spec) return;
      // The reader sends newest turns first. Keep the anchor for Catalog to
      // prove the suffix and retain only missing-image candidates before it.
      for (let i = history.turns.length - 1; i >= 0; --i) {
        signal?.throwIfAborted();
        const source = history.turns[i]!;
        const isAnchor = source.nativeId === known?.anchor;
        const contents = !reachedAnchor && !isAnchor ? 'all' : known?.restoreImages ? 'images' : 'anchor';
        if (isAnchor) reachedAnchor = true;
        else if (reachedAnchor && contents === 'anchor') continue;
        const turn = prepareHarnessImportTurn(spec.binding, source, contents);
        if (!turn || (!isAnchor && contents === 'images' && !turn.entries.length)) continue;
        const id = await begin(spec, history.session.title);
        await this.command({ action: 'harness_thread_import_append', importId: id, turn }, signal);
      }
    };
    return {
      append,
      commit: async (history: NativeHistoryResult) => {
        await append(history);
        const spec = await destination;
        if (!spec || (!importId && !completeHistory)) return;
        const id = await begin(spec, history.session.title);
        const receipt = await this.command<HarnessImportReceipt>({ action: 'harness_thread_import_commit', importId: id }, signal);
        importId = undefined;
        return { ...receipt, title: history.session.title };
      },
      abort: async () => {
        if (!importId) return;
        const id = importId;
        importId = undefined;
        await this.command({ action: 'harness_thread_import_abort', importId: id })
          .catch(error => this.deps.onError?.('harness-import-abort', error));
      },
    };
  }
  private async forkNativeSnapshot(input: ExternalNativeHistorySelection & { key: string; reference: string; checkpoint?: string }, principal: string | null, signal?: AbortSignal) {
    const { projectId: _project, ...selected } = this.resolveNativeReference(input.reference, input.configurationId, principal);
    const config = await this.configuration(input.configurationId, input.resourceOwner);
    const harness = requireNativeSessionReader(config);
    if (harness === 'pi')
      throw new ExternalAgentError('native_fork_unsupported', 'This Agent has no supported native fork operation', 409);
    const query = { action: 'fork' as const, ...selected, ...(input.checkpoint ? { checkpoint: input.checkpoint } : {}) };
    const key = createHash('sha256').update(JSON.stringify([principal, input.key])).digest('hex');
    const intent = { principal, configurationId: config.id, owner: input.resourceOwner ?? null, query };
    const update = (receipt: { state: 'confirmed'; nativeId: string } | { state: 'rejected'; code: string; message: string }) =>
      this.command({ action: 'finish_native_operation', key, intent, receipt });
    type Receipt = { state: 'begin' | 'dispatched' } | { state: 'confirmed'; nativeId: string }
      | { state: 'rejected'; code: string; message: string };
    const receipt = await this.command<Receipt>({ action: 'begin_native_operation', key, intent }, signal);
    let nativeId: string;
    switch (receipt.state) {
      case 'rejected': throw new ExternalAgentError(receipt.code, receipt.message, 409);
      case 'dispatched': throw new ExternalAgentError('native_fork_unconfirmed', 'The original copy request may still finish. Refresh the native session list before starting another copy.', 409);
      case 'confirmed': nativeId = receipt.nativeId; break;
      case 'begin': {
        try {
          // Once owned by the Catalog, finish recording the native response even if the dialog closes.
          const result = await this.queryNativeSessions(input, query, undefined, config);
          if (result.action !== 'fork') throw new Error('Invalid native fork result');
          nativeId = result.session.nativeId;
          await update({ state: 'confirmed', nativeId });
        } catch (error) {
          if (error instanceof ExternalAgentError && ['native_session_busy', 'native_session_missing', 'native_fork_unsupported', 'native_checkpoint_unavailable', 'native_reference_expired', 'native_store_unavailable'].includes(error.code)) {
            await update({ state: 'rejected', code: error.code, message: error.message });
            throw error;
          }
          this.deps.onError?.('external-native-fork', error);
          throw new ExternalAgentError('native_fork_unconfirmed', 'The Agent did not confirm the copy. Refresh the native session list to check the original request.', 409);
        }
        break;
      }
    }
    return { ...selected, nativeId, key: `fork:${key}` };
  }
  async forkNativeThread(input: ExternalNativeHistorySelection & { key: string; reference: string; checkpoint?: string }, principal: string | null, signal?: AbortSignal) {
    const { namespace, nativeId, cwd, key } = await this.forkNativeSnapshot(input, principal, signal);
    const reference = this.nativeReference(namespace, input.configurationId, principal, nativeId, cwd);
    return this.importNativeThread({ ...input, key, reference }, principal, signal);
  }
  async nativeTerminalLaunch(session: NativeTerminalSession, hostId: string) {
    return this.programs.terminalLaunch(await this.configuration(session.configurationId), session, hostId);
  }
  private async terminalOwner(conversation: ExternalConversation, sessionId: string, signal?: AbortSignal): Promise<ExternalTerminalOwner> {
    const source = conversation.executionSource;
    if (source?.resource_owner.kind === 'managed_host') {
      if (!this.deps.managed || source.mode !== 'live_root')
        throw new ExternalAgentError('terminal_handoff_unavailable', 'Terminal handoff requires the target Host’s live directory', 409);
      const owner = this.deps.managed(), resourceOwner = source.resource_owner;
      const client = await owner.source(resourceOwner, signal);
      const address = { coordinatorHostId: owner.coordinatorHostId,
        sessionId: managedTerminalSessionId(conversation.principalId ?? null, sessionId) };
      const terminal = (result: import('../resource-nodes/managed-remote-types.js').ManagedExternalTerminalResult) => {
        if (result.state === 'not-started') throw new ExternalAgentError('terminal_not_started', result.message, 409);
        if (result.state === 'unavailable') return undefined;
        if (result.state !== 'opened' || result.terminal.sessionId !== address.sessionId) throw new Error('The original target terminal identity changed');
        return result.terminal;
      };
      return {
        reference: encodeManagedTerminalRef({ resourceOwner, sessionId }),
        inspect: async signal => terminal(await client.externalTerminal({ ...address, action: 'inspect' }, signal)),
        async launch(native) {
          const opened = terminal(await client.externalTerminal({ ...address, action: 'open', source: source!, native }));
          if (!opened) throw new Error('The original terminal launch is unconfirmed');
          return opened.cwd;
        },
        async waitForExit(signal) {
          const wait = async () => (await client.externalTerminal({ ...address, action: 'wait' }, signal)).state === 'exited';
          return owner.withSourceUse ? owner.withSourceUse(resourceOwner, wait, signal) : wait();
        },
      };
    }
    const terminal = this.deps.terminal?.();
    if (!terminal) throw new ExternalAgentError('terminal_handoff_unavailable', 'The local terminal is unavailable', 409);
    return {
      reference: sessionId,
      inspect: async () => terminal.inspectSession(sessionId) ?? undefined,
      launch: async native => {
        const hostId = this.deps.kernel.handshake?.hostId;
        if (!hostId) throw new ExternalAgentError('terminal_not_started', 'The native session Host is unavailable', 409);
        const { executionCwd, spawn } = await (async () => {
          try {
            const spawn = await this.nativeTerminalLaunch(native, hostId);
            return { ...await this.executionSource(conversation, signal ?? new AbortController().signal), spawn };
          } catch (error) {
            throw new ExternalAgentError('terminal_not_started', error instanceof Error ? error.message : String(error), 409);
          }
        })();
        const handle = await terminal.createTerminalSession({
          sessionId, cwd: executionCwd, owner: 'harness', registerProcessWriter: true, retainWhenDetached: true, spawn,
        });
        return handle.cwd;
      },
      waitForExit: async signal => {
        const handle = terminal.attachTerminalSession(sessionId);
        if (!handle) return false;
        await handle.waitForExit(signal);
        return true;
      },
    };
  }
  private watchTerminalHandoff(id: string, sessionId: string, owner: ExternalTerminalOwner, release: () => Promise<void>) {
    if (this.terminalObservers.has(sessionId) || this.stopping) return;
    const controller = new AbortController();
    this.terminalObservers.set(sessionId, controller);
    void owner.waitForExit(controller.signal).then(async stopped => {
      if (stopped && !controller.signal.aborted) await release();
    }).catch(error => {
      if (!controller.signal.aborted) this.deps.onError?.(id, error);
    }).finally(() => this.terminalObservers.delete(sessionId));
  }
  async openThreadTerminal(identity: import('@varin/application-client').ThreadIdentity, key: string, mode: 'resume' | 'copy', principal: string | null, signal?: AbortSignal) {
    const readBinding = (threadId: string) => this.command<HarnessThreadBinding | null>({ action: 'harness_thread_binding', threadId }, signal);
    const original = await readBinding(identity.threadId);
    if (!original?.session || (original.harness !== 'codex' && original.harness !== 'claude'))
      throw new ExternalAgentError('terminal_handoff_unavailable', 'This Agent session has no supported terminal handoff', 409);
    const selection = (binding: HarnessThreadBinding) => ({ configurationId: binding.configurationId,
      ...(binding.source ? { resourceOwner: binding.source.resource_owner } : {}),
      reference: this.nativeReference(binding.session!.namespace, binding.configurationId, principal, binding.session!.sessionId, binding.cwd),
    });
    const target = mode === 'copy' ? await this.forkNativeThread({ ...selection(original), key: `terminal:${key}` }, principal, signal) : identity;
    const binding = target.threadId === identity.threadId ? original : await readBinding(target.threadId);
    if (!binding?.session || (binding.harness !== 'codex' && binding.harness !== 'claude'))
      throw new ExternalAgentError('terminal_handoff_unavailable', 'The copied session has no supported terminal handoff', 409);
    const id = target.threadId;
    const sessionId = binding.terminalSessionId ?? `external-terminal:${createHash('sha256').update(JSON.stringify([id, key])).digest('hex')}`;
    const owner = await this.terminalOwner({ ...boundConversation(id, binding), principalId: principal }, sessionId, signal);
    const release = () => this.command<void>({ action: 'harness_thread_terminal_release', threadId: id, sessionId });
    const settle = () => this.settleThreadTerminal(id, binding, sessionId, principal);
    const result = (cwd: string) => ({ threadId: id, branchId: target.branchId, cwd, sessionId: owner.reference });
    const previous = await owner.inspect(signal);
    if (previous?.status === 'exited' && await owner.waitForExit(signal)) {
      if (binding.terminalSessionId === sessionId) await settle();
      return result(previous.cwd);
    }
    const claimed = await this.command<boolean>({ action: 'harness_thread_terminal_claim', threadId: id, sessionId }, signal);
    if (!claimed) {
      if (previous?.status === 'running') {
        this.watchTerminalHandoff(id, sessionId, owner, settle);
        return result(previous.cwd);
      }
      throw new ExternalAgentError('terminal_handoff_unconfirmed', 'The original terminal launch has not been confirmed', 409);
    }
    try {
      await this.lifecycle.transition(id, 'disconnect', async () => {
        const live = this.connections.get(id);
        if (!live) return;
        await this.closeLive(id, live);
        this.setConnectionState(id, { status: 'sleeping' });
      });
    } catch (error) {
      await release();
      throw error;
    }
    try {
      const cwd = await owner.launch({ configurationId: binding.configurationId, harness: binding.harness,
        nativeId: binding.session.sessionId, namespace: binding.session.namespace });
      this.watchTerminalHandoff(id, sessionId, owner, settle);
      return result(cwd);
    } catch (error) {
      if (error instanceof ExternalAgentError && error.code === 'terminal_not_started') await release();
      else this.watchTerminalHandoff(id, sessionId, owner, settle);
      throw error;
    }
  }
  private async settleThreadTerminal(threadId: string, binding: HarnessThreadBinding, terminalId: string, principalId: string | null) {
    if (!binding.session) throw new Error('Native session binding is unavailable');
    await this.importNativeThread({ configurationId: binding.configurationId,
      ...(binding.source ? { resourceOwner: binding.source.resource_owner } : {}),
      reference: this.nativeReference(binding.session.namespace, binding.configurationId, principalId, binding.session.sessionId, binding.cwd),
      key: `terminal-history:${terminalId}`,
    }, principalId);
    await this.command({ action: 'harness_thread_terminal_release', threadId, sessionId: terminalId });
  }

  private async prepareNativeSessionSource(id: string, cwd: string, resourceOwner?: SourceResourceOwner, signal?: AbortSignal): Promise<{
    workspaceId: string; nativeWorkspace?: import('@varin/protocol').LaunchSource; executionSource?: import('@varin/protocol').LaunchSource;
  }> {
    if (resourceOwner?.kind === 'managed_host' && this.deps.managed) {
      const owner = this.deps.managed();
      const prepare = async () => {
        const client = await owner.source(resourceOwner, signal);
        const executionSource = await client.externalPrepare({ coordinatorHostId: owner.coordinatorHostId, conversationId: id, resourceOwner, path: cwd }, signal);
        return { executionSource, workspaceId: executionSource.workspace_id };
      };
      return owner.withSourceUse ? owner.withSourceUse(resourceOwner, prepare, signal) : prepare();
    }
    if (!path.isAbsolute(cwd)) throw new ExternalAgentError('invalid_directory', 'The native session work directory is unavailable');
    const source = await this.deps.resolveWorkspace(cwd);
    const native = await this.deps.kernel.nativeWorkspaces?.resolvePath(cwd);
    return { workspaceId: source.workspaceId,
      ...(native ? { nativeWorkspace: { ...native.reference, resource_owner: { kind: 'local' }, mode: 'native_workspace', revision: null, live_root: null } } : {}) };
  }
  async defaultResourceOwner(principal: string | null): Promise<SourceResourceOwner | undefined> {
    return (await this.deps.defaultWorkspace?.(principal))?.resourceOwner;
  }
  private async connection(
    id: string,
    launch: (Pick<ExternalAgentConfiguration, 'command' | 'args'> & {configurationIdentity?:string}) | undefined,
    authMethodId: string | undefined,
    thread: ThreadConnection,
  ): Promise<Live> {
    const pendingTransition = this.lifecycle.current(id);
    if (pendingTransition?.kind === 'reclaim' || pendingTransition?.kind === 'reconnect') await pendingTransition.done;
    thread.signal?.throwIfAborted();
    const transition = this.lifecycle.current(id);
    if (this.stopping || (transition && (transition.kind !== 'authenticate' || authMethodId === undefined)))
      throw new ExternalAgentError('conversation_busy', 'This conversation is authenticating, disconnecting or being deleted');
    const pending = this.connecting.get(id);
    if (pending) {
      await pending;
      return this.connection(id, launch, authMethodId, thread);
    }
    const controller = new AbortController();
    this.connectionControllers.set(id, controller);
    const opening = Promise.resolve()
      .then(async () => {
        const live = this.connections.get(id);
        if (live && !authMethodId && !live.closing && !live.failure && !live.peer.disconnected && !live.connection.failure
          && (!launch || live.launchKey === launchKey(launch))
          && (thread.promptSuggestions === undefined || live.promptSuggestions === thread.promptSuggestions)) return live;
        this.setConnectionState(id, { status: 'connecting' });
        if (live) {
          await this.closeLive(id, live);
        }
        controller.signal.throwIfAborted();
        return this.open(id, controller.signal, launch, authMethodId, thread);
      })
      .catch(error => {
        this.setConnectionState(id, controller.signal.aborted
          ? { status: thread.conversation.sessionId ? 'sleeping' : 'disconnected' }
          : this.connectionFailure(error));
        throw error;
      })
      .finally(() => {
        if (this.connecting.get(id) === opening) {
          this.connecting.delete(id);
          this.connectionControllers.delete(id);
        }
      });
    this.connecting.set(id, opening);
    return opening;
  }
  /** Called only by this Host's authenticated Source owner. No credentials cross the wire. */
  async managedLaunch(configurationId: string, harness: ExternalAgentConfiguration['harness'], sessionId?: string, signal?: AbortSignal) {
    this.installer.requireConfigurationAvailable(configurationId);
    const config = await this.configuration(configurationId);
    const launch = await this.programs.managedLaunch(config, harness, sessionId, signal, key => this.installer.requireProgramAvailable(key));
    const managed = await this.installer.inspect(config);
    return { ...launch, ...(managed ? { programDirectory: managed.directory } : {}) };
  }
  private async executionSource(c: ExternalConversation, signal: AbortSignal) {
    if (c.executionSource?.resource_owner.kind === 'managed_host') throw new ExternalAgentError('remote_source_required','This attachment requires the target Host source owner');
    this.requirePlacement();
    let admittedSource:
      { workspaceId: string; executionWorkspaceId: string; canonicalRoot: string } | undefined;
    let executionCwd=c.cwd;
    const source = c.executionSource;
    const native = c.nativeWorkspace ?? (source?.mode === 'native_workspace' && source.resource_owner.kind === 'local' ? source : undefined);
    if (!native) {
      await this.deps.resolveWorkspace(c.cwd);
      return { executionCwd, admittedSource };
    }
    const owner=this.deps.kernel.nativeWorkspaces;if(!owner||!this.deps.spawnAdmitted)throw new Error('Native external workspace admission is unavailable');
    const entry=await owner.open(native,signal),view=await owner.acquire(native,entry.grant,signal);
    executionCwd=view.path;admittedSource={workspaceId:native.workspace_id,executionWorkspaceId:native.execution_workspace_id,canonicalRoot:view.path};
    return { executionCwd, admittedSource };
  }
  private async open(
    id: string,
    signal: AbortSignal,
    frozenLaunch: (Pick<ExternalAgentConfiguration, 'command' | 'args'> & {configurationIdentity?:string}) | undefined,
    authMethodId: string | undefined,
    thread: ThreadConnection,
  ): Promise<Live> {
    const conversation = thread.conversation;
    // The initial delegated launch is frozen. Resuming an existing native session
    // resolves the installed program again and checks the original session namespace.
    if (conversation.sessionId) frozenLaunch = undefined;
    if (conversation.executionSource?.resource_owner.kind === 'managed_host')
      return this.openConnection(id, signal, frozenLaunch, authMethodId, thread);
    const onWait = (waitingForUpdate: ExternalConnectionState['waitingForUpdate']) =>
      this.setConnectionState(id, { status: 'connecting', ...(waitingForUpdate ? { waitingForUpdate } : {}) });
    const waiting = this.installer.waitForConfiguration(conversation.configurationId, signal, onWait);
    if (waiting) await waiting;
    const config = await this.configuration(conversation.configurationId);
    if (!config.enabled) throw new ExternalAgentError('agent_disabled', 'Enable this external Agent to reconnect');
    const launch = await this.programs.executable(config);
    const key = replacementIdentity(await programOrigin(launch.executable, launch.env, getExternalAgentProfile(config.profileId ?? config.id)), launch.executable);
    return this.installer.useProgram(key, signal, () => this.openConnection(id, signal, frozenLaunch, authMethodId, thread, key), onWait);
  }
  private async openConnection(
    id: string, signal: AbortSignal,
    frozenLaunch: (Pick<ExternalAgentConfiguration, 'command' | 'args'> & {configurationIdentity?:string}) | undefined,
    authMethodId: string | undefined, thread: ThreadConnection, programKey?: string,
  ): Promise<Live> {
    if (this.stopping) throw new Error('External Agent service is stopping');
    const c = thread.conversation;
    const prepared = await (async () => {
      if (c.executionSource?.resource_owner.kind === 'managed_host') {
        if (!this.deps.managed) throw new Error('Managed external Source transport is unavailable');
        if (this.deps.deployment?.profiles) await this.configuration(c.configurationId, c.executionSource.resource_owner);
        const remote = await openManagedExternalTransport(this.deps.managed(),c,input=>this.command({ ...input, action: `harness_thread_${input.action}` }),error=>this.deps.onError?.(id,error),signal, frozenLaunch,
          this.deps.deployment?.profiles ? configuration => { this.requireProfile(configuration); } : undefined,
          waitingForUpdate => this.setConnectionState(id, { status: 'connecting', ...(waitingForUpdate ? { waitingForUpdate } : {}) }));
        return {config:remote.launch.configuration, capabilityGeneration:null, launch:remote.launch, namespace:remote.launch.nativeNamespace,
          version:remote.launch.version,child:remote.child,executionCwd:remote.executionCwd,start:remote.start,close:remote.close,files:remote.files,
          remoteAttachments:remote.attachmentOwner, programKey: remote.launch.programKey};
      }
      const config = await this.configuration(c.configurationId);
    if (frozenLaunch && !isDeepStrictEqual({ command: config.command, args: config.args }, { command: frozenLaunch.command, args: frozenLaunch.args }))
      throw new ExternalAgentError('backend_changed', 'The original delegated Agent launch changed');
    if (!config.enabled)
      throw new ExternalAgentError('agent_disabled', 'Enable this external Agent to reconnect');
    if (config.harness !== c.harness)
      throw new ExternalAgentError('backend_changed', 'This configuration now points to another harness');
    const { admittedSource, executionCwd } = await this.executionSource(c, signal);
    const capabilityGeneration = await this.claimCapabilities(config);
    const launch = await this.programs.executable(config);
    const hostId = this.deps.kernel.handshake?.hostId;
    const namespace = hostId ? (await nativeSessionStore(config, launch.env, hostId))?.namespace : undefined;
    if (c.nativeNamespace && namespace !== c.nativeNamespace)
      throw new ExternalAgentError('native_store_changed', 'Select the original external Agent session store to reconnect', 409);
    const version = await this.programs.probeVersion(launch, signal, getExternalAgentProfile(config.profileId ?? config.id)).catch(error => {
      if (signal.aborted || config.harness === 'pi' || error instanceof AggregateError) throw error;
      return undefined;
    });
    const command = config.harness === 'claude' ? process.execPath : launch.command;
    const args =
      config.harness === 'claude'
        ? [fileURLToPath(new URL('./claude-worker.js', import.meta.url))]
        : [
            ...launch.args,
            ...(config.harness === 'codex'
              ? ['app-server']
              : config.harness === 'pi'
                ? ['--mode', 'rpc', ...(c.sessionId ? ['--session', c.sessionId] : [])]
                : []),
          ];
    signal.throwIfAborted();
    const managedProgram = await this.installer.inspect(config);
    const gateway = await this.connectProgramGateway(config, launch, signal);
    const spawnOptions = {
      cwd: executionCwd,
      ...(managedProgram ? { programDirectory: managedProgram.directory } : {}),
      env: { ...gateway.env, ...(config.harness === 'claude' ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
      stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      signal,
    };
    let child: Awaited<ReturnType<Spawn>>;
    try { child = admittedSource
      ? await this.deps.spawnAdmitted!(async () => admittedSource!, command, args, spawnOptions)
      : await this.deps.spawn(command, args, spawnOptions); }
    catch (error) { await gateway.release(); throw error; }
    let closing: Promise<void> | undefined;
    type FileContext = Awaited<ReturnType<NonNullable<typeof this.deps.fileContext>>>;
    let fileContext: Promise<FileContext> | undefined;
    const openFiles = this.deps.fileContext;
    const files = config.harness === 'acp' && openFiles ? createAcpFileAccess(() => {
      return fileContext ??= openFiles(executionCwd, admittedSource ? async () => admittedSource! : undefined,
        { conversationId: c.id, transportId: 'acp:' + randomUUID() }).catch(error => { fileContext = undefined; throw error; });
    }) : undefined;
    const close = () => closing ??= (async () => {
      if (!child.exitConfirmed) await child.requestTermination(true);
      await child.completion;
      const context = await fileContext?.catch(() => undefined);
      await context?.close?.();
      await child.release();
      await gateway.release();
    })().catch(error => { closing = undefined; throw error; });
      return {config, capabilityGeneration, launch, version, child, executionCwd, namespace, start:async()=>{},close,files,
        programDirectory: managedProgram?.directory, programKey};
    })();
    const {config, capabilityGeneration, launch, version, child, executionCwd, namespace} = prepared;
    const peer = new HarnessTransport(child, config.harness === 'pi' ? 'pi' : 'rpc',prepared.close);
    try {
      await prepared.start();
      const connection =
        config.harness === 'codex'
          ? await connectCodex(peer, executionCwd, c.sessionId)
          : config.harness === 'pi'
            ? await connectPi(peer, c.sessionId, version === undefined ? {} : { version })
            : config.harness === 'claude'
              ? await connectClaude(peer, { command: launch.command, args: launch.args }, executionCwd, c.sessionId,
                thread.promptSuggestions === true && claudeReportsSuggestions(version))
              : await connectAcp(peer, executionCwd, c.sessionId, { profile: getExternalAgentProfile(config.profileId ?? config.id), authMethodId, files: prepared.files });
      const agentVersion = version ?? connection.capabilities.protocol?.agentVersion;
      signal.throwIfAborted();
      if (!namespace) throw new Error('The native session store could not be identified');
      await thread.bind(connection.sessionId, namespace, connection.capabilities, executionCwd);
      if (this.stopping) throw new Error('External Agent service stopped during connection');
      const live: Live = { cwd: executionCwd, namespace, optionsOnly: thread.optionsOnly ?? false, lastActivity: performance.now(),
        ...(prepared.programKey ? { programKey: prepared.programKey } : {}),
        ...(prepared.programDirectory ? { programDirectory: prepared.programDirectory } : {}),
        ...(c.executionSource ? { resourceOwner: c.executionSource.resource_owner } : {}),
        ...(config.harness === 'claude' ? { promptSuggestions: thread.promptSuggestions ?? false } : {}),
        ...(prepared.remoteAttachments ? { remoteAttachments: prepared.remoteAttachments } : {}), configuration: config, capabilityGeneration, ...(agentVersion ? { agentVersion } : {}),
        dispose: [], connection, events: createHarnessSessionEvents(connection), peer, launchKey: launchKey(config) };
      await this.cacheCapabilities(live);
      signal.throwIfAborted();
      if (this.stopping) throw new Error('External Agent service stopped during connection');
      if (connection.failure) throw connection.failure;
      this.connections.set(id, live);
      if (live.resourceOwner?.kind === 'managed_host') live.dispose.push(this.watchRemotePrograms(live.resourceOwner));
      this.authenticationRequired.delete(JSON.stringify(capabilityConfiguration(config)));
      this.setConnectionState(id, { status: 'connected' });
      const retire = (error: Error) => {
        if (live.failure || live.closing) return;
        const device = live.resourceOwner?.kind === 'managed_host' && child.connectionLost && !child.exitConfirmed;
        const ended = peer.outputEnded || child.exitConfirmed;
        const reason = device ? 'device_lost' : ended ? 'agent_exit' : 'agent_connection_lost';
        const message = device ? 'The execution device disconnected.' : ended ? 'The external Agent exited unexpectedly.' : 'The connection to the external Agent was lost.';
        live.failure = new Error(message, { cause: error });
        const exited = () => ({ exitCode: child.exitCode, stderr: peer.recentErrors });
        const state: ExternalConnectionState = { status: 'disconnected', reason, error: message,
          ...(!device ? exited() : {}) };
        this.setConnectionState(id, state);
        const finish = async () => {
          await this.closeLive(id, live);
          if (!device && !child.killed && this.connectionStates.get(id) === state)
            this.setConnectionState(id, { ...state, ...exited() });
        };
        // The ordered stdout EOF can arrive before the process exit receipt. Keep that receipt
        // instead of replacing the Agent's exit with a forced stop.
        const retiring = !device && peer.outputEnded ? child.completion.then(finish, finish) : finish();
        void retiring.catch(failure => this.deps.onError?.(id, failure));
      };
      live.dispose.push(peer.onExit(retire));
      live.dispose.push(peer.onMessage(() => this.touchActivity(id)));
      if (connection.onFailure) live.dispose.push(connection.onFailure(retire));
      if (connection.onCapabilities) live.dispose.push(connection.onCapabilities(() => {
        if (this.connections.get(id) !== live) return;
        this.touchActivity(id);
        void this.cacheCapabilities(live);
        this.notify(id);
        this.notifyConnection(id);
      }));
      if (connection.onContextUsage) live.dispose.push(connection.onContextUsage(() => {
        if (this.connections.get(id) === live) {
          this.notify(id);
          this.notifyConnection(id);
        }
      }));
      if (connection.onActivity) {
        let previous = connection.nativeActivity;
        live.dispose.push(connection.onActivity(() => {
          if (this.connections.get(id) !== live) return;
          this.touchActivity(id);
          this.retireRemoteIfWaiting(id);
          const activity = connection.nativeActivity;
          if (!isDeepStrictEqual(previous, activity)) {
            previous = activity;
            this.notify(id, false, { kind: 'native_activity', activity: activity ?? [] });
          }
        }));
      }
      this.notify(id, true);
      return live;
    } catch (error) {
      if (error instanceof ExternalAgentError && error.code === 'authentication_required' && error.details?.authentication)
        this.authenticationRequired.set(JSON.stringify(capabilityConfiguration(config)), error.details.authentication);
      const exited = child.exitConfirmed && !child.killed;
      try {
        await peer.close();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          'External Agent preparation failed and process exit is unconfirmed',
        );
      }
      if (signal.aborted) throw signal.reason;
      if (exited && this.connectionFailure(error).reason === 'connection_error')
        throw new AgentStartupExit(child.exitCode, peer.recentErrors, error);
      throw error;
    }
  }

  executeThreadRun(input: HarnessRunInput, instanceId: string, signal: AbortSignal,
    attachments: Pick<ThreadAttachmentOwner, 'read' | 'path'>): Promise<DriverRunOutcome> {
    const id = input.threadId;
    const work = this.withLiveUse(id, () => this.runThreadInput(input, instanceId, signal, attachments));
    this.executing.set(id, work);
    return work.finally(() => { if (this.executing.get(id) === work) this.executing.delete(id); });
  }

  async steerThreadRun(runId: string, input: QueuedInput, signal?: AbortSignal) {
    const steer = this.threadSteering.get(runId);
    if (!steer) throw new HarnessSteeringRejected('This turn is no longer accepting supplements. The message is still in the queue.');
    await steer(input, signal);
  }

  async createThreadDraft(input: HarnessDraftInput, principalId: string | null, signal?: AbortSignal) {
    const digest = createHash('sha256').update(JSON.stringify([principalId, input.key])).digest('hex');
    const threadId = `thread:harness:${digest}`;
    const branchId = `${threadId}:main`;
    const defaultWorkspace = !input.source && input.cwd === undefined
      ? await this.deps.defaultWorkspace?.(principalId) : undefined;
    const requested = input.source ?? defaultWorkspace;
    const save = async (config: ExternalAgentConfiguration, cwd: string, source: HarnessThreadBinding['source'], privateWorkspaceId?: string) => {
      if (!config.enabled) throw new ExternalAgentError('agent_disabled', 'Enable this external Agent before starting a conversation');
      const binding: HarnessThreadBinding = { configurationId: config.id, profileId: config.profileId ?? config.id,
        harness: config.harness, cwd, source, session: null, capabilities: null, ...(privateWorkspaceId ? { privateWorkspaceId } : {}) };
      await this.command({ action: 'harness_thread_draft_create', input: { threadId, branchId, principalId,
        key: input.key, title: input.title || config.name, binding, organization: input.organization ?? null } }, signal);
      return { ...boundConversation(threadId, binding), title: input.title || config.name, principalId };
    };
    if (requested?.resourceOwner.kind === 'managed_host') {
      const managed = this.deps.managed?.();
      if (!managed) throw new Error('Managed external Source transport is unavailable');
      const resourceOwner = requested.resourceOwner;
      const prepare = async () => {
        const client = await managed.source(resourceOwner, signal);
        const settings = await client.externalSettings({ coordinatorHostId: managed.coordinatorHostId }, signal);
        const config = this.requireProfile(settings.agents.find(agent => agent.id === input.configurationId));
        if (!config.enabled) throw new ExternalAgentError('agent_disabled', 'Enable this external Agent before starting a conversation');
        const source = await client.externalPrepare({ coordinatorHostId: managed.coordinatorHostId, conversationId: threadId,
          path: requested.path, resourceOwner,
          ...(input.source?.expectedWorkspaceId ? { expectedWorkspaceId: input.source.expectedWorkspaceId } : {}),
          ...(defaultWorkspace ? { privateDirectory: true } : {}) }, signal);
        const target = await client.externalBinding({ coordinatorHostId: managed.coordinatorHostId, source,
          configurationId: config.id, harness: config.harness }, signal);
        return save(this.requireProfile(target.configuration), source.live_root?.canonicalRoot ?? requested.path, source, defaultWorkspace ? source.workspace_id : undefined);
      };
      return managed.withSourceUse ? managed.withSourceUse(resourceOwner, prepare, signal) : prepare();
    }
    const config = await this.configuration(input.configurationId);
    const cwd = requested?.path ?? input.cwd ?? path.join(this.deps.directory, 'workspaces', digest);
    if (!path.isAbsolute(cwd)) throw new ExternalAgentError('invalid_directory', 'Choose an absolute working directory');
    if (!requested && input.cwd === undefined) await mkdir(cwd, { recursive: true });
    const location = await this.prepareNativeSessionSource(threadId, cwd, undefined, signal);
    if (input.source?.expectedWorkspaceId && input.source.expectedWorkspaceId !== location.workspaceId)
      throw new ExternalAgentError('workspace_changed', 'The selected workspace changed', 409);
    const workspaceId = location.workspaceId;
    const source = location.nativeWorkspace ?? (requested || input.cwd !== undefined
      ? await this.deps.prepareDraftLiveRoot?.(workspaceId, threadId, signal).then(liveRoot => ({
        workspace_id: workspaceId, execution_workspace_id: workspaceId, resource_owner: { kind: 'local' as const },
        mode: 'live_root' as const, branch_id: null, revision: null, live_root: liveRoot,
      })) : undefined);
    return save(config, cwd, source ?? null, !requested && input.cwd === undefined ? workspaceId : undefined);
  }

  private async threadDraft(id: string, principalId: string | null, signal?: AbortSignal) {
    const { binding, title } = await this.command<{ binding: HarnessThreadBinding; title: string }>({
      action: 'harness_thread_draft_read', threadId: id, principalId,
    }, signal);
    const conversation = { ...boundConversation(id, binding), title, principalId, transport: binding.transport };
    return { binding, conversation };
  }

  async readThreadDraft(id: string, principalId: string | null, signal?: AbortSignal): Promise<ExternalConversationSnapshot> {
    const { binding, conversation } = await this.threadDraft(id, principalId, signal);
    const live = this.connections.get(id);
    const connected = Boolean(live && !live.closing && !live.failure && !live.peer.disconnected && !live.connection.failure);
    const capabilities = connected ? live!.connection.capabilities : binding.capabilities ?? undefined;
    return { conversation, items: [], turns: [], interactions: [], connected, capabilities,
      observationEpoch: this.observationEpoch, observationRevision: this.revisions.get(id) ?? 0,
      ...(capabilities ? { capabilitiesSource: connected ? 'live' : 'cached' } : {}),
      connection: this.connectionInfo(id, binding).state,
    };
  }

  async connectThreadDraft(id: string, principalId: string | null, methodId?: string) {
    const open = async () => {
      const { conversation } = await this.threadDraft(id, principalId);
      if (methodId !== undefined && conversation.harness !== 'acp')
        throw new ExternalAgentError('authentication_unsupported', 'Use this harness’s own sign-in command');
      const previous = this.connections.get(id);
      const live = await this.connection(id, undefined, methodId, {
        conversation,
        bind: (sessionId, namespace, capabilities, cwd) => this.command({ action: 'harness_thread_draft_bind',
          threadId: id, principalId, session: { sessionId, namespace }, capabilities: cacheableCapabilities(capabilities), cwd }),
      });
      if (previous === live && live.connection.capabilities.modelsError && live.connection.capabilities.modelsRefresh) {
        await live.connection.refreshCapabilities?.();
        await this.cacheCapabilities(live);
      }
      this.notify(id, true);
      return live.connection.capabilities;
    };
    return methodId === undefined ? this.withLiveUse(id, open) : this.lifecycle.transition(id, 'authenticate', open);
  }

  async disconnectThreadDraft(id: string, principalId: string | null, discard = false) {
    return this.lifecycle.transition(id, discard ? 'retire' : 'disconnect', async () => {
      const { conversation } = await this.threadDraft(id, principalId);
      if (discard) await this.command({ action: 'harness_thread_draft_discard', threadId: id, principalId });
      this.connectionControllers.get(id)?.abort(new ExternalAgentError('connection_cancelled', 'External connection preparation cancelled'));
      await this.connecting.get(id)?.catch(() => {});
      const live = this.connections.get(id);
      if (live) {
        await this.closeLive(id, live);
      } else if (this.deps.managed && conversation.transport) {
        await closeManagedExternalTransport(this.deps.managed(), { ...conversation, deleted: discard }, <T>(input: Record<string, unknown>) =>
          input.action === 'inspect' ? Promise.resolve({ ...conversation, deleted: discard } as T)
            : this.command<T>({ ...input, action: `harness_thread_${input.action}` }));
      }
      this.setConnectionState(id, { status: 'disconnected' });
      this.notify(id);
    });
  }

  async prepareDelegatedDirectory(child: import('../kernel/protocol.generated.js').DelegatedExecution, signal: AbortSignal): Promise<import('../kernel/thread-collaboration.js').HarnessChildDirectory> {
    const id = child.child_thread_id;
    const source = child.source?.kind === 'ready' || child.source?.kind === 'shared' ? child.source.selection : undefined;
    const binding = await this.command<HarnessThreadBinding>({ action: 'harness_thread_binding', threadId: id }, signal);
    const resolveManagedLaunch = async (selected: import('@varin/protocol').LaunchSource) => {
      const owner = this.deps.managed?.();
      if (!owner || selected.resource_owner.kind !== 'managed_host') throw new Error('External managed Source is unavailable');
      if (binding.preparedLaunch) return binding.preparedLaunch;
      const client = await owner.source(selected.resource_owner, signal);
      const resolved = await client.externalBinding({ coordinatorHostId: owner.coordinatorHostId, source: selected,
        configurationId: binding.configurationId, harness: binding.harness, ...(binding.session ? { sessionId: binding.session.sessionId } : {}) }, signal);
      if (resolved.configuration.id !== binding.configurationId || resolved.configuration.harness !== binding.harness || !resolved.configuration.enabled)
        throw new Error('Original target Agent configuration changed');
      this.requireProfile(resolved.configuration);
      return { command: resolved.configuration.command, args: resolved.configuration.args, configurationIdentity: resolved.configurationIdentity };
    };
    if (source?.resource_owner.kind === 'managed_host' && source.mode !== 'fixed_branch') {
      return { cwd: source.live_root?.canonicalRoot ?? source.native_scope ?? '.', preparedLaunch: await resolveManagedLaunch(source) };
    }
    if (source?.live_root) return { cwd: source.live_root.canonicalRoot };
    if (source?.mode === 'native_workspace') {
      const owner = this.deps.kernel.nativeWorkspaces;
      if (!owner) throw new Error('Native workspace admission is unavailable');
      const entry = await owner.open(source, signal);
      return { cwd: (await owner.acquire(source, entry.grant, signal)).path };
    }
    if (source?.mode === 'materialized' && source.resource_owner.kind === 'local') {
      const { admitMaterializedRoot, originalMaterializationLocation } = await import('../kernel/source-launch.js');
      const handshake = this.deps.kernel.handshake ?? await this.deps.kernel.start();
      const location = await originalMaterializationLocation(handshake.storageRoot, source.workspace_id, source.environment_run_id ?? child.parent_run_id);
      return { cwd: await admitMaterializedRoot(location.targetPath, signal) };
    }
    if (source) throw new Error('The delegated source has no physical harness directory');
    const target = binding.delegation?.resource_owner;
    const originalDirectory = child.code_result.kind === 'unavailable'
      && child.code_result.code === 'original_workspace_baseline_missing' ? binding.cwd : undefined;
    if (target?.kind === 'managed_host') {
      if (binding.source?.live_root) return { cwd: binding.source.live_root.canonicalRoot, privateSource: binding.source };
      if (!this.deps.managed) throw new Error('Original remote delegate directory is unavailable');
      const owner = this.deps.managed();
      const parent = await this.deps.kernel.agentRuntimeRequest<{ principal_id: string | null }, 'runtime.run.inspect'>(
        'runtime.run.inspect', { runId: child.parent_run_id }, signal);
      const configured = await this.deps.defaultWorkspace?.(parent.principal_id);
      const root = configured && isDeepStrictEqual(configured.resourceOwner, target) ? configured.path : undefined;
      const prepare = async () => (await owner.source(target, signal)).externalPrepare({
        coordinatorHostId: owner.coordinatorHostId, conversationId: id, resourceOwner: target,
        ...(originalDirectory ? { path: originalDirectory } : { privateDirectory: true, ...(root ? { path: root } : {}) }),
      }, signal);
      const privateSource = await (owner.withSourceUse ? owner.withSourceUse(target, prepare, signal) : prepare());
      const cwd = privateSource.live_root?.canonicalRoot;
      if (!cwd) throw new Error('The target Host did not prepare a private Agent directory');
      return { cwd, privateSource, preparedLaunch: await resolveManagedLaunch(privateSource) };
    }
    this.requirePlacement();
    if (originalDirectory) {
      return { cwd: (await this.deps.resolveWorkspace(originalDirectory)).root };
    }
    const cwd = path.join(this.deps.directory, 'workspaces', createHash('sha256').update(id).digest('hex'));
    await mkdir(cwd, { recursive: true });
    signal.throwIfAborted();
    await this.deps.resolveWorkspace(cwd);
    return { cwd };
  }

  async closeDelegatedWorkspace(id: string, signal: AbortSignal): Promise<void> {
    const binding = await this.command<HarnessThreadBinding>({ action: 'harness_thread_binding', threadId: id }, signal);
    const live = this.connections.get(id);
    if (live) {
      await this.lifecycle.transition(id, 'reclaim', async () => {
        await this.closeLive(id, live);
        this.setConnectionState(id, { status: 'sleeping' });
      });
    } else if (this.deps.managed && binding.transport && binding.source?.resource_owner.kind === 'managed_host') {
      const conversation = { ...boundConversation(id, binding), transport: binding.transport };
      await closeManagedExternalTransport(this.deps.managed(), conversation, <T>(input: Record<string, unknown>) =>
        input.action === 'inspect' ? Promise.resolve(conversation as T) :
          this.command<T>({ ...input, action: `harness_thread_${input.action}` }));
    }
  }

  async releaseDeletedThread(id: string, signal?: AbortSignal): Promise<void> {
    const binding = await this.command<HarnessThreadBinding | null>({ action: 'harness_thread_binding', threadId: id }, signal);
    if (!binding) return;
    this.connectionControllers.get(id)?.abort(new Error('Thread deleted'));
    await this.connecting.get(id)?.catch(() => {});
    if (this.connections.has(id)) await this.closeDelegatedWorkspace(id, signal ?? new AbortController().signal);
    if (binding.transport) {
      const managed = this.deps.managed?.();
      if (!managed) throw new Error('Original managed harness transport is unavailable');
      const conversation = { ...boundConversation(id, binding), transport: binding.transport, deleted: true };
      await closeManagedExternalTransport(managed, conversation, <T>(input: Record<string, unknown>) =>
        input.action === 'inspect' ? Promise.resolve(conversation as T) :
          this.command<T>({ ...input, action: `harness_thread_${input.action}` }, signal));
    }
    const workspaceReleased = Boolean(binding.privateWorkspaceId) &&
      await this.command<boolean>({ action: 'harness_thread_workspace_releasable', threadId: id }, signal);
    if (workspaceReleased && binding.privateWorkspaceId) {
      if (binding.source?.resource_owner.kind === 'managed_host') {
        const managed = this.deps.managed?.();
        if (!managed) throw new Error('Original managed harness workspace is unavailable');
        const client = await managed.source(binding.source.resource_owner, signal);
        await client.externalRemovePrivateSource({ coordinatorHostId: managed.coordinatorHostId, conversationId: id, source: binding.source }, signal);
      } else {
        const directory = path.resolve(binding.cwd);
        if (path.dirname(directory) !== path.resolve(this.deps.directory, 'workspaces'))
          throw new Error('Private conversation directory has changed');
        await removePrivateExternalWorkspace(this.deps.kernel, binding.privateWorkspaceId, directory, id, signal);
      }
    }
    if (binding.materialOwner) await releaseExternalCaptures(this.deps.kernel, id);
    if (binding.transport || workspaceReleased || binding.materialOwner) {
      await this.command({ action: 'harness_thread_retirement_finish', threadId: id, workspaceReleased }, signal);
    }
  }

  async reconcileThreadRun(threadId: string, runId: string, signal?: AbortSignal) {
    const [binding, target] = await Promise.all([
      this.command<HarnessThreadBinding | null>({ action: 'harness_thread_binding', threadId }, signal),
      this.command<{ nativeId: string; session: NonNullable<HarnessThreadBinding['session']>; epoch: number } | null>({
        action: 'harness_thread_recovery_target', runId,
      }, signal),
    ]);
    if (!binding?.session || !target || binding.session.namespace !== target.session.namespace ||
        binding.session.sessionId !== target.session.sessionId) return false;
    const history = await this.readBoundHistory(binding, binding.session, { through: target.nativeId }, signal);
    const matched = history.turns.find(turn => turn.nativeId === target.nativeId);
    if (!matched || matched.status === 'running' || matched.status === 'recorded') return false;
    return this.command<boolean>({
      action: 'harness_thread_reconcile', runId, target,
      state: matched.status,
      entries: matched.items.filter(item => item.kind !== 'user').map(item => harnessHistoryEntry(binding.harness, item, binding.cwd)),
    }, signal);
  }

  private openBoundSession(id: string, binding: HarnessThreadBinding, methodId?: string, promptSuggestions?: boolean) {
    return this.connection(id, binding.preparedLaunch ?? binding.delegation?.launch, methodId, {
      conversation: boundConversation(id, binding),
      optionsOnly: true,
      ...(promptSuggestions !== undefined ? { promptSuggestions } : {}),
      bind: async (sessionId, namespace) => {
        if (binding.session?.sessionId !== sessionId || binding.session.namespace !== namespace)
          throw new ExternalAgentError('native_store_changed', 'The original Agent session changed', 409);
      },
    });
  }

  async connectBound(identity: import('@varin/application-client').ThreadIdentity, wake: boolean,
    stopActive: () => Promise<void>, methodId?: string, signal?: AbortSignal) {
    const id = identity.threadId;
    if (this.stopping) throw new ExternalAgentError('conversation_busy', 'Application Host is stopping');
    const binding = await this.command<HarnessThreadBinding | null>({ action: 'harness_thread_binding', threadId: id }, signal);
    if (!binding?.session) throw new ExternalAgentError('harness-session-unavailable', 'The original Agent session is unavailable', 404);
    if (binding.terminalSessionId || this.messageEdits.has(id)) return this.connectionInfo(id, binding);
    const prepare = async (authMethodId?: string) => {
      const promptSuggestions = binding.harness === 'claude'
        ? await this.nextSteps?.nativeEnabled(identity).catch(() => false) === true : undefined;
      return this.withLiveUse(id, () => this.openBoundSession(id, binding, authMethodId, promptSuggestions));
    };
    if (wake) {
      if (['sleeping', 'disconnected'].includes(this.connectionInfo(id, binding).state.status))
        await prepare();
    } else {
      let reconnecting = this.reconnecting.get(id);
      if (!reconnecting) {
        reconnecting = (async () => {
          await this.lifecycle.current(id)?.done;
          const live = this.connections.get(id);
          if (live && !live.failure && !live.connection.capabilities.resume)
            throw new ExternalAgentError('resume_unsupported', 'This Agent cannot resume the original session', 409);
          await this.lifecycle.transition(id, 'reconnect', async () => {
            if (this.connectionStates.get(id)?.status !== 'disconnected' && this.executing.has(id))
              await stopActive();
            this.connectionControllers.get(id)?.abort(new Error('Reconnecting the original Agent session'));
            await this.connecting.get(id)?.catch(() => {});
            const previous = this.connections.get(id);
            if (previous) await this.closeLive(id, previous);
            this.setConnectionState(id, { status: 'connecting' });
          }).catch(error => {
            this.setConnectionState(id, this.connectionFailure(error));
            throw error;
          });
          return prepare(methodId);
        })().finally(() => this.reconnecting.delete(id));
        this.reconnecting.set(id, reconnecting);
      }
      await reconnecting;
    }
    return this.connectionInfo(id, binding);
  }

  async editThreadMessage(input: import('@varin/application-client').ThreadMessageEdit,
    principal: string | null, signal?: AbortSignal): Promise<import('../kernel/protocol.generated.js').NavigationReceipt> {
    const { runtime: _, ...request } = input;
    const { threadId: id, branchId } = request;
    if (this.messageEdits.has(id))
      throw new ExternalAgentError('conversation_busy', 'An edit is already in progress', 409);
    this.messageEdits.add(id);
    try {
      return await this.withLiveUse(id, async () => {
        const binding = await this.command<HarnessThreadBinding>({ action: 'harness_thread_binding', threadId: id }, signal);
        type Receipt = import('../kernel/protocol.generated.js').NavigationReceipt;
        const begun = await this.command<{ receipt: Receipt } | { edit: HarnessMessageEdit; resuming?: boolean }>({
          action: 'harness_thread_edit_begin', input: request,
        });
        if ('receipt' in begun) return begun.receipt;
        const edit = begun.edit, { session } = edit;
        const address = { threadId: id, branchId, key: edit.navigation.key };
        let inPlace = Boolean(begun.resuming && binding.harness === 'codex');
        try {
          let replacement: { session: HarnessThreadBinding['session']; turns: Record<string, string> } | undefined;
          if (binding.harness === 'codex' || binding.harness === 'pi') {
            const live = await this.openBoundSession(id, binding);
            const editHistory = live.connection.editHistory;
            if (!editHistory) throw new ExternalAgentError('native_edit_unsupported', 'This Agent cannot edit sent messages', 409);
            try {
              const copy = await editHistory(edit, () => { inPlace = true; });
              if (copy !== undefined) replacement = { session: copy === null ? null : { ...session, sessionId: copy }, turns: {} };
            } catch (error) {
              if (error instanceof ExternalAgentError && error.code === 'native_edit_rejected') inPlace = false;
              if (!(error instanceof ExternalAgentError) || error.code !== 'native_revert_unsupported') throw error;
              inPlace = false;
              replacement = await this.copyThreadHistory(binding, edit, principal);
            }
          } else {
            replacement = await this.copyThreadHistory(binding, edit, principal);
          }
          if (replacement !== undefined) await this.closeDelegatedWorkspace(id, new AbortController().signal);
          const receipt = await this.command<Receipt>({ action: 'harness_thread_edit_finish', ...address, replacement });
          if (replacement !== undefined) this.notifyConnection(id, { ...binding, session: replacement.session });
          return receipt;
        } catch (error) {
          if (inPlace) {
            if (error instanceof ExternalAgentError) throw error;
            this.deps.onError?.(id, error);
            throw new ExternalAgentError('native_edit_unconfirmed', 'Codex did not confirm the history edit. Retry this same message to check the original conversation.', 409);
          }
          await this.command({ action: 'harness_thread_edit_release', ...address });
          throw error;
        }
      });
    } finally {
      this.messageEdits.delete(id);
    }
  }

  private async copyThreadHistory(binding: HarnessThreadBinding, edit: HarnessMessageEdit, principal: string | null) {
    const { session, beforeTurnId, latestTurnId, keptTurnId } = edit;
    const history = await this.readBoundHistory(binding, session, { editBoundary: keptTurnId ?? beforeTurnId });
    const before = history.turns.findIndex(turn => turn.nativeId === beforeTurnId);
    if (history.session.state === 'active' || history.turns.at(-1)?.status === 'running')
      throw new ExternalAgentError('native_session_busy', 'Wait for the original Agent to finish before editing', 409);
    if (history.turns.at(-1)?.nativeId !== latestTurnId || before < 0 ||
        (before > 0 ? history.turns[before - 1]?.nativeId : null) !== keptTurnId)
      throw new ExternalAgentError('native_history_changed', 'The original Agent conversation changed. Refresh it before editing.', 409);
    if (binding.harness === 'acp' && !history.session.forkAtTurn)
      throw new ExternalAgentError('native_edit_unsupported', 'This ACP Agent does not offer a checkpoint for editing', 409);
    if (!keptTurnId) return { session: null, turns: {} };
    const boundary = history.turns[before - 1]!;
    const checkpoint = boundary.forkCheckpoint;
    if (!checkpoint) throw new ExternalAgentError('native_checkpoint_unavailable', 'The Agent cannot resume at this message', 409);
    const owner = binding.source?.resource_owner;
    const copy = await this.forkNativeSnapshot({
      configurationId: binding.configurationId, ...(owner ? { resourceOwner: owner } : {}),
      key: `edit:${edit.navigation.key}`, checkpoint,
      reference: this.nativeReference(session.namespace, binding.configurationId, principal, session.sessionId, binding.cwd),
    }, principal);
    const replacement = { namespace: copy.namespace, sessionId: copy.nativeId };
    const kept = await this.readBoundHistory(binding, replacement, { editBoundary: true });
    const last = kept.turns.at(-1);
    const conversation = (turn: typeof boundary) => JSON.stringify(turn.items
      .filter(item => item.kind === 'user' || item.kind === 'assistant')
      .map(item => [item.kind, item.text, item.images]));
    if (kept.turns.length !== before || !last || conversation(boundary) !== conversation(last))
      throw new ExternalAgentError('native_checkpoint_unavailable', 'The copied Agent session did not confirm the selected history boundary', 409);
    return { session: replacement, turns: Object.fromEntries(history.turns.slice(0, before).flatMap((turn, index) => {
      const next = kept.turns[index]!.nativeId;
      return next === turn.nativeId ? [] : [[turn.nativeId, next]];
    })) };
  }

  async readThreadOptions(id: string, refresh: boolean, signal?: AbortSignal, canResume = true): ReturnType<import('@varin/application-client').ThreadsAPI['harnessOptions']> {
    return this.withLiveUse(id, async () => {
      const binding = await this.command<HarnessThreadBinding | null>({ action: 'harness_thread_binding', threadId: id }, signal);
      if (!binding) throw new ExternalAgentError('harness-session-unavailable', 'The original Agent session is unavailable', 404);
      const existing = this.connections.get(id);
      if (existing && !existing.closing && !existing.failure && !existing.peer.disconnected && !existing.connection.failure) {
        if (refresh && canResume && existing.connection.capabilities.modelsError) await existing.connection.refreshCapabilities?.();
        return { capabilities: existing.connection.capabilities, source: 'session' };
      }
      if (binding.capabilities) return { capabilities: binding.capabilities, source: 'session' };
      const resourceOwner = binding.source?.resource_owner ?? undefined;
      const cached = (await this.settings(signal, resourceOwner)).capabilityCache?.[binding.configurationId]?.capabilities;
      if (cached) {
        // The shared catalogue belongs to the launch configuration. Current values belong to a session.
        const { current: _current, configOptions, models, ...catalogue } = cached;
        const withoutValues = (options: NonNullable<typeof configOptions>) =>
          options.map(({ currentValue: _value, ...option }) => option);
        return { source: 'cache', capabilities: { ...catalogue, ...(configOptions ? { configOptions: withoutValues(configOptions) } : {}),
          models: models.map(model => model.configOptions ? { ...model, configOptions: withoutValues(model.configOptions) } : model) } };
      }
      if (binding.harness === 'codex' && binding.session) {
        const response = await this.queryNativeSessions({ configurationId: binding.configurationId, ...(resourceOwner ? { resourceOwner } : {}) },
          { action: 'describe', includeOptions: true, namespace: binding.session.namespace, nativeId: binding.session.sessionId }, signal);
        if (response.action === 'describe' && response.capabilities)
          return { source: 'configuration', capabilities: response.capabilities };
      }
      return { source: 'disconnected' };
    });
  }

  async refreshThreadHistory(identity: import('@varin/application-client').ThreadIdentity, principalId: string | null, signal?: AbortSignal) {
    const { threadId, branchId } = identity;
    const [binding, known] = await Promise.all([
      this.command<HarnessThreadBinding | null>({ action: 'harness_thread_binding', threadId }, signal),
      this.command<{ anchor: string | null; restoreImages?: boolean } | null>({ action: 'harness_thread_refresh_anchor', threadId }, signal),
    ]);
    if (!binding?.session) return;
    const conversation = { ...boundConversation(threadId, binding), principalId };
    if (binding.terminalSessionId) {
      const session = binding.terminalSessionId;
      const owner = await this.terminalOwner(conversation, session, signal);
      const original = await owner.inspect(signal);
      const settle = () => this.settleThreadTerminal(threadId, binding, session, principalId);
      if (original?.status === 'running') this.watchTerminalHandoff(threadId, session, owner, settle);
      else if (original?.status === 'exited' && await owner.waitForExit(signal)) await settle();
      return;
    }
    if (!known) return;
    const resourceOwner = binding.source?.resource_owner ?? undefined;
    const config = await this.configuration(binding.configurationId, resourceOwner);
    const through = known.restoreImages ? undefined : known.anchor ?? undefined;
    await this.importOneNativeHistory(config, resourceOwner, {
      ...this.fullNativeRead({ namespace: binding.session.namespace, nativeId: binding.session.sessionId, cwd: binding.cwd }),
      ...(through ? { through } : {}),
    }, async history => history.session.state === 'active' ? undefined : { threadId, branchId, principalId, binding }, signal, known);
  }

  private async runThreadInput(input: HarnessRunInput, instanceId: string, signal: AbortSignal,
    attachments: Pick<ThreadAttachmentOwner, 'read' | 'path'>): Promise<DriverRunOutcome> {
    const { binding, runId, threadId: id, branchId } = input;
    const progress = <T>(action: string, fields: Record<string, unknown> = {}) =>
      this.command<T>({ action: 'harness_thread_' + action, instanceId, ...fields });
    const identity = { runtime: 'agent' as const, threadId: id, branchId };
    const conversation = boundConversation(id, binding);
    let live: Live | undefined;
    let closing: Promise<void> | undefined;
    const stop = () => {
      if (live) {
        // Wait for the native stop, or join the process tree when its protocol fails.
        const running = live;
        closing ??= running.connection.stop().catch(async () => {
          await this.closeLive(id, running);
          if (!running.failure && this.connectionStates.get(id)?.status === 'connected')
            this.setConnectionState(id, { status: 'sleeping' });
        });
        void closing.catch(() => {});
      } else {
        this.connectionControllers.get(id)?.abort(signal.reason);
      }
    };
    signal.addEventListener('abort', stop, { once: true });
    let dispatched = false;
    let startedAtMs = 0;
    let turnUsage: ExternalTurn['usage'];
    const supplements = new Set<Promise<void>>();
    const finishSteering = async () => {
      this.threadSteering.delete(runId);
      await Promise.allSettled(supplements);
    };
    try {
      signal.throwIfAborted();
      await this.nextSteps?.cancelNative(id);
      const nativeSuggestions = (binding.harness === 'codex' || binding.harness === 'claude')
        && await this.nextSteps?.nativeEnabled(identity, signal).catch(() => false) === true;
      live = await this.connection(id, binding.preparedLaunch ?? binding.delegation?.launch, undefined, {
        conversation, signal,
        ...(binding.harness === 'claude' ? { promptSuggestions: nativeSuggestions } : {}),
        bind: (sessionId, namespace, capabilities, cwd) => progress<void>('bind', { session: { sessionId, namespace }, capabilities, cwd }),
      });
      signal.throwIfAborted();
      const connection = live.connection;
      const cwd = live.cwd;
      if (live.optionsOnly) {
        await progress<void>('bind', { session: { sessionId: connection.sessionId, namespace: live.namespace }, capabilities: connection.capabilities, cwd });
        live.optionsOnly = false;
      }
      const permissions = {
        readExternal: (_conversation, ref, requestSignal) => attachments.read(identity, ref, requestSignal),
        externalPath: (_conversation, ref, requestSignal) => attachments.path(identity, ref, runId, requestSignal, binding.source),
      } satisfies Pick<ExternalAttachmentOwner, 'readExternal' | 'externalPath'>;
      const attachmentOwner = live.remoteAttachments?.(permissions) ?? permissions;
      const prepare = async (materials: Record<string, unknown>[], configuration: Record<string, unknown>, active: AbortSignal) => {
        const prepared = [];
        for (const body of materials) {
          prepared.push(await prepareHarnessInput({
          ...body,
          text: text(body.text) ?? '',
          images: Array.isArray(body.attachments) ? body.attachments.flatMap(value => {
            const media = record(value);
            return typeof media.media_type === 'string' && typeof media.data_base64 === 'string'
              ? [{ mimeType: media.media_type, data: media.data_base64, ...(typeof media.reference === 'number' ? { reference: media.reference } : {}) }] : [];
          }) : [],
          attachments: Array.isArray(body.fileAttachments) ? body.fileAttachments as import('@varin/protocol').Attachment[] : [],
        }, conversation, connection.capabilities, attachmentOwner, active));
        }
        return {
          ...configuration,
          text: prepared.map(input => input.text).filter(Boolean).join('\n\n'),
          images: prepared.flatMap(input => input.images ?? []),
          files: prepared.flatMap(input => input.files ?? []),
        };
      };
      const prepared = await prepare(input.inputs.map(item => record(item.content)), input.configuration, signal);
      let publication = Promise.resolve();
      const pending = new Map<string, Omit<ExternalItem, 'turnId'>>();
      const written = new Set<string>();
      const streamText = new Map<string, { kind: 'text_delta' | 'reasoning_delta'; item_id: string; text: string }>();
      let progressWake: NodeJS.Immediate | undefined;
      const flushProgress = () => {
        if (progressWake) clearImmediate(progressWake);
        progressWake = undefined;
        for (const [itemId, event] of streamText) {
          publication = publication.then(() => progress<void>('progress', { itemId, events: [event] }));
        }
        streamText.clear();
        void publication.catch(() => {});
      };
      const append = (complete: boolean) => {
        const entries: ReturnType<typeof harnessHistoryEntry>[] = [];
        for (const [id, item] of pending) {
          if (!complete && !item.complete && (!item.tool || item.tool.status === 'running')) break;
          pending.delete(id);
          written.add(id);
          entries.push(harnessHistoryEntry(binding.harness, item, cwd));
        }
        if (entries.length) {
          publication = publication.then(() => progress<void>('append', { entries }));
          void publication.catch(() => {});
        }
      };
      const lastInput = input.inputs.at(-1);
      const recoveryAnchor = binding.harness === 'acp' && lastInput ? {
        threadId: input.threadId, branchId: input.branchId, runId,
        executionId: `${runId}:${lastInput.id}`, entryId: lastInput.id, epoch: input.epoch,
      } : undefined;
      const result = await observeHarnessInput(live.events, runId, { ...prepared, ...(recoveryAnchor ? { recoveryAnchor } : {}) }, {
        beforeDispatch: async () => {
          signal.throwIfAborted();
          await progress('dispatch');
          dispatched = true;
          startedAtMs = Date.now();
          const steer = connection.steer?.bind(connection);
          if (!connection.capabilities.steering || !steer) return;
          this.threadSteering.set(runId, (queued, requestSignal) => {
            const active = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
            const send = async () => {
              const message = await prepare([record(queued.content)], {}, active);
              let operationId: string | undefined;
              let failure: unknown;
              try {
                const receipt = await steer(message, {
                  inputId: queued.id,
                  beforeDispatch: async nativeId => {
                    active.throwIfAborted();
                    await publication;
                    operationId = await progress<string>('steer_begin', { inputId: queued.id, revision: queued.revision, nativeId });
                  },
                });
                if (receipt.inputId !== queued.id) throw new Error('The native supplement receipt has a different input identity');
                if (receipt.disposition === 'retry_next') throw new HarnessSteeringRejected('The harness could not add this message to the current turn');
              } catch (error) {
                if (!operationId) throw error;
                failure = error;
              }
              await progress<void>('steer_settle', { operationId, result: failure === undefined ? { kind: 'accepted' } : {
                kind: failure instanceof HarnessSteeringRejected ? 'rejected' : 'unknown',
                reason: failure instanceof Error ? failure.message : String(failure),
              } });
              if (failure !== undefined) throw failure;
            };
            const work = send().finally(() => { supplements.delete(work); });
            supplements.add(work);
            return work;
          });
        },
        started: nativeId => {
          publication = publication.then(() => progress<void>('turn', { nativeId }));
          void publication.catch(() => {});
        },
        item: item => {
          if (item.kind === 'user' || written.has(item.id)) return;
          const previous = pending.get(item.id);
          if (!previous?.tool && item.tool?.status === 'running') {
            const mapped = harnessHistoryEntry(binding.harness, item, cwd);
            if (mapped.kind === 'tool') {
              flushProgress();
              publication = publication.then(() => progress<void>('progress', { itemId: item.id, events: [
                { kind: 'tool_call_started', request_id: `harness/${runId}/${item.id}`, call_id: mapped.call_id, name: mapped.name },
                { kind: 'tool_arguments_delta', call_id: mapped.call_id, delta: JSON.stringify(mapped.arguments) },
              ] }));
              void publication.catch(() => {});
            }
          }
          if (item.kind === 'assistant' || item.kind === 'reasoning') {
            const text = harnessReplyText(item);
            const before = previous ? harnessReplyText(previous) : '';
            if (text.length > before.length && text.startsWith(before)) {
              const current = streamText.get(item.id);
              const delta = text.slice(before.length);
              if (current) current.text += delta;
              else streamText.set(item.id, { kind: item.kind === 'assistant' ? 'text_delta' : 'reasoning_delta', item_id: item.id, text: delta });
              progressWake ??= setImmediate(flushProgress);
            }
          }
          pending.set(item.id, item);
          if (item.complete) flushProgress();
          append(false);
        },
        interaction: async (request, withdrawn) => {
          const active = withdrawn ? AbortSignal.any([signal, withdrawn]) : signal;
          if (request.kind === 'question') {
            const operationId = 'harness:question:' + randomUUID();
            return askHarnessQuestion(this.deps.kernel, request, active, {
              open: arguments_ => progress<void>('question', { operationId, arguments: arguments_ }),
              read: withdraw => progress('question_read', { operationId, withdraw }),
            });
          }
          const preview = request.preview?.tool ? harnessHistoryEntry(binding.harness, {
            id: request.id, kind: 'tool', text: request.detail ?? '', tool: request.preview.tool,
            ...(request.preview.blocks ? { blocks: request.preview.blocks } : {}),
          }, cwd) : undefined;
          const optionId = await permissionService(this.deps.kernel).requestHarnessDecision(runId, active, {
            open: (operationId, permissionId) => progress<void>('permission', { operationId, permissionId,
              call: preview?.kind === 'tool' ? { name: preview.name, arguments: preview.arguments }
                : { name: 'harness.permission', arguments: { request: request.detail } },
              scope: { reason: request.title, confirmation: 'always', detail: request.detail,
                options: request.options.map(option => ({ ...option, decision: option.decision ?? 'select' })),
                ...(preview?.kind === 'tool' && Array.isArray(preview.result.fileDiffs)
                  ? { fileDiffs: preview.result.fileDiffs } : {}) },
            }),
            settle: (operationId, permissionId) => progress<{ optionId: string | null }>('permission_settle', { operationId, permissionId }),
          });
          return optionId === null ? { cancelled: true } : { optionId };
        },
        usage: usage => { if (usage.scope === 'turn') turnUsage = usage; },
      }).catch(async error => {
        await finishSteering();
        flushProgress();
        append(true);
        await publication;
        throw error;
      });
      await finishSteering();
      flushProgress();
      append(true);
      await publication;
      if (dispatched) {
        const context = live.connection.contextUsage;
        const completeInputTokens = turnUsage?.input === undefined ? null
          : turnUsage.input + (turnUsage.inputIncludesCache === false ? (turnUsage.cachedInput ?? 0) + (turnUsage.cacheCreated ?? 0) : 0);
        await progress<void>('append', { entries: [], metrics: {
          startedAtMs, elapsedMs: Date.now() - startedAtMs,
          contextTokens: context?.used ?? null, contextWindowTokens: context?.size ?? null, completeInputTokens,
          usage: { measurement: turnUsage ? 'actual' : 'missing', inputTokens: turnUsage?.input ?? null,
            outputTokens: turnUsage?.output ?? null, cachedInputTokens: turnUsage?.cachedInput ?? null,
            cacheWriteTokens: turnUsage?.cacheCreated ?? null },
        } });
      }
      if (signal.aborted) await closing;
      if (!signal.aborted && dispatched && result.status === 'completed' && nativeSuggestions && result.nativeId && connection.suggestNextInput) {
        const nativeId = result.nativeId;
        const suggest = connection.suggestNextInput.bind(connection);
        const tracked = await this.nextSteps?.trackNative(identity, runId, until => this.withLiveUse(id, () => suggest(nativeId, until)), signal)
          .catch(error => {
            this.deps.onError?.('harness-next-step', error instanceof Error ? error : new Error(String(error)));
            return false;
          });
        if (!tracked && binding.harness === 'claude') await suggest(nativeId, AbortSignal.abort());
      }
      if (signal.aborted || result.status === 'completed') return { kind: 'complete' };
      return { kind: 'fail', error: { code: 'harness_turn_failed', message: result.error ?? 'The harness did not complete the turn' } };
    } catch (error) {
      if (signal.aborted && (!dispatched || live && !live.failure && (!live.peer.disconnected || live.closing))) {
        await closing;
        return { kind: 'complete' };
      }
      const reason = live?.failure?.message ?? (error instanceof Error ? error.message : String(error));
      return dispatched ? { kind: 'pause', reason } : { kind: 'fail', error: { code: 'harness_preparation_failed', message: reason } };
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }
  async close() {
    this.stopping = true;
    await this.installer.close();
    await this.programs.close();
    clearInterval(this.idleTimer);
    for (const watch of this.remotePrograms.values()) watch.controller.abort();
    for (const controller of this.terminalObservers.values()) controller.abort();
    for (const controller of this.connectionControllers.values())
      controller.abort(new Error('Application Host is stopping'));
    // Start native termination before joining tasks that may themselves be
    // waiting for an unresponsive cancel acknowledgement from those peers.
    const closing = Promise.allSettled([...this.connections].map(([id, live]) => this.closeLive(id, live)));
    await Promise.allSettled([...this.connecting.values()]);
    await this.lifecycle.drain();
    if (this.sweeping) await this.sweeping;
    await Promise.allSettled([...this.cacheWrites]);
    const results = await closing;
    for (const live of this.connections.values()) for (const dispose of live.dispose) dispose();
    this.connections.clear();
    const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    if (errors.length) throw new AggregateError(errors, 'External Agent shutdown did not complete');
  }
}
