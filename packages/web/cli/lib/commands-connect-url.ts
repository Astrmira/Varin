import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { EXIT_CODE, TunnelCliError } from './cli-errors.js';
import {
  assertSafeBrowserPort,
  resolveConfiguredBindHost,
  buildLocalUrl,
  detectLanIPv4Address,
  formatHostForUrl,
} from './cli-network.js';
import { discoverRunningInstances } from './cli-lifecycle.js';
import { getDataDir } from './cli-paths.js';
import { getInstanceFilePath, readInstanceOptions } from './cli-process.js';
import { createRemoteClientAuthRuntime } from '#application-host/lib/client-auth/remote-clients.js';
import { createClientPairingRuntime } from '#application-host/lib/client-auth/pairing.js';
import { relayPairingCandidate, resolveRelayEntries } from '#application-host/lib/relay/endpoint.js';
import { createServiceCredentialStore } from '#application-host/lib/service-credentials/store.js';
import { packPairingRoutes } from '@varin/application-client/relay-directory';
import { readDeploymentPolicy } from '#application-host/lib/deployment/policy.js';
import { requestJson } from './cli-http.js';
import { bytesToBase64Url } from '#application-host/lib/relay/e2ee.js';
import { createSettingsFileStore } from '@varin/settings-store';
import {
  intro as clackIntro,
  outro as clackOutro,
  log as clackLog,
  isJsonMode,
  isQuietMode,
  printJson,
  logStatus,
} from '../cli-output.js';
import { errorMessage, type CliOptions, type ServeCommand } from './cli-types.js';

const REMOTE_CLIENTS_FILE_NAME = 'remote-clients.json';
const SETTINGS_FILE_NAME = 'settings.json';
const PAIRING_SESSIONS_FILE_NAME = 'client-pairing-sessions.json';

// Minimal settings.json read/write for the relay identity runtime. It reads the
// whole object and writes it back with the relay keys added, so other settings
// are preserved. Enough for the CLI without wiring the full settings runtime.
function createSettingsAccessors() {
  const settingsPath = path.join(getDataDir(), SETTINGS_FILE_NAME);
  const store = createSettingsFileStore({ filePath: settingsPath });
  return {
    readSettingsFromDisk: store.read,
    updateSettingsOnDisk: store.update,
  };
}

// Pairing runtime backed by the same on-disk store the running host reads, so a
// session created here is redeemable by the live server. createPairingSession
// only writes the store (no server needed to mint); redeem is served by the host.
function createCliPairingRuntime() {
  const dataDir = getDataDir();
  const remoteClientAuthRuntime = createRemoteClientAuthRuntime({
    fsPromises: fs.promises,
    path,
    crypto,
    storePath: path.join(dataDir, REMOTE_CLIENTS_FILE_NAME),
  });
  return createClientPairingRuntime({
    fsPromises: fs.promises,
    path,
    crypto,
    storePath: path.join(dataDir, PAIRING_SESSIONS_FILE_NAME),
    remoteClientAuthRuntime,
  });
}

// Mirror of encodePairingConnectionPayload in @varin/ui (the bin cannot
// import the UI package). Keep in sync: v2 payload → base64url(JSON) in the URL
// query, so the one-time secret rides the link, never the network.
function encodePairingConnectUrl(payload: Record<string, unknown>): string {
  const encoded = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  return `varin://connect?v=2&p=${encoded}`;
}

type PairingRecord = Awaited<ReturnType<ReturnType<typeof createClientPairingRuntime>['createPairingSession']>>['pairing'];
type DirectPairingCandidate = { priority: number; type: 'lan' | 'tunnel'; url: string };
type RelayPairingCandidate = ReturnType<typeof relayPairingCandidate>;
type PairingCandidate = DirectPairingCandidate | RelayPairingCandidate;

function buildPairingPayload({ pairing, label, candidates, serverId }: {
  candidates: PairingCandidate[];
  label: string;
  pairing: PairingRecord;
  serverId?: string | undefined;
}): Record<string, unknown> {
  return {
    v: 2,
    pairingId: pairing.id,
    secret: pairing.secret,
    ...(label ? { label } : {}),
    ...(pairing.fingerprint ? { fingerprint: pairing.fingerprint } : {}),
    ...(pairing.expiresAt ? { expiresAt: pairing.expiresAt } : {}),
    ...(serverId ? { serverId } : {}),
    candidates,
  };
}

