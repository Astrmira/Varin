import { consumeManagedTerminalFrames, readJsonLines } from '@varin/application-client';
import type { NativeHistoryBatchEvent } from '../external-agents/native-sessions.js';
import { createHash, randomUUID } from "node:crypto";
import { threadSourceFailureMessage } from '@varin/application-client';
import type { StorageCleanupPreview, StorageCleanupReceipt, StorageDevice, StorageInventory, StorageScope } from '@varin/application-client';
import { SourceAdmissionError } from '../kernel/source-admission-error.js';
import type { KernelClient } from "../kernel/kernel-client.js";
import type { KernelRecordResult, SourceFailureCode } from "../kernel/protocol.generated.js";
import type { ExperimentCaller, ExperimentContext } from "../research/experiments.js";
import {
  ExperimentPreparationError,
  type BackendObservation,
  type BackendRemoteObject,
  type ExperimentBackend,
  type ResolvedExperimentBackend,
} from "../research/experiment-backend.js";
import { openExperimentInputTransfer } from "../research/experiment-workspace.js";
import type { ExternalResourceAuthority, ResourceAdmissionReconciliation, ResourceMachineRegistration, ResourceService } from "../research/resources.js";
import {
  MANAGED_REMOTE_PROTOCOL_VERSION,
  type ManagedRemoteAdmissionReceipt,
  type ManagedRemoteIdentity,
  type ManagedRemoteJobReceipt,
  type ManagedRemoteMaterialManifest,
  type ManagedRemoteMaterialProbe,
  type ManagedRemoteMaterialReceipt,
  type ManagedRemoteOutputReceipt,
  type ManagedRemoteReadReceipt,
  type ManagedHostSourceOwner,
  type ManagedSourceService,
  type ManagedSourceServiceRequest,
  type SourceServiceOperation,
  type SourceServiceResponse,
} from "./managed-remote-types.js";
import { decodeManagedProjectManagementResponse, decodeManagedSourceCancellation, decodeManagedSourceReceiptRelease, decodeManagedSourceResponse } from './managed-source-response.js';
import { consumeManagedProcessStream } from './managed-process-stream.js';
import { encodeManagedBinaryWrite } from './managed-binary-wire.js';
import { MANAGED_EXECUTION_PATH, managedExecutionEndpoint, managedSourcePath, managedSourceRoutes, managedSourceStreamRoutes, type ManagedSourceRoute, type ManagedSourceRouteMethod } from './managed-source-routes-contract.js';
import { createProviderLeaseOwner, isProviderResourceOwner, providerResourceOwner, retainProviderResponse, type ProviderLease, type ProviderResource, type ResourceProvider } from '../deployment/resource-provider.js';
import type { ComputerProviderHost } from '../computer/computer-service.js';

const TARGET_REFRESH_WORKSPACE = "__varin_managed_remote__";
const digest = (...values: string[]): string => createHash("sha256").update(values.join("\0")).digest("hex");
const managedEndpointUrl = (connection: Pick<ConfiguredHost, "apiUrl">, relativePath = ''): URL => {
  const base = new URL(connection.apiUrl);
  if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password) {
    throw new Error('Managed source endpoint must use a configured HTTP Host without URL credentials');
  }
  // A configured page's query/fragment never supplied managed-route authority.
  // Keep ignoring them instead of embedding them in durable Source identity.
  base.search = '';
  base.hash = '';
  base.pathname = `${base.pathname.replace(/\/+$/u, '')}/`;
  return new URL(`${MANAGED_EXECUTION_PATH.slice(1)}${relativePath}`, base);
};
/** Identity of the actual managed endpoint, including its configured mount.
 * Credentials stay in the configured Host owner.
 */
export const managedEndpointIdentity = (connection: Pick<ConfiguredHost, "apiUrl" | "provider">): string => (
  connection.provider?.owner.endpointIdentity ?? `sha256-${digest(managedEndpointUrl(connection).href)}`
);
const payloadOf = (record: KernelRecordResult): Record<string, unknown> => {
  try {
    const payload = JSON.parse(record.payloadJson) as unknown;
    return payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : {};
  } catch { return {}; }
};
const stringValue = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined;

export interface ConfiguredHost {
  id: string;
  label: string;
  apiUrl: string;
  clientToken?: string;
  requestHeaders: Record<string, string>;
  source: "desktop-host" | "ssh-instance" | "configured-host";
  provider?: { resourceId: string; generation: string; owner: ManagedHostSourceOwner; role: ProviderResource['role'] };
}

export interface ManagedTarget {
  machineId: string;
  hostId: string;
  connection: ConfiguredHost;
  identity: ManagedRemoteIdentity;
}

export interface ManagedStorageActions {
  inventory: { input: { scope: StorageScope }; result: StorageInventory };
  preview: { input: { scope: StorageScope }; result: StorageCleanupPreview };
  cleanup: { input: { previewId: string; candidateIds: string[] }; result: StorageCleanupReceipt };
}

type SourceClientMethod<Method> = Method extends (principal: infer _Principal, ...args: infer Args) => infer Result
  ? (...args: Args) => Result : never;
/** An authenticated connection to one frozen Host. No credential is included in source metadata. */
export type ManagedSourceClient = Omit<{ [Method in keyof ManagedSourceService]: SourceClientMethod<ManagedSourceService[Method]> }, 'service'> & {
  attachmentContent?(input: Omit<ManagedSourceServiceRequest, 'operation'> & { ref: string; rangeObject?: string }, signal?: AbortSignal): AsyncIterable<Uint8Array>;
  documents(path: string, method: 'GET' | 'POST', body?: unknown, signal?: AbortSignal): Promise<Response>;
  service<Operation extends SourceServiceOperation>(input: Omit<ManagedSourceServiceRequest, 'operation'> & { operation: Operation }, signal?: AbortSignal): Promise<SourceServiceResponse<Operation>>;
};
type ManagedTransportInit = RequestInit & { dispatcher?: never };
type ManagedTransportFetch = (input: string | URL, init?: ManagedTransportInit) => Promise<Response>;
type ManagedStreamInit = Omit<ManagedTransportInit, "body"> & { body?: RequestInit["body"] | AsyncIterable<Uint8Array> };

export interface ManagedRemoteTargetRegistryOptions {
  coordinatorHostId: string;
  kernel: KernelClient;
  resources: ResourceService;
  readSettings(): Promise<Record<string, unknown>>;
  fetch?: ManagedTransportFetch;
  provider?: ResourceProvider;
  providerLeases?: ReturnType<typeof createProviderLeaseOwner>;
  /**
   * A managed target that was unreachable (or never probed) answered an
   * identity probe again. Consumers re-attach — never resubmit — durable
   * remote jobs by re-running their reconcile for the listed workspaces.
   */
  onTargetReachable?(workspaceId: string, machineId: string): void;
  /** First authenticated Source connection, or recovery after its transport failed.
   * Source-only consumers do not register an Experiment workspace/machine. */
  onSourceReachable?(owner: ManagedHostSourceOwner): void;
  onError?: (error: Error) => void;
}

export class ManagedResponseError extends Error {
  constructor(message: string, readonly code: unknown, readonly status?: number, readonly details?: unknown, readonly retryable?: boolean,
    readonly admission?: 'not_started') { super(message); }
}

export class ManagedTargetClient {
  constructor(
    readonly target: ManagedTarget,
    private readonly fetchImpl: ManagedTransportFetch,
    private readonly useConnection?: (signal?: AbortSignal) => Promise<{ connection: ConfiguredHost; release(): void }>,
  ) {}

  private headers(connection: ConfiguredHost, extra: Record<string, string> = {}): Headers {
    const headers = new Headers(connection.requestHeaders);
    if (connection.clientToken) headers.set("Authorization", `Bearer ${connection.clientToken}`);
    for (const [name, value] of Object.entries(extra)) headers.set(name, value);
    headers.set('X-Varin-Managed-Target', this.target.hostId);
    // This is a Host-owned request, not a forwarded browser request. Match the
    // configured HTTPS ingress without weakening its browser Origin checks.
    const endpoint = new URL(connection.apiUrl);
    if (endpoint.protocol === "https:") headers.set("Origin", endpoint.origin);
    return headers;
  }

