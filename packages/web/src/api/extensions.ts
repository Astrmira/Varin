import {
  buildLocalRuntimeAuthHeaders,
  createPluginCenterHttpAPI,
  fetchWithoutRuntimeRouting,
  getActiveHostSession,
  getActiveRelayTunnel,
  getRuntimeApiBaseUrl,
  parseSseStream,
  runtimeFetch,
  type ExtensionsAPI,
} from '@varin/application-client';
import {
  parseVarinRuntimeContractResult,
  parseVarinSurfaceServiceLeaseEvent,
  parseVarinExtensionCatalogAvailability,
  parseVarinExtensionAssetPayload,
  parseVarinExtensionCatalogSnapshot,
  parseVarinExtensionCandidatePreparationResult,
  parseVarinExtensionHostStateSnapshot,
  parseVarinExtensionLocalSourceReloadResult,
  parseVarinExtensionManagedEntrypointPayload,
  parseVarinExtensionServiceRoutingSnapshot,
  parseVarinWorkbenchProfileSnapshot,
  type VarinExtensionActualState,
  type VarinExtensionAssetRequest,
  type VarinExtensionCandidateCapabilityReviewRequest,
  type VarinExtensionCapabilityReviewRequest,
  type VarinExtensionCandidateSelectionRequest,
  type VarinExtensionCandidatePublicationRequest,
  type VarinExtensionCatalogAvailability,
  type VarinExtensionManagedEntrypointRequest,
  type VarinExtensionPackageInstallRequest,
  type VarinExtensionHostStateWaitRequest,
  type VarinExtensionLocalSourceReloadRequest,
} from '@varin/extension-contract';
import { isCapacitorApp } from '@varin/ui/lib/platform';

const normalizeOrigin = (value: string): string => value.trim().replace(/\/+$/, '');

const errorResult = (message: string, retryable: boolean): VarinExtensionCatalogAvailability => ({
  supported: true,
  status: 'error',
  error: { code: 'application_host_unavailable', message, retryable },
});

type ExtensionHostReply = { response: Response; signal?: AbortSignal | undefined };

const fetchApplicationHost = async (path: string, init: RequestInit, observe = false): Promise<ExtensionHostReply> => {
  const localOrigin = typeof window.__VARIN_LOCAL_ORIGIN__ === 'string' ? normalizeOrigin(window.__VARIN_LOCAL_ORIGIN__) : '';
  // A bundled renderer without its own Host uses the selected connection, just like the mobile app.
  const connected = isCapacitorApp() || (!localOrigin && window.location.protocol === 'varin-ui:');
  if (!connected) {
    const origin = localOrigin || normalizeOrigin(window.location.origin);
    const target = new URL(path, origin ? `${origin}/` : window.location.href);
    const headers = await buildLocalRuntimeAuthHeaders(origin, init.headers);
    const response = await fetchWithoutRuntimeRouting(target, { ...init, credentials: 'include', headers });
    return { response, signal: init.signal ?? undefined };
  }

  if (!getRuntimeApiBaseUrl() && !getActiveRelayTunnel()) throw new Error('Connect to a Varin Host to use extensions');
  const owner = getActiveHostSession().controller.signal;
  const signal = init.signal ? AbortSignal.any([owner, init.signal]) : owner;
  signal.throwIfAborted();
  // runtimeFetch owns GET lifetimes. Explicitly cancel long-lived POST observations on Host switch.
  const response = await runtimeFetch(path, { ...init, credentials: 'include', ...(observe && { signal }) }).catch(error => {
    signal.throwIfAborted();
    throw error;
  });
  if (signal.aborted) {
    void response.body?.cancel().catch(() => undefined);
    signal.throwIfAborted();
  }
  return { response, signal };
};

type ExtensionRequestOptions = { signal?: AbortSignal | undefined; method?: string; accept?: string; observe?: boolean };

const applicationHostRequest = (
  path: string,
  body: unknown,
  { signal, method = 'POST', accept = 'application/json', observe }: ExtensionRequestOptions = {},
): Promise<ExtensionHostReply> => fetchApplicationHost(path, {
  body: JSON.stringify(body),
  headers: { Accept: accept, 'Content-Type': 'application/json' },
  method,
  signal,
}, observe);

const applicationHostRead = (path: string): Promise<ExtensionHostReply> => (
  fetchApplicationHost(path, { headers: { Accept: 'application/json' } })
);

const readJson = async ({ response, signal }: ExtensionHostReply): Promise<unknown> => {
  const payload = await response.json().catch(() => null) as unknown;
  signal?.throwIfAborted();
  return payload;
};

const readJsonOrThrow = async (reply: ExtensionHostReply): Promise<unknown> => {
  const payload = await readJson(reply);
  const { response } = reply;
  if (response.ok) return payload;
  const error = payload && typeof payload === 'object' && 'error' in payload ? payload.error : null;
  const detail = typeof error === 'string' ? error
    : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : '';
  const message = detail || `Varin extension host request failed (${response.status})`;
  throw new Error(message);
};