async function resolveConnectUrlServerUrl(options: CliOptions & { port: number }): Promise<{
  serverUrl: string;
  source: 'configured-host' | 'lan-detected' | 'loopback-fallback';
}> {
  let hostOverride = options.host;
  if (typeof hostOverride !== 'string' && !process.env.VARIN_HOST) {
    const storedOptions = readInstanceOptions(await getInstanceFilePath(options.port));
    if (typeof storedOptions?.host === 'string' && storedOptions.host.trim()) {
      hostOverride = storedOptions.host.trim();
    }
  }

  const bindHost = resolveConfiguredBindHost(hostOverride);

  // A host that's already a full http(s) URL is a public/server URL, not a bind
  // address (e.g. `--host https://devchamber.example.com` for a remote deploy
  // behind a reverse proxy). Use it directly instead of feeding it to
  // buildLocalUrl, which would produce `http://https://...:port`.
  const hostAsServerUrl = normalizeServerUrlForConnection(bindHost);
  if (hostAsServerUrl) {
    return { serverUrl: hostAsServerUrl, source: 'configured-host' };
  }

  if (!isWildcardBindHost(bindHost)) {
    return {
      serverUrl: buildLocalUrl(options.port, '/', hostOverride).replace(/\/+$/, ''),
      source: 'configured-host',
    };
  }

  const lanAddress = await detectLanIPv4Address();
  if (!lanAddress) {
    return {
      serverUrl: buildLocalUrl(options.port, '/').replace(/\/+$/, ''),
      source: 'loopback-fallback',
    };
  }

  return {
    serverUrl: `http://${formatHostForUrl(lanAddress)}:${options.port}`,
    source: 'lan-detected',
  };
}

function isWildcardBindHost(host: unknown): boolean {
  return host === '0.0.0.0' || host === '::' || host === '[::]';
}

function isLoopbackServerUrl(serverUrl: string): boolean {
  try {
    const hostname = new URL(serverUrl).hostname.replace(/^\[|\]$/g, '');
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  } catch {
    return false;
  }
}

function normalizeServerUrlForConnection(value: unknown): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

async function displayTunnelQrCode(url: string): Promise<void> {
  try {
    const qrcode = await import('qrcode-terminal');
    console.log('\n📱 Scan this QR code to access the tunnel:\n');
    qrcode.default.generate(url, { small: true });
    console.log('');
  } catch (error) {
    console.warn(`Warning: Could not generate QR code: ${errorMessage(error)}`);
  }
}