  async response(relativePath: string, init: ManagedStreamInit = {}, preserveErrorResponse = false): Promise<Response> {
    if (!this.useConnection) return this.exchange(this.target.connection, relativePath, init, preserveErrorResponse);
    const use = await this.useConnection(init.signal ?? undefined);
    try {
      const response = await this.exchange(use.connection, relativePath, init, preserveErrorResponse);
      return retainProviderResponse(response, use.release);
    } catch (error) { use.release(); throw error; }
  }

  private async exchange(connection: ConfiguredHost, relativePath: string, init: ManagedStreamInit, preserveErrorResponse: boolean): Promise<Response> {
    const url = managedEndpointUrl(connection, relativePath).toString();
    const { body, ...rest } = init;
    const asyncBody = body !== undefined && typeof (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator] === "function";
    const response = await this.fetchImpl(url, {
      ...rest,
      redirect: 'error',
      headers: this.headers(connection, Object.fromEntries(new Headers(init.headers).entries())),
      ...(body === undefined ? {} : { body: body as never }),
      ...(asyncBody ? { duplex: "half" as never } : {}),
    });
    const actualHost = response.headers.get("x-varin-managed-host");
    if (actualHost !== this.target.hostId) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Managed target identity changed for ${this.target.machineId}`);
    }
    if (!response.ok && !preserveErrorResponse) {
      const responseBody = await response.json().catch(() => null) as { error?: unknown; code?: unknown; reason?: unknown; details?: unknown; retryable?: unknown; admission?: unknown } | null;
      const message = responseBody && typeof responseBody === "object" && "error" in responseBody && typeof responseBody.error === "string"
        ? responseBody.error : `Managed target request failed (${response.status})`;
      throw new ManagedResponseError(message, responseBody?.code ?? responseBody?.reason, response.status, responseBody?.details,
        typeof responseBody?.retryable === 'boolean' ? responseBody.retryable : undefined,
        responseBody?.admission === 'not_started' ? responseBody.admission : undefined);
    }
    return response;
  }

  async request<Result>(relativePath: string, init: ManagedStreamInit = {}): Promise<Result> {
    return (await this.response(relativePath, init)).json() as Promise<Result>;
  }

  json<Result>(relativePath: string, body?: unknown, method = "POST", signal?: AbortSignal): Promise<Result> {
    return this.request(relativePath, {
      method,
      ...(signal ? { signal } : {}),
      headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  execution<Result>(endpoint: ReturnType<typeof managedExecutionEndpoint>, options: {
    body?: unknown; query?: URLSearchParams; signal?: AbortSignal | undefined;
  } = {}): Promise<Result> {
    const query = options.query?.toString();
    return this.json(query ? `${endpoint.path}?${query}` : endpoint.path, options.body, endpoint.method, options.signal);
  }
}

export const configuredHosts = (settings: Record<string, unknown>): ConfiguredHost[] => {
  const sshIds = new Set((Array.isArray(settings.desktopSshInstances) ? settings.desktopSshInstances : [])
    .flatMap((entry) => entry && typeof entry === "object" && stringValue((entry as Record<string, unknown>).id)
      ? [stringValue((entry as Record<string, unknown>).id)!] : []));
  return (Array.isArray(settings.desktopHosts) ? settings.desktopHosts : []).flatMap((entry): ConfiguredHost[] => {
    if (!entry || typeof entry !== "object") return [];
    const host = entry as Record<string, unknown>;
    const id = stringValue(host.id);
    const apiUrl = stringValue(host.apiUrl);
    if (!id || id === "local" || !apiUrl || !/^https?:\/\//i.test(apiUrl)) return [];
    const headers = host.requestHeaders && typeof host.requestHeaders === "object" && !Array.isArray(host.requestHeaders)
      ? Object.fromEntries(Object.entries(host.requestHeaders as Record<string, unknown>)
          .flatMap(([name, value]) => typeof value === "string" && name.toLowerCase() !== "authorization" ? [[name, value]] : []))
      : {};
    const clientToken = stringValue(host.clientToken);
    return [{
      id,
      label: stringValue(host.label) ?? id,
      apiUrl,
      ...(clientToken ? { clientToken } : {}),
      requestHeaders: headers,
      source: sshIds.has(id) ? "ssh-instance" : "configured-host",
    }];
  });
};

export function createManagedRemoteTargetRegistry(options: ManagedRemoteTargetRegistryOptions) {
  const fetchImpl = options.fetch ?? fetch;
  const peers = new Map<string, ManagedTarget>();
  const connectionKey = (connection: ConfiguredHost) => digest(managedEndpointUrl(connection).href, connection.clientToken ?? '', JSON.stringify(connection.requestHeaders));
  const targets = new Map<string, ManagedTarget>();
  /** machineId → workspaces whose callers resolved that machine's backend. */
  const workspaceBindings = new Map<string, Set<string>>();
  let refreshPromise: Promise<void> | null = null;
  const reachableSources = new Map<string, ManagedHostSourceOwner>();
  const sourceKey = (owner: ManagedHostSourceOwner) => JSON.stringify([owner.hostId, owner.connectionId, owner.endpointIdentity]);
  const sourceReached = (owner: ManagedHostSourceOwner) => {
    const key = sourceKey(owner);
    if (reachableSources.has(key)) return;
    // Set before notifying: recovery itself resolves the same original Source.
    reachableSources.set(key, owner);
    try { options.onSourceReachable?.(owner); } catch (error) { report(error); }
  };
  const report = (error: unknown) => options.onError?.(error instanceof Error ? error : new Error(String(error)));
  const provider = options.provider;
  const providerLeases = provider ? options.providerLeases ?? createProviderLeaseOwner(provider, report) : undefined;
  const providerBindings = new Map<string, () => void>();
  const describeProvider = async (signal?: AbortSignal, role: ProviderResource['role'] = 'resources') => {
    if (!provider) return [];
    return (await provider.describe(signal)).filter(resource => resource.role === role &&
      (role === 'resources' ? resource.capabilities.includes('sources') : role === 'browser' ? Boolean(resource.browserId)
        : role === 'computer' && Boolean(resource.desktopId) && resource.capabilities.includes('computer')))
      .map(resource => ({ resource, resourceOwner: providerResourceOwner(provider.id, resource), label: resource.label, capabilities: resource.capabilities }));
  };
  const providerEntryFor = async (owner: ManagedHostSourceOwner, role: 'resources' | 'browser', signal?: AbortSignal) => {
    const entry = (await describeProvider(signal, role)).find(candidate => candidate.resourceOwner.connectionId === owner.connectionId);
    if (!entry || entry.resourceOwner.hostId !== owner.hostId || entry.resourceOwner.endpointIdentity !== owner.endpointIdentity) {
      throw new Error('The original provider resource is unavailable');
    }
    return entry;
  };
  /** Keep a multi-request preparation on the same generation until its durable binding takes over. */
  const withSourceUse = async <T>(owner: import('@varin/protocol').SourceResourceOwner, work: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
    if (!providerLeases || owner.kind !== 'managed_host' || !isProviderResourceOwner(owner)) return work();
    const entry = await providerEntryFor(owner, 'resources', signal);
    const use = await providerLeases.acquire(entry.resource.id, signal);
    try { return await work(); } finally { use.release(); }
  };
  const providerConnection = (resource: ProviderResource, lease: ProviderLease): ConfiguredHost => {
    const owner = providerResourceOwner(provider!.id, resource);
    return { id: owner.connectionId, label: resource.label, source: 'configured-host', apiUrl: lease.endpoint,
      clientToken: lease.bearer, requestHeaders: {}, provider: { resourceId: resource.id, generation: lease.generation, owner, role: resource.role } };
  };

  const probe = async (connection: ConfiguredHost, signal?: AbortSignal): Promise<ManagedTarget> => {
    peers.delete(connection.id);
    const headers = new Headers(connection.requestHeaders);
    headers.set("Accept", "application/json");
    const endpoint = new URL(connection.apiUrl);
    if (endpoint.protocol === "https:") headers.set("Origin", endpoint.origin);
    if (connection.clientToken) headers.set("Authorization", `Bearer ${connection.clientToken}`);
    const response = await (connection.provider ? fetch : fetchImpl)(managedEndpointUrl(connection, '/identity'), {
      headers,
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    });
    const identity = await response.json().catch(() => null) as ManagedRemoteIdentity | { error?: string } | null;
    if (!response.ok || !identity || !("hostId" in identity) || typeof identity.hostId !== "string") {
      throw new ManagedResponseError(identity && "error" in identity && typeof identity.error === "string" ? identity.error : `Target probe failed (${response.status})`, 'target-probe-failed', response.ok ? 502 : response.status);
    }
    if (identity.protocolVersion !== MANAGED_REMOTE_PROTOCOL_VERSION) throw new Error(`Unsupported managed target protocol ${String(identity.protocolVersion)}`);
    if (response.headers.get("x-varin-managed-host") !== identity.hostId) throw new Error("Managed target identity receipt is inconsistent");
    if (connection.provider && (identity.hostId !== connection.provider.owner.hostId || identity.role !== connection.provider.role || !identity.requestHostIdentity)) {
      throw new Error('Resource provider endpoint does not identify its declared Node');
    }
    if (identity.hostId === options.coordinatorHostId) throw new Error("Configured target resolves to this coordinator Host");
    const target: ManagedTarget = {
      machineId: `managed:${identity.hostId}`,
      hostId: identity.hostId,
      connection,
      identity,
    };
    peers.set(connection.id, target);
    return target;
  };

  const acquireConnection = async (target: ManagedTarget, signal?: AbortSignal) => {
    const placement = target.connection.provider!;
    const use = await providerLeases!.acquire(placement.resourceId, signal);
    try {
      const current = use.lease;
      if (current.generation !== placement.generation || current.endpoint !== target.connection.apiUrl) {
        throw new Error('The original provider instance ended');
      }
      return { connection: { ...target.connection, clientToken: current.bearer }, release: use.release };
    } catch (error) { use.release(); throw error; }
  };
  const makeClient = (target: ManagedTarget, request: ManagedTransportFetch = fetchImpl) => {
    const placement = target.connection.provider;
    if (!placement) return new ManagedTargetClient(target, request);
    return new ManagedTargetClient(target, fetch, signal => acquireConnection(target, signal));
  };

  const registrationFor = (target: ManagedTarget): ResourceMachineRegistration => ({
    machineId: target.machineId,
    kind: "managed-remote",
    label: target.connection.label,
    backend: "managed-remote",
    state: target.identity.machine.state === "available" ? "available" : "degraded",
    ...(target.identity.machine.capacity ? { capacity: target.identity.machine.capacity } : {}),
    // These remain target authority facts. Missing observations clear earlier values,
    // and the coordinator never subtracts its own reserve from a remote budget.
    system: target.identity.machine.system ?? null,
    budget: target.identity.machine.budget ?? null,
    connection: { status: "connected", detail: `authenticated ${target.connection.source} connection` },
    target: {
      hostId: target.hostId,
      connectionId: target.connection.id,
      source: target.connection.source,
      capabilities: [...target.identity.capabilities],
      coordinatorHostId: options.coordinatorHostId,
      acceptedJobsSurviveClientDisconnect: true,
      unassignedWorkRequiresCoordinator: true,
    },
  });

  const refresh = async (workspaceId: string): Promise<void> => {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      const configured = configuredHosts(await options.readSettings());
      const seenConnections = new Set(configured.map((entry) => entry.id));
      const durableManaged = (await options.resources.listMachines(workspaceId))
        .filter((machine) => machine.kind === "managed-remote" && machine.target);
      const probed = await Promise.allSettled(configured.map(connection => probe(connection)));
      const next = new Map<string, ManagedTarget>();
      const probedByConnection = new Map<string, ManagedTarget>();
      const failedByConnection = new Map<string, string>();
      for (let index = 0; index < probed.length; index += 1) {
        const result = probed[index]!;
        const connection = configured[index]!;
        if (result.status === "fulfilled") {
          const target = result.value;
          probedByConnection.set(connection.id, target);
          if (target.identity.role === 'browser' || target.identity.role === 'computer') continue;
          if (!next.has(target.machineId)) next.set(target.machineId, target);
        } else {
          failedByConnection.set(connection.id, result.reason instanceof Error ? result.reason.message : "target probe failed");
          const prior = [...targets.values()].find((entry) => entry.connection.id === connection.id);
          if (prior) {
            await options.resources.registerMachine(workspaceId, {
              ...registrationFor(prior), state: "offline",
              connection: { status: "offline", detail: result.reason instanceof Error ? result.reason.message : "target probe failed" },
            }).catch(report);
          }
          report(result.reason);
        }
      }
      for (const target of next.values()) {
        await options.resources.registerMachine(workspaceId, registrationFor(target));
      }
      for (const prior of durableManaged) {
        if (next.has(prior.machineId) || !prior.target) continue;
        const currentConnection = probedByConnection.get(prior.target.connectionId);
        const identityChanged = currentConnection && currentConnection.hostId !== prior.target.hostId;
        const detail = failedByConnection.get(prior.target.connectionId)
          ?? (identityChanged ? "trusted connection now identifies a different Host" : undefined)
          ?? (!seenConnections.has(prior.target.connectionId) ? "trusted connection was removed" : "managed target is unreachable");
        await options.resources.registerMachine(workspaceId, {
          machineId: prior.machineId,
          kind: "managed-remote",
          ...(prior.label ? { label: prior.label } : {}),
          backend: "managed-remote",
          state: "offline",
          ...(prior.capacity ? { capacity: prior.capacity } : {}),
          connection: { status: "offline", detail },
          target: prior.target,
        }).catch(report);
      }
      const reachable = [...next.keys()].filter((machineId) => !targets.has(machineId));
      targets.clear();
      for (const [machineId, target] of next) targets.set(machineId, target);
      // Re-attach, never resubmit: a reconnected target resolves the same
      // backend identity, so the owning service reconciles its durable jobs.
      for (const machineId of reachable) {
        for (const workspaceId of workspaceBindings.get(machineId) ?? []) {
          try { options.onTargetReachable?.(workspaceId, machineId); } catch (error) { report(error); }
        }
      }
    })().finally(() => { refreshPromise = null; });
    return refreshPromise;
  };

  const targetFor = async (workspaceId: string, machineId: string): Promise<ManagedTarget | null> => {
    await refresh(workspaceId);
    return targets.get(machineId) ?? null;
  };

  const sourceTargets = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const connections = configuredHosts(await options.readSettings());
    const provided = describeProvider(signal);
    const [results, providerTargets] = await Promise.all([Promise.allSettled(connections.map(async connection => {
      const endpointIdentity = managedEndpointIdentity(connection);
      const target = await probe(connection, signal).catch(error => {
        if (!signal?.aborted) for (const [key, owner] of reachableSources) {
          if (owner.connectionId === connection.id && owner.endpointIdentity === endpointIdentity) reachableSources.delete(key);
        }
        throw error;
      });
      if (!target.identity.capabilities.includes('sources')) throw new Error('Managed source resources are unavailable on this Host');
      const resourceOwner = { kind: 'managed_host' as const, hostId: target.hostId, connectionId: connection.id, endpointIdentity };
      sourceReached(resourceOwner);
      return { resourceOwner, label: connection.label, capabilities: [...target.identity.capabilities] };
    })), provided]);
    signal?.throwIfAborted();
    return {
      targets: [...providerTargets.map(({ resource: _resource, ...target }) => target), ...results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])],
      unavailable: results.flatMap((result, index) => result.status === 'rejected'
        ? [{ connectionId: connections[index]!.id, label: connections[index]!.label, message: 'The configured Host source is unavailable' }] : []),
    };
  };

  const describeSourceTargets = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const [connections, provided] = await Promise.all([options.readSettings().then(configuredHosts), describeProvider(signal)]);
    signal?.throwIfAborted();
    const targets = provided.map(({ resource: _resource, ...target }) => target), unavailable = [];
    for (const connection of connections) {
      const observed = peers.get(connection.id);
      if (!observed || connectionKey(observed.connection) !== connectionKey(connection) || !observed.identity.capabilities.includes('sources')) {
        unavailable.push({ connectionId: connection.id, label: connection.label, message: 'Configured Host source has not been observed as available' });
        continue;
      }
      targets.push({ resourceOwner: { kind: 'managed_host' as const, hostId: observed.hostId, connectionId: connection.id,
        endpointIdentity: managedEndpointIdentity(connection) }, label: connection.label, capabilities: [...observed.identity.capabilities] });
    }
    return { targets, unavailable };
  };

  /** Browser discovery uses the same configured peer authority, without
   * requiring a file Source or registering an Experiment machine. */
  const browserTargets = async (signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const connections = configuredHosts(await options.readSettings());
    const results = await Promise.allSettled(connections.map(async connection => {
      const target = await probe(connection, signal);
      return { resourceOwner: { kind: 'managed_host' as const, hostId: target.hostId,
        connectionId: connection.id, endpointIdentity: managedEndpointIdentity(connection) }, label: connection.label };
    }));
    signal?.throwIfAborted();
    return { targets: results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []),
      unavailable: results.flatMap((result, index) => result.status === 'rejected'
        ? [{ connectionId: connections[index]!.id, label: connections[index]!.label }] : []) };
  };

  /** Provider discovery consumes inventory only. Even a status request cannot acquire a browser. */
  const providerBrowsers = async (signal?: AbortSignal) => {
    const entries = await describeProvider(signal, 'browser');
    const results = await Promise.allSettled(entries.map(entry => provider!.status(entry.resource.id, signal)));
    signal?.throwIfAborted();
    return entries.map((entry, index) => {
      const status = results[index]!;
      return { ...entry, status: status.status === 'fulfilled' ? status.value : undefined };
    });
  };

  const providerComputers = async (withStatus = false): Promise<ComputerProviderHost[]> => {
    const entries = await describeProvider(undefined, 'computer');
    return Promise.all(entries.map(async ({ resource, resourceOwner }) => {
      const status = withStatus ? await provider!.status(resource.id).catch(() => undefined) : undefined;
      return {
        id: resourceOwner.connectionId, label: resource.label, expectedHostId: resourceOwner.hostId, desktopId: resource.desktopId!,
        platform: resource.platform ?? 'linux',
        ...(status ? { state: status.state } : {}),
        async acquire(signal?: AbortSignal) {
          const use = await providerLeases!.acquire(resource.id, signal);
          const connection = providerConnection(resource, use.lease);
          return { connection, endpoint: use.lease.endpoint, generation: use.lease.generation, release: use.release };
        },
      };
    }));
  };

  const forwardTarget = async (owner: ManagedHostSourceOwner, signal?: AbortSignal, providerRole: 'resources' | 'browser' = 'resources'): Promise<ManagedTarget> => {
    signal?.throwIfAborted();
    if (provider && isProviderResourceOwner(owner)) {
      const entry = await providerEntryFor(owner, providerRole, signal);
      const use = await providerLeases!.acquire(entry.resource.id, signal);
      try {
        const connection = providerConnection(entry.resource, use.lease);
        const prior = peers.get(owner.connectionId);
        return prior?.connection.provider?.generation === use.lease.generation && prior.connection.provider.role === providerRole
          && prior.connection.apiUrl === connection.apiUrl
          ? { ...prior, connection } : await probe(connection, signal);
      } finally { use.release(); }
    }
    const connection = configuredHosts(await options.readSettings()).find(entry => entry.id === owner.connectionId);
    if (!connection || managedEndpointIdentity(connection) !== owner.endpointIdentity) {
      throw new Error('The original managed source connection is unavailable');
    }
    // A machine may have multiple configured connections. Never substitute the
    // registry's preferred machine connection for this Source's actual endpoint.
    const cached = peers.get(connection.id);
    // Peers that check the target before dispatch can reuse discovery across
    // requests. Older Hosts still need the original preflight handshake.
    const target = cached?.identity.requestHostIdentity && connectionKey(cached.connection) === connectionKey(connection)
      ? { ...cached, connection } : await probe(connection, signal);
    if (target.hostId !== owner.hostId) throw new Error('The original managed source Host identity changed');
    return target;
  };

  /** Select only a configured connection; forwarding does not require a file workspace. */
  const selectForwardTarget = async (targetId: string, signal?: AbortSignal): Promise<ManagedTarget> => {
    signal?.throwIfAborted();
    const configured = configuredHosts(await options.readSettings());
    const direct = configured.find(connection => connection.id === targetId);
    if (direct) { managedEndpointIdentity(direct); return probe(direct, signal); }
    const results = await Promise.allSettled(configured.map(async connection => { managedEndpointIdentity(connection); return probe(connection, signal); }));
    signal?.throwIfAborted();
    const selected = results.find((result): result is PromiseFulfilledResult<ManagedTarget> =>
      result.status === 'fulfilled' && result.value.machineId === targetId);
    if (!selected) throw new Error('The configured service target is unavailable');
    return selected.value;
  };

  /** Independent resource inspection: never registers an Experiment or changes
   * the Agent Catalog. Credentials and endpoint resolution stay with this owner. */
  const storageTargets = async (signal?: AbortSignal): Promise<StorageDevice[]> => {
    const connections = configuredHosts(await options.readSettings());
    return Promise.all(connections.map(async connection => {
      try {
        const target = await probe(connection, signal);
        return { id: `connection:${connection.id}`, name: connection.label, current: false,
          state: target.identity.capabilities.includes('storage') ? 'ready' as const : 'unsupported' as const,
          target: { id: `connection:${connection.id}`, hostId: target.hostId, endpointIdentity: managedEndpointIdentity(connection) } };
      } catch (error) {
        signal?.throwIfAborted();
        const unsupported = (error instanceof ManagedResponseError && [404, 501].includes(error.status ?? 0))
          || (error instanceof Error && error.message.startsWith('Unsupported managed target protocol'));
        return { id: `connection:${connection.id}`, name: connection.label, current: false,
          state: error instanceof ManagedResponseError && [401, 403].includes(error.status ?? 0) ? 'restricted' as const : unsupported ? 'unsupported' as const : 'offline' as const };
      }
    }));
  };
  const storage = async <Action extends keyof ManagedStorageActions>(owner: ManagedHostSourceOwner, action: Action, input: ManagedStorageActions[Action]['input'], signal?: AbortSignal): Promise<ManagedStorageActions[Action]['result']> => {
    const target = await forwardTarget(owner, signal);
    if (!target.identity.capabilities.includes('storage')) throw new ManagedResponseError('This Host does not provide storage management', 'storage-unsupported', 501);
    const client = makeClient(target);
    return client.json<ManagedStorageActions[Action]['result']>(`/storage/${action}`, input, 'POST', action === 'cleanup' ? undefined : signal);
  };

  const sourceTarget = async (owner: ManagedHostSourceOwner, signal?: AbortSignal): Promise<ManagedTarget> => {
    try {
      const target = await forwardTarget(owner, signal);
      if (!target.identity.capabilities.includes('sources')) throw new Error('Managed source resources are unavailable on this Host');
      sourceReached(owner);
      return target;
    } catch (error) {
      if (!signal?.aborted) {
        reachableSources.delete(sourceKey(owner));
        peers.delete(owner.connectionId);
      }
      throw error;
    }
  };

  const source = async (owner: ManagedHostSourceOwner, signal?: AbortSignal): Promise<ManagedSourceClient> => {
    const selected = await sourceTarget(owner, signal);
    const target = { ...selected, connection: { ...selected.connection, requestHeaders: { ...selected.connection.requestHeaders } } };
    const client = makeClient(target, async (url, init) => {
      try { return await fetchImpl(url, { ...init, redirect: 'error' }); }
      catch (error) {
        if (!init?.signal?.aborted) { reachableSources.delete(sourceKey(owner)); peers.delete(owner.connectionId); }
        throw error;
      }
    });
    const request = async <Method extends ManagedSourceRouteMethod>(method: Method, input: Parameters<ManagedSourceService[Method]>[1], signal?: AbortSignal): Promise<Awaited<ReturnType<ManagedSourceService[Method]>>> => {
      if (input.coordinatorHostId !== options.coordinatorHostId) throw new Error('Managed source request belongs to another coordinator');
      type Result = Awaited<ReturnType<ManagedSourceService[Method]>>;
      const route = managedSourcePath(method);
      const contract: ManagedSourceRoute = managedSourceRoutes[method];
      const serviceRequest = method === 'service' ? input as ManagedSourceServiceRequest : undefined;
      const operation = serviceRequest?.operation;
      let response: Promise<Result>;
      if (operation?.kind === 'binary_write') {
        if (target.identity.capabilities.includes('binary-write-stream')) {
          response = client.request<Result>(route, { method: 'POST', ...encodeManagedBinaryWrite(serviceRequest!, operation), ...(signal ? { signal } : {}) });
        } else {
          const { bytes, ...legacy } = operation;
          response = client.json<Result>(route, { ...serviceRequest, operation: bytes
            ? { ...legacy, bytesBase64: Buffer.from(bytes).toString('base64') } : legacy }, 'POST', signal);
        }
      } else response = client.json<Result>(route, input, 'POST', signal);
      let result = await response.catch(error => {
        if (error instanceof ManagedResponseError && typeof error.code === 'string' && threadSourceFailureMessage(error.code)) {
          throw new SourceAdmissionError(error.code as SourceFailureCode, { cause: error });
        }
        throw error;
      });
      if (contract.response !== 'any' && (!result || typeof result !== 'object' || Array.isArray(result))) throw new Error('Managed source response is unconfirmed');
      if (method === 'projectManagement') result = decodeManagedProjectManagementResponse((input as Parameters<ManagedSourceService['projectManagement']>[1]).command.action, result, (input as Parameters<ManagedSourceService['projectManagement']>[1]).command.input) as typeof result;
      if (method === 'cancelService') decodeManagedSourceCancellation(input as Parameters<ManagedSourceService['cancelService']>[1], result);
      if (method === 'releaseReceipt') decodeManagedSourceReceiptRelease(input as Parameters<ManagedSourceService['releaseReceipt']>[1], result);
      return result;
    };
    const placement = target.connection.provider;
    const bindingKey = (authorityId: string) => JSON.stringify([owner.connectionId, placement?.generation, authorityId]);
    const retainBinding = (authorityId: string, release: () => void) => {
      const key = bindingKey(authorityId);
      if (providerBindings.has(key)) release();
      else providerBindings.set(key, release);
    };
    const settleBinding = (result: unknown) => {
      if (!placement || !result || typeof result !== 'object' || !('phase' in result) || !('authorityId' in result)
        || typeof result.authorityId !== 'string' || result.phase !== 'retired' && result.phase !== 'revoked') return;
      const key = bindingKey(result.authorityId);
      providerBindings.get(key)?.();
      providerBindings.delete(key);
    };
    const sourceResponse = (
      name: 'attachmentContent' | 'terminalStream' | 'processSubscribe' | 'workspaceAsset' | 'externalNativeHistoryBatch' | 'externalNativeHistoryAdvance',
      input: { coordinatorHostId: string }, signal?: AbortSignal,
    ) => {
      if (input.coordinatorHostId !== options.coordinatorHostId) throw new Error('Managed stream belongs to another coordinator');
      const route = managedSourceStreamRoutes[name];
      return client.response(route.path, {
        method: route.method, body: JSON.stringify(input), ...(signal ? { signal } : {}),
        headers: { 'Content-Type': 'application/json', ...('accept' in route ? { Accept: route.accept } : {}) },
      }, name === 'workspaceAsset');
    };
    return {
      ...(target.identity.capabilities.includes('attachment-stream') ? {
        attachmentContent: async function* (input: Omit<ManagedSourceServiceRequest, 'operation'> & { ref: string; rangeObject?: string }, signal?: AbortSignal) {
          const response = await sourceResponse('attachmentContent', input, signal);
          if (!response.body) throw new Error('Attachment response has no content stream');
          const reader = response.body.getReader();
          try {
            for (;;) { const chunk = await reader.read(); if (chunk.done) break; yield chunk.value; }
          } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        },
      } : {}),
      attachmentBegin: async (input, signal) => {
        const result = await request('attachmentBegin', input, signal);
        if (result.retained !== true || typeof result.complete !== 'boolean') throw new Error('Managed attachment retention is unconfirmed');
        return result;
      },
      attachmentPath: async (input, signal) => {
        const result = await request('attachmentPath', input, signal);
        if (typeof result.viewId !== 'string' || !result.viewId || typeof result.path !== 'string' || !result.path
          || result.kernelEpoch !== input.resourceEpoch || result.readOnly !== true) throw new Error('Managed attachment path is unconfirmed');
        return result;
      },
      attachmentPut: async (input, body, signal) => {
        if (input.coordinatorHostId !== options.coordinatorHostId) throw new Error('Managed attachment belongs to another coordinator');
        const route = managedSourceStreamRoutes.attachmentPut;
        const path = route.path.replace(':objectHash', encodeURIComponent(input.objectHash));
        const result = await client.request<import('../kernel/protocol.generated.js').KernelPutBlobResult>(path, {
          method: route.method, body, ...(signal ? { signal } : {}), headers: { 'Content-Type': 'application/octet-stream',
            'x-varin-coordinator-host': input.coordinatorHostId, 'x-varin-source-authority': input.authorityId,
            'x-varin-source-epoch': input.resourceEpoch, 'x-varin-attachment-operation': input.operationId,
            'x-varin-attachment-ref': input.ref, 'x-varin-attachment-content': input.contentHash, 'x-varin-object-length': String(input.byteLength) },
        }).catch(error => {
          if (error instanceof ManagedResponseError && typeof error.code === 'string' && threadSourceFailureMessage(error.code))
            throw new SourceAdmissionError(error.code as SourceFailureCode, { cause: error });
          throw error;
        });
        if (result.hash !== input.objectHash || !Number.isSafeInteger(result.byteLength) || result.byteLength < 0
          || !input.objectHash.startsWith('ranges-') && result.byteLength !== input.byteLength)
          throw new Error('Managed attachment object receipt changed identity');
        return result;
      },
      recovery: (input, signal) => request('recovery', input, signal),
      externalCapture:(input,signal)=>request('externalCapture',input,signal),
      projectManagement: (input, signal) => request('projectManagement', input, signal),
      externalProjectSource: (input, signal) => request('externalProjectSource', input, signal),
      externalSettings: (input, signal) => request('externalSettings', input, signal),
      externalNativeSessions: (input, signal) => request('externalNativeSessions', input, signal),
      async externalNativeHistoryBatch(input, report, signal) {
        const response = await sourceResponse('externalNativeHistoryBatch', input, signal);
        if (!response.body || response.headers.get('content-type')?.split(';')[0] !== 'application/x-ndjson')
          throw new Error('The execution device does not offer batch session history');
        for await (const event of readJsonLines<NativeHistoryBatchEvent>(response.body, signal)) {
          if (event.kind === 'done') return;
          if (await report(event.update) === false) return;
          if (('history' in event.update || 'error' in event.update) && event.update.index + 1 < input.reads.length) {
            const advance = { coordinatorHostId: input.coordinatorHostId, batchId: input.batchId, index: event.update.index };
            await sourceResponse('externalNativeHistoryAdvance', advance, signal);
          }
        }
        throw new Error('The execution device disconnected before returning all sessions');
      },
      externalTerminal: (input, signal) => request('externalTerminal', input, signal),
      externalFile: (input, signal) => request('externalFile', input, signal),
      externalConfigure: (input, signal) => request('externalConfigure', input, signal),
      externalInstallations: (input, signal) => request('externalInstallations', input, signal),
      externalInstallationLog: (input, signal) => request('externalInstallationLog', input, signal),
      externalDetect: (input, signal) => request('externalDetect', input, signal),
      externalInspect: (input, signal) => request('externalInspect', input, signal),
      externalPrepare: (input, signal) => request('externalPrepare', input, signal),
      externalRemovePrivateSource: (input, signal) => request('externalRemovePrivateSource', input, signal),
      terminal:(input,signal)=>request('terminal',input,signal),
      terminalStream: async (input, emit, signal) => consumeManagedTerminalFrames(await sourceResponse('terminalStream', input, signal), emit, signal),
      externalBinding: (input, signal) => request('externalBinding', input, signal),
      externalSpawn: (input, signal) => request('externalSpawn', input, signal),
      async externalControl(input, signal) {
        const receipt = await request('externalControl', input, signal);
        if (placement && input.release && receipt.executorStopped && receipt.outputReleased
          && receipt.transportId === input.transportId && receipt.processId === input.processId && receipt.conversationId === input.conversationId) {
          receipt.authorities.forEach(settleBinding);
        }
        return receipt;
      },
      scriptControl: (input, signal) => request('scriptControl', input, signal),
      scriptBinding: (input, signal) => request('scriptBinding', input, signal),
      scriptSpawn: (input, signal) => request('scriptSpawn', input, signal),
      processAccess: (input, signal) => request('processAccess', input, signal),
      processControl: input => request('processControl', input),
      processWrite: input => request('processWrite', input),
      processResize: input => request('processResize', input),
      processSubscribe: async (input, observer, signal) => {
        const response = await sourceResponse('processSubscribe', input, signal);
        return consumeManagedProcessStream(response, input, observer, input => request('processControl', input));
      },
      capabilities: (input, signal) => request('capabilities', input, signal),
      handoff: (input, signal) => request('handoff', input, signal),
      integrationReceipt: (input, signal) => request('integrationReceipt', input, signal),
      fileReceipt: (input, signal) => request('fileReceipt', input, signal),
      codeExchange: (input, signal) => request('codeExchange', input, signal),
      resolve: (input, signal) => request('resolve', input, signal),
      files: (input, signal) => request('files', input, signal),
      workspace: (input, signal) => request('workspace', input, signal),
      documents: (path, method, body, signal) => client.response(`/documents/${path}`, { method, headers: { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal ? { signal } : {}) }),
      workspaceAsset: (input, signal) => sourceResponse('workspaceAsset', input, signal),
      workspaceUpload: async (input, body, signal) => {
        if (input.coordinatorHostId !== options.coordinatorHostId) throw new Error('File upload belongs to another coordinator');
        const route = managedSourceStreamRoutes.workspaceUpload;
        return client.request(route.path, { method: route.method, body,
          headers: { 'Content-Type': 'application/octet-stream', 'x-varin-file-upload': encodeURIComponent(JSON.stringify(input)) }, ...(signal ? { signal } : {}) });
      },
      skills: (input, signal) => request('skills', input, signal),
      prepare: (input, signal) => request('prepare', input, signal),
      async bind(input, signal) {
        if (!placement) return request('bind', input, signal);
        const use = await acquireConnection(target, signal);
        try {
          const binding = await request('bind', input, signal);
          if (!binding.authorityId) throw new Error('Provider source returned no authority identity');
          retainBinding(binding.authorityId, use.release);
          return binding;
        } catch (error) { use.release(); throw error; }
      },
      authorize: (input, signal) => request('authorize', input, signal),
      execute: (input, signal) => request('execute', input, signal),
      service: async (input, signal) => {
        signal?.throwIfAborted();
        let cancellation: Promise<Awaited<ReturnType<ManagedSourceService['cancelService']>>> | undefined;
        const cancel = () => {
          cancellation ??= request('cancelService', { coordinatorHostId: input.coordinatorHostId,
            authorityId: input.authorityId, resourceEpoch: input.resourceEpoch, requestId: input.requestId });
          // Observe rejection immediately; the original call reports it below.
          void cancellation.catch(() => undefined);
        };
        signal?.addEventListener('abort', cancel, { once: true });
        if (signal?.aborted) cancel();
        try {
          // Explicit cancellation has an independent control request. A lost
          // HTTP response never substitutes for the target's drain evidence.
          const result = await request('service', input);
          // A completed original effect receipt wins over a late cancellation
          // response or loss of the independent control connection.
          if (cancellation) await cancellation.catch(() => undefined);
          return decodeManagedSourceResponse(input.operation, result);
        } catch (error) {
          if (cancellation) {
            const receipt = await cancellation;
            if (receipt.status !== 'unknown') throw signal?.reason ?? new DOMException('Source service cancelled', 'AbortError');
          }
          throw error;
        } finally { signal?.removeEventListener('abort', cancel); }
      },
      fileObservation: (input, signal) => request('fileObservation', input, signal),
      inspectReadScope: (input, signal) => request('inspectReadScope', input, signal),
      async closeReadScope(input, signal) {
        const result = await request('closeReadScope', input, signal);
        if (placement && result.closed) result.authorities.forEach(settleBinding);
        return result;
      },
      cancelService: (input, signal) => request('cancelService', input, signal),
      observe: (input, signal) => request('observe', input, signal),
      releaseReceipt: (input, signal) => request('releaseReceipt', input, signal),
      cancel: (input, signal) => request('cancel', input, signal),
      async release(input, signal) {
        const result = await request('release', input, signal);
        settleBinding(result);
        return result;
      },
      inspectScope: (input, signal) => request('inspectScope', input, signal),
      async releaseScope(input, signal) {
        const result = await request('releaseScope', input, signal);
        if (placement && result && typeof result === 'object' && 'released' in result && Array.isArray(result.released)) result.released.forEach(settleBinding);
        return result;
      },
    };
  };
  const routedShellId = (machineId: string, processId: string): string => (
    `mrsh:${Buffer.from(JSON.stringify({ machineId, processId })).toString("base64url")}`
  );
  const parseShellId = (id: string): { machineId: string; processId: string } | null => {
    if (!id.startsWith("mrsh:")) return null;
    try {
      const value = JSON.parse(Buffer.from(id.slice(5), "base64url").toString("utf8")) as Record<string, unknown>;
      return typeof value.machineId === "string" && typeof value.processId === "string"
        ? { machineId: value.machineId, processId: value.processId }
        : null;
    } catch { return null; }
  };

  const scopeTargets = async (scopeId: string, machineId?: string): Promise<string[]> => {
    const grant = await options.kernel.issueGrant({ grantId: `remote-scope:${randomUUID()}`, owningWorkspace: scopeId,
      executionWorkspace: scopeId, capabilities: ["storage.read", "storage.write", "storage.maintenance"], pathScopes: [""] });
    const scoped = options.kernel.scoped(grant);
    try {
      if (machineId) {
        const recordId = `managed.shell.target:${machineId}`;
        if (!await scoped.getRecord(scopeId, recordId)) {
          try {
            await scoped.putRecord({ operationId: randomUUID(), workspaceId: scopeId,
              recordId, recordType: "managed.shell.target", state: "used",
              payloadJson: JSON.stringify({ id: machineId, machineId }), ownerIds: [], references: [] });
          } catch (error) {
            const concurrent = await scoped.getRecord(scopeId, recordId);
            if (!concurrent || payloadOf(concurrent).machineId !== machineId) throw error;
          }
        }
      }
      const ids: string[] = [];
      let cursor: number | undefined;
      do {
        const page = await scoped.listRecords({ workspaceId: scopeId, recordType: "managed.shell.target", pageSize: 100,
          ...(cursor === undefined ? {} : { cursor }) });
        for (const record of page.records) {
          const id = stringValue(payloadOf(record).machineId);
          if (!id) throw new Error("Malformed managed shell target record");
          ids.push(id);
        }
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      return ids;
    } finally { await options.kernel.revokeGrant(grant.grantId); }
  };

  const setScopeSleeping = async (scopeId: string, sleeping: boolean): Promise<void> => {
    const results = await Promise.allSettled((await scopeTargets(scopeId)).map(async (machineId) => {
      const target = await targetFor(scopeId, machineId);
      if (!target) throw new Error(`Managed target ${machineId} is unavailable`);
      await new ManagedTargetClient(target, fetchImpl).execution(managedExecutionEndpoint('setShellScopeSleeping', {}), {
        body: { coordinatorHostId: options.coordinatorHostId, scopeId, sleeping },
      });
    }));
    const failed = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed.length) throw new Error(failed.map((result) => String(result.reason)).join("\n"));
  };

  // The caller has already stopped the scope. Release its ownership receipts, not the machines.
  const releaseScope = async (scopeId: string): Promise<void> => {
    const ids = await scopeTargets(scopeId);
    const grant = await options.kernel.issueGrant({ grantId: `remote-release:${randomUUID()}`,
      owningWorkspace: scopeId, executionWorkspace: scopeId, capabilities: ['storage.maintenance'], pathScopes: [] });
    try {
      const scoped = options.kernel.scoped(grant);
      for (const id of ids) await scoped.releaseRecord(randomUUID(), scopeId, `managed.shell.target:${id}`);
    } finally { await options.kernel.revokeGrant(grant.grantId); }
  };

  const ownersForMachine = async (machineId: string): Promise<string[]> => {
    const grantId = `remote-owners:${randomUUID()}`;
    const grant = await options.kernel.issueGrant({ grantId, owningWorkspace: null, executionWorkspace: null,
      capabilities: ["storage.read", "storage.maintenance"], pathScopes: [] });
    try {
      const owners = new Set<string>();
      for (const recordType of ["managed.shell.target", "experiment.attempt"]) {
        const { workspaceIds } = await options.kernel.recordWorkspaces({ recordType }, grant);
        for (const scopeId of workspaceIds) {
          const ownerGrantId = `remote-owner:${randomUUID()}`;
          const ownerGrant = await options.kernel.issueGrant({ grantId: ownerGrantId, owningWorkspace: scopeId, executionWorkspace: scopeId,
            capabilities: ["storage.read"], pathScopes: [] });
          try {
            let cursor: number | undefined;
            do {
              const page = await options.kernel.scoped(ownerGrant).listRecords({ workspaceId: scopeId, recordType,
                ...(cursor === undefined ? {} : { cursor }) });
              for (const record of page.records) {
                if (payloadOf(record).machineId === machineId
                  && (recordType === "managed.shell.target" || !["completed", "failed", "cancelled", "lost"].includes(record.state))) owners.add(scopeId);
              }
              cursor = page.nextCursor ?? undefined;
            } while (cursor !== undefined);
          } finally { await options.kernel.revokeGrant(ownerGrantId); }
        }
      }
      return [...owners];
    } finally { await options.kernel.revokeGrant(grantId); }
  };

  const shellExec = async (workspaceId: string, machineId: string, input: { toolCallId: string; command: string; cwd?: string; waitMs: number; ownerScopeId?: string }, signal?: AbortSignal) => {
    const target = await targetFor(workspaceId, machineId);
    if (!target) throw new Error(`Managed target ${machineId} is unavailable`);
    const client = new ManagedTargetClient(target, fetchImpl);
    if (input.ownerScopeId) await scopeTargets(input.ownerScopeId, machineId);
    const result = await client.execution<import("@varin/protocol").ShellExecResult>(managedExecutionEndpoint('shellExec', {}), {
      body: { coordinatorHostId: options.coordinatorHostId, ...input }, signal,
    });
    if (result.kind === "spawn-failed") return result;
    const executionId = result.executionId ? routedShellId(machineId, result.executionId) : undefined;
    const id = "id" in result ? routedShellId(machineId, result.id) : undefined;
    return {
      ...result,
      ...(id ? { id } : {}),
      ...(executionId ? { executionId } : {}),
    };
  };

  const shellRead = async (workspaceId: string, id: string, offset?: number, length?: number, waitMs?: number, signal?: AbortSignal) => {
    const route = parseShellId(id);
    if (!route) return null;
    if (!targets.has(route.machineId)) await refresh(workspaceId);
    const target = targets.get(route.machineId);
    if (!target) throw new Error(`Managed target ${route.machineId} is unavailable`);
    const client = new ManagedTargetClient(target, fetchImpl);
    const query = new URLSearchParams();
    if (offset !== undefined) query.set("offset", String(offset));
    if (length !== undefined) query.set("length", String(length));
    if (waitMs !== undefined) query.set("waitMs", String(waitMs));
    const endpoint = managedExecutionEndpoint('shellRead', { coordinatorHostId: options.coordinatorHostId, processId: route.processId });
    const result = await client.execution<import("@varin/protocol").ShellReadResult>(endpoint, { query, signal });
    return {
      ...result,
      ...(result.executionId ? { executionId: routedShellId(route.machineId, result.executionId) } : {}),
      ...(result.shellId ? { shellId: routedShellId(route.machineId, result.shellId) } : {}),
    };
  };

  const shellWrite = async (workspaceId: string, id: string, inputText: string) => {
    const route = parseShellId(id);
    if (!route) return null;
    if (!targets.has(route.machineId)) await refresh(workspaceId);
    const target = targets.get(route.machineId);
    if (!target) throw new Error(`Managed target ${route.machineId} is unavailable`);
    const endpoint = managedExecutionEndpoint('shellWrite', { coordinatorHostId: options.coordinatorHostId, processId: route.processId });
    return new ManagedTargetClient(target, fetchImpl).execution<{ accepted: boolean }>(endpoint, { body: { text: inputText } });
  };

  const shellKill = async (workspaceId: string, id: string) => {
    const route = parseShellId(id);
    if (!route) return null;
    if (!targets.has(route.machineId)) await refresh(workspaceId);
    const target = targets.get(route.machineId);
    if (!target) throw new Error(`Managed target ${route.machineId} is unavailable`);
    const endpoint = managedExecutionEndpoint('shellKill', { coordinatorHostId: options.coordinatorHostId, processId: route.processId });
    return new ManagedTargetClient(target, fetchImpl).execution<{ killed: boolean }>(endpoint);
  };

  const externalAuthority = async (machineId: string, machine: KernelRecordResult): Promise<ExternalResourceAuthority | null> => {
    if (payloadOf(machine).backend !== "managed-remote") return null;
    if (!targets.has(machineId)) await refresh(TARGET_REFRESH_WORKSPACE);
    const target = targets.get(machineId);
    if (!target) return null;
    const client = new ManagedTargetClient(target, fetchImpl);
    return {
      authorityId: target.hostId,
      admit: async (input) => client.json<ManagedRemoteAdmissionReceipt>("/resources/admit", {
        coordinatorHostId: options.coordinatorHostId,
        workspaceId: input.workspaceId,
        machineId: input.machineId,
        attemptId: input.attemptId,
        resources: input.resources,
      }),
      reconcileAdmission: async (input) => client.json<ResourceAdmissionReconciliation>("/resources/observe", {
        coordinatorHostId: options.coordinatorHostId,
        workspaceId: input.workspaceId,
        machineId: input.machineId,
        attemptId: input.attemptId,
        resources: input.resources,
      }),
      release: async (input) => {
        await client.json("/resources/release", {
          coordinatorHostId: options.coordinatorHostId,
          workspaceId: input.workspaceId,
          machineId: input.machineId,
          attemptId: input.attemptId ?? "unknown",
          resources: {},
          commitmentId: input.commitmentId,
          reason: input.reason,
        });
      },
    };
  };

  const resolveBackend = async (
    _ctx: ExperimentContext,
    machineId: string,
    machine: KernelRecordResult | null,
    caller: ExperimentCaller,
  ): Promise<ResolvedExperimentBackend | null> => {
    if (!machine || payloadOf(machine).backend !== "managed-remote") return null;
    // Bind before probing. If the target is offline on the first resolution,
    // a later successful refresh still knows which durable workspace to
    // reconcile. Reconnect recovery only inspects existing job identities.
    const bound = workspaceBindings.get(machineId) ?? new Set<string>();
    bound.add(caller.workspaceId);
    workspaceBindings.set(machineId, bound);
    const target = await targetFor(caller.workspaceId, machineId);
    if (!target) return null;
    const client = new ManagedTargetClient(target, fetchImpl);
    const jobEndpoint = (name: 'inspectJob' | 'readJob' | 'killJob' | 'releaseJob' | 'collectOutput', backendJobId: string) =>
      managedExecutionEndpoint(name, { coordinatorHostId: options.coordinatorHostId, backendJobId });
    const backend: ExperimentBackend = {
      backend: "managed-remote",
      controls: ["cancel", "attach", "collect"],
      async spawn(site, request) {
        const receipt = await client.execution<ManagedRemoteJobReceipt>(managedExecutionEndpoint('submitJob', {}), { body: {
          coordinatorHostId: options.coordinatorHostId,
          sourceWorkspaceId: site.workspaceId,
          attemptId: request.attemptId,
          backendJobId: request.backendJobId,
          materialId: String((site.transport as { materialId: string }).materialId),
          cwd: request.cwd,
          command: request.command,
          args: request.args,
          env: request.env,
          resources: request.resources,
          ...(request.gpuAllocation ? { gpuAllocation: request.gpuAllocation } : {}),
        } });
        return {
          handle: {
            backendJobId: receipt.backendJobId,
            ...(receipt.kernelEpoch ? { kernelEpoch: receipt.kernelEpoch } : {}),
            ...(receipt.pid !== undefined ? { pid: receipt.pid } : {}),
            executionRootId: receipt.executionRootId,
            executionCanonicalRoot: receipt.executionCanonicalRoot,
            executionCwd: receipt.executionCwd,
          },
          observation: receipt.observation,
        };
      },
      inspect: (_site, backendJobId) => client.execution<BackendObservation>(jobEndpoint('inspectJob', backendJobId)),
      read: (_site, backendJobId, cursor) => client.execution<ManagedRemoteReadReceipt>(jobEndpoint('readJob', backendJobId), {
        query: new URLSearchParams({ cursor: String(cursor) }),
      }),
      async kill(_site, backendJobId) { await client.execution(jobEndpoint('killJob', backendJobId)); },
      async release(_site, backendJobId) { await client.execution(jobEndpoint('releaseJob', backendJobId)); },
      async collectFile(_site, relativePath, backendJobId): Promise<BackendRemoteObject> {
        return client.execution<ManagedRemoteOutputReceipt>(jobEndpoint('collectOutput', backendJobId), { body: { path: relativePath } });
      },
      async readCollectedObject(_site, outputId, offset, length) {
        const page = await client.execution<{ bytesBase64: string; nextOffset: number; eof: boolean }>(
          managedExecutionEndpoint('readOutput', { outputId }),
          { query: new URLSearchParams({ offset: String(offset), length: String(length) }) },
        );
        return { bytes: Buffer.from(page.bytesBase64, "base64"), nextOffset: page.nextOffset, eof: page.eof };
      },
    };
    return {
      backend,
      site: {
        workspaceId: caller.workspaceId,
        rootId: "",
        canonicalRoot: "",
        machineId,
        transport: { targetHostId: target.hostId },
      },
      reconcilePreparation: async ({ input }) => {
        const transfer = await openExperimentInputTransfer(options.kernel, caller, input);
        try {
          const probe = await client.json<ManagedRemoteMaterialProbe>("/materials/probe", {
            coordinatorHostId: options.coordinatorHostId, materialId: transfer.materialId,
            entries: transfer.entries, ...(transfer.cwd ? { cwd: transfer.cwd } : {}),
          });
          // Absence of the ready record cannot rule out an in-flight remote commit.
          return probe.ready && probe.rootId && probe.canonicalRoot ? "drained" : "unknown";
        } finally { await transfer.close(); }
      },
      prepare: async ({ attemptId, input, signal }) => {
        let transfer: Awaited<ReturnType<typeof openExperimentInputTransfer>> | undefined;
        let commitDispatched = false;
        try {
          signal?.throwIfAborted();
          transfer = await openExperimentInputTransfer(options.kernel, caller, input, signal ? { signal } : {});
          const manifest: ManagedRemoteMaterialManifest = {
            coordinatorHostId: options.coordinatorHostId,
            materialId: transfer.materialId,
            entries: transfer.entries,
            ...(transfer.cwd ? { cwd: transfer.cwd } : {}),
          };
          const probeReceipt = await client.json<ManagedRemoteMaterialProbe>("/materials/probe", manifest, undefined, signal);
          for (const object of probeReceipt.missingObjects) {
            signal?.throwIfAborted();
            if (object.objectHash.startsWith('ranges-')) {
              if (!transfer.readVersionPage) throw new Error('Original source cannot transfer immutable file versions');
              const { copyRangeContent } = await import('../kernel/file-content-transfer.js');
              const sourceTransfer = transfer;
              await copyRangeContent({
                async putBlobStream(body, input, requestSignal) {
                  if (!input.expectedHash) throw new Error('Source transfer requires its original content identity');
                  const receipt = await client.request<{ objectHash: string; byteLength: number }>(`/objects/${encodeURIComponent(input.expectedHash)}`, {
                    method: 'PUT', headers: { 'X-Varin-Coordinator-Host': options.coordinatorHostId,
                      'X-Varin-Object-Length': String(input.byteLength), 'Content-Type': 'application/octet-stream' },
                    body, ...(requestSignal ? { signal: requestSignal } : {}),
                  });
                  return { hash: receipt.objectHash, byteLength: receipt.byteLength, ownerId: '' };
                },
                async releaseBlob() { return {}; /* The target's retained material records own these objects. */ },
              }, object.objectHash, object.byteLength,
                (offset, length, fileVersion) => sourceTransfer.readVersionPage!(object.objectHash, offset, length, fileVersion, signal), signal);
              continue;
            }
            await client.request(`/objects/${encodeURIComponent(object.objectHash)}`, {
              method: "PUT",
              headers: {
                "X-Varin-Coordinator-Host": options.coordinatorHostId,
                "X-Varin-Object-Length": String(object.byteLength),
                "Content-Type": "application/octet-stream",
              },
              body: transfer.readObject(object.objectHash, object.byteLength, signal),
              ...(signal ? { signal } : {}),
            });
          }
          signal?.throwIfAborted();
          // A dispatched remote materialization is an owned writer. Cancelling its
          // response would not stop the target; retain the real completion for drain.
          let receipt: ManagedRemoteMaterialReceipt;
          if (probeReceipt.ready && probeReceipt.rootId && probeReceipt.canonicalRoot) {
            receipt = { materialId: transfer.materialId, root: transfer.materialId, rootId: probeReceipt.rootId,
              canonicalRoot: probeReceipt.canonicalRoot, cwd: probeReceipt.cwd ?? "", reused: true };
          } else {
            commitDispatched = true;
            receipt = await client.json<ManagedRemoteMaterialReceipt>("/materials/commit", manifest);
          }
          return {
            site: {
              workspaceId: caller.workspaceId,
              rootId: receipt.rootId,
              canonicalRoot: receipt.canonicalRoot,
              machineId,
              transport: { targetHostId: target.hostId, materialId: transfer.materialId, backendJobId: `experiment-${digest(caller.workspaceId, attemptId).slice(0, 40)}` },
            },
            cwd: receipt.cwd,
            inputRoot: receipt.root,
            reused: receipt.reused,
          };
        } catch (error) {
          // Before commit this adapter has not started an attempt/materialization
          // writer. Uploaded objects remain with the shared content owner.
          if (!commitDispatched) throw new ExperimentPreparationError(error instanceof Error ? error.message : String(error), { drained: true, cause: error });
          throw error;
        } finally { await transfer?.close(); }
      },
    };
  };

  return { refresh, resolveBackend, externalAuthority, targetFor, sourceTargets, describeSourceTargets, browserTargets, providerBrowsers, providerComputers, withSourceUse,
    providerActivity: () => providerLeases?.activity() ?? null,
    clientFor: makeClient, sourceTarget, forwardTarget, selectForwardTarget, storageTargets, storage, source, shellExec, shellRead, shellWrite, shellKill, setScopeSleeping, releaseScope, ownersForMachine };
}

export type ManagedRemoteTargetRegistry = ReturnType<typeof createManagedRemoteTargetRegistry>;