export const createWebExtensionsAPI = (): ExtensionsAPI => ({
  pluginCenter: createPluginCenterHttpAPI(async (path, init) => (await fetchApplicationHost(path, init)).response),
  queryContracts: async (request, context, signal) => parseVarinRuntimeContractResult(
    await readJsonOrThrow(await applicationHostRequest(
      '/api/varin/extensions/v1/contracts/query', { request, ...(context ? { context } : {}) }, { signal },
    )),
  ),
  activateExtension: async (extensionId) => {
    const reply = await applicationHostRequest(`/api/varin/extensions/v1/extensions/${encodeURIComponent(extensionId)}/activate`, {});
    if (!reply.response.ok) await readJsonOrThrow(reply);
  },
  applyWorkbenchProfile: async (request) => {
    const payload = await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/workbench/profiles/apply', request));
    if (!payload || typeof payload !== 'object' || !('snapshot' in payload)) throw new Error('Varin workbench profile apply response is malformed');
    return parseVarinExtensionCatalogSnapshot((payload as { snapshot: unknown }).snapshot);
  },
  catalog: async () => {
    try {
      const reply = await applicationHostRead('/api/varin/extensions/v1/catalog');
      const payload = await readJson(reply);
      const { response } = reply;
      if (!response.ok) {
        try {
          const parsed = parseVarinExtensionCatalogAvailability(payload);
          if (parsed.supported === true && parsed.status === 'error') return parsed;
        } catch {
          // The HTTP status below remains the authoritative failure when the error body is malformed.
        }
        return errorResult(`Extension catalog request failed (${response.status})`, response.status >= 500);
      }
      return parseVarinExtensionCatalogAvailability(payload);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') throw error;
      return errorResult(error instanceof Error ? error.message : String(error), true);
    }
  },
  discardPreparedCandidate: async (extensionId, candidateIntegrity) => {
    const reply = await applicationHostRequest('/api/varin/extensions/v1/candidates/discard-prepared', { candidateIntegrity, extensionId });
    if (!reply.response.ok) await readJsonOrThrow(reply);
  },
  discardCandidate: async (request) => {
    const payload = await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/candidates/discard', request));
    if (!payload || typeof payload !== 'object' || !('snapshot' in payload)) throw new Error('Varin extension discard response is malformed');
    return parseVarinExtensionCatalogSnapshot((payload as { snapshot: unknown }).snapshot);
  },
  hostState: async () => parseVarinExtensionHostStateSnapshot(await readJsonOrThrow(await applicationHostRead('/api/varin/extensions/v1/host-state'))),
  install: async (request: VarinExtensionPackageInstallRequest) => {
    const payload = await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/install', request));
    if (!payload || typeof payload !== 'object' || !('snapshot' in payload)) throw new Error('Varin extension install response is malformed');
    return parseVarinExtensionCatalogSnapshot((payload as { snapshot: unknown }).snapshot);
  },
  invokeService: async (request, signal) => {
    const payload = await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/services/invoke', request, { signal }));
    if (!payload || typeof payload !== 'object' || !('result' in payload)) throw new Error('Varin Host service response is malformed');
    return JSON.parse(JSON.stringify((payload as { result: unknown }).result));
  },
  watchServiceLease: async (request, onEvent, callerSignal) => {
    const reply = await applicationHostRequest('/api/varin/extensions/v1/services/lease', request, {
      signal: callerSignal, accept: 'text/event-stream', observe: true,
    });
    const { response, signal } = reply;
    if (!response.ok) await readJsonOrThrow(reply);
    if (!response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream') || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('Varin Surface service lease response is not an event stream');
    }
    try {
      signal?.throwIfAborted();
      await parseSseStream(response.body, ({ data }) => {
        onEvent(parseVarinSurfaceServiceLeaseEvent(JSON.parse(data)));
      }, { signal, requireCompleteEvent: true });
      signal?.throwIfAborted();
    } finally {
      await response.body.cancel().catch(() => undefined);
    }
  },
  prepareCandidate: async (extensionId, candidateIntegrity, signal) => {
    const response = await applicationHostRequest('/api/varin/extensions/v1/candidates/prepare', { candidateIntegrity, extensionId }, { signal });
    return parseVarinExtensionCandidatePreparationResult(await readJsonOrThrow(response));
  },
  requestRestartHandoff: async request => {
    const payload = await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/candidates/restart-handoff', request));
    return parseVarinExtensionCatalogSnapshot((payload as { snapshot: unknown }).snapshot);
  },
  recoverRestartHandoff: async request => {
    const payload = await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/candidates/recover-restart-handoff', request));
    return parseVarinExtensionCatalogSnapshot((payload as { snapshot: unknown }).snapshot);
  },
  requestCandidateApplication: async (request: VarinExtensionCandidateSelectionRequest) => {
    const payload = await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/candidates/request-application', request));
    if (!payload || typeof payload !== 'object' || !('snapshot' in payload)) throw new Error('Varin extension candidate application response is malformed');
    return parseVarinExtensionCatalogSnapshot((payload as { snapshot: unknown }).snapshot);
  },
  readAsset: async (request: VarinExtensionAssetRequest) => (
    parseVarinExtensionAssetPayload(await readJsonOrThrow(
      await applicationHostRequest('/api/varin/extensions/v1/assets/read', request),
    ))
  ),
  readManagedEntrypoint: async (request: VarinExtensionManagedEntrypointRequest) => (
    parseVarinExtensionManagedEntrypointPayload(await readJsonOrThrow(
      await applicationHostRequest('/api/varin/extensions/v1/entrypoints/read', request),
    ))
  ),
  reloadLocalSource: async (request: VarinExtensionLocalSourceReloadRequest) => (
    parseVarinExtensionLocalSourceReloadResult(await readJsonOrThrow(await applicationHostRequest(
      `/api/varin/extensions/v1/extensions/${encodeURIComponent(request.extensionId)}/reload-local-source`,
      request,
    )))
  ),
  reportActualState: async (extensionId: string, state: VarinExtensionActualState) => {
    const reply = await applicationHostRequest('/api/varin/extensions/v1/actual', { extensionId, state });
    if (!reply.response.ok) await readJsonOrThrow(reply);
  },
  reviewCapabilities: async (request: VarinExtensionCapabilityReviewRequest) => {
    const payload = await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/review-capabilities', request));
    if (!payload || typeof payload !== 'object' || !('snapshot' in payload)) throw new Error('Varin extension capability review response is malformed');
    return parseVarinExtensionCatalogSnapshot((payload as { snapshot: unknown }).snapshot);
  },
  reviewCandidateCapabilities: async (request: VarinExtensionCandidateCapabilityReviewRequest) => {
    const payload = await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/candidates/review-capabilities', request));
    if (!payload || typeof payload !== 'object' || !('snapshot' in payload)) throw new Error('Varin extension capability review response is malformed');
    return parseVarinExtensionCatalogSnapshot((payload as { snapshot: unknown }).snapshot);
  },
  selectCandidate: async (request: VarinExtensionCandidatePublicationRequest, signal) => {
    const payload = await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/candidates/select', request, { signal }));
    if (!payload || typeof payload !== 'object' || !('snapshot' in payload)) throw new Error('Varin extension candidate response is malformed');
    return parseVarinExtensionCatalogSnapshot((payload as { snapshot: unknown }).snapshot);
  },
  setEnabled: async (extensionId, enabled, expectedRevision) => {
    const payload = await readJsonOrThrow(await applicationHostRequest(
      `/api/varin/extensions/v1/extensions/${encodeURIComponent(extensionId)}/enabled`,
      { enabled, expectedRevision },
      { method: 'PATCH' },
    ));
    if (!payload || typeof payload !== 'object' || !('snapshot' in payload)) throw new Error('Varin extension enabled response is malformed');
    return parseVarinExtensionCatalogSnapshot((payload as { snapshot: unknown }).snapshot);
  },
  upsertServiceRoutingRule: async (request) => parseVarinExtensionServiceRoutingSnapshot(
    await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/services/routing', request, { method: 'PUT' })),
  ),
  removeServiceRoutingRule: async (request) => parseVarinExtensionServiceRoutingSnapshot(
    await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/services/routing/remove', request)),
  ),
  removeExtension: async (request) => {
    const payload = await readJsonOrThrow(await applicationHostRequest(
      `/api/varin/extensions/v1/extensions/${encodeURIComponent(request.extensionId)}`,
      request,
      { method: 'DELETE' },
    ));
    if (!payload || typeof payload !== 'object' || !('snapshot' in payload)) throw new Error('Varin extension remove response is malformed');
    return parseVarinExtensionCatalogSnapshot((payload as { snapshot: unknown }).snapshot);
  },
  updateWorkbenchLayout: async (request) => parseVarinWorkbenchProfileSnapshot(
    await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/workbench/layout', request, { method: 'PATCH' })),
  ),
  selectWorkbenchProfile: async (request) => parseVarinWorkbenchProfileSnapshot(
    await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/workbench/profile/select', request, { method: 'PATCH' })),
  ),
  upsertWorkbenchProfile: async (request) => parseVarinWorkbenchProfileSnapshot(
    await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/workbench/profiles', request, { method: 'PUT' })),
  ),
  removeWorkbenchProfile: async (request) => parseVarinWorkbenchProfileSnapshot(
    await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/workbench/profiles/remove', request)),
  ),
  waitForHostState: async (request: VarinExtensionHostStateWaitRequest, signal?: AbortSignal) => parseVarinExtensionHostStateSnapshot(
    await readJsonOrThrow(await applicationHostRequest('/api/varin/extensions/v1/host-state/wait', request, { signal, observe: true })),
  ),
});
