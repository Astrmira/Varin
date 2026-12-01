import { printTunnelWarning } from '../cloudflare-tunnel.js';
import { createTunnelService } from '../tunnels/index.js';
import { createTunnelRoutesRuntime, type TunnelRoutesDependencies } from '../tunnels/routes.js';
import type { TunnelController } from '../tunnels/types.js';
import type { Express } from 'express';

type LegacyTunnelDependencies = Omit<TunnelRoutesDependencies, 'getActivePort' | 'tunnelService'>;

export function attachLegacyTunnel(
  app: Express,
  initialPort: number,
  dependencies: LegacyTunnelDependencies,
  reserveIngress: () => () => void,
) {
  let activePort = initialPort;
  let controller: TunnelController | null = null;
  let closing: Promise<void> | undefined;
  const getActivePort = () => activePort;
  const tunnelService = createTunnelService({
    registry: dependencies.tunnelProviderRegistry,
    getController: () => controller,
    setController: value => { controller = value; },
    getActivePort,
    reserveIngress,
    onQuickTunnelWarning: printTunnelWarning,
  });
  const routes = createTunnelRoutesRuntime({ ...dependencies, tunnelService, getActivePort });
  routes.registerRoutes(app);

  return {
    tunnelService,
    startTunnelWithNormalizedRequest: routes.startTunnelWithNormalizedRequest,
    getActivePort,
    setActivePort: (value: number) => { activePort = value; },
    close() {
      if (closing) return closing;
      dependencies.tunnelAuthController.clearActiveTunnel();
      closing = tunnelService.close().finally(() => dependencies.tunnelAuthController.clearActiveTunnel());
      return closing;
    },
  };
}
