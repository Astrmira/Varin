import { hasDesktopInvoke, invokeDesktop } from '@/lib/desktop';
import { raceConnectionProbes } from './connection-race';
import { hostConnectionRequest } from './hostConnections';
import { createRelayTunnelClient } from '@/lib/relay/tunnel-client';
import { probeRelayRoutes } from '@/lib/relay/route-probes';
import { readRelayRouteMetadata } from '@varin/application-client/relay-directory';
import { parsePairingConnectionPayload, type PairingEndpointCandidate } from '@/lib/connectionPayload';
import { getRuntimeApiBaseUrl, getRuntimeKey } from '@varin/application-client';
import type {
  DesktopHost,
  DesktopHostRelay,
  DesktopHostsConfig,
  DesktopHostsConfigInput,
  VarinDesktopCommand,
  VarinDesktopCommandInvocation,
  VarinDesktopCommandResult,
} from '@varin/application-client';
export type {
  DesktopHost,
  DesktopHostRelay,
  DesktopHostsConfig,
  DesktopHostsConfigInput,
} from '@varin/application-client';

type DesktopInvoke = <K extends VarinDesktopCommand>(
  cmd: K,
  ...invocation: VarinDesktopCommandInvocation<K>
) => Promise<VarinDesktopCommandResult<K> | null>;

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null;
};

const isReservedRequestHeaderName = (name: string): boolean => name.trim().toLowerCase() === 'authorization';

const sanitizeRequestHeaders = (headers: unknown): Record<string, string> | undefined => {
  if (!isRecord(headers)) return undefined;
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const name = key.trim();
    const headerValue = typeof value === 'string' ? value.trim() : '';
    if (!name || !headerValue || /[\r\n:]/.test(name) || /[\r\n]/.test(headerValue)) continue;
    if (isReservedRequestHeaderName(name)) continue;
    next[name] = headerValue;
  }
  return Object.keys(next).length > 0 ? next : undefined;
};

/**
 * Private-relay reachability for a host. A host may carry this ALONGSIDE a
 * direct `apiUrl` (multi-transport: direct on the home network, E2EE tunnel
 * away — mirrors the mobile connection model) or as its only transport.
 * `hostEncPubJwk` is the trust anchor that pins the tunnel to the real server.
 * The relay admission `grant` is a one-time pairing artifact and is
 * intentionally NOT persisted — steady-state relay connections route by
 * `serverId` alone.
 */
/** Display-only pseudo-URL for a relay host (never fetched). */
export const relayHostDisplayUrl = (serverId: string): string => `relay://${serverId}`;

export const parseHostRelay = (value: unknown): DesktopHostRelay | null => {
  if (!isRecord(value)) return null;
  const relayUrl = readString(value, 'relayUrl') || readString(value, 'relay_url');
  const serverId = readString(value, 'serverId') || readString(value, 'server_id');
  const jwk = value.hostEncPubJwk ?? value.host_enc_pub_jwk;
  if (!relayUrl || !serverId || !isRecord(jwk)) return null;
  return { relayUrl, serverId, hostEncPubJwk: jwk as JsonWebKey, ...readRelayRouteMetadata(value),
    ...(value.relayKind === 'official' ? { relayKind: 'official' as const } : {}) };
};

const desktopPlatformName = (): string | undefined => {
  if (typeof navigator === 'undefined') return undefined;
  const ua = navigator.userAgent;
  if (/Macintosh|Mac OS X/i.test(ua)) return 'macos';
  if (/Windows/i.test(ua)) return 'windows';
  if (/Linux/i.test(ua)) return 'linux';
  return undefined;
};

