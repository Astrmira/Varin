import { closeManagedExternalTransport, openManagedExternalTransport, type ManagedExternalOwner } from './managed-transport.js';
import { prepareQuoteSelections } from '../kernel/thread-quotes.js';
import { parseAttachmentImageReferences } from '../kernel/thread-images.js';
import { randomUUID, createHash, randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import {
  encodeManagedTerminalRef,
  ExternalAgentError,
  isExternalInteractionValueValid,
  type ExternalAgentConfiguration,
  type ExternalAgentSettings,
  type ExternalConversation,
  type ExternalConversationSnapshot,
  type ExternalContextUsage,
  type ExternalInput,
  type ExternalSendOptions,
  type ExternalInteraction,
  type ExternalInteractionResponse,
  type ExternalItem,
  type ExternalNativeHistoryPage,
  type ExternalNativeHistoryTurn,
  type ExternalNativeHistorySelection,
  type ExternalNativeSessionPage,
  type ExternalNativeSessionScan,
  type ExternalNativeAdoption,
  type ProjectEntry,
  type ExternalTurn,
  type ExternalObservation,
  type ExternalObservationChange,
} from '@varin/application-client';
import { captureExternalFile, releaseExternalCaptures, restoreExternalCapture } from './attachment-capture.js';
import type { KernelClient } from '../kernel/kernel-client.js';
import type { createKernelProcessService } from '../kernel/process-service.js';
import { createPlatformEnvironmentRuntime } from '../platform/environment-runtime.js';
import { HarnessTransport, record, text } from './transport.js';
import type { HarnessConnection } from './adapter.js';
import { createHarnessSessionEvents, HarnessSteeringRejected, observeHarnessInput } from './adapter.js';
import { EXTERNAL_AGENT_PROFILES, getExternalAgentProfile } from './profiles.js';
import { ExternalAgentInstaller } from './installations.js';
import { createAcpFileAccess } from './acp-files.js';
import { createExternalPrograms, externalProgramConfigurations, validateExternalProgramSettings } from './programs.js';
import { removePrivateExternalWorkspace } from './private-workspace.js';
import { cacheableCapabilities, capabilityConfiguration } from './capability-cache.js';
import { connectCodex } from './codex.js';
import { readCodexHistory } from './codex-history.js';
import { readObservedImage } from './observed-images.js';
import { codexGoal } from './codex-goal.js';
import { NATIVE_SESSION_READERS, nativeSessionStore, requireNativeSessionReader, type NativeSessionMetadata, type NativeSessionQuery, type NativeSessionReader, type NativeTerminalSession } from './native-sessions.js';
import { managedTerminalSessionId } from '../terminal/managed-owner.js';
import { connectPi } from './pi.js';
import { connectAcp } from './acp.js';
import { connectClaude } from './claude.js';
import type { ExternalChild } from '../kernel/protocol.generated.js';
import { parseExternalAttachmentSelections, prepareHarnessInput, type AcceptedExternalInput, type ExternalAttachmentOwner } from './attachments.js';
import type { createExternalSourceOwner } from './source.js';
import type { ExternalAgentDeploymentPolicy } from '../deployment/policy.js';
import type { SourceResourceOwner } from '@varin/protocol';
import { ExternalConversationLifecycle } from './conversation-lifecycle.js';
import { nativeSessionProject } from './native-session-projects.js';

type Spawn = ReturnType<typeof createKernelProcessService>['spawn'];
type OriginalHistoryPage = Pick<ExternalNativeHistoryPage, 'turns' | 'nextCursor'>;
interface Live {
  capture?: (key:string,path:string,signal?:AbortSignal)=>Promise<import('./attachments.js').ExternalCapturedFile>;
  attachments?: ExternalAttachmentOwner;
  generation: string;
  configuration: ExternalAgentConfiguration;
  agentVersion?: string;
  capabilityGeneration: number | null;
  idleSince?: number | undefined;
  closing?: boolean;
  failure?: Error;
  dispose: Array<() => void>;
  launchKey: string;
  connection: HarnessConnection;
  events: ReturnType<typeof createHarnessSessionEvents>;
  peer: HarnessTransport;
  interactions: Map<
    string,
    {
      request: ExternalInteraction;
      resolve(value: ExternalInteractionResponse): void;
      cleanup(): void;
      reject(error: Error): void;
    }
  >;
}
const ended = (turn: ExternalTurn) =>
  ['completed', 'failed', 'cancelled', 'interrupted'].includes(turn.status);
const launchKey = (launch: (Pick<ExternalAgentConfiguration, 'command' | 'args'> & {configurationIdentity?:string})) =>
  JSON.stringify([launch.command, launch.args]);

type TerminalObservation = { cwd: string; status: 'running' | 'exited' | 'error' };
interface ExternalTerminalOwner {
  reference: string;
  inspect(signal?: AbortSignal): Promise<TerminalObservation | undefined>;
  launch(native: NativeTerminalSession): Promise<string>;
  waitForExit(signal?: AbortSignal): Promise<boolean>;
}

export class ExternalAgentsService {
  private readonly historyReferenceKey = randomBytes(32);
  private readonly installer: ExternalAgentInstaller;
  private readonly programs: ReturnType<typeof createExternalPrograms>;
  private readonly lifecycle = new ExternalConversationLifecycle();
  activity() {
    const { opening, stopping, running } = this.lifecycle.counts();
    return {
      sessions: this.connections.size,
      opening: this.connecting.size + opening + this.historyRefreshes.size,
      running: running + this.childTasks.size,
      stopping,
      installations: this.installer.activeOperations(),
    };
  }
  async connectProgramGateway(configuration: ExternalAgentConfiguration, launch: { command: string; args: string[]; env: NodeJS.ProcessEnv }, signal?: AbortSignal) {
    return this.programs.connectProgramGateway(configuration, launch, signal);
  }
  private readonly connections = new Map<string, Live>();
  private readonly connecting = new Map<string, Promise<Live>>();
  private readonly terminalObservers = new Map<string, AbortController>();
  private readonly historyRefreshes = new Map<string, { controller: AbortController; work: Promise<void> }>();
  private readonly connectionControllers = new Map<string, AbortController>();
  private readonly observers = new Map<string, Set<(event: ExternalObservation) => boolean>>();
  private readonly observationEpoch = randomUUID();
  private readonly structuralRevisions = new Map<string, number>();
  private readonly projectedItems = new Map<string, Map<string, ExternalItem>>();
  private readonly revisions = new Map<string, number>();
  private readonly detectionGenerations = new Map<string, number>();
  private readonly detections = new Map<string, { configuration: string; result: import('@varin/application-client').ExternalAgentDetection }>();
  private stopping = false;
  private readonly connectionStates = new Map<string, NonNullable<ExternalConversationSnapshot['connection']>>();
  private readonly authenticationRequired = new Map<string, import('@varin/application-client').ExternalAuthentication>();
  private readonly cacheWrites = new Set<Promise<void>>();
  private readonly idleTimer: ReturnType<typeof setInterval>;
  private sweeping: Promise<void> | undefined;
  private sources?: ReturnType<typeof createExternalSourceOwner>;
  private removeChildrenListener?: () => void;
  private readonly childTasks = new Map<
    string,
    { conversationId: string; controller: AbortController; work: Promise<void>; recheck: boolean }
  >();
  private discoveringChildren = false;
  private childrenDirty = false;
  private childrenVersion = '';
  private attachments?: ExternalAttachmentOwner;
  private readonly inputAdmissions = new Map<string, Set<{ controller: AbortController; work: Promise<unknown> }>>();
  private readonly attachmentPreparations = new Map<string, { turnId: string; controller: AbortController }>();
  bindAttachments(owner: ExternalAttachmentOwner) {
    this.attachments = owner;
    owner.bindExternalPathCapture?.(async (identity, key, selectedPath, signal) => {
      const { conversation } = await this.read(identity.id, undefined, signal);
      if (this.lifecycle.current(identity.id)) throw new ExternalAgentError('conversation_busy', 'The original conversation is busy');
      if (conversation.executionSource?.resource_owner.kind === 'managed_host') {
        return this.withLiveUse(conversation.id, async () => {
          const live = await this.connection(conversation.id);
          if (!live.capture) throw new Error('Original target capture owner is unavailable');
          return live.capture(key, selectedPath, signal);
        });
      }
      const retained = await restoreExternalCapture(this.deps.kernel, conversation, key, selectedPath, signal);
      if (retained) return retained;
      const source = await this.executionSource(conversation, signal ?? new AbortController().signal);
      const fallback = source.admittedSource ? undefined : await this.deps.resolveWorkspace(source.executionCwd);
      let workspace: { workspaceId: string; executionWorkspaceId: string; canonicalRoot: string } = source.admittedSource ?? {
        workspaceId: fallback!.workspaceId, executionWorkspaceId: fallback!.workspaceId, canonicalRoot: source.executionCwd,
      };
      if (path.isAbsolute(selectedPath)) {
        const relative = path.relative(workspace.canonicalRoot, selectedPath);
        if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
          const admitted = await this.deps.resolveWorkspace(path.dirname(selectedPath));
          workspace = { workspaceId: admitted.workspaceId, executionWorkspaceId: admitted.workspaceId, canonicalRoot: admitted.root };
        }
      }
      return captureExternalFile(this.deps.kernel, conversation, key, selectedPath, workspace, signal);
    });
  }
  private maintenance?: () => void;
  private nativeOrganization?: {
    projects(): Promise<ProjectEntry[]>;
    placement(principal: string | null, projectId: string, signal?: AbortSignal): Promise<import('@varin/application-client').ConversationOrganizationPlacement | undefined>;
  };
  bindNativeSessionOrganization(organization: NonNullable<ExternalAgentsService['nativeOrganization']>) {
    this.nativeOrganization = organization;
  }
  private cleanupWork: Promise<void> | undefined;
  private cleanupDirty = false;
  bindContentMaintenance(request: () => void) {
    this.maintenance = request;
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
      onError?(operationId: string, error: unknown): void;
      /** Host policy defaults, injectable without changing the durable input contract. */
      idle?: { preparedMs?: number; conversationMs?: number; sweepMs?: number };
    },
  ) {
    this.programs = createExternalPrograms({ directory: deps.directory, spawn: deps.spawn,
      environment: deps.environment ?? createPlatformEnvironmentRuntime() });
    this.installer = new ExternalAgentInstaller({
      directory: deps.directory, spawn: deps.spawn, fetch: deps.fetch ?? fetch,
      settings: () => this.settings(), configure: (value, revision, key) => this.configure(value, revision, key),
      executable: this.programs.executable,
      removeProgram: async directory => {
        if (!deps.removeProgram) throw new ExternalAgentError('process_owner_unavailable', 'Program process ownership is unavailable');
        await deps.removeProgram(directory);
      },
    });
    this.idleTimer = setInterval(() => {
      void this.sweepIdle().catch(error => this.deps.onError?.('external-idle', error));
    }, deps.idle?.sweepMs ?? 60_000);
    this.idleTimer.unref();
  }
  startChildren(sources: ReturnType<typeof createExternalSourceOwner>) {
    this.sources = sources;
    this.removeChildrenListener = this.deps.kernel.onAgentRuntimeEvent((event) => {
      // The native stream carries a durable cursor, not the individual domain event kind.
      if (event.stream === 'durable') { void this.reconcileChildren(); void this.reconcileArrangements(); }
    });
    void this.reconcileChildren();
    void this.cleanupDeleted().catch((error) => this.deps.onError?.('external-cleanup', error));
    // Accepted, not-yet-started turns are safe to resume; interrupted deliveries are not replayed.
    void this.command<string[]>({ action: 'queued_conversations' })
      .then((queued) => {
        for (const id of queued) this.advance(id);
      })
      .catch(error => this.deps.onError?.('external-queue-recovery', error));
  }
  private reconcilingArrangements = false;
  private arrangementsDirty = false;
  private async reconcileArrangements() {
    this.arrangementsDirty = true;
    if (this.reconcilingArrangements || this.stopping) return;
    this.reconcilingArrangements = true;
    try {
      while (this.arrangementsDirty && !this.stopping) {
        this.arrangementsDirty = false;
        const ids = await this.command<string[]>({ action: 'arrangement_pending' });
        for (const id of ids) this.advance(id);
      }
    } catch (error) { this.deps.onError?.('external-arrangements', error); }
    finally { this.reconcilingArrangements = false; }
  }
  async children(activeOnly = false) {
    return this.command<ExternalChild[]>({ action: 'child_list', activeOnly });
  }
  /** Original parent Run owns a delegate even before its external session exists. */
  async childPrincipal(child: ExternalChild, signal?: AbortSignal): Promise<string | null> {
    const run = await this.deps.kernel.agentRuntimeRequest<{ principal_id: string | null }, 'runtime.run.inspect'>(
      'runtime.run.inspect', { runId: child.parent_run_id }, signal);
    return run.principal_id;
  }
  async childPresentation(operationId: string, signal?: AbortSignal) {
    return this.command({ action: 'child_presentation', operationId }, signal);
  }
  private async reconcileChildren() {
    this.childrenDirty = true;
    if (this.discoveringChildren || this.stopping || !this.sources) return;
    this.discoveringChildren = true;
    try {
      while (this.childrenDirty && !this.stopping) {
        this.childrenDirty = false;
        const children = await this.children(true);
        const version = JSON.stringify(
          children.map((c) => [c.operation_id, c.revision, c.state, c.cancel_requested]),
        );
        if (version !== this.childrenVersion) {
          this.childrenVersion = version;
          this.notify('*');
        }
        for (const child of children) {
          if (child.report && child.resources_released && child.receipt_published) continue;
          const old = this.childTasks.get(child.operation_id);
          if (old) {
            old.recheck = true;
            if (child.cancel_requested) old.controller.abort(new Error('External delegation cancelled'));
            continue;
          }
          const controller = new AbortController();
          const task = { conversationId: child.conversation_id, controller, work: Promise.resolve(), recheck: false };
          this.childTasks.set(child.operation_id, task);
          task.work = this.advanceChild(child, controller.signal)
            .catch((error) => {
              this.deps.onError?.(child.operation_id, error);
              this.notify(child.conversation_id);
            })
            .finally(() => {
              this.childTasks.delete(child.operation_id);
              if (task.recheck && !this.stopping) void this.reconcileChildren();
            });
        }
      }
    } catch (error) {
      this.deps.onError?.('external-children', error);
    } finally {
      this.discoveringChildren = false;
    }
  }
  private async preparePrivateChildSource(child: ExternalChild, signal: AbortSignal) {
    const id = child.conversation_id, target = child.binding.resource_owner;
    if (target?.kind === 'managed_host') {
      if (!this.deps.managed) throw new Error('Managed external Source transport is unavailable');
      const owner = this.deps.managed();
      const configured = this.deps.defaultWorkspace
        ? await this.deps.defaultWorkspace(await this.childPrincipal(child, signal)) : undefined;
      const root = configured && isDeepStrictEqual(configured.resourceOwner, target) ? configured.path : undefined;
      const prepare = async () => (await owner.source(target, signal)).externalPrepare({
        coordinatorHostId: owner.coordinatorHostId, conversationId: id, resourceOwner: target,
        privateDirectory: true, ...(root ? { path: root } : {}),
      }, signal);
      const executionSource = await (owner.withSourceUse ? owner.withSourceUse(target, prepare, signal) : prepare());
      const cwd = executionSource.live_root?.canonicalRoot;
      if (!cwd) throw new Error('The target Host did not prepare a private Agent directory');
      return { cwd, kind: 'private', workspaceId: executionSource.workspace_id,
        executionWorkspaceId: executionSource.execution_workspace_id, executionSource };
    }
    this.requirePlacement();
    const cwd = path.join(this.deps.directory, 'workspaces', createHash('sha256').update(id).digest('hex'));
    await mkdir(cwd, { recursive: true });
    const workspace = await this.deps.resolveWorkspace(cwd);
    return { cwd, workspaceId: workspace.workspaceId, executionWorkspaceId: workspace.workspaceId, kind: 'private' };
  }
  private async advanceChild(child: ExternalChild, signal: AbortSignal) {
    const id = child.conversation_id;
    if (child.message_kind === 'inform' && !child.turn_id && !child.cancel_requested) return;
    if (child.report) {
      if (!child.resources_released && (child.handoff || child.project_source)) {
        await this.sources!.release(child, signal);
        if (!child.turn_id) await this.sources!.remove(child, true);
      }
      await this.command({ action: 'child_finish', operationId: child.operation_id, released: true });
      this.notify(id, true);
      return;
    }
    if (child.turn_id) {
      const snapshot = await this.read(id);
      const turn = snapshot.turns.find((t) => t.id === child.turn_id);
      if (!turn) throw new Error('The original external delegated turn is unavailable');
      if (turn.settlementPending && !child.cancel_requested) return;
      if (!ended(turn)) {
        if (child.cancel_requested) {
          // A request sharing another execution is not authority to stop it.
          if (!turn.steering && child.message_kind !== 'inform') await this.stop(id, turn.id);
        } else if (!(await this.steerChildInput(child, turn, signal))) this.advance(id);
        return;
      }
      // The protocol ended this turn. The external conversation still owns its connection,
      // directory and retained baseline (including any legitimate background commands).
      // Release only the original preparation pin, not the conversation's working copy.
      if ((child.handoff || child.project_source) && !child.resources_released) await this.sources!.release(child, signal);
      await this.command({ action: 'child_finish', operationId: child.operation_id, released: true });
      this.notify(id);
      return;
    }
    if (child.message_kind) {
      // Existing-session messages never create a conversation or own its source.
      // A cancelled passive input can finish without fabricating a dispatch parent.
      await this.command({ action: 'child_finish', operationId: child.operation_id, released: true,
        failure: child.cancel_requested ? 'External message cancelled before input delivery' : 'Original accepted external message turn is unavailable' });
      this.notify(id);
      return;
    }
    try {
      if (child.cancel_requested) throw new Error('External delegation cancelled before input delivery');
      let source = record(child.source);
      let preparedConfiguration: ExternalAgentConfiguration | undefined;
      if (!text(source.cwd)) {
        source = (child.handoff || child.project_source)
          ? await this.sources!.prepare(child, signal)
          : await this.preparePrivateChildSource(child, signal);
        // Retain this original preparation result for failure cleanup as well.
        child = {...child, source};
        // Resolve the actual target configuration once, at the same original
        // preparation boundary as its source. Never reinterpret this on replay.
        if (!source.executionSource && source.projectSource) {
          const project = record(source.projectSource);
          source = {...source, executionSource: {resource_owner:project.resourceOwner,mode:project.mode,
            workspace_id:project.workspaceId,execution_workspace_id:project.executionWorkspaceId,
            branch_id:project.branchId??null,revision:project.revision??null,live_root:project.liveRoot??null,
            ...(project.nativeScope?{native_scope:project.nativeScope}:{})}};
        }
        const executionSource = record(source.executionSource);
        const targetOwner = record(executionSource.resource_owner);
        if (targetOwner.kind === 'managed_host') {
          if (!this.deps.managed) throw new Error('Managed external Source transport is unavailable');
          const owner = this.deps.managed();
          const client = await owner.source(targetOwner as unknown as Extract<import('@varin/protocol').SourceResourceOwner,{kind:'managed_host'}>, signal);
          if (this.deps.deployment?.profiles) {
            const settings = await client.externalSettings({ coordinatorHostId: owner.coordinatorHostId }, signal);
            this.requireProfile(settings.agents.find(agent => agent.id === child.binding.configuration_id));
          }
          const launch = await client.externalBinding({coordinatorHostId: owner.coordinatorHostId,
            source: executionSource as unknown as import('../kernel/protocol.generated.js').LaunchSource,
            configurationId: child.binding.configuration_id, harness: child.binding.harness as ExternalAgentConfiguration['harness']}, signal);
          if (launch.configuration.id !== child.binding.configuration_id || launch.configuration.harness !== child.binding.harness || !launch.configuration.enabled)
            throw new Error('Original target external Harness configuration changed');
          preparedConfiguration = launch.configuration;
          this.requireProfile(preparedConfiguration);
          source = {...source, executionBinding: {resourceOwner:targetOwner,configurationId:child.binding.configuration_id,
            harness:child.binding.harness,configurationIdentity:launch.configurationIdentity,profileId:launch.configuration.profileId ?? launch.configuration.id,
            launch:{command:launch.configuration.command,args:[...launch.configuration.args]}}};
        }
        child = await this.command<ExternalChild>({
          action: 'child_source',
          operationId: child.operation_id,
          source,
        });
      }
      const targetOwner = record(record(source).executionSource).resource_owner ?? child.binding.resource_owner;
      const configuration = preparedConfiguration ?? await this.configuration(child.binding.configuration_id, targetOwner as import('@varin/protocol').SourceResourceOwner | undefined);
      signal.throwIfAborted();
      await this.command({
        action: 'create',
        key: id,
        id,
        configurationId: child.binding.configuration_id,
        profileId: configuration.profileId ?? configuration.id,
        harness: child.binding.harness,
        title: child.name,
        cwd: source.cwd,
        workspaceId: source.workspaceId,
        ...(record(source).executionSource ? {executionSource:record(source).executionSource} : record(source).projectSource ? {executionSource:(()=>{const s=record(record(source).projectSource);return {resource_owner:s.resourceOwner,mode:s.mode,
          workspace_id:s.workspaceId,execution_workspace_id:s.executionWorkspaceId,branch_id:s.branchId??null,revision:s.revision??null,live_root:s.liveRoot??null,
          ...(s.nativeScope?{native_scope:s.nativeScope}:{})};})()} : {}),
        privateWorkspace: source.kind === 'private',
        parent: {
          threadId: child.parent_thread_id,
          branchId: child.parent_branch_id,
          operationId: child.operation_id,
        },
      });
      let input = await this.command<ExternalInput>({
        action: 'child_input',
        operationId: child.operation_id,
      });
      // Only a new dispatch takes current target defaults; subsequent send requests
      // preserve the existing session and their own explicitly admitted overrides.
      input = { ...configuration.defaults, ...input };
      signal.throwIfAborted();
      const turn = await this.command<ExternalTurn>({ action: 'admit', id, key: child.operation_id, input });
      await this.command({ action: 'child_link', operationId: child.operation_id, turnId: turn.id });
      this.notify(id, true);
      this.advance(id);
    } catch (error) {
      // Recover a durable admit that raced a link/observation loss before classifying failure.
      const saved = await this.read(id).catch(() => undefined);
      const admitted = saved?.turns.find((t) => t.key === child.operation_id);
      if (admitted) {
        await this.command({ action: 'child_link', operationId: child.operation_id, turnId: admitted.id });
        this.advance(id);
        return;
      }
      let cleanup: unknown;
      if ((child.handoff || child.project_source) && !child.resources_released)
        try {
          await this.sources!.release(child, new AbortController().signal);
        } catch (error) {
          cleanup = error;
        }
      if (!child.turn_id && !child.message_kind && !child.dispatch_operation_id)
        try {
          await this.sources!.remove(child, true);
          const source = record(child.source);
          if (!saved && source.kind === 'private' && source.executionSource && this.deps.managed) {
            const selected = source.executionSource as import('../kernel/protocol.generated.js').LaunchSource;
            if (selected.resource_owner.kind === 'managed_host') {
              const managed = this.deps.managed();
              const client = await managed.source(selected.resource_owner);
              await client.externalRemovePrivateSource({ coordinatorHostId: managed.coordinatorHostId, conversationId: id, source: selected });
            }
          }
        } catch (error) {
          cleanup = error;
        }
      await this.command({
        action: 'child_finish',
        operationId: child.operation_id,
        failure: `${error instanceof Error ? error.message : String(error)}${cleanup ? `; source cleanup pending: ${String(cleanup)}` : ''}`,
        released: !cleanup,
      });
      if (cleanup) throw cleanup;
      this.notify(id);
    }
  }
  private command<T>(command: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    return this.deps.kernel.agentRuntimeRequest<T, 'runtime.external.command'>(
      'runtime.external.command',
      { command },
      signal,
    );
  }
  private notify(id: string, catalog = false, change: ExternalObservationChange = { kind: 'refresh' }) {
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
    const revision = this.revisions.get(id)!;
    if (change.kind === 'refresh') this.structuralRevisions.set(id, revision);
    if (catalog && id !== '*') this.revisions.set('*', (this.revisions.get('*') ?? 0) + 1);
    for (const listener of this.observers.get(id) ?? [])
      if (!listener({ ...change, epoch: this.observationEpoch, revision }))
        this.removeObserver(id, listener);
    this.touchActivity(id);
    if (catalog && id !== '*')
      for (const listener of this.observers.get('*') ?? [])
        if (!listener({ kind: 'refresh', epoch: this.observationEpoch, revision: this.revisions.get('*')! }))
          this.observers.get('*')?.delete(listener);
  }
  private removeObserver(id: string, listener: (event: ExternalObservation) => boolean) {
    const listeners = this.observers.get(id);
    if (!listeners?.delete(listener)) return;
    if (!listeners.size) {
      this.observers.delete(id);
      this.historyRefreshes.get(id)?.controller.abort();
      this.touchActivity(id);
    }
  }
  private touchActivity(id: string) {
    const live = this.connections.get(id);
    if (live) live.idleSince = this.observers.get(id)?.size ? undefined : Date.now();
  }
  subscribe(id: string, listener: (event: ExternalObservation) => boolean, conversation?: ExternalConversation): () => void {
    const listeners = this.observers.get(id) ?? new Set();
    const first = !listeners.size;
    this.observers.set(id, listeners);
    listeners.add(listener);
    this.touchActivity(id);
    if (!listener({ kind: 'refresh', epoch: this.observationEpoch, revision: this.revisions.get(id) ?? 0 }))
      this.removeObserver(id, listener);
    else if (first && conversation) this.refreshObservedHistory(conversation);
    const sessionId = conversation?.terminalHandoff;
    if (sessionId && !this.terminalObservers.has(sessionId)) {
      void this.terminalOwner(conversation, sessionId)
        .then(owner => this.watchTerminalHandoff(id, sessionId, owner))
        .catch(error => this.deps.onError?.(id, error));
    }
    return () => this.removeObserver(id, listener);
  }
  private async claimCapabilities(configuration: ExternalAgentConfiguration) {
    return this.command<number | null>({ action: 'claim_capabilities', configurationId: configuration.id,
      configuration: capabilityConfiguration(configuration) });
  }
  private async invalidateCapabilities(configuration: ExternalAgentConfiguration, generation: number) {
    await this.command({ action: 'cache_capabilities', configurationId: configuration.id,
      configuration: capabilityConfiguration(configuration), generation, invalidate: true });
    this.notify('*');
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
    }
  }
  private idleBlocked(id: string, live: Live): boolean {
    // A retained binding cannot be replaced with a new native session. Keep a non-resumable
    // connection alive: automatic reclamation would otherwise destroy the only continuation.
    return Boolean(!live.connection.capabilities.resume || this.stopping || live.closing || live.failure || live.peer.disconnected || live.connection.failure ||
      this.observers.get(id)?.size || this.lifecycle.inUse(id) || this.connecting.has(id) || this.lifecycle.activeTurns(id) || this.lifecycle.current(id) ||
      this.inputAdmissions.get(id)?.size || this.attachmentPreparations.has(id) ||
      live.interactions.size || live.connection.backgroundTasks ||
      [...this.childTasks.values()].some(task => task.conversationId === id));
  }
  /** Reclamation is a process-owner close, never observer cancellation or binding deletion. */
  private sweepIdle(): Promise<void> {
    if (this.sweeping) return this.sweeping;
    const work = (async () => {
      for (const [id, live] of this.connections) {
        if (this.idleBlocked(id, live)) { live.idleSince = undefined; continue; }
        live.idleSince ??= Date.now();
        const idleSince = live.idleSince;
        // Read the durable queue and delegation receipts, not just transient Host tasks.
        const activity = await this.command<{ hasTurns: boolean; busy: boolean }>({ action: 'connection_activity', id });
        if (activity.busy) {
          live.idleSince = undefined;
          continue;
        }
        const timeout = activity.hasTurns ? this.deps.idle?.conversationMs ?? 15 * 60_000
          : this.deps.idle?.preparedMs ?? 5 * 60_000;
        // Any observation, input admission, native activity or generation change during those
        // reads defeats this candidate. The reservation below seals new Host admissions.
        if (this.connections.get(id) !== live || this.idleBlocked(id, live) || live.idleSince !== idleSince ||
          Date.now() - idleSince < timeout) continue;
        await this.lifecycle.transition(id, 'reclaim', async () => {
          // An observer can arrive between reservation and this microtask. Do not close then.
          if (this.stopping || this.observers.get(id)?.size || this.lifecycle.inUse(id) || live.connection.backgroundTasks || live.idleSince !== idleSince) return;
          live.closing = true;
          await live.connection.close();
          for (const dispose of live.dispose) dispose();
          if (this.connections.get(id) === live) this.connections.delete(id);
          this.connectionStates.set(id, { status: 'reclaimed' });
          this.notify(id);
        }).catch(error => {
          this.connectionStates.set(id, { status: 'failed', error: error instanceof Error ? error.message : String(error) });
          this.notify(id);
          throw error;
        }).finally(() => {
          // Native delegations accepted while close was joining remain durable and may now advance.
          if (!this.stopping) this.advance(id);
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
    const detections = agents.flatMap(agent => {
      const cached = this.detections.get(agent.id);
      return cached?.configuration === JSON.stringify(capabilityConfiguration(agent)) ? [cached.result] : [];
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
  async configure(value: Pick<ExternalAgentSettings, 'agents' | 'defaultAgent'>, expectedRevision: number, key: string, resourceOwner?: import('@varin/protocol').SourceResourceOwner) {
    if (resourceOwner?.kind === 'managed_host') {
      if (!this.deps.managed) throw new Error('Managed external Source transport is unavailable');
      const owner = this.deps.managed();
      return (await owner.source(resourceOwner)).externalConfigure({ coordinatorHostId: owner.coordinatorHostId, value, expectedRevision, key });
    }
    validateExternalProgramSettings(value);
    const result = await this.command<ExternalAgentSettings>({
      action: 'configure',
      value,
      expectedRevision,
      key,
    });
    this.notify('*');
    return result;
  }
  async installations(input: import('@varin/application-client').ExternalAgentInstallationRequest, signal?: AbortSignal, resourceOwner?: import('@varin/protocol').SourceResourceOwner) {
    if (input.action === 'install' || input.action === 'check') {
      if (this.deps.deployment?.managedInstalls === false) this.deny('disables managed program installation and update checks');
      if (this.deps.deployment) await this.configuration(input.id, resourceOwner);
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
    const config = await this.configuration(id);
    const detectionGeneration = (this.detectionGenerations.get(id) ?? 0) + 1;
    this.detectionGenerations.set(id, detectionGeneration);
    const saveDetection = (result: import('@varin/application-client').ExternalAgentDetection) => {
      if (this.detectionGenerations.get(id) === detectionGeneration)
        this.detections.set(id, { configuration: JSON.stringify(capabilityConfiguration(config)), result });
    };
    // Observe before external work; a slow old probe must not obtain a newer claim and
    // invalidate capabilities established by a later connection while it was running.
    const observed = await this.command<{ generation: number; agentVersion?: string } | null>({
      action: 'inspect_capabilities', configurationId: id, configuration: capabilityConfiguration(config),
    }, signal);
    try {
      const launch = await this.programs.executable(config);
      const version = await this.programs.probeVersion(launch, signal, getExternalAgentProfile(config.profileId ?? config.id));
      if (observed?.agentVersion && observed.agentVersion !== version)
        await this.invalidateCapabilities(config, observed.generation);
      const managed = await this.installer.inspect(config);
      const result = { id, status: 'available' as const, executable: launch.executable, ...(version ? { version } : {}), ...(managed ? { managed } : {}), checkedAt: Date.now() };
      saveDetection(result);
      return result;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (observed) await this.invalidateCapabilities(config, observed.generation);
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
  list(signal?: AbortSignal) {
    return this.command<ExternalConversation[]>({ action: 'list' }, signal);
  }
  async markRead(id: string, throughCursor: number, signal?: AbortSignal) {
    const record = await this.command<ExternalConversation>({ action: 'mark_read', id, throughCursor }, signal);
    this.notify(id, true);
    return record;
  }
  schedule(id: string, input: import('@varin/application-client').ExternalScheduleInput, signal?: AbortSignal) {
    return this.command<import('@varin/protocol').Followup>({ action: 'schedule', id, ...input }, signal);
  }
  private nativeReference(namespace: string, configurationId: string, principal: string | null, nativeId: string, cwd?: string) {
    const payload = Buffer.from(JSON.stringify([namespace, configurationId, principal, nativeId, cwd])).toString('base64url');
    return `${payload}.${createHmac('sha256', this.historyReferenceKey).update(payload).digest('base64url')}`;
  }
  private resolveNativeReference(reference: string, configurationId: string, principal: string | null) {
    const [payload, signature, extra] = reference.split('.');
    if (payload && signature && extra === undefined) {
      const expected = createHmac('sha256', this.historyReferenceKey).update(payload).digest();
      const received = Buffer.from(signature, 'base64url');
      if (received.length === expected.length && timingSafeEqual(expected, received)) {
        const [store, configuration, owner, nativeId, cwd] = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (typeof store === 'string' && configuration === configurationId && owner === principal && typeof nativeId === 'string')
          return { namespace: store, nativeId, ...(typeof cwd === 'string' ? { cwd } : {}) };
      }
    }
    throw new ExternalAgentError('native_reference_expired', 'Refresh the session list to get its current reference', 409);
  }
  managedNativeSessions: NativeSessionReader = async (id, query, hostId, canRead, signal) => {
    const config = await this.configuration(id);
    const managed = await this.installer.inspect(config);
    return this.programs.nativeSessions(config, query, hostId, canRead, signal, managed?.directory);
  };
  private async queryNativeSessions(selection: ExternalNativeHistorySelection, query: NativeSessionQuery, signal?: AbortSignal) {
    if (selection.resourceOwner?.kind === 'managed_host') {
      if (!this.deps.managed) throw new ExternalAgentError('native_history_unsupported', 'Native session browsing is unavailable on this execution Host');
      const owner = this.deps.managed(), resource = selection.resourceOwner;
      // Apply coordinator profile policy as well as the target's own program policy.
      if (this.deps.deployment?.profiles) await this.configuration(selection.configurationId, resource);
      const read = async () => (await owner.source(resource, signal)).externalNativeSessions({
        configurationId: selection.configurationId, coordinatorHostId: owner.coordinatorHostId, query,
      }, signal);
      return owner.withSourceUse ? owner.withSourceUse(resource, read, signal) : read();
    }
    await this.deps.kernel.start();
    const hostId = this.deps.kernel.handshake?.hostId;
    if (!hostId) throw new Error('The native session Host identity is unavailable');
    return this.managedNativeSessions(selection.configurationId, query, hostId, async () => true, signal);
  }
  private async projectNativeSessions(sessions: NativeSessionMetadata[], namespace: string, configurationId: string, principal: string | null, signal?: AbortSignal) {
    if (!sessions.length) return [];
    const bound = await this.command<Record<string, { conversationId?: string; previouslyDeleted?: true }>>({ action: 'native_bindings', namespace, sessionIds: sessions.map(v => v.nativeId), principalId: principal }, signal);
    return sessions.map(({ nativeId, ...session }) => ({
      ...session, reference: this.nativeReference(namespace, configurationId, principal, nativeId, session.cwd),
      ...(Object.hasOwn(bound, nativeId) ? bound[nativeId] : {}),
    }));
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
    const [sessions, projects] = await Promise.all([
      this.projectNativeSessions(resumable, page.namespace, selection.configurationId, principal, signal),
      this.nativeOrganization?.projects() ?? [],
    ]);
    return { unavailableCount: page.sessions.length - resumable.length, sessions: sessions.map(session => {
      const project = nativeSessionProject(projects, session.cwd, selection.resourceOwner);
      return project ? { ...session, project: { id: project.id, label: project.label || project.path } } : session;
    }) };
  }
  private async readNativeSelection(input: ExternalNativeHistorySelection & { reference: string; cursor?: string }, principal: string | null, signal?: AbortSignal) {
    const selected = this.resolveNativeReference(input.reference, input.configurationId, principal);
    const page = await this.queryNativeSessions(input, { action: 'read', ...selected, ...(input.cursor ? { cursor: input.cursor } : {}) }, signal);
    if (page.action !== 'read' || page.namespace !== selected.namespace || page.session.nativeId !== selected.nativeId)
      throw new Error('The native session history belongs to another binding');
    return page;
  }
  private async readOriginalHistory(c: ExternalConversation, namespace: string, sessionId: string, cursor?: string, signal?: AbortSignal) {
    const resourceOwner = c.executionSource?.resource_owner;
    const page = await this.queryNativeSessions({
      configurationId: c.configurationId, ...(resourceOwner ? { resourceOwner } : {}),
    }, { action: 'read', namespace, nativeId: sessionId, cwd: c.cwd, ...(cursor ? { cursor } : {}) }, signal);
    if (page.action !== 'read' || page.namespace !== namespace || page.session.nativeId !== sessionId)
      throw new Error('The original Agent history binding changed');
    return page;
  }
  private async refreshSavedImages(c: ExternalConversation, turns: ExternalNativeHistoryTurn[], signal?: AbortSignal) {
    if (!c.nativeNamespace || !c.sessionId) return c.revision;
    const media = turns.flatMap(turn => {
      const items = turn.items.filter(item => item.images?.length);
      return items.length ? [{ ...turn, items }] : [];
    });
    if (!media.length) return c.revision;
    const updated = await this.command<ExternalConversation>({
      action: 'sync_native_history', id: c.id,
      nativeHistory: { namespace: c.nativeNamespace, sessionId: c.sessionId, turns: media, mediaOnly: true },
    }, signal);
    return updated.revision;
  }
  private async refreshEarlierSavedImages(
    { conversation: c, items, turns }: Pick<ExternalConversationSnapshot, 'conversation' | 'items' | 'turns'>,
    signal?: AbortSignal,
  ) {
    if (c.harness !== 'codex' || !c.nativeNamespace || !c.sessionId) return false;
    const legacy = new Set(items.filter(item => item.kind === 'user' && !item.images?.length &&
      /(?:^|\n)\[Image(?:: [^\r\n]+)?\](?=\r?\n|$)/.test(item.text)).map(item => item.turnId));
    const pending = new Set(turns.flatMap(turn => turn.origin === 'native_history' && turn.nativeId && legacy.has(turn.id) ? [turn.nativeId] : []));
    if (!pending.size) return false;
    const seen = new Set<string | undefined>();
    let cursor: string | undefined, revision = c.revision;
    try {
      while (pending.size && !seen.has(cursor)) {
        seen.add(cursor);
        const page = await this.readOriginalHistory(c, c.nativeNamespace, c.sessionId, cursor, signal);
        const matches = page.turns.filter(turn => pending.delete(turn.nativeId));
        revision = await this.refreshSavedImages({ ...c, revision }, matches, signal);
        cursor = page.nextCursor;
        if (!cursor) break;
      }
    } catch {
      signal?.throwIfAborted();
      // Cached history remains readable when the original Agent or file is gone.
    }
    return revision !== c.revision;
  }
  async nativeHistory(input: ExternalNativeHistorySelection & { reference: string; cursor?: string }, principal: string | null, signal?: AbortSignal): Promise<ExternalNativeHistoryPage> {
    const { session, namespace, turns, nextCursor } = await this.readNativeSelection(input, principal, signal);
    return { turns, nextCursor, session: (await this.projectNativeSessions([session], namespace, input.configurationId, principal, signal))[0]! };
  }
  async renameNativeSession(input: ExternalNativeHistorySelection & { reference: string; title: string }, principal: string | null, signal?: AbortSignal) {
    const { namespace, nativeId } = this.resolveNativeReference(input.reference, input.configurationId, principal);
    const title = input.title.trim();
    if (!title) throw new ExternalAgentError('invalid_request', 'An Agent session title is required');
    signal?.throwIfAborted();
    const result = await this.queryNativeSessions(input, { action: 'rename', namespace, nativeId, title });
    if (result.action !== 'rename' || result.namespace !== namespace || result.session.nativeId !== nativeId || result.session.title !== title)
      throw new ExternalAgentError('native_rename_unconfirmed', 'Refresh the original Agent session to verify its title', 409);
    return (await this.projectNativeSessions([result.session], namespace, input.configurationId, principal))[0]!;
  }
  async adoptNativeSession(input: ExternalNativeHistorySelection & { reference: string; key: string; rejoinDeleted?: true }, principal: string | null, signal?: AbortSignal): Promise<ExternalNativeAdoption> {
    const history = await this.readNativeSelection(input, principal, signal);
    return this.bindNativeSession(input, history, principal, signal);
  }
  private async bindNativeSession(input: ExternalNativeHistorySelection & { key: string; rejoinDeleted?: true }, history: Extract<import('./native-sessions.js').NativeSessionResult, { action: 'read' }>, principal: string | null, signal?: AbortSignal): Promise<ExternalNativeAdoption> {
    const { session, turns, namespace, nextCursor } = history;
    const config = await this.configuration(input.configurationId, input.resourceOwner);
    requireNativeSessionReader(config);
    const id = `external:${createHash('sha256').update(JSON.stringify(['adopt', principal, input.key])).digest('hex')}`;
    const [existing] = await this.projectNativeSessions([session], namespace, config.id, principal, signal);
    if (existing?.conversationId) {
      const saved = await this.inspect(existing.conversationId, signal);
      const revision = await this.refreshSavedImages(saved, turns, signal);
      if (revision !== saved.revision) this.notify(saved.id);
      return { ...saved, revision, adoptionStatus: existing.conversationId === id ? 'added' : 'existing' };
    }
    if (session.canResume === false)
      throw new ExternalAgentError('resume_unsupported', 'This Agent lists its saved sessions but does not allow continuing them', 409);
    if (session.state === 'active') throw new ExternalAgentError('native_session_busy', 'Stop the original Agent execution before continuing this session', 409);
    const placement = await this.prepareNativeSessionSource(id, session.cwd, input.resourceOwner, signal);
    const project = this.nativeOrganization && nativeSessionProject(await this.nativeOrganization.projects(), session.cwd, input.resourceOwner);
    const organization = project && await this.nativeOrganization?.placement(principal, project.id, signal);
    const result = await this.command<ExternalConversation>({
      action: 'create', key: `adopt:${input.key}`, id, configurationId: config.id, profileId: config.profileId ?? config.id,
      harness: config.harness, cwd: session.cwd, ...placement, title: session.title, principalId: principal,
      ...(organization ? { organization } : {}), ...(input.rejoinDeleted ? { rejoinDeleted: true } : {}),
      nativeHistory: { namespace, sessionId: session.nativeId, turns, nextCursor },
    }, signal);
    this.notify(result.id, true);
    return { ...result, adoptionStatus: result.id === id ? 'added' : 'existing' };
  }
  async forkNativeSession(input: ExternalNativeHistorySelection & { key: string; reference: string; checkpoint?: string }, principal: string | null, signal?: AbortSignal) {
    const selected = this.resolveNativeReference(input.reference, input.configurationId, principal);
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
          const result = await this.queryNativeSessions(input, query);
          if (result.action !== 'fork' || result.namespace !== selected.namespace) throw new Error('The native fork returned a different binding');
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
    const history = await this.queryNativeSessions(input, { action: 'read', namespace: selected.namespace, nativeId, ...(
      selected.cwd ? { cwd: selected.cwd } : {}
    ) }, signal);
    if (history.action !== 'read' || history.namespace !== selected.namespace || history.session.nativeId !== nativeId)
      throw new Error('The copied history belongs to another binding');
    return this.bindNativeSession({ ...input, key: `fork:${key}` }, history, principal, signal);
  }
  async forkConversation(id: string, turnId: string, key: string, principal: string | null, signal?: AbortSignal) {
    const c = await this.inspect(id, signal);
    const turn = await this.inspectTurn(id, turnId);
    const checkpoint = turn?.forkCheckpoint ?? (c.harness === 'codex' ? turn?.nativeId : undefined);
    if (!c.nativeNamespace || !c.sessionId || !turn || !checkpoint ||
        !['completed', 'failed', 'cancelled'].includes(turn.status) || turn.consumedByTurnId || turn.steering)
      throw new ExternalAgentError('native_checkpoint_unavailable', 'The selected reply has no original Agent checkpoint', 409);
    return this.forkNativeSession({
      key, checkpoint, configurationId: c.configurationId,
      reference: this.nativeReference(c.nativeNamespace, c.configurationId, principal, c.sessionId, c.cwd),
      ...(c.executionSource ? { resourceOwner: c.executionSource.resource_owner } : {}),
    }, principal, signal);
  }
  async compact(id: string, key: string, signal?: AbortSignal) {
    const receipt = await this.command<ExternalTurn>({ action: 'admit_compaction', id, key }, signal);
    this.notify(id, true);
    this.advance(id);
    return receipt;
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
  private async releaseTerminalHandoff(id: string, sessionId: string) {
    await this.command({ action: 'end_terminal_handoff', id, sessionId });
    this.notify(id, true);
    this.advance(id);
    if (this.observers.get(id)?.size) void this.inspect(id).then(conversation => {
      if (this.observers.get(id)?.size) this.refreshObservedHistory(conversation);
    }).catch(error => this.deps.onError?.(id, error));
  }
  private watchTerminalHandoff(id: string, sessionId: string, owner: ExternalTerminalOwner) {
    if (this.terminalObservers.has(sessionId) || this.stopping) return;
    const controller = new AbortController();
    this.terminalObservers.set(sessionId, controller);
    void owner.waitForExit(controller.signal).then(async stopped => {
      if (stopped && !controller.signal.aborted) await this.releaseTerminalHandoff(id, sessionId);
    }).catch(error => {
      if (!controller.signal.aborted) this.deps.onError?.(id, error);
    }).finally(() => this.terminalObservers.delete(sessionId));
  }
  private async checkTerminalHandoff(conversation: ExternalConversation, sessionId: string, signal?: AbortSignal) {
    const owner = await this.terminalOwner(conversation, sessionId, signal);
    const terminal = await owner.inspect(signal);
    if (terminal?.status === 'exited' && await owner.waitForExit(signal)) {
      await this.releaseTerminalHandoff(conversation.id, sessionId);
      return;
    }
    if (terminal?.status === 'running') {
      this.watchTerminalHandoff(conversation.id, sessionId, owner);
      throw new ExternalAgentError('session_in_terminal', 'This session is open in a terminal. Exit the CLI to continue here.', 409);
    }
    throw new ExternalAgentError('terminal_handoff_unconfirmed', 'The original terminal exit is unconfirmed', 409);
  }
  async openNativeTerminal(id: string, key: string, mode: 'resume' | 'copy', principal: string | null, signal?: AbortSignal) {
    const original = await this.inspect(id, signal);
    if (!original.sessionId || !original.nativeNamespace ||
        (original.harness !== 'codex' && original.harness !== 'claude'))
      throw new ExternalAgentError('terminal_handoff_unavailable', 'This Agent session has no supported terminal handoff', 409);
    const resourceOwner = original.executionSource?.resource_owner;
    const target = mode === 'resume' ? original : await this.forkNativeSession({
      key: `terminal:${key}`, configurationId: original.configurationId,
      reference: this.nativeReference(original.nativeNamespace, original.configurationId, principal, original.sessionId, original.cwd),
      ...(resourceOwner ? { resourceOwner } : {}),
    }, principal, signal);
    if (!target.sessionId || !target.nativeNamespace || target.harness !== original.harness)
      throw new Error('The terminal session belongs to another Agent configuration');
    const sessionId = `external-terminal:${createHash('sha256').update(JSON.stringify([target.id, key])).digest('hex')}`;
    const owner = await this.terminalOwner(target, sessionId, signal);
    const result = (cwd: string) => ({ id: target.id, sessionId: owner.reference, cwd });
    const previous = await owner.inspect(signal);
    if (previous?.status === 'exited') {
      await this.checkTerminalHandoff(target, sessionId, signal);
      return result(previous.cwd);
    }
    const started = await this.command<{ began: boolean }>({ action: 'begin_terminal_handoff', id: target.id, sessionId }, signal);
    if (!started.began) {
      if (previous?.status === 'running') {
        this.watchTerminalHandoff(target.id, sessionId, owner);
        return result(previous.cwd);
      }
      throw new ExternalAgentError('terminal_handoff_unconfirmed', 'The original terminal launch is still being checked', 409);
    }
    this.notify(target.id, true);
    try {
      await this.disconnect(target.id);
    } catch (error) {
      await this.releaseTerminalHandoff(target.id, sessionId);
      throw error;
    }
    try {
      const cwd = await owner.launch({ configurationId: target.configurationId, harness: target.harness,
        nativeId: target.sessionId, namespace: target.nativeNamespace });
      this.watchTerminalHandoff(target.id, sessionId, owner);
      return result(cwd);
    } catch (error) {
      if (error instanceof ExternalAgentError && error.code === 'terminal_not_started')
        await this.releaseTerminalHandoff(target.id, sessionId);
      else this.watchTerminalHandoff(target.id, sessionId, owner);
      throw error;
    }
  }
  async sessionGoal(id: string, request: import('@varin/application-client').ExternalSessionGoalCommand, signal?: AbortSignal) {
    return this.withLiveUse(id, async () => {
      const conversation = await this.inspect(id, signal);
      if (conversation.harness !== 'codex' || !conversation.sessionId || conversation.deleted)
        throw new ExternalAgentError('native_goal_unsupported', 'Open a Codex session before managing its goal', 409);
      const session = conversation.sessionId;
      const live = await this.connection(id);
      if (live.connection.sessionId !== session) throw new Error('The original session identity changed');
      if (request.action === 'get') return codexGoal(live.peer, session, request, signal);
      const intent = { conversationId: id, session, action: request.action, ...(request.action === 'set' ?
        { objectiveHash: createHash('sha256').update(request.objective).digest('hex'), tokenBudget: request.tokenBudget } : {}) };
      const key = createHash('sha256').update(JSON.stringify(['goal', id, request.key])).digest('hex');
      type Goal = import('@varin/application-client').ExternalSessionGoal;
      type Receipt = { state: 'begin' | 'dispatched' } | { state: 'confirmed'; goal: Goal | null } |
        { state: 'rejected'; message: string };
      const current = await this.command<Receipt>({ action: 'begin_native_operation', key, intent }, signal);
      const finish = async (receipt: Exclude<Receipt, { state: 'begin' | 'dispatched' }>) =>
        this.command({ action: 'finish_native_operation', key, intent, receipt: { conversationId: id, ...receipt } });
      if (current.state === 'confirmed') return current.goal;
      if (current.state === 'rejected') throw new ExternalAgentError('native_goal_unsupported', current.message, 409);
      const matches = (goal: Goal | null) => request.action === 'clear' ? goal === null
        : goal?.objective === request.objective && (request.tokenBudget === undefined || (goal.tokenBudget ?? null) === request.tokenBudget);
      if (current.state === 'dispatched') {
        const goal = await codexGoal(live.peer, session, { action: 'get' }, signal);
        if (!matches(goal)) throw new ExternalAgentError('native_goal_unconfirmed', 'The original goal change is unconfirmed. Check the current goal before changing it again.', 409);
        await finish({ state: 'confirmed', goal });
        return goal;
      }
      try {
        const goal = await codexGoal(live.peer, session, request);
        if (!matches(goal)) throw new Error('Codex returned a different goal state');
        await finish({ state: 'confirmed', goal });
        return goal;
      } catch (error) {
        if (error instanceof ExternalAgentError && error.code === 'native_goal_unsupported')
          await finish({ state: 'rejected', message: error.message });
        throw error;
      }
    });
  }
  private async prepareNativeSessionSource(id: string, cwd: string, resourceOwner?: SourceResourceOwner, signal?: AbortSignal) {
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
  async create(input: { key: string; configurationId: string; source?: {resourceOwner:import("@varin/protocol").SourceResourceOwner;path:string;expectedWorkspaceId?:string}; cwd?: string; title?: string; organization?: import('@varin/application-client').ConversationOrganizationPlacement }, principalId?: string | null) {
    const accepted=await this.command<ExternalConversation|null>({action:'create_receipt',key:input.key,configurationId:input.configurationId,
      ...(input.cwd===undefined?{}:{cwd:input.cwd}),...(input.title===undefined?{}:{title:input.title}),
      ...(input.source===undefined?{}:{source:input.source}),...(input.organization===undefined?{}:{organization:input.organization}),
      ...(principalId===undefined?{}:{principalId})});
    if(accepted)return accepted;
    const id = `external:${createHash('sha256').update(principalId == null ? input.key : `${principalId}\0${input.key}`).digest('hex')}`;
    const privateWorkspace = !input.source && input.cwd === undefined
      ? await this.deps.defaultWorkspace?.(principalId ?? null) : undefined;
    const requested = input.source ?? privateWorkspace;
    if (requested?.resourceOwner.kind === 'managed_host') {
      if (!this.deps.managed) throw new Error('Managed external Source transport is unavailable');
      const owner = this.deps.managed(), resourceOwner = requested.resourceOwner;
      const create = async () => {
        const client = await owner.source(resourceOwner);
        const settings = await client.externalSettings({ coordinatorHostId: owner.coordinatorHostId });
        const selected = this.requireProfile(settings.agents.find(agent => agent.id === input.configurationId));
        if (!selected.enabled) throw new ExternalAgentError('agent_disabled', 'Enable this external Agent before starting a conversation');
        const source = await client.externalPrepare({ coordinatorHostId: owner.coordinatorHostId, conversationId: id,
          path: requested.path, resourceOwner, ...(input.source?.expectedWorkspaceId ? { expectedWorkspaceId: input.source.expectedWorkspaceId } : {}),
          ...(privateWorkspace ? { privateDirectory: true } : {}) });
        const target = await client.externalBinding({ coordinatorHostId: owner.coordinatorHostId, source, configurationId: input.configurationId, harness: selected.harness });
        this.requireProfile(target.configuration);
        const cwd = privateWorkspace ? source.live_root?.canonicalRoot : requested.path;
        if (!cwd) throw new Error('The original external private directory is unavailable');
        const result = await this.command<ExternalConversation>({ action: 'create', key: input.key, id, configurationId: input.configurationId,
          harness: target.configuration.harness, profileId: target.configuration.profileId ?? target.configuration.id,
          cwd, workspaceId: source.workspace_id, executionSource: source, title: input.title || target.configuration.name,
          ...(privateWorkspace ? { privateWorkspace: true } : {}), ...(input.organization ? { organization: input.organization } : {}),
          ...(principalId === undefined ? {} : { principalId }) });
        this.notify(id, true);
        return result;
      };
      return owner.withSourceUse ? owner.withSourceUse(resourceOwner, create) : create();
    }
    const config = await this.configuration(input.configurationId);
    if (!config.enabled) throw new ExternalAgentError('agent_disabled','Enable this external Agent before starting a conversation');
    let cwd = input.source?.path ?? input.cwd;
    if (!cwd) {
      cwd = path.join(this.deps.directory, 'workspaces', id.slice(9));
      await mkdir(cwd, { recursive: true });
    }
    if (!path.isAbsolute(cwd))
      throw new ExternalAgentError('invalid_directory', 'Choose an absolute working directory');
    const source = await this.deps.resolveWorkspace(cwd);
    const native=await this.deps.kernel.nativeWorkspaces?.resolvePath(cwd);
    const result = await this.command<ExternalConversation>({
      action: 'create',
      key:input.key,...(input.organization?{organization:input.organization}:{}),
      ...(principalId === undefined ? {} : { principalId }),
      id,
      configurationId: config.id,
      profileId: config.profileId ?? config.id,
      harness: config.harness,
      cwd,
      workspaceId: source.workspaceId,
      ...(native?{nativeWorkspace:{...native.reference,resource_owner:{kind:'local'},mode:'native_workspace',revision:null,live_root:null}}:{}),
      privateWorkspace: !input.cwd && !input.source,
      title: input.title || config.name,
    });
    this.notify(id, true);
    return result;
  }
  async read(id: string, before?: number, signal?: AbortSignal): Promise<ExternalConversationSnapshot> {
    let value: Omit<
      ExternalConversationSnapshot,
      'connected' | 'interactions' | 'observationEpoch' | 'observationRevision' | 'contextUsage' | 'contextUsageSource' | 'nativeActivity'
    > & { lastContextUsage?: ExternalContextUsage };
    const seenCursors = new Set<string>();
    for (;;) {
      const revision = this.structuralRevisions.get(id) ?? 0;
      value = await this.command({ action: 'read', id, ...(before === undefined ? {} : { before }) }, signal);
      if (revision !== (this.structuralRevisions.get(id) ?? 0)) continue;
      const c = value.conversation;
      const cursor = c.nativeHistoryBefore;
      if (before === undefined || value.items.length || !cursor || !c.nativeNamespace || !c.sessionId) break;
      if (seenCursors.has(cursor)) throw new Error('The native session repeated its history cursor');
      seenCursors.add(cursor);
      const page = await this.readOriginalHistory(c, c.nativeNamespace, c.sessionId, cursor, signal);
      await this.command({ action: 'sync_native_history', id, nativeHistory: {
        namespace: page.namespace, sessionId: c.sessionId, turns: page.turns, before: cursor, nextCursor: page.nextCursor,
      } }, signal);
      this.notify(id);
    }
    if (before !== undefined && !seenCursors.size && await this.refreshEarlierSavedImages(value, signal)) {
      value = await this.command({ action: 'read', id, before }, signal);
    }
    const live = this.connections.get(id);
    const items = new Map(value.items.map((v) => [v.id, v]));
    if (before === undefined)
      for (const item of this.projectedItems.get(id)?.values() ?? []) items.set(item.id, item);
    const connected = Boolean(live && !live.closing && !live.failure && !live.peer.disconnected && !live.connection.failure);
    const cached = connected || value.conversation.executionSource?.resource_owner.kind === 'managed_host' ? undefined : (await this.settings(signal)).capabilityCache?.[value.conversation.configurationId];
    const state = this.connectionStates.get(id);
    const { lastContextUsage, ...snapshot } = value;
    const liveContextUsage = connected ? live!.connection.contextUsage : undefined;
    const contextUsage = liveContextUsage ?? lastContextUsage;
    return {
      ...snapshot,
      observationEpoch: this.observationEpoch,
      observationRevision: this.revisions.get(id) ?? 0,
      items: [...items.values()],
      connected,
      capabilities: connected ? live!.connection.capabilities : cached?.capabilities,
      ...(connected || cached ? { capabilitiesSource: connected ? 'live' as const : 'cached' as const } : {}),
      connection: connected ? { status: 'connected' } : state?.status === 'connected' ? { status: 'disconnected' } : state ?? { status: 'disconnected' },
      ...(contextUsage ? { contextUsage, ...(!liveContextUsage ? { contextUsageSource: 'recorded' as const } : {}) } : {}),
      ...(connected && live!.connection.nativeActivity?.length ? { nativeActivity: live!.connection.nativeActivity } : {}),
      interactions: [...(live?.interactions.values() ?? [])].map((v) => v.request),
    };
  }
  async connect(id: string) {
    return this.withLiveUse(id, async () => {
      const previous = this.connections.get(id);
      const live = await this.connection(id);
      if (previous === live && live.connection.capabilities.modelsError && live.connection.capabilities.modelsRefresh) {
        await live.connection.refreshCapabilities?.();
        await this.cacheCapabilities(live);
      }
      this.notify(id, true);
      return live.connection.capabilities;
    });
  }
  disconnect(id: string): Promise<void> {
    const pending = this.lifecycle.current(id);
    if (pending?.kind === 'disconnect') return pending.done.then(() => undefined);
    if (pending || this.stopping) return Promise.reject(new ExternalAgentError('conversation_busy', 'This conversation is closing or authenticating'));
    return this.lifecycle.transition(id, 'disconnect', async () => {
      const snapshot = await this.read(id);
      if (this.lifecycle.inUse(id)) throw new ExternalAgentError('conversation_busy', 'Wait for the active external connection operation before disconnecting');
      if (snapshot.conversation.activeTurn || snapshot.turns.some((turn) => !ended(turn)) || this.inputAdmissions.get(id)?.size)
        throw new ExternalAgentError('turn_active', 'Stop active or queued turns before disconnecting');
      this.connectionControllers.get(id)?.abort(new ExternalAgentError('connection_cancelled', 'External connection preparation cancelled'));
      await this.connecting.get(id)?.catch(() => {});
      const live = this.connections.get(id);
      if (live) {
        if (snapshot.conversation.terminalHandoff && live.connection.backgroundTasks)
          throw new ExternalAgentError('turn_active', 'Wait for the Agent’s background work before moving this session to a terminal', 409);
        this.cancelInteractions(live);
        live.closing = true;
        await live.connection.close();
        for (const dispose of live.dispose) dispose();
        if (this.connections.get(id) === live) this.connections.delete(id);
      }
      if(this.deps.managed)await closeManagedExternalTransport(this.deps.managed(),snapshot.conversation,input=>this.command(input));
      this.connectionStates.set(id, { status: 'disconnected' });
      this.notify(id);
    });
  }
  async continueConversation(id: string) {
    await this.withLiveUse(id, async () => {
      const live = await this.connection(id);
      await this.command({ action: 'reconnected', id, sessionId: live.connection.sessionId });
      this.advance(id);
      this.notify(id, true);
    });
  }
  async authenticate(id: string, methodId: string) {
    if (this.lifecycle.current(id) || this.lifecycle.inUse(id) || this.lifecycle.activeTurns(id) || this.stopping)
      throw new ExternalAgentError('conversation_busy', 'Wait for active conversation work before authenticating');
    return this.lifecycle.transition(id, 'authenticate', async () => {
      const snapshot = await this.read(id);
      if (snapshot.conversation.activeTurn || snapshot.turns.some((turn) => turn.status === 'queued'))
        throw new ExternalAgentError('turn_active', 'Stop active or queued turns before authenticating');
      if (snapshot.conversation.harness !== 'acp')
        throw new ExternalAgentError('authentication_unsupported', 'Use this harness’s own sign-in command');
      const live = await this.connection(id, undefined, methodId);
      this.notify(id, true);
      return live.connection.capabilities;
    }).finally(() => this.advance(id));
  }
  private async connection(
    id: string,
    launch?: (Pick<ExternalAgentConfiguration, 'command' | 'args'> & {configurationIdentity?:string}),
    authMethodId?: string,
  ): Promise<Live> {
    const pendingTransition = this.lifecycle.current(id);
    if (pendingTransition?.kind === 'reclaim') await pendingTransition.done;
    const transition = this.lifecycle.current(id);
    if (this.stopping || (transition && (transition.kind !== 'authenticate' || authMethodId === undefined)))
      throw new ExternalAgentError('conversation_busy', 'This conversation is authenticating, disconnecting or being deleted');
    const pending = this.connecting.get(id);
    if (pending) {
      await pending;
      return this.connection(id, launch, authMethodId);
    }
    this.historyRefreshes.get(id)?.controller.abort();
    const controller = new AbortController();
    this.connectionControllers.set(id, controller);
    const opening = Promise.resolve()
      .then(async () => {
        const live = this.connections.get(id);
        if (live && !authMethodId && !live.closing && !live.failure && !live.peer.disconnected && !live.connection.failure && (!launch || live.launchKey === launchKey(launch))) return live;
        this.connectionStates.set(id, { status: 'preparing' });
        this.notify(id);
        if (live) {
          live.closing = true;
          await live.connection.close();
          for (const dispose of live.dispose) dispose();
          if (this.connections.get(id) === live) this.connections.delete(id);
        }
        controller.signal.throwIfAborted();
        return this.open(id, controller.signal, launch, authMethodId);
      })
      .catch(error => {
        this.connectionStates.set(id, {
          status: error instanceof ExternalAgentError && error.code === 'authentication_required' ? 'authentication_required'
            : controller.signal.aborted ? 'disconnected' : 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
        this.notify(id);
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
    const config = await this.configuration(configurationId);
    const launch = await this.programs.managedLaunch(config, harness, sessionId, signal);
    const managed = await this.installer.inspect(config);
    return { ...launch, ...(managed ? { programDirectory: managed.directory } : {}) };
  }
  private async executionSource(c: ExternalConversation, signal: AbortSignal) {
    if (c.executionSource?.resource_owner.kind === 'managed_host') throw new ExternalAgentError('remote_source_required','This attachment requires the target Host source owner');
    this.requirePlacement();
    let admittedSource:
      { workspaceId: string; executionWorkspaceId: string; canonicalRoot: string } | undefined;
    let executionCwd=c.cwd;
    if (c.parent && this.sources && this.deps.spawnAdmitted) {
      const child = (await this.children()).find(
        (child) => child.operation_id === c.parent!.operationId && child.conversation_id === c.id,
      );
      if (!child) throw new Error('The original external delegation is unavailable');
      const source = (child.handoff || child.project_source)
        ? await this.sources.prepare(child, signal)
        : { ...(await this.deps.resolveWorkspace(c.cwd)), cwd: c.cwd };
      if (source.cwd !== c.cwd && record(record(source).nativeSource).mode!=='native_workspace') throw new Error('The external conversation source changed');
      executionCwd=source.cwd;
      admittedSource = {
        workspaceId: source.workspaceId,
        executionWorkspaceId: text(record(source).executionWorkspaceId) || source.workspaceId,
        canonicalRoot: source.cwd,
      };
    } else if(c.nativeWorkspace){
      const owner=this.deps.kernel.nativeWorkspaces;if(!owner||!this.deps.spawnAdmitted)throw new Error('Native external workspace admission is unavailable');
      const entry=await owner.open(c.nativeWorkspace,signal),view=await owner.acquire(c.nativeWorkspace,entry.grant,signal);
      executionCwd=view.path;admittedSource={workspaceId:c.nativeWorkspace.workspace_id,executionWorkspaceId:c.nativeWorkspace.execution_workspace_id,canonicalRoot:view.path};
    }else await this.deps.resolveWorkspace(c.cwd);
    return { executionCwd, admittedSource };
  }
  private async open(
    id: string,
    signal: AbortSignal,
    frozenLaunch?: (Pick<ExternalAgentConfiguration, 'command' | 'args'> & {configurationIdentity?:string}),
    authMethodId?: string,
  ): Promise<Live> {
    if (this.stopping) throw new Error('External Agent service is stopping');
    const { conversation: c } = await this.read(id);
    if (c.terminalHandoff) await this.checkTerminalHandoff(c, c.terminalHandoff, signal);
    const prepared = await (async () => {
      if (c.executionSource?.resource_owner.kind === 'managed_host') {
        if (!this.deps.managed) throw new Error('Managed external Source transport is unavailable');
        if (this.deps.deployment?.profiles) await this.configuration(c.configurationId, c.executionSource.resource_owner);
        const remote = await openManagedExternalTransport(this.deps.managed(),c,input=>this.command(input),error=>this.deps.onError?.(id,error),signal, undefined,
          this.deps.deployment?.profiles ? configuration => { this.requireProfile(configuration); } : undefined);
        return {config:remote.launch.configuration, capabilityGeneration:null, launch:remote.launch, namespace:remote.launch.nativeNamespace,
          version:remote.launch.version,child:remote.child,executionCwd:remote.executionCwd,start:remote.start,close:remote.close,capture:remote.capture,files:remote.files,attachments:this.attachments ? remote.attachmentOwner(this.attachments) : undefined};
      }
      const config = await this.configuration(c.configurationId);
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
      return {config, capabilityGeneration, launch, version, child, executionCwd, namespace, start:async()=>{},close,capture:undefined,files,attachments:this.attachments};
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
              ? await connectClaude(peer, { command: launch.command, args: launch.args }, executionCwd, c.sessionId)
              : await connectAcp(peer, executionCwd, c.sessionId, { profile: getExternalAgentProfile(config.profileId ?? config.id), authMethodId, files: prepared.files });
      const agentVersion = version ?? connection.capabilities.protocol?.agentVersion;
      signal.throwIfAborted();
      await this.command({ action: 'bind', id, sessionId: connection.sessionId, ...(namespace ? { namespace } : {}) });
      if (namespace && c.sessionId && (config.harness === 'codex' || config.harness === 'claude')) {
        try {
          const nativeId = c.sessionId;
          const remote = c.executionSource?.resource_owner.kind === 'managed_host';
          await this.catchUpNativeHistory(c, namespace, nativeId, signal,
            config.harness === 'codex'
              ? (cursor, metadataOnly) => remote && !metadataOnly
                ? this.readOriginalHistory(c, namespace, nativeId, cursor, signal)
                : readCodexHistory(peer, nativeId, cursor, signal, metadataOnly ? 'notLoaded' : 'full',
                  remote ? undefined : filename => readObservedImage(filename, async () => true, signal))
              : async cursor => await peer.request('history/read', {
                nativeId, cwd: executionCwd, cursor,
              }, { signal }) as unknown as OriginalHistoryPage);
        } catch (error) {
          if (signal.aborted || peer.disconnected) throw error;
          if (!(error instanceof ExternalAgentError && error.code === 'native_history_unsupported'))
            this.deps.onError?.(id, new Error('Could not synchronize the original native session history'));
        }
      }
      if (this.stopping) throw new Error('External Agent service stopped during connection');
      const live: Live = { ...(prepared.capture?{capture:prepared.capture}:{}), ...(prepared.attachments ? {attachments:prepared.attachments} : {}), generation: randomUUID(), configuration: config, capabilityGeneration, ...(agentVersion ? { agentVersion } : {}),
        dispose: [], connection, events: createHarnessSessionEvents(connection), peer, interactions: new Map(), launchKey: launchKey(config) };
      await this.cacheCapabilities(live);
      signal.throwIfAborted();
      if (this.stopping) throw new Error('External Agent service stopped during connection');
      if (connection.failure) throw connection.failure;
      this.connections.set(id, live);
      this.authenticationRequired.delete(JSON.stringify(capabilityConfiguration(config)));
      this.connectionStates.set(id, { status: 'connected' });
      const retire = (error: Error) => {
        if (live.failure || live.closing) return;
        live.failure = error;
        this.connectionStates.set(id, { status: 'failed', error: error.message });
        // A fatal protocol/session failure also owns the process tree until it is joined.
        this.cancelInteractions(live, undefined, error);
        void connection.close().then(() => {
          for (const dispose of live.dispose) dispose();
          if (this.connections.get(id) === live) this.connections.delete(id);
          this.notify(id);
        }).catch((failure) => this.deps.onError?.(id, failure));
        this.notify(id);
      };
      live.dispose.push(peer.onExit(retire));
      if (connection.onFailure) live.dispose.push(connection.onFailure(retire));
      if (connection.onCapabilities) live.dispose.push(connection.onCapabilities(() => {
        if (this.connections.get(id) !== live) return;
        void this.cacheCapabilities(live);
        this.notify(id);
      }));
      if (connection.onContextUsage) live.dispose.push(connection.onContextUsage(() => {
        if (this.connections.get(id) === live) this.notify(id);
      }));
      if (connection.onActivity) {
        let previous = connection.nativeActivity;
        live.dispose.push(connection.onActivity(() => {
          if (this.connections.get(id) !== live) return;
          this.touchActivity(id);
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
      try {
        await peer.close();
      } catch (cleanup) {
        throw new AggregateError(
          [error, cleanup],
          'External Agent preparation failed and process exit is unconfirmed',
        );
      }
      if (signal.aborted) throw signal.reason;
      throw error;
    }
  }
  private refreshObservedHistory(c: ExternalConversation) {
    const { id, sessionId, nativeNamespace: namespace } = c;
    if (this.stopping || c.deleted || c.activeTurn || c.terminalHandoff || !sessionId || !namespace ||
        (c.harness !== 'codex' && c.harness !== 'claude') || this.connections.has(id) || this.connecting.has(id)) return;
    const previous = this.historyRefreshes.get(id);
    if (previous && !previous.controller.signal.aborted) return;
    const controller = new AbortController();
    const work = (previous?.work ?? Promise.resolve()).then(async () => {
      const signal = controller.signal;
      signal.throwIfAborted();
      const changed = await this.catchUpNativeHistory(c, namespace, sessionId, signal,
        cursor => this.readOriginalHistory(c, namespace, sessionId, cursor, signal));
      if (changed) this.notify(id);
    }).catch(error => {
      if (!controller.signal.aborted) this.deps.onError?.(id, error);
    }).finally(() => {
      if (this.historyRefreshes.get(id)?.controller === controller) this.historyRefreshes.delete(id);
    });
    this.historyRefreshes.set(id, { controller, work });
  }
  private async catchUpNativeHistory(c: ExternalConversation, namespace: string, sessionId: string, signal: AbortSignal,
    read: (cursor?: string, metadataOnly?: boolean) => Promise<OriginalHistoryPage>) {
    const head = await this.command<{ turnId: string; nativeId: string; status: ExternalTurn['status'] } | null>({
      action: 'native_history_head', id: c.id,
    }, signal);
    const reconcile = head?.status === 'interrupted' ? { turnId: head.turnId, nativeId: head.nativeId } : undefined;
    const anchorIndex = (turns: ExternalNativeHistoryTurn[]) =>
      turns.findIndex(turn => turn.nativeId === head?.nativeId);
    let revision = c.revision;
    const commit = async (page: OriginalHistoryPage) => {
      const anchor = anchorIndex(page.turns);
      const turns = anchor < 0 ? page.turns : page.turns.slice(reconcile ? anchor : anchor + 1);
      if (turns.length) {
        const result = await this.command<ExternalConversation>({
          action: 'sync_native_history', id: c.id, nativeHistory: { namespace, sessionId, turns, reconcile },
        }, signal);
        revision = result.revision;
      }
      if (anchor >= 0) revision = await this.refreshSavedImages({ ...c, revision }, page.turns.slice(0, anchor + 1), signal);
    };
    const newest = await read();
    if (head && anchorIndex(newest.turns) < 0) {
      // For a long gap, find the recorded turn using metadata first. Keep only
      // cursors between it and the recent page, then commit content in order.
      const pages = new Set<string>();
      let cursor = newest.nextCursor;
      while (cursor) {
        if (pages.has(cursor)) throw new Error('The native session repeated its history cursor');
        pages.add(cursor);
        const metadata = await read(cursor, true);
        if (anchorIndex(metadata.turns) >= 0) {
          const anchored = await read(cursor);
          if (anchorIndex(anchored.turns) < 0) throw new Error('The native session history changed during synchronization');
          await commit(anchored);
          pages.delete(cursor);
          for (const between of [...pages].reverse()) await commit(await read(between));
          break;
        }
        cursor = metadata.nextCursor;
      }
    }
    await commit(newest);
    return revision !== c.revision;
  }
  async send(id: string, key: string, input: ExternalInput, options: ExternalSendOptions = {}): Promise<ExternalTurn> {
    if (!options || typeof options !== 'object' || Array.isArray(options) ||
        Object.keys(options).some(key => !['mode', 'expectedTurnId'].includes(key)) ||
        (options.mode !== undefined && !['steer', 'next_turn'].includes(options.mode)) ||
        (options.expectedTurnId !== undefined && (typeof options.expectedTurnId !== 'string' || !options.expectedTurnId.trim())) ||
        (options.mode === 'steer' && !options.expectedTurnId) ||
        (options.mode !== 'steer' && options.expectedTurnId !== undefined))
      throw new ExternalAgentError('invalid_delivery', 'Select next turn, or supplement with the exact active turn identity');
    const delivery = options.mode === 'steer' ? { mode: 'steer', expectedTurnId: options.expectedTurnId } : undefined;
    const transition = this.lifecycle.current(id);
    if (transition?.kind === 'reclaim') await transition.done;
    if (this.lifecycle.current(id) || this.stopping) throw new ExternalAgentError('conversation_busy', 'This conversation is authenticating, disconnecting or being deleted');
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new ExternalAgentError('invalid_input', 'Invalid external Agent input');
    if (
      typeof input.text !== 'string' || Object.keys(input).some((key) => !['text', 'images', 'attachments', 'attachmentImageReferences', 'model', 'thinking', 'mode', 'config', 'permissionProfile', 'contentReferences', 'contentReferenceOccurrences'].includes(key)) ||
      (input.config !== undefined && (!input.config || typeof input.config !== 'object' || Array.isArray(input.config) || Object.values(input.config).some((v) => typeof v !== 'string'))) ||
      ['model', 'thinking', 'mode', 'permissionProfile'].some(
        (key) =>
          input[key as keyof ExternalInput] !== undefined &&
          typeof input[key as keyof ExternalInput] !== 'string',
      ) ||
      (input.images !== undefined &&
        (!Array.isArray(input.images) ||
          input.images.some(
            (i) =>
              !i ||
              typeof i.data !== 'string' ||
              !/^[A-Za-z0-9+/]*={0,2}$/.test(i.data) ||
              !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(i.mimeType),
          )))
    )
      throw new ExternalAgentError('invalid_input', 'Invalid external Agent input');
    const quoted = prepareQuoteSelections(input);
    input = { ...input, ...quoted.quotes, ...(quoted.images === undefined ? {} : { images: quoted.images }), ...(quoted.attachments.length ? { attachments: quoted.attachments } : {}) };
    parseAttachmentImageReferences(input.attachmentImageReferences);
    const selections = parseExternalAttachmentSelections(input.attachments);
    if (!input || typeof input.text !== 'string' || (!input.text.trim() && !input.images?.length && !selections?.length && !input.contentReferences?.length))
      throw new ExternalAgentError('empty_input', 'Enter a message');
    const snapshot = await this.read(id);
    if (input.permissionProfile !== undefined && snapshot.conversation.harness !== 'codex')
      throw new ExternalAgentError('invalid_input', 'Permission profiles apply to Codex conversations');
    const previous = snapshot.turns.find((turn) => turn.key === key);
    if (previous) {
      const { _launch: _frozen, _delivery, _attachmentSelections, attachments: frozenAttachments, ...saved } = await this.command<AcceptedExternalInput & { _launch?: unknown; _delivery?: unknown }>({
        action: 'input',
        id,
        turnId: previous.id,
        original: true,
      });
      const original = { ...saved, ...(_attachmentSelections !== undefined ? { attachments: _attachmentSelections } : frozenAttachments !== undefined ? { attachments: frozenAttachments } : {}) };
      if (original.contentReferences) original.contentReferences = original.contentReferences.map(({ attachmentRef: _prepared, ...reference }) => reference);
      if (!isDeepStrictEqual(original, input) || !isDeepStrictEqual(_delivery, delivery))
        throw new ExternalAgentError(
          'input_changed',
          'This request key already belongs to another input',
          409,
        );
      return previous;
    }
    if (delivery) {
      const live = this.connections.get(id);
      if (!live || !live.connection.capabilities.steering || !live.connection.steer)
        throw new ExternalAgentError('steering_unsupported', 'This connection cannot supplement the current turn; choose next turn instead');
      if (snapshot.conversation.activeTurn !== delivery.expectedTurnId)
        throw new ExternalAgentError('steering_target_ended', 'The selected execution ended; the input was not queued or resent', 409);
      if (input.model !== undefined || input.thinking !== undefined || input.mode !== undefined || input.permissionProfile !== undefined || Object.keys(input.config ?? {}).length)
        throw new ExternalAgentError('steering_options', 'Current-turn supplements keep the active model and settings; choose next turn to change them');
    }
    const config = await this.configuration(snapshot.conversation.configurationId,snapshot.conversation.executionSource?.resource_owner);
    if (!config.enabled)
      throw new ExternalAgentError('agent_disabled', 'Enable this external Agent before sending');
    if (config.harness !== snapshot.conversation.harness)
      throw new ExternalAgentError(
        'backend_changed',
        'This conversation uses another harness; start a new conversation for the new backend',
      );
    return this.withInputAdmission(id, async signal => {
      if (snapshot.conversation.deleted) throw new ExternalAgentError('conversation_deleted', 'This conversation no longer accepts input');
      const prepared = selections?.length ? await this.requireAttachments().prepareExternal(snapshot.conversation, key, selections, signal) : undefined;
      signal.throwIfAborted();
      const { attachments: _selectedAttachments, ...content } = input;
      const admitted = { ...content, ...quoted.bind(prepared ?? []), ...(selections ? { attachments: prepared ?? [], _attachmentSelections: selections } : {}), _launch: { command: config.command, args: config.args }, ...(delivery ? { _delivery: delivery } : {}) };
      const receipt = await this.command<ExternalTurn>({
        action: delivery ? 'steer_admit' : 'admit', id, key,
        ...(delivery ? { targetTurnId: delivery.expectedTurnId } : {}), input: admitted,
      });
      this.notify(id, true);
      if (delivery) return this.deliverSteering(snapshot.conversation, receipt, admitted, signal);
      this.advance(id);
      return receipt;
    });
  }
  private loadQueuedInput(id: string, turnId: string, signal?: AbortSignal) {
    return this.command<AcceptedExternalInput>({ action: 'queued_input', id, turnId }, signal);
  }
  async queuedInput(id: string, turnId: string, signal?: AbortSignal) {
    const input = await this.loadQueuedInput(id, turnId, signal);
    return { text: input.text, attachments: input.attachments ?? [] };
  }
  async editQueuedInput(id: string, turnId: string, revision: number, body: string, attachments?: string[], signal?: AbortSignal) {
    const original = await this.loadQueuedInput(id, turnId, signal);
    const input = { ...original, text: body };
    const occurrences = original.contentReferenceOccurrences;
    if (occurrences?.length && body !== original.text) {
      const old = original.text;
      let start = 0, oldEnd = old.length, newEnd = body.length;
      while (start < Math.min(oldEnd, newEnd) && old[start] === body[start]) start++;
      while (oldEnd > start && newEnd > start && old[oldEnd - 1] === body[newEnd - 1]) { oldEnd--; newEnd--; }
      const displacement = newEnd - oldEnd;
      input.contentReferenceOccurrences = occurrences.map(occurrence => {
        if (occurrence.end <= start) return occurrence;
        if (occurrence.start >= oldEnd) return { ...occurrence, start: occurrence.start + displacement, end: occurrence.end + displacement };
        throw new ExternalAgentError('queued_reference_changed', 'Edit around the original quoted references, or withdraw and send a new message', 409);
      });
    }
    if (attachments) {
      const refs = new Set(attachments);
      const retainedQuotes = (original.contentReferences ?? []).some(ref => ref.attachmentRef && !refs.has(ref.attachmentRef));
      const retainedImages = Object.keys(original.attachmentImageReferences ?? {}).some(ref => !refs.has(ref));
      if (retainedQuotes || retainedImages)
        throw new ExternalAgentError('queued_reference_changed', 'Keep the files referenced in the text, or withdraw and send a new message', 409);
      const existing = new Map((original.attachments ?? []).map(file => [file.ref, file]));
      const added = [...refs].filter(ref => !existing.has(ref));
      if (added.length) {
        const editKey = createHash('sha256').update(JSON.stringify([turnId, revision, added])).digest('hex');
        const conversation = await this.inspect(id, signal);
        const captured = await this.requireAttachments().prepareExternal(conversation, `queue-edit:${editKey}`, added.map(ref => ({ ref })), signal);
        for (const file of captured) existing.set(file.ref, file);
      }
      input.attachments = [...refs].map(ref => {
        const file = existing.get(ref);
        if (!file) throw new Error('The queued attachment could not be retained');
        return file;
      });
    }
    const result = await this.command<ExternalTurn>({ action: 'edit_queued_input', id, turnId, revision, input }, signal);
    this.notify(id, true);
    return result;
  }
  async withdrawQueuedInput(id: string, turnId: string, revision: number, signal?: AbortSignal) {
    const result = await this.command<ExternalTurn>({ action: 'withdraw_queued_input', id, turnId, revision }, signal);
    this.notify(id, true);
    this.advance(id);
    return result;
  }
  private async steerChildInput(child: ExternalChild, turn: ExternalTurn, signal: AbortSignal): Promise<boolean> {
    if (child.message_kind !== 'request' || turn.status !== 'queued' || turn.steering) return false;
    const id = child.conversation_id, live = this.connections.get(id);
    if (!live?.connection.capabilities.steering || !live.connection.steer) return false;
    const input = await this.command<AcceptedExternalInput & { _preferSteering?: boolean }>({ action: 'input', id, turnId: turn.id, original: true });
    if (input._preferSteering !== true) return false;
    const snapshot = await this.read(id), target = snapshot.conversation.activeTurn;
    if (!target || snapshot.conversation.needsReview) return false;
    signal.throwIfAborted();
    let receipt: ExternalTurn;
    try {
      receipt = await this.command<ExternalTurn>({ action: 'steer_prepare', id, turnId: turn.id, targetTurnId: target });
    } catch {
      // Definitive Catalog non-admission is still the original queue entry.
      // A lost command response may have committed: never turn it back to queued.
      const current = (await this.read(id)).turns.find(candidate => candidate.id === turn.id);
      if (current?.steering) return true;
      return false;
    }
    await this.withInputAdmission(id, active => this.deliverSteering(snapshot.conversation, receipt, input, active), signal);
    return true;
  }
  private async deliverSteering(conversation: ExternalConversation, receipt: ExternalTurn, input: AcceptedExternalInput & { senderThreadId?: string; task?: string }, signal: AbortSignal): Promise<ExternalTurn> {
    const id = conversation.id, targetTurnId = receipt.steering!.targetTurnId;
    const live = this.connections.get(id);
    let dispatched = false;
    const observe = async (state: string, error?: string, nativeId?: string) => {
      const result = await this.command<ExternalTurn>({ action: 'steer_receipt', id, turnId: receipt.id, state,
        ...(error ? { error } : {}), ...(nativeId ? { nativeId } : {}) });
      this.notify(id, true);
      this.advance(id);
      return result;
    };
    try {
      if (!live || !live.connection.capabilities.steering || !live.connection.steer)
        throw new HarnessSteeringRejected('The original connection no longer supports current-turn supplements');
      const harnessInput = await prepareHarnessInput(input, conversation, live.connection.capabilities, live.attachments ?? this.attachments, signal);
      signal.throwIfAborted();
      await this.command({ action: 'item', id, turnId: receipt.id, itemId: 'user', content: {
        id: `${receipt.id}:user`, turnId: receipt.id, kind: 'user', text: input.task ?? input.text,
        ...(input.senderThreadId ? { senderThreadId: input.senderThreadId } : {}),
        ...(input.images?.length ? { images: input.images } : {}),
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        ...(input.contentReferences === undefined ? {} : { contentReferences: input.contentReferences }),
        ...(input.contentReferenceOccurrences === undefined ? {} : { contentReferenceOccurrences: input.contentReferenceOccurrences }),
        ...(input.attachmentImageReferences === undefined ? {} : { attachmentImageReferences: input.attachmentImageReferences }),
      } });
      const target = (await this.read(id)).turns.find(turn => turn.id === targetTurnId);
      const native = await live.connection.steer(harnessInput, {
        inputId: receipt.id,
        ...(target?.nativeId ? { expectedNativeId: target.nativeId } : {}),
        beforeDispatch: async nativeId => {
          signal.throwIfAborted();
          if (this.connections.get(id) !== live || live.connection.failure)
            throw new HarnessSteeringRejected('The original external connection ended before supplement delivery');
          if (nativeId) await this.command({ action: 'native_turn', id, turnId: targetTurnId, nativeId });
          await this.command({ action: 'steer_dispatch', id, turnId: receipt.id });
          dispatched = true;
        },
      });
      if (native.inputId !== receipt.id) throw new Error('The native supplement receipt has a different input identity');
      return await observe(native.disposition, undefined, native.nativeId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // No fallback queue, cancellation of another input, or automatic retry.
      // Once the pipe may have received input, only an explicit negative native
      // receipt proves rejection. A persistence failure also leaves it unknown.
      return await observe(!dispatched || error instanceof HarnessSteeringRejected ? 'rejected' : 'unknown', message);
    }
  }
  private withInputAdmission<T>(id: string, action: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.lifecycle.current(id) || this.stopping) return Promise.reject(new ExternalAgentError('conversation_busy', 'This conversation is closing or authenticating'));
    const pending = this.inputAdmissions.get(id) ?? new Set();
    this.inputAdmissions.set(id, pending);
    const controller = new AbortController();
    const active = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const entry = { controller, work: Promise.resolve() as Promise<unknown> };
    const work = Promise.resolve().then(() => { active.throwIfAborted(); return action(active); }).finally(() => {
      pending.delete(entry);
      if (!pending.size && this.inputAdmissions.get(id) === pending) this.inputAdmissions.delete(id);
    });
    entry.work = work; pending.add(entry);
    return work;
  }
  private async drainInputAdmissions(id: string): Promise<void> {
    const pending = [...this.inputAdmissions.get(id) ?? []];
    for (const entry of pending) entry.controller.abort(new Error('The original conversation is closing'));
    await Promise.allSettled(pending.map(entry => entry.work));
  }
  private requireAttachments() {
    if (!this.attachments) throw new ExternalAgentError('attachments_unavailable', 'The original attachment owner is unavailable');
    return this.attachments;
  }
  async uploadAttachment(id: string, metadata: { key: string; filename: string; mimeType: string; byteLength: number }, chunks: AsyncIterable<Uint8Array>, signal?: AbortSignal) {
    return this.withInputAdmission(id, async active => {
      const snapshot = await this.read(id, undefined, active);
      if (snapshot.conversation.deleted) throw new ExternalAgentError('conversation_deleted', 'This conversation no longer accepts files');
      return this.requireAttachments().uploadExternal(snapshot.conversation, metadata, chunks, active);
    }, signal);
  }
  async readAttachment(id: string, ref: string, signal?: AbortSignal) {
    const snapshot = await this.read(id, undefined, signal);
    if (snapshot.conversation.deleted) throw new ExternalAgentError('conversation_deleted', 'This conversation was deleted');
    return this.requireAttachments().readExternal(snapshot.conversation, ref, signal);
  }
  private nextQueuedTurn(id: string) {
    return this.command<{ conversation: ExternalConversation; turn: ExternalTurn } | null>({ action: 'next_queued_turn', id });
  }
  private inspectTurn(id: string, turnId: string) {
    return this.command<ExternalTurn>({ action: 'inspect_turn', id, turnId });
  }
  private advance(id: string) {
    if (this.stopping || this.lifecycle.current(id)) return;
    this.lifecycle.wakeTurns(id, () => this.drain(id), () => this.notify(id));
  }
  private async drain(id: string) {
    while (!this.stopping) {
      const next = await this.nextQueuedTurn(id);
      if (!next || this.stopping || this.lifecycle.current(id)) return;
      const { conversation, turn } = next;
      await this.command({ action: 'begin', id, turnId: turn.id });
      this.notify(id);
      let live: Live | undefined;
      let dispatched = false;
      let includesArrangements = Boolean(turn.arrangementOccurrenceId);
      let usage: ExternalTurn['usage'];
      let execution: NonNullable<ExternalTurn['execution']> = {};
      let persistence = Promise.resolve();
      const changed = new Map<string, ExternalItem>();
      const visible = new Map<string, ExternalItem>();
      this.projectedItems.set(id, visible);
      const flush = () => {
        const items = [...changed.values()];
        changed.clear();
        persistence = persistence.then(async () => {
          for (const item of items)
            await this.command({ action: 'item', id, turnId: turn.id, itemId: item.id, content: item });
        });
        void persistence.catch(() => {});
        return persistence;
      };
      const publish = (item: Omit<ExternalItem, 'turnId'>) => {
        const value = { ...item, id: `${turn.id}:${item.id}`, turnId: turn.id };
        const previous = visible.get(value.id);
        let progress: ExternalObservationChange = { kind: 'item', item: value };
        if (
          previous &&
          (value.kind === 'assistant' || value.kind === 'reasoning') &&
          isDeepStrictEqual({ ...previous, text: '', complete: undefined }, { ...value, text: '', complete: undefined }) &&
          value.text.startsWith(previous.text)
        )
          progress = {
            kind: 'text_delta',
            id: value.id,
            turnId: turn.id,
            text: value.text.slice(previous.text.length),
            complete: value.complete,
          };
        else if (previous?.tool && value.tool &&
          isDeepStrictEqual({ ...previous, tool: undefined }, { ...value, tool: undefined }))
          for (const field of ['input', 'output'] as const) {
            const old = previous.tool[field],
              next = value.tool[field];
            if (
              typeof old === 'string' &&
              typeof next === 'string' &&
              next.startsWith(old) &&
              isDeepStrictEqual(
                { ...previous.tool, [field]: undefined },
                { ...value.tool, [field]: undefined },
              )
            ) {
              progress = {
                kind: 'tool_delta',
                id: value.id,
                turnId: turn.id,
                field,
                text: next.slice(old.length),
              };
              break;
            }
          }
        visible.set(value.id, value);
        changed.set(value.id, value);
        this.notify(id, false, progress);
        // Keep streaming in memory; persist real completed items and the last observed
        // snapshot on turn end/disconnect. Rewriting a growing body on every timer creates
        // quadratic temporary storage for long answers and file writes.
        if (!previous || item.complete || (item.tool && item.tool.status !== 'running')) void flush().catch(() => {});
      };
      try {
        const input = await this.command<
          AcceptedExternalInput & {
            task?: string;
            _arrangement?: boolean;
            _eventHistory?: unknown;
            _userInput?: boolean;
            senderThreadId?: string;
            senderBranchId?: string;
            _preferSteering?: boolean;
            messages?: Array<{ task: string; senderThreadId?: string; _arrangement?: boolean; attachments?: import('@varin/protocol').Attachment[] }>;
            _launch?: (Pick<ExternalAgentConfiguration, 'command' | 'args'> & {configurationIdentity?:string});
          }
        >({ action: 'input', id, turnId: turn.id });
        includesArrangements ||= Boolean(input.messages?.some(message => message._arrangement));
        for (const [index, message] of (input.messages ?? []).entries())
          publish({
            id: `inform:${index}`,
            kind: 'notice',
            text: message.task,
            ...(message.senderThreadId === undefined ? {} : { senderThreadId: message.senderThreadId }),
            ...(message.attachments?.length ? { attachments: message.attachments } : {}),
          });
        if (!turn.control) publish({
          id: 'user',
          kind: turn.arrangementOccurrenceId && !input._userInput ? 'notice' : 'user',
          text: input.task ?? input.text,
          ...(input.senderThreadId ? { senderThreadId: input.senderThreadId } : {}),
          ...(input.images?.length ? { images: input.images } : {}),
          ...(input.attachments?.length ? { attachments: input.attachments } : {}),
          ...(input.contentReferences === undefined ? {} : { contentReferences: input.contentReferences }),
          ...(input.contentReferenceOccurrences === undefined ? {} : { contentReferenceOccurrences: input.contentReferenceOccurrences }),
          ...(input.attachmentImageReferences === undefined ? {} : { attachmentImageReferences: input.attachmentImageReferences }),
        });
        await flush();
        if ((await this.inspectTurn(id, turn.id)).status === 'stopping')
          throw new Error('External Agent startup cancelled');
        live = await this.connection(id, turn.arrangementLaunch ?? input._launch);
        if ((await this.inspectTurn(id, turn.id)).status === 'stopping')
          throw new Error('External Agent startup cancelled');
        if (input.images?.length && !live.connection.capabilities.images)
          throw new ExternalAgentError('images_unsupported', 'This Agent does not accept image input');
        const { _launch: _launch, _arrangement: _arrangement, _eventHistory: _eventHistory, _userInput: _userInput, messages: _messages, task: _task, senderThreadId: _sender, senderBranchId: _senderBranch, _preferSteering: _steeringPreference, ...admitted } = input;
        const preparation = { turnId: turn.id, controller: new AbortController() };
        this.attachmentPreparations.set(id, preparation);
        let harnessInput: Awaited<ReturnType<typeof prepareHarnessInput>>;
        try {
          harnessInput = await prepareHarnessInput({ ...admitted, attachments: [...(input.messages ?? []).flatMap(message => message.attachments ?? []), ...(input.attachments ?? [])] }, conversation, live.connection.capabilities, live.attachments ?? this.attachments, preparation.controller.signal);
        } finally {
          if (this.attachmentPreparations.get(id) === preparation) this.attachmentPreparations.delete(id);
        }
        const generation = live.generation;
        const result = await observeHarnessInput(live.events, turn.id, { ...harnessInput, ...(turn.control ? { control: turn.control } : {}) }, {
          beforeDispatch: async () => {
            if (dispatched) throw new Error('This external input has already been dispatched');
            if (this.connections.get(id)?.generation !== generation || live!.connection.failure)
              throw new Error('The external connection changed before delivery');
            const current = await this.inspectTurn(id, turn.id);
            if (current?.status === 'stopping') throw new Error('External Agent startup cancelled');
            await this.command({ action: 'observe', id, turnId: turn.id, status: 'running' });
            dispatched = true;
          },
          started: (nativeId) => {
            // Serialize binding with body persistence so a fast final receipt cannot
            // overtake the original turn identity.
            persistence = persistence.then(() =>
              this.command<void>({ action: 'native_turn', id, turnId: turn.id, nativeId }),
            );
            void persistence.catch(() => {});
          },
          execution: (value) => {
            if (isDeepStrictEqual(execution, value)) return;
            execution = value;
            persistence = persistence.then(async () => {
              await this.command({ action: 'turn_execution', id, turnId: turn.id, execution: value });
              this.notify(id);
            });
            void persistence.catch(() => {});
          },
          item: publish,
          usage: (value) => {
            usage = value;
          },
          interaction: (request, signal) => new Promise<ExternalInteractionResponse>((resolve, reject) => {
            if (signal?.aborted || this.connections.get(id)?.generation !== generation) {
              resolve({ cancelled: true });
              return;
            }
            const publicId = `${generation}:${turn.id}:${randomUUID()}`;
            const abort = () => {
              const waiter = live!.interactions.get(publicId);
              if (!waiter) return;
              live!.interactions.delete(publicId);
              waiter.cleanup();
              waiter.resolve({ cancelled: true });
              // A native-withdrawn callback is no longer waiting for the user.
              // Catalog rejects this observation if stop/end already won.
              void this.command({ action: 'wait_user', id, turnId: turn.id, interactionId: publicId }).then(
                () => this.notify(id, true), () => this.notify(id),
              );
            };
            live!.interactions.set(publicId, {
              request: { ...request, id: publicId, turnId: turn.id }, resolve, reject,
              cleanup: () => signal?.removeEventListener('abort', abort),
            });
            signal?.addEventListener('abort', abort, { once: true });
            void this.command({ action: 'wait_user', id, turnId: turn.id, interactionId: publicId, kind: request.kind }).then(
              () => this.notify(id, true),
              () => abort(),
            );
          }),
        });
        await flush();
        const recorded = await this.command<ExternalTurn>({
          action: 'observe',
          id,
          turnId: turn.id,
          status: result.status,
          error: result.error,
          nativeId: result.nativeId,
          usage,
          contextUsage: live.connection.contextUsage,
        });
        this.confirmInterruptedTurn(id, recorded, live);
      } catch (error) {
        await flush().catch(() => {});
        const current = await this.inspectTurn(id, turn.id);
        const stoppedPreparation =
          !dispatched && current?.status === 'stopping' && !(error instanceof AggregateError);
        if (current && ended(current)) return;
        if (!dispatched && includesArrangements && !stoppedPreparation) {
          await this.command({ action: 'defer', id, turnId: turn.id, reason: error instanceof Error ? error.message : String(error) });
          return;
        }
        const recorded = await this.command<ExternalTurn>({
          action: 'observe',
          id,
          turnId: turn.id,
          status: stoppedPreparation ? 'cancelled' : dispatched ? 'interrupted' : 'failed',
          error: error instanceof Error ? error.message : String(error),
          contextUsage: dispatched ? live?.connection.contextUsage : undefined,
        });
        this.confirmInterruptedTurn(id, recorded, live);
        return;
      } finally {
        if (live) this.cancelInteractions(live, turn.id);
        this.projectedItems.delete(id);
        this.notify(id, true);
        this.maintenance?.();
      }
    }
  }
  private confirmInterruptedTurn(id: string, turn: ExternalTurn, live: Live | undefined) {
    if (!turn.settlementPending || !live) return;
    // Closing joins the exact original process (and checks its stop receipt on a
    // managed Host). A stream disconnect alone cannot settle the report.
    void live.connection.close().then(async () => {
      await this.command({ action: 'confirm_interrupted', id, turnId: turn.id });
      this.notify(id, true);
      this.maintenance?.();
    }).catch(error => this.deps.onError?.(id, error));
  }
  async stop(id: string, turnId: string, force = false) {
    const snapshot = await this.read(id);
    const turn = snapshot.turns.find((t) => t.id === turnId);
    if (!turn) throw new ExternalAgentError('turn_missing', 'External turn is unavailable');
    if (ended(turn)) return;
    if (turn.steering) throw new ExternalAgentError('steering_not_withdrawable', 'A delivered supplement cannot be withdrawn individually; stop its original execution instead');
    if (turn.status === 'queued' || turn.status === 'awaiting_input') {
      await this.command({ action: 'observe', id, turnId, status: 'cancelled' });
      this.notify(id);
      return;
    }
    const live = this.connections.get(id);
    if (!live && (this.connectionControllers.has(id) || turn.status === 'preparing')) {
      const controller = this.connectionControllers.get(id);
      await this.command({ action: 'observe', id, turnId, status: 'stopping' });
      const latest = await this.read(id);
      const active = latest.turns.find((candidate) => candidate.id === turnId);
      if (!active || ended(active)) return;
      const currentController = this.connectionControllers.get(id);
      if (latest.conversation.activeTurn !== turnId || (controller && currentController !== controller))
        throw new ExternalAgentError('turn_changed', 'The original external preparation is no longer active');
      currentController?.abort(new Error('External Agent startup was cancelled'));
      this.notify(id);
      return;
    }
    if (!live) throw new ExternalAgentError('not_connected', 'Reconnect before controlling this Agent');
    await this.command({ action: 'observe', id, turnId, status: 'stopping' });
    // Catalog observation is asynchronous. A completed old turn must never let
    // a late control request stop its successor on this reusable connection.
    const latest = await this.read(id);
    const active = latest.turns.find((candidate) => candidate.id === turnId);
    if (!active || ended(active)) return;
    if (latest.conversation.activeTurn !== turnId || this.connections.get(id) !== live)
      throw new ExternalAgentError('turn_changed', 'The original external turn is no longer active');
    const preparing = this.attachmentPreparations.get(id);
    if (preparing?.turnId === turnId) {
      preparing.controller.abort(new Error('External attachment preparation was cancelled'));
      this.notify(id);
      return;
    }
    this.cancelInteractions(live, turnId);
    if (force) {
      // Explicit termination joins the Rust-owned process tree. It does not claim that
      // already-performed effects were rolled back or that the interrupted input may replay.
      await live.connection.close();
      await this.lifecycle.activeTurns(id);
    } else await live.connection.stop();
    this.notify(id);
  }
  private cancelInteractions(live: Live, turnId?: string, error?: Error) {
    for (const [id, waiter] of live.interactions) {
      if (turnId && waiter.request.turnId !== turnId) continue;
      live.interactions.delete(id);
      waiter.cleanup();
      // Cancellation is a protocol response, not an abandoned permission callback.
      if (error && live.peer.disconnected) waiter.reject(error);
      else waiter.resolve({ cancelled: true });
    }
  }
  async respond(
    id: string,
    requestId: string,
    response: ExternalInteractionResponse,
  ) {
    const dictionary = (value: unknown): value is Record<string, unknown> =>
      Boolean(value && typeof value === 'object' && !Array.isArray(value));
    if (!dictionary(response) ||
      Object.keys(response).some((key) => !['optionId', 'answers', 'text', 'cancelled', 'values'].includes(key)) ||
      (response.optionId !== undefined && typeof response.optionId !== 'string') ||
      (response.text !== undefined && typeof response.text !== 'string') ||
      (response.cancelled !== undefined && typeof response.cancelled !== 'boolean') ||
      (response.answers !== undefined && (!dictionary(response.answers) || Object.values(response.answers).some((value) => !Array.isArray(value) || value.some((entry) => typeof entry !== 'string')))) ||
      (response.values !== undefined && (!dictionary(response.values) || Object.values(response.values).some((value) =>
        typeof value !== 'string' && typeof value !== 'boolean' &&
        !(typeof value === 'number' && Number.isFinite(value)) &&
        !(Array.isArray(value) && value.every((entry) => typeof entry === 'string'))))))
      throw new ExternalAgentError('invalid_answer', 'Invalid external Agent answer');
    const live = this.connections.get(id),
      waiter = live?.interactions.get(requestId);
    if (!live || !waiter)
      throw new ExternalAgentError('interaction_expired', 'This request has already ended');
    const current = (await this.read(id)).turns.find((t) => t.id === waiter.request.turnId);
    if (!current || current.status === 'stopping' || ended(current))
      throw new ExternalAgentError('interaction_expired', 'This turn is stopping or has ended');
    if (!response.cancelled && waiter.request.options.length && !waiter.request.options.some((v) => v.id === response.optionId))
      throw new ExternalAgentError('invalid_answer', 'Select an available answer');
    if (!response.cancelled && waiter.request.fields) {
      const values = response.values as ExternalInteractionResponse['values'];
      const field = waiter.request.fields.find((field) => !isExternalInteractionValueValid(field, values?.[field.id]));
      if (field || Object.keys(response.values ?? {}).some((id) => !waiter.request.fields!.some((field) => field.id === id)))
        throw new ExternalAgentError('invalid_answer', field ? `Invalid value for ${field.label}` : 'Unexpected answer field');
    }
    await this.command({
      action: 'wait_user',
      id,
      turnId: waiter.request.turnId,
      interactionId: requestId,
    });
    if (live.interactions.get(requestId) !== waiter)
      throw new ExternalAgentError('interaction_expired', 'This request has already ended');
    live.interactions.delete(requestId);
    waiter.cleanup();
    waiter.resolve(response);
    this.notify(id, true);
  }
  /** Original metadata includes tombstones for authorization and admission receipt lookup. */
  inspect(id: string, signal?: AbortSignal): Promise<ExternalConversation> {
    return this.command({ action: 'inspect', id }, signal);
  }
  async update(
    id: string,
    expectedRevision: number,
    patch: { title?: string; pinned?: boolean; archived?: boolean; deleted?: boolean },
    key?: string,
  ) {
    if (key !== undefined) {
      const receipt = await this.command<ExternalConversation | null>({ action: 'update_receipt', command: { action: 'update', id, key, expectedRevision, ...patch } });
      if (receipt !== null) {
        // A replay confirms the original metadata commit, but does not abandon its cleanup owner.
        if (patch.deleted) { await this.cleanupDeleted(); this.maintenance?.(); }
        return receipt;
      }
    }
    if (!patch.deleted) {
      const value = await this.command<ExternalConversation>({
        action: 'update',
        ...(key === undefined ? {} : { key }),
        id,
        expectedRevision,
        ...patch,
      });
      this.notify(id, true);
      return value;
    }
    return this.retireConversation(id, () => this.command<ExternalConversation>({
      action: 'update',
      ...(key === undefined ? {} : { key }),
      id,
      expectedRevision,
      ...patch,
    }), false);
  }
  async discardDraft(id: string): Promise<void> {
    await this.retireConversation(id, () => this.command<ExternalConversation>({ action: 'discard_draft', id }), true);
  }
  private async retireConversation(id: string, commit: () => Promise<ExternalConversation>, draftOnly: boolean) {
    if (this.lifecycle.current(id) || this.stopping) throw new ExternalAgentError('conversation_busy', 'This conversation is authenticating, disconnecting or being deleted');
    return this.lifecycle.transition(id, 'retire', async () => {
      if (draftOnly) {
        if (this.inputAdmissions.get(id)?.size) throw new ExternalAgentError('conversation_busy', 'Wait for the first input to be accepted before discarding this draft', 409);
        await this.connecting.get(id)?.catch(() => {});
      } else {
        await this.drainInputAdmissions(id);
        if ((await this.read(id)).conversation.activeTurn)
          throw new ExternalAgentError('turn_active', 'Stop this turn before deleting the conversation');
        await this.connecting.get(id);
      }
      // Confirm draft ownership in the Catalog before touching the transport.
      // A first input accepted by another owner must leave that transport intact.
      const discarded = draftOnly ? await commit() : undefined;
      const live = this.connections.get(id);
      await live?.connection.close();
      for (const dispose of live?.dispose ?? []) dispose();
      this.connections.delete(id);
      const value = discarded ?? await commit();
      this.notify(id, true);
      await this.cleanupDeleted();
      this.maintenance?.();
      return value;
    });
  }
  private cleanupDeleted(): Promise<void> {
    this.cleanupDirty = true;
    if (this.cleanupWork) return this.cleanupWork;
    const work = (async () => {
      while (this.cleanupDirty) {
        this.cleanupDirty = false;
        for (const c of await this.command<ExternalConversation[]>({ action: 'cleanup_list' })) {
          if(this.deps.managed)await closeManagedExternalTransport(this.deps.managed(),c,input=>this.command(input));
          const child = c.parent
            ? (await this.children()).find((v) => v.conversation_id === c.id)
            : undefined;
          if (child && record(child.source).kind === 'isolated') {
            if (!this.sources) throw new Error('External source owner is unavailable');
            await this.sources.remove(child);
          } else if (c.privateWorkspace && c.executionSource?.resource_owner.kind === 'managed_host') {
            const managed = this.deps.managed?.();
            if (!managed) throw new Error('Managed external Source transport is unavailable');
            const client = await managed.source(c.executionSource.resource_owner);
            await client.externalRemovePrivateSource({ coordinatorHostId: managed.coordinatorHostId, conversationId: c.id, source: c.executionSource });
          } else if (c.privateWorkspace && c.workspaceId) {
            const directory = path.resolve(c.cwd),
              container = path.resolve(this.deps.directory, 'workspaces');
            if (path.dirname(directory) !== container)
              throw new Error('Private conversation directory has changed');
            await removePrivateExternalWorkspace(this.deps.kernel, c.workspaceId, directory, c.id);
          }
          if (this.attachments) {
            await this.attachments.releaseExternal(c);
            await releaseExternalCaptures(this.deps.kernel, c.id);
          }
          await this.command({ action: 'cleaned', id: c.id });
        }
      }
      this.maintenance?.();
    })().finally(() => {
      if (this.cleanupWork === work) this.cleanupWork = undefined;
    });
    this.cleanupWork = work;
    return work;
  }
  async close() {
    this.stopping = true;
    for (const refresh of this.historyRefreshes.values()) refresh.controller.abort();
    await Promise.allSettled([...this.historyRefreshes.values()].map(refresh => refresh.work));
    await this.installer.close();
    await this.programs.close();
    clearInterval(this.idleTimer);
    await Promise.all([...this.inputAdmissions.keys()].map(id => this.drainInputAdmissions(id)));
    for (const preparation of this.attachmentPreparations.values()) preparation.controller.abort(new Error('Application Host is stopping'));
    this.removeChildrenListener?.();
    for (const task of this.childTasks.values()) task.controller.abort();
    for (const controller of this.terminalObservers.values()) controller.abort();
    for (const controller of this.connectionControllers.values())
      controller.abort(new Error('Application Host is stopping'));
    // Start native termination before joining tasks that may themselves be
    // waiting for an unresponsive cancel acknowledgement from those peers.
    const closing = Promise.allSettled(
      [...this.connections.values()].map((live) => live.connection.close()),
    );
    await Promise.allSettled([...this.connecting.values()]);
    await this.lifecycle.drain();
    if (this.sweeping) await this.sweeping;
    await Promise.allSettled([...this.cacheWrites]);
    const results = await closing;
    await Promise.allSettled([...this.childTasks.values()].map((task) => task.work));
    if (this.cleanupWork) await this.cleanupWork;
    for (const live of this.connections.values()) for (const dispose of live.dispose) dispose();
    this.connections.clear();
    const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    if (errors.length) throw new AggregateError(errors, 'External Agent shutdown did not complete');
  }
}
