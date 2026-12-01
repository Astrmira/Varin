import {
  TUNNEL_MODE_QUICK,
  TUNNEL_PROVIDER_CLOUDFLARE,
  TunnelServiceError,
  normalizeTunnelStartRequest,
  validateTunnelStartRequest,
  type TunnelAvailability,
  type TunnelController,
  type TunnelMode,
  type TunnelProviderId,
  type TunnelStartContext,
  type TunnelStartRequest,
} from './types.js';
import { getTunnelDependencyInstallInfo } from './install-help.js';
import type { TunnelProviderRegistry } from './registry.js';

export interface TunnelServiceDependencies {
  getActivePort(): number | null;
  getController(): TunnelController | null;
  // Supplied only by Host wiring, never copied from an HTTP request body.
  getStartContext?(request: TunnelStartRequest): TunnelStartContext | Promise<TunnelStartContext>;
  onQuickTunnelWarning?: (() => void) | undefined;
  reserveIngress?: (() => () => void) | undefined;
  registry: Pick<TunnelProviderRegistry, 'get'>;
  setController(controller: TunnelController | null): void;
}

export function createTunnelService({
  registry,
  getController,
  setController,
  getActivePort,
  getStartContext,
  onQuickTunnelWarning,
  reserveIngress,
}: TunnelServiceDependencies) {
  if (!registry) {
    throw new Error('Tunnel service requires a provider registry');
  }

  const resolveActiveMode = (): TunnelMode | null => {
    const controller = getController();
    if (!controller || typeof controller.mode !== 'string') {
      return null;
    }
    return controller.mode as TunnelMode;
  };

  const resolveActiveProvider = (): TunnelProviderId | null => {
    const controller = getController();
    if (!controller || typeof controller.provider !== 'string') {
      return null;
    }
    return controller.provider as TunnelProviderId;
  };

  let releaseIngress: (() => void) | undefined;
  let lateController: TunnelController | undefined;
  const stopController = (controller: TunnelController) => {
    const providerId = typeof controller.provider === 'string' ? controller.provider : '';
    const provider = providerId ? registry.get(providerId) : null;
    return provider ? provider.stop(controller) : controller.stop?.();
  };

  const stopActive = async () => {
    const controller = getController() ?? lateController;
    if (!controller) return;
    await stopController(controller);
    setController(null);
    lateController = undefined;
    releaseIngress?.();
    releaseIngress = undefined;
  };

  const checkAvailability = async (providerId: unknown): Promise<TunnelAvailability> => {
    const provider = registry.get(providerId);
    if (!provider) {
      throw new TunnelServiceError('provider_unsupported', `Unsupported tunnel provider: ${providerId}`);
    }
    const result = await provider.checkAvailability();
    return result;
  };

  let transitions = Promise.resolve();
  let stopRevision = 0;
  let opening: AbortController | undefined;
  let shutdown: Promise<void> | undefined;
  const enqueue = <T>(operation: () => Promise<T>) => {
    const pending = transitions.then(operation);
    transitions = pending.then(() => undefined, () => undefined);
    return pending;
  };
  const stop = () => {
    stopRevision += 1;
    opening?.abort(new TunnelServiceError('startup_cancelled', 'Tunnel startup was stopped'));
    return enqueue(stopActive);
  };
  const close = () => shutdown ??= stop();

  const start = async (rawRequest: Record<string, unknown>, options: Record<string, unknown> = {}) => {
    if (shutdown) throw new TunnelServiceError('startup_cancelled', 'Application Host is shutting down');
    let releaseReservation = reserveIngress?.();
    const launch = new AbortController();
    const revision = stopRevision;
    const ensureStarting = () => {
      if (revision !== stopRevision) throw new TunnelServiceError('startup_cancelled', 'Tunnel startup was stopped');
    };
    return enqueue(async () => {
      ensureStarting();
      opening = launch;
      const request = normalizeTunnelStartRequest(rawRequest);
      const provider = registry.get(request.provider);

      if (!provider) {
        throw new TunnelServiceError('provider_unsupported', `Unsupported tunnel provider: ${request.provider}`);
      }

      validateTunnelStartRequest(request, provider.capabilities);

      // Resolve through the current owner. A provider must not interpret a
      // different provider's controller when deciding whether to replace it.
      let publicUrl = getPublicUrl();
      const activeMode = resolveActiveMode();
      const activeProvider = resolveActiveProvider();

      if (lateController || (getController() && (!publicUrl || activeMode !== request.mode || activeProvider !== request.provider))) {
        await stopActive();
        ensureStarting();
        publicUrl = null;
      }

      if (!publicUrl) {
        const availability = await provider.checkAvailability();
        ensureStarting();
        if (!availability?.available) {
          const missingDependencyMessage = typeof availability?.message === 'string' && availability.message.trim().length > 0
            ? availability.message
            : (request.provider === TUNNEL_PROVIDER_CLOUDFLARE
              ? getTunnelDependencyInstallInfo(TUNNEL_PROVIDER_CLOUDFLARE).message
              : `Required dependency for provider '${request.provider}' is missing`);
          throw new TunnelServiceError('missing_dependency', missingDependencyMessage);
        }

        const observedPort = getActivePort();
        const activePort = typeof observedPort === 'number' && Number.isFinite(observedPort) ? observedPort : null;
        const originUrl = activePort !== null ? `http://127.0.0.1:${activePort}` : undefined;

        let controller: TunnelController;
        try {
          const context = getStartContext
            ? { ...options, originUrl: undefined, ...await getStartContext(request) }
            : { activePort, originUrl, ...options };
          ensureStarting();
          controller = await provider.start(request, { ...context, signal: launch.signal });
        } catch (error) {
          if (error instanceof TunnelServiceError) {
            throw error;
          }
          const message = error instanceof Error && error.message.trim().length > 0
            ? error.message
            : 'Failed to start tunnel';
          throw new TunnelServiceError('startup_failed', message);
        }
        controller.provider = request.provider;
        releaseIngress = releaseReservation;
        releaseReservation = undefined;
        // The queued stop owns a late result without publishing its endpoint.
        if (revision !== stopRevision) {
          lateController = controller;
          ensureStarting();
        }
        setController(controller);

        publicUrl = provider.resolvePublicUrl(controller);
        if (!publicUrl) {
          await stopActive();
          throw new TunnelServiceError('startup_failed', 'Tunnel started but no public URL was assigned');
        }

        if (request.mode === TUNNEL_MODE_QUICK) {
          onQuickTunnelWarning?.();
        }
      }

      return {
        publicUrl,
        request,
        activeMode: request.mode,
        provider: request.provider,
        providerMetadata: provider.getMetadata?.(getController()) ?? null,
        endpointVerification: getController()?.getEndpointVerification?.() ?? null,
      };
    }).finally(() => {
      if (opening === launch) opening = undefined;
      releaseReservation?.();
    });
  };

  const getPublicUrl = (): string | null => {
    const controller = getController();
    if (!controller) {
      return null;
    }
    const provider = registry.get(controller.provider);
    if (!provider) {
      return controller.getPublicUrl?.() ?? null;
    }
    return provider.resolvePublicUrl(controller);
  };

  const getProviderMetadata = (): unknown => {
    const controller = getController();
    if (!controller) {
      return null;
    }
    const provider = registry.get(controller.provider);
    return provider?.getMetadata?.(controller) ?? null;
  };

  return {
    start,
    stop,
    close,
    checkAvailability,
    getPublicUrl,
    getProviderMetadata,
    getEndpointVerification: () => getController()?.getEndpointVerification?.() ?? null,
    resolveActiveMode,
    resolveActiveProvider,
  };
}