export const importDesktopHostPairing = async (
  link: string,
  hosts: DesktopHost[],
): Promise<{ hosts: DesktopHost[]; hostId: string }> => {
  const payload = parsePairingConnectionPayload(link);
  if (!payload) throw new Error('invalid-connect-link');

  const installId = await desktopInstallIdGet().catch(() => '');
  const redeemInit: RequestInit = {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      pairingId: payload.pairingId,
      secret: payload.secret,
      clientLabel: payload.label || 'Varin Desktop',
      clientKind: 'desktop',
      deviceName: 'Varin Desktop',
      devicePlatform: desktopPlatformName(),
      ...(installId ? { dedupeKey: `desktop:${installId}` } : {}),
    }),
  };
  const readDevice = async (response: Response): Promise<{ token: string; principalId?: string } | null> => {
    if (!response.ok) return null;
    const body = (await response.json().catch(() => null)) as { clientToken?: unknown; client?: { principalId?: unknown } } | null;
    const token = typeof body?.clientToken === 'string' ? body.clientToken.trim() : '';
    return token ? { token, ...(typeof body?.client?.principalId === 'string' ? { principalId: body.client.principalId } : {}) } : null;
  };

  type Candidate = { directUrl: string } | { relay: DesktopHostRelay; tunnel: ReturnType<typeof createRelayTunnelClient> };
  const relays = payload.candidates.flatMap(candidate => candidate.type === 'relay' ? [candidate] : []);
  const winner = await raceConnectionProbes<Candidate>(
    payload.candidates.flatMap(candidate => {
      if (candidate.type === 'relay') return [];
      const directUrl = normalizeHostUrl(candidate.url);
      if (!directUrl) return [];
      return [{ async run(signal: AbortSignal) {
        const health = await fetch(`${directUrl}/health`, {
          redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
        });
        const identity = health.ok ? await health.json().catch(() => null) as { serverId?: unknown } | null : null;
        return identity && (!payload.serverId || identity.serverId === payload.serverId) ? { directUrl } : null;
      } }];
    }),
    relays.length ? [{
      run: signal => probeRelayRoutes(relays, payload.serverId, signal, async (candidate, attempt) => {
        const relay = parseHostRelay(candidate)!;
        const tunnel = createRelayTunnelClient({ ...relay, ...(candidate.grant ? { grant: candidate.grant } : {}) });
        const deadline = AbortSignal.any([attempt, AbortSignal.timeout(15_000)]);
        let ready = false;
        try {
          const health = await tunnel.fetch('/health', { signal: deadline });
          ready = health.ok && !deadline.aborted && !tunnel.getStatus().draining;
          return ready ? { relay, tunnel } : null;
        } finally {
          if (!ready) tunnel.close();
        }
      }, connection => connection.tunnel.close()),
      release(connection) { if ('tunnel' in connection) connection.tunnel.close(); },
    }] : [],
  );
  if (!winner) throw new Error('pairing-redeem-failed');
  let device: Awaited<ReturnType<typeof readDevice>>;
  try {
    const init = { ...redeemInit, signal: AbortSignal.timeout(15_000) };
    device = 'directUrl' in winner
      ? await readDevice(await fetch(`${winner.directUrl}/api/client-auth/pairing/redeem`, init))
      : await readDevice(await winner.tunnel.fetch('/api/client-auth/pairing/redeem', init));
  } finally {
    if ('tunnel' in winner) winner.tunnel.close();
  }
  if (!device) throw new Error('pairing-redeem-failed');
  const redeemed = 'directUrl' in winner ? { directUrl: winner.directUrl } : { relay: winner.relay };

  const relayCandidate = payload.candidates.find(
    (candidate): candidate is Extract<PairingEndpointCandidate, { type: 'relay' }> => candidate.type === 'relay',
  );
  const relay = redeemed.relay ?? parseHostRelay(relayCandidate);
  const firstDirectUrl = payload.candidates
    .filter((candidate): candidate is Extract<PairingEndpointCandidate, { type: 'lan' | 'tunnel' }> => candidate.type !== 'relay')
    .map((candidate) => normalizeHostUrl(candidate.url))
    .find((value): value is string => Boolean(value));
  const directUrl = redeemed.directUrl || firstDirectUrl;
  const url = directUrl || (relay ? relayHostDisplayUrl(relay.serverId) : null);
  if (!url) throw new Error('pairing-missing-transport');

  const serverId = payload.serverId ?? relay?.serverId;
  const existing = hosts.find(host => host.principalId === device.principalId
    && (serverId ? (host.serverId ?? host.relay?.serverId) === serverId : !host.relay && normalizeHostUrl(host.apiUrl || host.url) === url));
  const hostId = existing?.id || (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `host-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const nextHost: DesktopHost = {
    ...(existing || {}),
    id: hostId,
    label: payload.label || existing?.label || redactSensitiveUrl(url),
    url,
    apiUrl: directUrl,
    clientToken: device.token,
    ...(payload.serverId ? { serverId: payload.serverId } : {}),
    ...(device.principalId ? { principalId: device.principalId } : {}),
    ...(relay && { relay }),
    ...(relays.length > 1 && { relayRoutes: relays.map(parseHostRelay).filter((route): route is DesktopHostRelay => Boolean(route)) }),
  };
  return {
    hostId,
    hosts: existing
      ? hosts.map((host) => host.id === hostId ? nextHost : host)
      : [nextHost, ...hosts],
  };
};

export type HostProbeResult = {
  status: 'ok' | 'auth' | 'update-recommended' | 'incompatible' | 'wrong-service' | 'unreachable';
  latencyMs: number;
};

export type DesktopHostUrlResolution = {
  persistedUrl: string;
  redeemUrl: string | null;
  kind: 'normal-host' | 'tunnel-connect-link';
};

const SENSITIVE_QUERY_KEY = /^(t|.*(?:token|auth|secret|api).*)$/i;

export const normalizeHostUrl = (raw: string): string | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    return trimmed.split('#')[0] || null;
  } catch {
    return null;
  }
};

export const resolveDesktopHostUrl = (raw: string): DesktopHostUrlResolution | null => {
  const normalized = normalizeHostUrl(raw);
  if (!normalized) return null;

  try {
    const url = new URL(normalized);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    if (pathname === '/connect' && url.searchParams.has('t')) {
      return {
        persistedUrl: url.origin,
        redeemUrl: url.toString(),
        kind: 'tunnel-connect-link',
      };
    }
  } catch {
    return null;
  }

  return {
    persistedUrl: normalized,
    redeemUrl: null,
    kind: 'normal-host',
  };
};

export const redactSensitiveUrl = (raw: string): string => {
  const normalized = normalizeHostUrl(raw);
  if (!normalized) {
    return raw;
  }

  try {
    const url = new URL(normalized);
    // Redact embedded credentials (userinfo) to prevent leaking user:pass
    if (url.username || url.password) {
      url.username = '';
      url.password = '';
    }

    const keys = Array.from(new Set(Array.from(url.searchParams.keys())));
    for (const key of keys) {
      if (SENSITIVE_QUERY_KEY.test(key)) {
        url.searchParams.set(key, '[REDACTED]');
      }
    }
    return url.toString();
  } catch {
    return normalized;
  }
};

export const locationMatchesHost = (locationHref: string, hostUrl: string): boolean => {
  const normalizedCurrent = normalizeHostUrl(locationHref);
  const normalizedHost = normalizeHostUrl(hostUrl);
  if (!normalizedCurrent || !normalizedHost) {
    return false;
  }

  try {
    const current = new URL(normalizedCurrent);
    const host = new URL(normalizedHost);
    if (current.origin !== host.origin) {
      return false;
    }

    if (host.search && current.search !== host.search) {
      return false;
    }

    const hostPath = host.pathname.length > 1 ? host.pathname.replace(/\/+$/, '') : host.pathname;
    const currentPath = current.pathname.length > 1 ? current.pathname.replace(/\/+$/, '') : current.pathname;
    if (hostPath === '/') {
      return true;
    }
    return currentPath === hostPath || currentPath.startsWith(`${hostPath}/`);
  } catch {
    return false;
  }
};

const readString = (obj: Record<string, unknown>, key: string): string | null => {
  const val = obj[key];
  return typeof val === 'string' ? val : null;
};

const readNumber = (obj: Record<string, unknown>, key: string): number | null => {
  const val = obj[key];
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
};

const parseHost = (value: unknown): DesktopHost | null => {
  if (!isRecord(value)) return null;
  const id = readString(value, 'id');
  const label = readString(value, 'label');
  const url = readString(value, 'url');
  const apiUrl = readString(value, 'apiUrl') || readString(value, 'api_url');
  const clientToken = readString(value, 'clientToken') || readString(value, 'client_token');
  const serverId = readString(value, 'serverId');
  const principalId = readString(value, 'principalId');
  const requestHeaders = sanitizeRequestHeaders(value.requestHeaders);
  const relay = parseHostRelay(value.relay);
  const relayRoutes = Array.isArray(value.relayRoutes) ? value.relayRoutes.map(parseHostRelay)
    .filter((route): route is DesktopHostRelay => Boolean(route)) : [];
  if (!id || !label || !url) return null;
  return {
    id,
    label,
    url,
    ...(apiUrl ? { apiUrl } : {}),
    ...(clientToken ? { clientToken } : {}),
    ...(serverId ? { serverId } : {}),
    ...(principalId ? { principalId } : {}),
    ...(requestHeaders ? { requestHeaders } : {}),
    ...(relay ? { relay } : {}), ...(relayRoutes.length && { relayRoutes }),
  };
};

export const getDesktopHostApiUrl = (host: DesktopHost): string => {
  return normalizeHostUrl(host.apiUrl || host.url) || host.apiUrl || host.url;
};

export const LOCAL_HOST_ID = 'local';

export const desktopHostRuntimeKey = (host: DesktopHost): string => host.id === LOCAL_HOST_ID ? 'local' : `host:${host.id}`;

export const getDesktopLocalOrigin = (): string => {
  if (typeof window === 'undefined') return '';
  return window.__VARIN_LOCAL_ORIGIN__ || window.location.origin;
};

export const resolveCurrentHost = (hosts: DesktopHost[]) => {
  const currentHref = typeof window === 'undefined' ? '' : window.location.href;
  const localOrigin = hosts.find((host) => host.id === LOCAL_HOST_ID)?.url || getDesktopLocalOrigin();
  const runtimeApiBaseUrl = getRuntimeApiBaseUrl();
  const normalizedLocal = normalizeHostUrl(localOrigin) || localOrigin;
  const normalizedCurrent = normalizeHostUrl(currentHref) || currentHref;

  // Relay hosts share the window origin as their (virtual) API base, so URL
  // matching can't distinguish them — identify the active relay host by its
  // stable runtime key instead.
  const activeRuntimeKey = getRuntimeKey();
  const relayMatch = hosts.find((h) => h.relay && desktopHostRuntimeKey(h) === activeRuntimeKey);
  if (relayMatch) {
    return { id: relayMatch.id, label: relayMatch.label, url: relayMatch.url };
  }

  if (runtimeApiBaseUrl && locationMatchesHost(runtimeApiBaseUrl, localOrigin)) {
    return { id: LOCAL_HOST_ID, label: 'Local', url: normalizedLocal };
  }

  const runtimeMatch = hosts.find((h) => {
    return runtimeApiBaseUrl ? locationMatchesHost(runtimeApiBaseUrl, getDesktopHostApiUrl(h)) : false;
  });

  if (runtimeMatch) {
    return {
      id: runtimeMatch.id,
      label: runtimeMatch.label,
      url: normalizeHostUrl(getDesktopHostApiUrl(runtimeMatch)) || getDesktopHostApiUrl(runtimeMatch),
    };
  }

  if (currentHref && locationMatchesHost(currentHref, localOrigin)) {
    return { id: LOCAL_HOST_ID, label: 'Local', url: normalizedLocal };
  }

  const match = hosts.find((h) => {
    return currentHref ? locationMatchesHost(currentHref, h.url) : false;
  });

  if (match) {
    return { id: match.id, label: match.label, url: normalizeHostUrl(match.url) || match.url };
  }

  if (currentHref.startsWith('varin-ui://')) {
    return { id: LOCAL_HOST_ID, label: 'Local', url: normalizedLocal };
  }

  return {
    id: 'custom',
    label: redactSensitiveUrl(normalizedCurrent || 'Instance'),
    url: normalizedCurrent,
  };
};

const getInvoke = (): DesktopInvoke | null => {
  if (!hasDesktopInvoke()) return null;
  return (command, ...invocation) => invokeDesktop(command, ...invocation);
};

export const desktopHostsGet = async (): Promise<DesktopHostsConfig> => {
  const invoke = getInvoke();
  if (!invoke) {
    return hostConnectionRequest<DesktopHostsConfig>('/hosts');
  }

  const result: unknown = await invoke('desktop_hosts_get');
  if (!isRecord(result)) {
    return { hosts: [], defaultHostId: null, initialHostChoiceCompleted: false };
  }
  const raw = result;

  const hostsRaw = raw.hosts;
  const hosts = Array.isArray(hostsRaw)
    ? hostsRaw.map(parseHost).filter((h): h is DesktopHost => Boolean(h))
    : [];

  const defaultHostId =
    readString(raw, 'defaultHostId') ||
    readString(raw, 'default_host_id') ||
    readString(raw, 'defaultHostID');

  const initialHostChoiceCompleted =
    raw.initialHostChoiceCompleted === true || raw.initial_host_choice_completed === true;
  const localOrigin = readString(raw, 'localOrigin') || readString(raw, 'local_origin');

  return { hosts, defaultHostId, initialHostChoiceCompleted, localOrigin };
};

export const desktopHostsSet = async (config: DesktopHostsConfigInput): Promise<void> => {
  const invoke = getInvoke();
  if (!invoke) { await hostConnectionRequest('/hosts', 'PUT', config); return; }
  const input: DesktopHostsConfigInput = {
    hosts: config.hosts,
    defaultHostId: config.defaultHostId,
    ...(config.initialHostChoiceCompleted === undefined
      ? {}
      : { initialHostChoiceCompleted: config.initialHostChoiceCompleted }),
    ...(config.localClientToken === undefined
      ? {}
      : { localClientToken: config.localClientToken }),
  };
  await invoke('desktop_hosts_set', {
    input,
  });
};

export const desktopLocalClientTokenGet = async (): Promise<string> => {
  const invoke = getInvoke();
  if (!invoke) return '';
  const raw = await invoke('desktop_local_client_token_get').catch(() => null);
  return typeof raw === 'string' ? raw.trim() : '';
};

/**
 * Stable per-install identifier for this desktop. Used as the client dedupe key
 * so re-pairing or re-authenticating this desktop reuses its single device
 * record on a server instead of piling up duplicates. Empty string when not in
 * the desktop shell.
 */
export const desktopInstallIdGet = async (): Promise<string> => {
  const invoke = getInvoke();
  if (!invoke) return '';
  const raw = await invoke('desktop_install_id_get').catch(() => null);
  return typeof raw === 'string' ? raw.trim() : '';
};

const RELAY_PROBE_TIMEOUT_MS = 8_000;

const fetchRelayProbe = async (
  tunnel: ReturnType<typeof createRelayTunnelClient>,
  path: string,
  init?: RequestInit,
): Promise<Response> => {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), RELAY_PROBE_TIMEOUT_MS);
  try {
    return await tunnel.fetch(path, { ...init,
      signal: init?.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
};

/**
 * Reachability and client-auth check for a relay host: open a throwaway E2EE
 * tunnel, verify `/health`, then verify `/auth/session` with the saved bearer.
 * Relay hosts have no HTTP address for `desktopHostProbe`. Hard timeout: a
 * ghost relay registration (relay lost the host, host doesn't know) leaves the
 * tunnel in `connecting` forever — the probe must report unreachable instead
 * of hanging every status/switch flow with it.
 */
export const probeRelayDesktopHost = async (
  relay: DesktopHostRelay,
  // With `keepTunnel`, an 'ok' probe RETURNS its live tunnel (the caller owns
  // it — typically adopting it as the runtime tunnel, skipping a second
  // WebSocket connect + E2EE handshake); every other outcome closes it.
  options?: { routes?: DesktopHostRelay[] | undefined; keepTunnel?: boolean; clientToken?: string | null; requestHeaders?: Record<string, string> | null },
): Promise<HostProbeResult & { tunnel?: ReturnType<typeof createRelayTunnelClient>; relay?: DesktopHostRelay }> => {
  let auth: HostProbeResult | undefined;
  const result = await probeRelayRoutes([...(options?.routes ?? []), relay].filter(route => route.serverId === relay.serverId
    && route.hostEncPubJwk.x === relay.hostEncPubJwk.x && route.hostEncPubJwk.y === relay.hostEncPubJwk.y), relay.serverId, AbortSignal.timeout(3 * RELAY_PROBE_TIMEOUT_MS), async (route, signal) => {
    const tunnel = createRelayTunnelClient(route);
    const startedAt = Date.now();
    let keep = false;
    try {
      const response = await fetchRelayProbe(tunnel, '/health', { signal });
      if (!response.ok) return null;
      const headers = new Headers({ Accept: 'application/json' });
      for (const [name, value] of Object.entries(options?.requestHeaders || {})) {
        if (name.toLowerCase() !== 'authorization') headers.set(name, value);
      }
      const clientToken = options?.clientToken?.trim();
      if (clientToken) headers.set('Authorization', `Bearer ${clientToken}`);
      const session = await fetchRelayProbe(tunnel, '/auth/session', { headers, signal });
      const status = session.ok ? await session.json().catch(() => null) as { authenticated?: boolean } | null : null;
      if (session.status === 401 || session.status === 403 || status?.authenticated === false) {
        auth = { status: 'auth', latencyMs: Math.max(0, Date.now() - startedAt) };
        return null;
      }
      if (!session.ok || signal.aborted || tunnel.getStatus().draining) return null;
      keep = options?.keepTunnel === true;
      return { status: 'ok' as const, latencyMs: Math.max(0, Date.now() - startedAt), relay: route, ...(keep ? { tunnel } : {}) };
    } catch {
      return null;
    } finally {
      if (!keep) tunnel.close();
    }
  }, winner => winner.tunnel?.close());
  return result ?? auth ?? { status: 'unreachable', latencyMs: 0 };
};

export const desktopHostProbe = async (url: string, options?: { clientToken?: string | null; requestHeaders?: Record<string, string> | null; expectedServerId?: string | null }): Promise<HostProbeResult> => {
  const invoke = getInvoke();
  if (!invoke) {
    return hostConnectionRequest('/hosts/probe', 'POST', { url, ...options });
  }

  // `expectedServerId` makes the main-process probe verify the address's
  // UNAUTHENTICATED /health identity before sending the bearer token — required
  // when probing an address learned at runtime rather than typed by the user.
  const raw = await invoke('desktop_host_probe', { url, clientToken: options?.clientToken || undefined, requestHeaders: options?.requestHeaders || undefined, expectedServerId: options?.expectedServerId || undefined });
  if (!isRecord(raw)) {
    return { status: 'unreachable', latencyMs: 0 };
  }

  const rawStatus = raw.status;
  const status: HostProbeResult['status'] =
    rawStatus === 'ok' || rawStatus === 'auth' || rawStatus === 'update-recommended' || rawStatus === 'incompatible' || rawStatus === 'wrong-service' || rawStatus === 'unreachable'
      ? rawStatus
      : 'unreachable';

  const latencyMs = readNumber(raw, 'latencyMs') ?? readNumber(raw, 'latency_ms') ?? 0;
  return { status, latencyMs };
};

export const desktopOpenNewWindowAtUrl = async (url: string, options?: { clientToken?: string | null; requestHeaders?: Record<string, string> | null }): Promise<void> => {
  const invoke = getInvoke();
  if (!invoke) return;
  await invoke('desktop_new_window_at_url', { url, clientToken: options?.clientToken || undefined, requestHeaders: options?.requestHeaders || undefined });
};

/**
 * Open a saved host in a new window by id. Required for relay-capable hosts —
 * the new window boots the local UI and picks the transport itself (direct
 * first, E2EE tunnel fallback), which a fixed URL cannot express.
 */
export const desktopOpenNewWindowForHost = async (hostId: string): Promise<void> => {
  const invoke = getInvoke();
  if (!invoke) return;
  await invoke('desktop_new_window_for_host', { hostId });
};
