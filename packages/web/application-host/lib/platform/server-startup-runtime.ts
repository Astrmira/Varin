import type { Server } from 'node:http';
import type { TunnelStartRequest } from '../tunnels/types.js';

type StartupTunnelRequest = TunnelStartRequest;

interface TunnelAuthController {
  issueBootstrapToken(options: { ttlMs: number | null }): { token: string };
  setActiveTunnel(input: { mode: string; publicUrl: string; tunnelId: string }): void;
}

export const createServerStartupRuntime = (dependencies: {
  TUNNEL_MODE_MANAGED_LOCAL: string;
  TUNNEL_MODE_MANAGED_REMOTE: string;
  TUNNEL_MODE_QUICK: string;
  crypto: { randomUUID(): string };
  gracefulShutdown(): Promise<void>;
  normalizeTunnelBootstrapTtlMs(value: unknown): number | null;
  process: NodeJS.Process;
  readSettingsFromDisk(): Promise<Record<string, unknown>>;
  server: Server;
  startTunnelWithNormalizedRequest(input: Record<string, unknown>): Promise<{ mode: string; publicUrl: string }>;
  tunnelAuthController: TunnelAuthController;
}) => {
  const {
    process,
    crypto,
    server,
    normalizeTunnelBootstrapTtlMs,
    readSettingsFromDisk,
    tunnelAuthController,
    startTunnelWithNormalizedRequest,
    gracefulShutdown,
    TUNNEL_MODE_QUICK,
    TUNNEL_MODE_MANAGED_LOCAL,
    TUNNEL_MODE_MANAGED_REMOTE,
  } = dependencies;

  const resolveBindHost = (host?: string): string =>
    host
    || (typeof process.env.VARIN_HOST === 'string' && process.env.VARIN_HOST.trim().length > 0
      ? process.env.VARIN_HOST.trim()
      : '127.0.0.1');

  const startListeningAndMaybeTunnel = async ({
    port,
    portFallbacks = [],
    bindHost,
    startupTunnelRequest,
    onTunnelReady,
    onBound,
  }: {
    bindHost: string;
    onBound?: (activePort: number) => void;
    onTunnelReady?: (publicUrl: string, connectUrl: string | null) => void;
    port: number;
    portFallbacks?: readonly number[] | undefined;
    startupTunnelRequest?: StartupTunnelRequest | null;
  }): Promise<{ activePort: number }> => {
    const ports = [...new Set([port, ...portFallbacks])];
    for (const [index, candidate] of ports.entries()) {
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (error: Error): void => {
            server.off('listening', onListening);
            reject(error);
          };
          const onListening = (): void => {
            server.off('error', onError);
            resolve();
          };
          server.once('error', onError);
          server.once('listening', onListening);
          try {
            server.listen(candidate, bindHost);
          } catch (error) {
            server.off('error', onError);
            server.off('listening', onListening);
            reject(error);
          }
        });
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if ((code !== 'EADDRINUSE' && code !== 'EACCES') || index === ports.length - 1) throw error;
      }
    }
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Application Host listener has no TCP address');
    const activePort = address.port;
    onBound?.(activePort);

    const displayHost = (bindHost === '0.0.0.0' || bindHost === '::' || bindHost === '[::]')
      ? 'localhost'
      : (bindHost.includes(':') ? `[${bindHost}]` : bindHost);
    console.log(`Varin server listening on ${bindHost}:${activePort}`);
    console.log(`Health check: http://${displayHost}:${activePort}/health`);
    console.log(`Web interface: http://${displayHost}:${activePort}`);

    if (startupTunnelRequest) {
      const startupModeLabel = startupTunnelRequest.mode === TUNNEL_MODE_QUICK
        ? 'Quick Tunnel'
        : (startupTunnelRequest.mode === TUNNEL_MODE_MANAGED_LOCAL
          ? 'Managed Local Tunnel'
          : (startupTunnelRequest.mode === TUNNEL_MODE_MANAGED_REMOTE ? 'Managed Remote Tunnel' : 'Tunnel'));
      console.log(`\nInitializing ${startupModeLabel} for provider '${startupTunnelRequest.provider}'...`);
      try {
        const { publicUrl, mode } = await startTunnelWithNormalizedRequest({
          provider: startupTunnelRequest.provider,
          mode: startupTunnelRequest.mode,
          intent: startupTunnelRequest.intent,
          hostname: startupTunnelRequest.hostname,
          token: startupTunnelRequest.token,
          configPath: startupTunnelRequest.configPath,
          selectedPresetId: '',
          selectedPresetName: '',
        });
        if (publicUrl) {
          tunnelAuthController.setActiveTunnel({
            tunnelId: crypto.randomUUID(),
            publicUrl,
            mode,
          });
          const settings = await readSettingsFromDisk();
          const bootstrapTtlMs = settings?.tunnelBootstrapTtlMs === null
            ? null
            : normalizeTunnelBootstrapTtlMs(settings?.tunnelBootstrapTtlMs);
          const bootstrapToken = tunnelAuthController.issueBootstrapToken({ ttlMs: bootstrapTtlMs });
          const connectUrl = `${publicUrl.replace(/\/$/, '')}/connect?t=${encodeURIComponent(bootstrapToken.token)}`;
          if (onTunnelReady) {
            onTunnelReady(publicUrl, connectUrl);
          } else {
            console.log(`\n🌐 Tunnel URL: ${connectUrl}`);
            console.log('🔑 One-time connect link (expires after first use)\n');
          }
        } else if (onTunnelReady) {
          onTunnelReady(publicUrl, null);
        }
      } catch (error) {
        console.error(`Failed to start tunnel: ${error instanceof Error ? error.message : String(error)}`);
        console.log('Continuing without tunnel...');
      }
    }

    return { activePort };
  };

  const announceReady = (port: number): void => {
    try {
      if (process.connected !== false) process.send?.({ type: 'varin:ready', port }, () => undefined);
    } catch {
      // A standalone Host can continue after its parent disconnects.
    }
  };

  const attachProcessHandlers = ({ attachSignals }: { attachSignals: boolean }): (() => void) => {
    if (!attachSignals) return () => {};
    const handleSignal = () => { void gracefulShutdown().catch(() => {}); };
    // The standalone process owns its signals, including the dev restart.
    const signals = ['SIGTERM', 'SIGINT', 'SIGQUIT', 'SIGHUP', 'SIGUSR2'] as const;
    const onRejection: NodeJS.UnhandledRejectionListener = (reason, promise) => {
      console.error('Unhandled Rejection at:', promise, 'reason:', reason);
    };
    const onException: NodeJS.UncaughtExceptionListener = error => {
      console.error('Uncaught Exception:', error);
      handleSignal();
    };
    for (const signal of signals) process.on(signal, handleSignal);
    process.on('unhandledRejection', onRejection);
    process.on('uncaughtException', onException);
    return () => {
      for (const signal of signals) process.off(signal, handleSignal);
      process.off('unhandledRejection', onRejection);
      process.off('uncaughtException', onException);
    };
  };

  return {
    resolveBindHost,
    startListeningAndMaybeTunnel,
    announceReady,
    attachProcessHandlers,
  };
};