function createConnectUrlCommand({ serveCommand }: { serveCommand: ServeCommand }) {
  return async function connectUrlCommand(options: CliOptions = {}): Promise<void> {
    const port = typeof options.port === 'number' ? options.port : 3000;
    assertSafeBrowserPort(port, { context: 'Varin connect-url' });
    const explicitServerUrl = options.server ? normalizeServerUrlForConnection(options.server) : null;
    if (options.server && !explicitServerUrl) {
      throw new TunnelCliError('Invalid --server URL. Use an http:// or https:// URL.', EXIT_CODE.USAGE_ERROR);
    }
    const credentials = createServiceCredentialStore(getDataDir());
    const settings = await createSettingsAccessors().readSettingsFromDisk();
    const policy = await readDeploymentPolicy(process.env.VARIN_DEPLOYMENT_POLICY, getDataDir());
    const canRelay = !policy?.ingress && policy?.egress?.userDestinations !== 'public' && !policy?.egress?.requiredProxy;
    const relayEntries = canRelay ? resolveRelayEntries(settings, reference => (credentials.read()[reference] as { key?: string } | undefined)?.key, process.env, policy?.relay) : [];
    const relayAvailable = relayEntries.some(entry => entry.enabled);
    if (options.relay && !relayAvailable) {
      throw new TunnelCliError('Add a node or enable the official relay in the Host’s remote access settings first.', EXIT_CODE.AUTH_CONFIG_ERROR);
    }

    const normalizedOptions = { ...options, port };
    const running = await discoverRunningInstances();
    const serverState = running.some((entry) => entry.port === port)
      ? { port, autoStarted: false }
      : await (async () => {
          await serveCommand({
            port,
            explicitPort: true,
            host: options.host,
            uiPassword: options.uiPassword,
            apiOnly: options.apiOnly,
            suppressUnsafePortWarning: true,
            suppressUiPasswordWarning: true,
            suppressStartupSummary: true,
            suppressQuietOutput: true,
          });
          return { port, autoStarted: true };
        })();

    const resolvedServerUrl = explicitServerUrl
      ? { serverUrl: explicitServerUrl, source: 'explicit' }
      : await resolveConnectUrlServerUrl(normalizedOptions);
    const serverUrl = resolvedServerUrl.serverUrl;
    const label = options.name || os.hostname();

    let candidates: PairingCandidate[] = [{ type: serverUrl.startsWith('https://') ? 'tunnel' : 'lan', url: serverUrl, priority: 10 }];
    let pairing: PairingRecord;
    let serverId: string | undefined;
    if (relayAvailable) {
      const { response, body } = await requestJson(port, '/api/client-auth/pairing/sessions', {
        ...options, method: 'POST', timeoutMs: options.timeoutMs ?? 20_000,
        headers: { Origin: new URL(buildLocalUrl(port)).origin },
        body: JSON.stringify({ label, serverUrl, scope: 'auto', includeRelay: true, requireRelay: options.relay === true }),
      });
      if (!response.ok || !body?.pairing || !body.server) {
        throw new TunnelCliError(typeof body?.error === 'string' ? body.error : 'The Host could not create a pairing link.', EXIT_CODE.AUTH_CONFIG_ERROR);
      }
      const server = body.server as { candidates: PairingCandidate[]; serverId?: string };
      candidates = server.candidates;
      pairing = body.pairing as PairingRecord;
      serverId = server.serverId;
    } else {
      ({ pairing } = await createCliPairingRuntime().createPairingSession({ label,
        connectionAccess: { scope: explicitServerUrl?.startsWith('https:') ? 'public' : 'lan' } }));
    }
    const authorizedRelay = candidates.find(candidate => candidate.type === 'relay');
    const payload = buildPairingPayload({ pairing, label, candidates, serverId }) as { candidates: PairingCandidate[]; serverId?: string } & Record<string, unknown>;
    const connectUrl = encodePairingConnectUrl(packPairingRoutes(payload));

    if (isJsonMode(options)) {
      printJson({
        serverUrl,
        connectUrl,
        pairingId: pairing.id,
        fingerprint: pairing.fingerprint,
        expiresAt: pairing.expiresAt,
        candidates,
        autoStarted: serverState.autoStarted,
      });
      return;
    }

    if (isQuietMode(options)) {
      process.stdout.write(`${connectUrl}\n`);
      return;
    }

    clackIntro('Varin pairing link');
    if (serverState.autoStarted) {
      logStatus('success', `started Varin on port ${port}`);
    }
    logStatus('success', connectUrl);
    clackLog.info(`Server URL: ${serverUrl}`);
    if (authorizedRelay) {
      clackLog.info(`Relay fallback: ${authorizedRelay.directoryUrl ?? authorizedRelay.relayUrl}`);
    }
    if (pairing.fingerprint) {
      clackLog.info(`Fingerprint: ${pairing.fingerprint}`);
    }
    if (resolvedServerUrl.source === 'lan-detected') {
      clackLog.info('Detected a LAN address because Varin is bound to all interfaces. Use --server to override it.');
    } else if (resolvedServerUrl.source === 'loopback-fallback') {
      clackLog.warn('Varin is bound to all interfaces, but no LAN address was detected. Use --server to provide a reachable URL.');
    } else if (isLoopbackServerUrl(serverUrl)) {
      // The direct candidate points at this machine only — other devices cannot
      // use it. Say so instead of letting a "LAN" link silently not work (or a
      // --relay link silently go relay-only).
      if (options.relay) {
      logStatus('warning', '[LAN_UNREACHABLE]', 'Varin only listens on this machine, so devices will always connect through the relay. Restart with --lan to allow direct home-network connections.');
      } else {
        logStatus('warning', '[LAN_UNREACHABLE]', 'Varin only listens on this machine, so other devices cannot use this link. Restart with --lan, or use --server to provide a reachable URL.');
      }
    }
    clackLog.info('Scan or paste this link into another Varin client. It is single-use and expires.');
    if (options.qr === true) {
      await displayTunnelQrCode(connectUrl);
    }
    clackOutro('pairing link generated');
  };
}

export { createConnectUrlCommand };
