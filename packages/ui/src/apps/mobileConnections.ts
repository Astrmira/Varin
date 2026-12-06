// Saved-connection storage + the shared connect/unlock flow for the dedicated
// mobile app. Both the onboarding welcome screen and the Instances sheet drive
// connections through `useMobileConnection` so the health-check + progressive
// password unlock + client-token issuance + runtime switch all behave identically.
//
// Persistence model (deliberately simple so it is correct-by-inspection):
//   - Instance *metadata* (id/label/url/lastUsedAt + a `hasToken` flag) lives in
//     localStorage. On native it NEVER contains the client token.
//   - The client token lives in the OS secure store (iOS Keychain / Android
//     Keystore) via @aparajita/capacitor-secure-storage, keyed per instance URL.
//   - On web (browser-hosted mobile.html) there is no secure store, so the token
//     stays inline in localStorage — that surface is not the native security target.
//
// Token writes are AWAITED before we switch the runtime endpoint, so a successful
// unlock guarantees the token is actually persisted (no fire-and-forget).

import { readMobileSecret, removeMobileSecret, writeMobileSecret } from './mobileSecureStorage';
import { Capacitor } from '@capacitor/core';
import React from 'react';

import { useI18n } from '@/lib/i18n';
import { raceConnectionProbes, type ConnectionProbe } from '@/lib/connection-race';
import type { PairingConnectionPayload, PairingEndpointCandidate } from '@/lib/connectionPayload';
import { isCapacitorApp } from '@/lib/platform';
import { adoptRelayTunnel, getActiveRelayDescriptor, getActiveRelayTunnel, isRelayModeActive, setRelayFailoverRoutes } from '@/lib/relay/runtime-tunnel';
import { createRelayTunnelClient, RelayWireClosedError } from '@/lib/relay/tunnel-client';
import { runtimeFetch } from '@varin/application-client';
import { getRuntimeApiBaseUrl, getRuntimeKey, getRuntimeEndpointGeneration, switchRuntimeEndpointSafely, type RelayRuntimeDescriptor } from '@varin/application-client';
import { readRelayRouteMetadata, relayNodeUrl, RelayNodeCloseCode } from '@varin/application-client/relay-directory';
import { probeRelayRoutes } from '@/lib/relay/route-probes';
import { parseThreadDeepLinkHostKey } from './threadDeepLinkNavigation';

const MOBILE_CONNECTIONS_STORAGE_KEY = 'varin.mobile.connections.v1';
const MOBILE_DEVICE_ID_STORAGE_KEY = 'varin.mobile.deviceId';

// Stable per-install identifier for this phone, persisted in localStorage. Used
// as the client dedupe key so every way this device authenticates to a given
// server (pairing redeem OR password re-login) collapses to ONE device record
// instead of piling up a new row each time a token is minted. Different phones
// get different ids; browsers never mint device tokens at all.
const getMobileDeviceId = (): string => {
  try {
    const existing = window.localStorage.getItem(MOBILE_DEVICE_ID_STORAGE_KEY);
    if (existing && existing.trim()) return existing.trim();
    const generated = crypto.randomUUID();
    window.localStorage.setItem(MOBILE_DEVICE_ID_STORAGE_KEY, generated);
    return generated;
  } catch {
    // localStorage unavailable — fall back to an ephemeral id (dedupe degrades to
    // per-session, never worse than today's no-dedupe behavior).
    return crypto.randomUUID();
  }
};

// Server-side client dedupe key for this device (shared across pairing + login).
const mobileClientDedupeKey = (): string => `mobile:${getMobileDeviceId()}`;

// Display-only device metadata shown in the server's device list ("iOS",
// "Android"). Capacitor knows the native platform; no extra plugin needed.
const mobileDevicePlatform = (): string | undefined => {
  try {
    const platform = Capacitor.getPlatform();
    return platform === 'ios' || platform === 'android' ? platform : undefined;
  } catch {
    return undefined;
  }
};
const MOBILE_CONNECTIONS_LIMIT = 12;
const MOBILE_CONNECT_TIMEOUT_MS = 8000;
const MOBILE_NATIVE_HTTP_TIMEOUT_MS = 2500;
// Resume re-probe budget: on app wake we only need a quick "is this transport
// reachable right now?" answer, not the full 8s connect budget. A dead LAN
// candidate must fail fast so the relay fallback (or the switch back to LAN)
// feels instant instead of hanging for seconds.
const MOBILE_FAST_PROBE_TIMEOUT_MS = 2500;

export const createMobilePasswordOperationTracker = () => {
  let current = 0;
  return {
    begin: (): number => {
      current += 1;
      return current;
    },
    cancel: (): void => {
      current += 1;
    },
    isCurrent: (operation: number): boolean => operation === current,
  };
};

export type MobileConnectionMode = 'direct' | 'relay';

// Persisted relay transport config. This is connection metadata, not a secret
// (the host public key is public by construction) — but never log it raw; mask
// the key coordinates in any debug output.
export type MobileRelayConfig = Omit<RelayRuntimeDescriptor, 'grant'>;

// One reachable transport for a saved device: a direct HTTP URL, or the E2EE
// relay tunnel. A saved connection holds an ORDERED SET of these (index 0 tried
// first — LAN preferred, relay fallback) plus a single client token, and the app
// re-probes them on every connect/reconnect so the same device works at home
// (direct) and away (relay) without re-pairing.
export type MobileTransportCandidate =
  | { kind: 'direct'; url: string; scope?: 'lan' | 'public'; manual?: true }
  | { kind: 'relay'; relay: MobileRelayConfig };

export type MobileSavedConnection = {
  id: string;
  label: string;
  candidates: MobileTransportCandidate[];
  serverId?: string;
  runtimeKey?: string | undefined;
  principalId?: string | undefined;
  username?: string | undefined;
  lastUsedAt: number;
  // Native: a token exists in the secure store, keyed by this connection's `id`.
  hasToken?: boolean;
  // Web only: the token stored inline. On native this stays undefined in the list.
  clientToken?: string;
};

export type MobilePendingConnection = {
  id: string;
  label: string;
  candidates: MobileTransportCandidate[];
  serverId?: string | undefined;
  usernameRequired?: boolean | undefined;
  username?: string | undefined;
  // Present when the password unlock must ride the relay tunnel.
  relay?: MobileRelayConfig;
  relayGrant?: string;
};

// Input to `connect`. Either a raw URL/candidates for a NEW connection, or an
// existing saved connection's `id` + candidates for reconnect.
export type MobileConnectInput = {
  id?: string;
  url?: string;
  candidates?: MobileTransportCandidate[];
  clientToken?: string;
  label?: string;
  relay?: MobileRelayConfig;
  relayGrant?: string;
  password?: string;
  username?: string;
};

type MobileFetchResponse = {
  ok: boolean;
  status: number;
  source: 'native-http' | 'browser-fetch';
  json: () => Promise<unknown>;
};

type RelayUnavailable = 'relay-capacity' | 'relay-paused' | 'host-offline';
function relayUnavailable(error: unknown): RelayUnavailable | undefined {
  if (!(error instanceof RelayWireClosedError)) return;
  if (error.code === RelayNodeCloseCode.Capacity) return 'relay-capacity';
  if (error.code === RelayNodeCloseCode.NotRegistered) return 'host-offline';
}

type MobileRequestFailure = 'timeout' | 'refused' | 'network' | 'tls';
type MobileRequestResult = { response: MobileFetchResponse } | { failure: MobileRequestFailure };
type MobileRequestOptions = { totalTimeoutMs?: number; source?: MobileFetchResponse['source'] };

export type MobileConnectionAttemptFailure = { url: string } & (
  | { kind: MobileRequestFailure | RelayUnavailable | 'identity' | 'endpoint' }
  | { kind: 'http'; status: number }
);

export function mobileConnectionFailureMessage(failures: MobileConnectionAttemptFailure[]) {
  if (failures.length === 1) {
    const failure = failures[0];
    if (failure?.kind === 'tls') return 'mobile.connect.error.tls';
    if (failure?.kind === 'endpoint') return 'mobile.connect.error.endpoint';
    if (failure?.kind === 'identity') return 'mobile.connect.error.identity';
    if (failure?.kind === 'http') return failure.status === 403 ? 'mobile.connect.error.loginBlocked' : 'mobile.connect.error.http';
  }
  return 'mobile.connect.error.unreachable';
}

type MobileSessionStatus = {
  authenticated?: boolean;
  disabled?: boolean;
  scope?: string;
  usernameRequired?: boolean;
  passwordLogin?: boolean;
  tunnelLocked?: boolean;
};

type PairingRedeemResponse = {
  ok?: boolean;
  clientToken?: unknown;
  client?: { label?: unknown; principalId?: unknown } | null;
  server?: { label?: unknown; url?: unknown } | null;
};

// ---------------------------------------------------------------------------
// URL helpers
// ---------------------------------------------------------------------------

export const normalizeConnectionUrl = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const hasScheme = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed);
  const authority = trimmed.split(/[/?#]/, 1)[0] ?? '';
  // An unbracketed IPv6 literal is an address without a port.
  const address = !hasScheme && !authority.startsWith('[') && authority.indexOf(':') !== authority.lastIndexOf(':')
    ? `[${authority}]${trimmed.slice(authority.length)}`
    : trimmed;
  let url = new URL(hasScheme ? address : `https://${address}`);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Unsupported server URL scheme');
  if (url.username || url.password) throw new Error('Credentials in server URL');
  if (!hasScheme) {
    const { hostname } = url;
    const literalIp = hostname.startsWith('[') || /^(?:\d+\.){3}\d+$/.test(hostname);
    if (literalIp || !hostname.includes('.') || hostname.endsWith('.local')) url = new URL(`http://${address}`);
  }
  url.hash = '';
  url.search = '';
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/+$/, '');
};

export const getConnectionLabel = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

const getConnectionStorageKey = (url: string): string => {
  try {
    return normalizeConnectionUrl(url);
  } catch {
    return url.trim().replace(/\/+$/g, '');
  }
};

export const isSameConnectionUrl = (left: string, right: string): boolean =>
  getConnectionStorageKey(left) === getConnectionStorageKey(right);

// ---------------------------------------------------------------------------
// Relay helpers
// ---------------------------------------------------------------------------

// Stable identity for a relay connection. Also used as the runtime key passed
// to switchRuntimeEndpoint so "is this saved entry the active runtime?" checks
// can compare against getRuntimeKey().
export const relayConnectionRuntimeKey = (relay: MobileRelayConfig): string =>
  `relay:${relay.serverId}`;

// Stable, non-fetchable pseudo-URL for a relay-only device (display only).
const canonicalRelayUrl = (relay: MobileRelayConfig): string => `relay://${relay.serverId}`;

// --- Transport-candidate helpers on a saved connection ---
const directCandidates = (connection: { candidates: MobileTransportCandidate[] }): Array<Extract<MobileTransportCandidate, { kind: 'direct' }>> =>
  connection.candidates.filter((c): c is Extract<MobileTransportCandidate, { kind: 'direct' }> => c.kind === 'direct');

const relayCandidateOf = (connection: { candidates: MobileTransportCandidate[] }): MobileRelayConfig | null => {
  const found = connection.candidates.find((c) => c.kind === 'relay');
  return found && found.kind === 'relay' ? found.relay : null;
};

const relayCandidates = (candidates: MobileTransportCandidate[]) =>
  candidates.flatMap(candidate => candidate.kind === 'relay' ? [candidate.relay] : []);

function raceMobileRoutes<T>(
  candidates: MobileTransportCandidate[],
  probe: (url: string, signal: AbortSignal) => Promise<T | null>,
  relay: ConnectionProbe<T>[],
  signal?: AbortSignal,
): Promise<T | null> {
  const direct = directCandidates({ candidates });
  const manual = direct.filter(candidate => candidate.manual);
  const toProbes = (routes: typeof direct): ConnectionProbe<T>[] =>
    [...new Set(routes.map(candidate => candidate.url))].map(url => ({ run: signal => probe(url, signal) }));
  if (manual.length === 0) return raceConnectionProbes(toProbes(direct), relay, signal);
  return raceConnectionProbes(toProbes(manual), [
    ...toProbes(direct.filter(candidate => !candidate.manual)),
    ...relay,
  ], signal);
}

// Display URL for a saved connection: the first direct URL, else the relay
// pseudo-URL. Used only for the connections list UI.
export const connectionDisplayUrl = (connection: { candidates: MobileTransportCandidate[] }): string => {
  const direct = directCandidates(connection)[0];
  if (direct) return direct.url;
  const relay = relayCandidateOf(connection);
  return relay ? canonicalRelayUrl(relay) : '';
};

// Runtime identity for drafts and navigation. Older records retain the key
// already used by notification links and saved drafts.
const connectionRuntimeKey = (connection: { candidates: MobileTransportCandidate[]; runtimeKey?: string | undefined }): string => {
  if (connection.runtimeKey) return connection.runtimeKey;
  const relay = relayCandidateOf(connection);
  if (relay) return relayConnectionRuntimeKey(relay);
  const direct = directCandidates(connection)[0];
  return direct ? getConnectionStorageKey(direct.url) : '';
};

// Two candidate sets are the same device if they share a relay serverId or a
// normalized direct URL — used to dedupe saved connections on upsert.
const candidateSetsMatch = (a: MobileTransportCandidate[], b: MobileTransportCandidate[]): boolean => {
  const aRelay = a.find((c) => c.kind === 'relay');
  const aServerId = aRelay && aRelay.kind === 'relay' ? aRelay.relay.serverId : null;
  const aUrls = new Set(a.filter((c) => c.kind === 'direct').map((c) => getConnectionStorageKey((c as { url: string }).url)));
  return b.some((c) => {
    if (c.kind === 'relay') return aServerId !== null && c.relay.serverId === aServerId;
    return aUrls.has(getConnectionStorageKey(c.url));
  });
};

// Build the ordered candidate set for a newly typed/pasted server URL.
const directCandidatesFromUrl = (url: string): MobileTransportCandidate[] => {
  const normalized = (() => {
    try {
      return normalizeConnectionUrl(url);
    } catch {
      return '';
    }
  })();
  return normalized ? [{ kind: 'direct', url: normalized, manual: true }] : [];
};

// Resolve a connect request into an ordered candidate set: an explicit set
// (saved reconnect / pairing) wins, otherwise a typed URL and/or a relay
// descriptor. Direct is preferred (index 0), relay is the fallback.
const buildCandidatesFromInput = (input: MobileConnectInput): MobileTransportCandidate[] => {
  if (input.candidates && input.candidates.length > 0) return input.candidates;
  const list: MobileTransportCandidate[] = [];
  if (typeof input.url === 'string' && input.url.trim() && !/^relay:\/\//i.test(input.url.trim())) {
    list.push(...directCandidatesFromUrl(input.url));
  }
  if (input.relay) list.push({ kind: 'relay', relay: input.relay });
  return list;
};

const parseRelayConfig = (value: unknown): MobileRelayConfig | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const relayUrl = relayNodeUrl(record.relayUrl);
  if (!relayUrl || typeof record.relayUrl !== 'string') return null;
  if (typeof record.serverId !== 'string' || !record.serverId.trim()) return null;
  const jwk = record.hostEncPubJwk;
  if (!jwk || typeof jwk !== 'object' || Array.isArray(jwk)) return null;
  const key = jwk as Record<string, unknown>;
  if (key.kty !== 'EC' || key.crv !== 'P-256') return null;
  if (typeof key.x !== 'string' || !key.x || typeof key.y !== 'string' || !key.y) return null;
  return {
    relayUrl: record.relayUrl,
    ...readRelayRouteMetadata(record),
    ...(record.relayKind === 'official' ? { relayKind: 'official' as const } : {}),
    serverId: record.serverId,
    hostEncPubJwk: { kty: 'EC', crv: 'P-256', x: key.x, y: key.y },
  };
};

// ---------------------------------------------------------------------------
// Request helpers (native CapacitorHttp first — needed to reach plain-http LAN
// servers the secure webview cannot fetch — then a browser-fetch fallback).
// ---------------------------------------------------------------------------

// Android logcat prints objects as "[object Object]" — serialize so device logs
// are actually readable.
const logDetail = (detail: Record<string, unknown>): string => {
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
};

const logConnect = (step: string, detail: Record<string, unknown> = {}): void => {
  console.info('[mobile-connect]', step, logDetail(detail));
};

const logStorage = (step: string, detail: Record<string, unknown> = {}): void => {
  console.info('[mobile-storage]', step, logDetail(detail));
};

const parseMaybeJson = (value: unknown): unknown => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
};

const getJsonRequestData = (body: BodyInit | null | undefined): unknown => {
  if (typeof body !== 'string') return body ?? undefined;
  try {
    return JSON.parse(body) as unknown;
  } catch {
    return body;
  }
};

const classifyRequestFailure = (error: unknown): MobileRequestFailure => {
  // Capacitor can reject with either an Error or a native plugin error object.
  const record = error && typeof error === 'object' ? error as { code?: string; message?: string } : null;
  const reason = `${record?.code ?? ''} ${record?.message ?? String(error)}`;
  if (/certificate|CERT_|SSLHandshake|trust anchor|secure connection|ERR_SSL/i.test(reason)) return 'tls';
  if (/ECONNREFUSED|connection refused/i.test(reason)) return 'refused';
  if (/ETIMEDOUT|timed?\s*out|timeout/i.test(reason)) return 'timeout';
  return 'network';
};

const nativeHttpRequest = async (url: string, init: RequestInit | undefined, timeoutMs: number): Promise<MobileRequestResult> => {
  try {
    const { CapacitorHttp } = await import('@capacitor/core');
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    headers.origin = Capacitor.getPlatform() === 'ios' ? 'capacitor://localhost' : 'https://localhost';
    const response = await CapacitorHttp.request({
      url,
      method: init?.method || 'GET',
      headers,
      data: getJsonRequestData(init?.body),
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
      disableRedirects: init?.redirect === 'error',
    });
    return { response: {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      source: 'native-http',
      json: async () => parseMaybeJson(response.data),
    } };
  } catch (error) {
    console.warn('[mobile-connect]', 'native-http failed', logDetail({ url, error: error instanceof Error ? error.message : String(error) }));
    return { failure: classifyRequestFailure(error) };
  }
};

const browserFetchRequest = async (url: string, init?: RequestInit): Promise<MobileRequestResult> => {
  try {
    const response = await fetch(url, init);
    // Include the response body in the network deadline. An HTTP peer can
    // accept the request and send headers while leaving its JSON incomplete.
    const data = await response.json().catch(() => null);
    return { response: { ok: response.ok, status: response.status, source: 'browser-fetch', json: async () => data } };
  } catch (error) {
    console.warn('[mobile-connect]', 'browser-fetch failed', logDetail({ url, error: error instanceof Error ? error.message : String(error) }));
    return { failure: classifyRequestFailure(error) };
  }
};

const raceWithTimeout = async <T,>(timeoutMs: number, operation: Promise<T | null>, onTimeout?: () => void): Promise<T | null> => {
  let timeoutId: number | undefined;
  const timeout = new Promise<null>((resolve) => {
    timeoutId = window.setTimeout(() => {
      onTimeout?.();
      resolve(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([operation, timeout]);
  } catch {
    return null;
  } finally {
    if (timeoutId !== undefined) window.clearTimeout(timeoutId);
  }
};

const requestWithOutcome = async (
  url: string,
  init?: RequestInit,
  options?: MobileRequestOptions,
): Promise<MobileRequestResult> => {
  const total = options?.totalTimeoutMs ?? MOBILE_CONNECT_TIMEOUT_MS;
  const startedAt = Date.now();
  let nativeFailure: MobileRequestFailure | undefined;
  if (isCapacitorApp() && options?.source !== 'browser-fetch') {
    const budget = options?.source === 'native-http' ? total : Math.min(MOBILE_NATIVE_HTTP_TIMEOUT_MS, total);
    const native = await raceWithTimeout(budget, nativeHttpRequest(url, init, budget));
    if (native && 'response' in native) return native;
    nativeFailure = native?.failure ?? 'timeout';
    if (options?.source === 'native-http') return { failure: nativeFailure };
  }

  if (init?.signal?.aborted) return { failure: 'network' };
  const controller = new AbortController();
  const remainingMs = Math.max(1, total - (Date.now() - startedAt));
  const browser = await raceWithTimeout(
    remainingMs,
    browserFetchRequest(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal }),
    () => controller.abort(),
  );
  if (browser && 'response' in browser) return browser;
  const browserFailure = browser?.failure ?? 'timeout';
  return { failure: nativeFailure === 'tls' || browserFailure === 'tls' ? 'tls'
    : nativeFailure === 'refused' || browserFailure === 'refused' ? 'refused'
    : nativeFailure === 'timeout' || browserFailure === 'timeout' ? 'timeout' : 'network' };
};

const requestWithTimeout = async (url: string, init?: RequestInit, options?: MobileRequestOptions): Promise<MobileFetchResponse | null> => {
  const result = await requestWithOutcome(url, init, options);
  return 'response' in result ? result.response : null;
};

async function probeDirectHost(url: string, signal: AbortSignal, serverId?: string, legacyRelayId?: string, options?: MobileRequestOptions): Promise<
  { identity: string | undefined; source: MobileFetchResponse['source'] } | { failure: MobileConnectionAttemptFailure }
> {
  const result = await requestWithOutcome(`${url}/health`, { method: 'GET', redirect: 'error', signal }, options);
  if ('failure' in result) return { failure: { url, kind: result.failure } } as const;
  if (!result.response.ok) return { failure: { url, kind: 'http', status: result.response.status } } as const;
  const health = await result.response.json().catch(() => null) as { serverId?: unknown; status?: unknown } | null;
  const identity = typeof health?.serverId === 'string' && health.serverId ? health.serverId : undefined;
  if (serverId ? identity !== serverId : legacyRelayId && identity && identity !== legacyRelayId) {
    return { failure: { url, kind: 'identity' } } as const;
  }
  if (!identity && health?.status !== 'ok') return { failure: { url, kind: 'endpoint' } } as const;
  return { identity, source: result.response.source };
}

const readSessionStatus = async (response: { json: () => Promise<unknown> } | null): Promise<MobileSessionStatus | null> => {
  if (!response) return null;
  const payload = await response.json().catch(() => null);
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  return {
    authenticated: typeof record.authenticated === 'boolean' ? record.authenticated : undefined,
    disabled: typeof record.disabled === 'boolean' ? record.disabled : undefined,
    scope: typeof record.scope === 'string' ? record.scope : undefined,
    usernameRequired: record.usernameRequired === true,
    passwordLogin: typeof record.passwordLogin === 'boolean' ? record.passwordLogin : undefined,
    tunnelLocked: record.tunnelLocked === true,
  };
};

async function passwordFailureMessage(response: { status: number; json: () => Promise<unknown> }) {
  if (response.status === 429) return 'mobile.connect.error.rateLimited';
  const body = await response.json().catch(() => null) as { error?: unknown; code?: unknown; tunnelLocked?: unknown; passwordLogin?: unknown } | null;
  if (body?.tunnelLocked === true || body?.passwordLogin === false) return 'mobile.connect.error.pairingRequired';
  if (response.status === 401 && (body?.code === 'invalid_credentials' || body?.error === 'Invalid credentials')) {
    return 'mobile.connect.error.passwordFailed';
  }
  if ([401, 403, 404, 405].includes(response.status)) return 'mobile.connect.error.loginBlocked';
  return 'mobile.connect.error.http';
}

// ---------------------------------------------------------------------------
// Relay connect helpers
// ---------------------------------------------------------------------------

const RELAY_CONNECT_TIMEOUT_MS = 15_000;

type RelayProbeOutcome = 'ok' | 'needs-login' | 'auth-failed' | 'unreachable' | RelayUnavailable;

type RelayProbeResult = {
  outcome: RelayProbeOutcome;
  // The live tunnel on 'ok' when the caller asked to keep it (adopted as the
  // runtime tunnel by switchToTransport, saving a second connect+handshake).
  tunnel?: ReturnType<typeof createRelayTunnelClient>;
};

// Probe /auth/session through a tunnel — the relay counterpart of the direct
// flow's pre-switch reachability/auth probe. No /health round-trip: the E2EE
// handshake already proves the host's identity (only the paired server owns
// the private key for the pinned hostEncPubJwk), and /auth/session proves both
// liveness and token validity in one request. Cookies never ride the tunnel,
// so the cookie-only-session special case from the direct flow does not apply.
// With `keepTunnel`, an 'ok' result RETURNS the open tunnel (caller owns it);
// every other path closes it.
const probeRelaySession = async (
  relay: MobileRelayConfig,
  token?: string,
  grant?: string,
  timeoutMs: number = RELAY_CONNECT_TIMEOUT_MS,
  options?: { keepTunnel?: boolean; signal?: AbortSignal },
): Promise<RelayProbeResult> => {
  const tunnel = createRelayTunnelClient({
    ...relay,
    ...(grant ? { grant } : {}),
  });
  const finish = (outcome: RelayProbeOutcome): RelayProbeResult => {
    if (outcome === 'ok' && options?.keepTunnel) return { outcome, tunnel };
    tunnel.close();
    return { outcome };
  };
  try {
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
    const session = await raceWithTimeout(timeoutMs, tunnel.fetch('/auth/session', {
      headers, ...(options?.signal ? { signal: options.signal } : {}),
    }));
    logConnect('relay:session', { ok: session?.ok === true, status: session?.status ?? null, hasToken: Boolean(token) });
    if (!session) return finish('unreachable');
    if (session.status === 401) return finish(token ? 'auth-failed' : 'needs-login');
    if (!session.ok && session.status !== 404) return finish('auth-failed');
    const status = await readSessionStatus(session);
    if (status && status.disabled !== true && status.authenticated === false) {
      return finish(token ? 'auth-failed' : 'needs-login');
    }
    return finish('ok');
  } catch (error) {
    return finish(tunnel.getStatus().unavailable === 'paused' ? 'relay-paused' : relayUnavailable(error) ?? 'unreachable');
  }
};

const switchToRelayRuntime = (
  relay: MobileRelayConfig,
  clientToken: string | null,
  grant?: string,
  runtimeKey?: string,
  liveTunnel?: ReturnType<typeof createRelayTunnelClient>,
  beforeCommit?: () => void,
): Promise<void> => {
  // Relay mode has no network base URL: runtimeFetch intercepts runtime paths on
  // the current window origin and rides the E2EE tunnel, so the window origin is
  // the correct virtual API base. The runtime key carries the real device
  // identity (stable across a device's transports so LAN⇄relay is not treated
  // as an instance switch).
  const apiBaseUrl = typeof window !== 'undefined' ? window.location.origin : '';
  const descriptor = {
    ...relay,
    ...(grant ? { grant } : {}),
  };
  return switchRuntimeEndpointSafely({
    apiBaseUrl,
    clientToken,
    runtimeKey: runtimeKey ?? relayConnectionRuntimeKey(relay),
    relay: descriptor,
  }, {
    beforeCommit: () => {
      beforeCommit?.();
      // Adopt only after the previous runtime's durability blockers have
      // completed. The commit then reuses this already-authenticated tunnel.
      if (liveTunnel) adoptRelayTunnel(descriptor, liveTunnel, Boolean(runtimeKey && runtimeKey === getRuntimeKey()));
    },
  }).catch(error => {
    if (liveTunnel && liveTunnel !== getActiveRelayTunnel()) liveTunnel.close();
    throw error;
  });
};

// ---------------------------------------------------------------------------
// Metadata storage (localStorage) — never holds the token on native.
// ---------------------------------------------------------------------------

const parseCandidate = (value: unknown): MobileTransportCandidate | null => {
  if (!value || typeof value !== 'object') return null;
  const c = value as Record<string, unknown>;
  if (c.kind === 'direct') {
    return typeof c.url === 'string' && c.url.trim() ? { kind: 'direct', url: c.url,
      ...(c.scope === 'lan' || c.scope === 'public' ? { scope: c.scope } : {}),
      ...(c.manual === true ? { manual: true } : {}) } : null;
  }
  if (c.kind === 'relay') {
    const relay = parseRelayConfig(c.relay);
    return relay ? { kind: 'relay', relay } : null;
  }
  return null;
};

// Migrate a pre-candidates entry ({ url, mode, relay }) to a candidate set.
const migrateLegacyCandidates = (c: Record<string, unknown>): MobileTransportCandidate[] => {
  if (c.mode === 'relay') {
    const relay = parseRelayConfig(c.relay);
    return relay ? [{ kind: 'relay', relay }] : [];
  }
  return typeof c.url === 'string' ? directCandidatesFromUrl(c.url) : [];
};

const readConnections = (): MobileSavedConnection[] => {
  if (typeof window === 'undefined') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(window.localStorage.getItem(MOBILE_CONNECTIONS_STORAGE_KEY) || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const native = isCapacitorApp();
  return parsed
    .flatMap((item): MobileSavedConnection[] => {
      if (!item || typeof item !== 'object') return [];
      const c = item as Record<string, unknown>;
      if (typeof c.id !== 'string') return [];
      // Prefer the candidates array; fall back to migrating a legacy entry. An
      // entry with no usable transport is dropped rather than misrepresented.
      const candidates = Array.isArray(c.candidates)
        ? c.candidates.map(parseCandidate).filter((x): x is MobileTransportCandidate => Boolean(x))
        : migrateLegacyCandidates(c);
      // Older records did not distinguish a single typed address from one
      // learned during pairing. Preserve it when its source is ambiguous.
      const first = candidates[0];
      if (candidates.length === 1 && first?.kind === 'direct' && !first.scope) first.manual = true;
      if (candidates.length === 0 && typeof c.serverId !== 'string') return [];
      const inlineToken = typeof c.clientToken === 'string' && c.clientToken.trim() ? c.clientToken : undefined;
      const label = typeof c.label === 'string' && c.label.trim() ? c.label : getConnectionLabel(connectionDisplayUrl({ candidates }));
      const base: MobileSavedConnection = {
        id: c.id,
        label,
        candidates,
        ...(typeof c.runtimeKey === 'string' && c.runtimeKey ? { runtimeKey: c.runtimeKey } : {}),
        ...(typeof c.principalId === 'string' && c.principalId ? { principalId: c.principalId } : {}),
        ...(typeof c.username === 'string' && c.username ? { username: c.username } : {}),
        ...(typeof c.serverId === 'string' && c.serverId ? { serverId: c.serverId } : {}),
        lastUsedAt: typeof c.lastUsedAt === 'number' ? c.lastUsedAt : 0,
      };
      if (native) return [{ ...base, hasToken: Boolean(c.hasToken) || Boolean(inlineToken) }];
      return [{ ...base, clientToken: inlineToken, hasToken: Boolean(inlineToken) }];
    })
    .sort((a, b) => b.lastUsedAt - a.lastUsedAt);
};

const serializeCandidate = (c: MobileTransportCandidate): unknown =>
  c.kind === 'relay'
    ? { kind: 'relay', relay: c.relay }
    : { kind: 'direct', url: c.url, scope: c.scope, manual: c.manual };

const writeConnections = (connections: MobileSavedConnection[]): void => {
  if (typeof window === 'undefined') return;
  const native = isCapacitorApp();
  const serialized = connections.slice(0, MOBILE_CONNECTIONS_LIMIT).map((c) => {
    // grant/token never land here — only transport metadata.
    const shared = {
      id: c.id,
      label: c.label,
      candidates: c.candidates.map(serializeCandidate),
      serverId: c.serverId,
      runtimeKey: c.runtimeKey,
      principalId: c.principalId,
      username: c.username,
      lastUsedAt: c.lastUsedAt,
    };
    return native
      ? { ...shared, hasToken: Boolean(c.hasToken || c.clientToken) }
      : { ...shared, clientToken: c.clientToken };
  });
  try {
    window.localStorage.setItem(MOBILE_CONNECTIONS_STORAGE_KEY, JSON.stringify(serialized));
  } catch (error) {
    console.warn('[mobile-storage] failed to persist connection metadata', error);
  }
};

type MobileConnectionDraft = Pick<MobileSavedConnection, 'label' | 'candidates' | 'clientToken' | 'hasToken'> & {
  id?: string;
  serverId?: string | null | undefined;
  principalId?: string | undefined;
  username?: string | undefined;
  runtimeKey?: string | undefined;
};

const upsertConnectionInList = (
  connections: MobileSavedConnection[],
  draft: MobileConnectionDraft,
): MobileSavedConnection[] => {
  const existing = connections.find(
    (item) => draft.id ? item.id === draft.id : draft.serverId ? item.serverId === draft.serverId && item.principalId === draft.principalId : candidateSetsMatch(item.candidates, draft.candidates),
  );
  const serverId = draft.serverId === undefined ? existing?.serverId : draft.serverId;
  const native = isCapacitorApp();
  const next: MobileSavedConnection = {
    id: draft.id || existing?.id || crypto.randomUUID(),
    runtimeKey: draft.runtimeKey ?? existing?.runtimeKey ?? (existing ? connectionRuntimeKey(existing) : undefined),
    username: draft.username ?? existing?.username,
    principalId: draft.principalId ?? existing?.principalId,
    label: draft.label,
    candidates: draft.candidates,
    ...(serverId ? { serverId } : {}),
    lastUsedAt: Date.now(),
    ...(native
      ? { hasToken: draft.hasToken ?? (Boolean(draft.clientToken) || existing?.hasToken || false) }
      : { clientToken: draft.clientToken ?? existing?.clientToken, hasToken: Boolean(draft.clientToken ?? existing?.clientToken) }),
  };
  return [
    next,
    ...connections.filter((item) => item.id !== next.id),
  ].slice(0, MOBILE_CONNECTIONS_LIMIT);
};

// ---------------------------------------------------------------------------
// Secure token storage (native only), per-instance URL. Every call is bounded
// so a hung/unavailable Keychain can never block the connect flow.
// ---------------------------------------------------------------------------

const readSecureToken = async (key: string): Promise<string | undefined> => {
  logStorage('secure:read-start', { key });
  const value = await readMobileSecret('token', key);
  const token = typeof value === 'string' && value.trim() ? value : undefined;
  logStorage('secure:read', { key, hasToken: Boolean(token) });
  return token;
};

const writeSecureToken = async (key: string, token: string): Promise<boolean> => {
  logStorage('secure:write-start', { key });
  const ok = await writeMobileSecret('token', key, token);
  logStorage('secure:write', { key, ok });
  return ok;
};

const deleteSecureToken = async (key: string): Promise<void> => {
  await removeMobileSecret('token', key);
};

// ---------------------------------------------------------------------------
// Public storage API
// ---------------------------------------------------------------------------

// One-time migration: a legacy localStorage record on native might still carry an
// inline `clientToken`. Move it into the secure store and strip the metadata.
export const migrateLegacyInlineTokenRecords = async (
  records: unknown[],
  migrateToken: (url: string, token: string) => Promise<boolean>,
): Promise<{ records: unknown[]; migrated: number; failed: number }> => {
  let migrated = 0;
  let failed = 0;
  const next = await Promise.all(records.map(async (item) => {
    if (!item || typeof item !== 'object') return item;
    const record = item as Record<string, unknown>;
    const url = typeof record.url === 'string' ? record.url : null;
    const token = typeof record.clientToken === 'string' ? record.clientToken.trim() : '';
    if (!url || !token) return item;
    if (!await migrateToken(url, token)) {
      failed += 1;
      return item;
    }
    migrated += 1;
    const { clientToken: _removed, ...metadata } = record;
    void _removed;
    return { ...metadata, hasToken: true };
  }));
  return { records: next, migrated, failed };
};

const migrateLegacyInlineTokens = async (): Promise<void> => {
  if (typeof window === 'undefined' || !isCapacitorApp()) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(window.localStorage.getItem(MOBILE_CONNECTIONS_STORAGE_KEY) || '[]');
  } catch {
    return;
  }
  if (!Array.isArray(parsed)) return;
  const legacy = parsed.filter((item): item is { url: string; clientToken: string } =>
    Boolean(item) && typeof item === 'object'
    && typeof (item as { url?: unknown }).url === 'string'
    && typeof (item as { clientToken?: unknown }).clientToken === 'string'
    && Boolean((item as { clientToken: string }).clientToken.trim()));
  if (legacy.length === 0) return;
  logStorage('secure:migrate-start', { count: legacy.length });
  const result = await migrateLegacyInlineTokenRecords(parsed, async (url, token) => {
    const key = getConnectionStorageKey(url);
    if (!await writeSecureToken(key, token)) return false;
    return await readSecureToken(key) === token;
  });
  if (result.migrated > 0) {
    try {
      window.localStorage.setItem(MOBILE_CONNECTIONS_STORAGE_KEY, JSON.stringify(result.records));
    } catch (error) {
      console.warn('[mobile-storage] failed to finalize secure token migration', error);
      return;
    }
  }
  logStorage('secure:migrate-done', { migrated: result.migrated, failed: result.failed });
};

const deviceCredentialKey = (id: string): string => `connection:${id}`;
let connectionIntent = 0;
const readSavedToken = async (connection: MobileSavedConnection): Promise<string | undefined> => {
  const current = await readSecureToken(deviceCredentialKey(connection.id));
  if (current) return current;
  const legacy = await readSecureToken(connectionRuntimeKey(connection));
  if (!legacy) return undefined;
  // The old runtime key is still valid for drafts and notifications. Only the
  // credential moves. A failed secure-store write leaves the old value usable.
  const key = deviceCredentialKey(connection.id);
  if (await writeSecureToken(key, legacy) && await readSecureToken(key) === legacy
    && !readConnections().some(other => other.id !== connection.id && connectionRuntimeKey(other) === connectionRuntimeKey(connection))) {
    await deleteSecureToken(connectionRuntimeKey(connection));
  }
  return legacy;
};

export const loadMobileConnections = async (): Promise<MobileSavedConnection[]> => {
  await migrateLegacyInlineTokens();
  return readConnections();
};

export const upsertMobileConnection = async (
  connection: MobileConnectionDraft,
): Promise<MobileSavedConnection[]> => {
  const next = upsertConnectionInList(readConnections(), connection);
  if (isCapacitorApp() && connection.clientToken && next[0]) {
    if (!await writeSecureToken(deviceCredentialKey(next[0].id), connection.clientToken)) return readConnections();
  }
  writeConnections(next);
  return next;
};

export const deleteMobileConnection = async (id: string): Promise<MobileSavedConnection[]> => {
  const connections = readConnections();
  const removed = connections.find((connection) => connection.id === id) ?? null;
  const next = connections.filter((connection) => connection.id !== id);
  writeConnections(next);
  if (removed && isCapacitorApp()) {
    await deleteSecureToken(deviceCredentialKey(removed.id));
    if (!next.some(other => connectionRuntimeKey(other) === connectionRuntimeKey(removed))) await deleteSecureToken(connectionRuntimeKey(removed));
  }
  return next;
};

// The transport a connect/reconnect settled on. A relay transport MAY carry
// the already-open probe tunnel; switchToTransport adopts it as the runtime
// tunnel instead of dialing a fresh one.
type ChosenTransport =
  | { kind: 'direct'; url: string; serverId?: string | undefined }
  | { kind: 'relay'; relay: MobileRelayConfig; tunnel?: ReturnType<typeof createRelayTunnelClient> };

type ProbeResult =
  | { status: 'ok'; transport: ChosenTransport }
  | {
      status: 'needs-login';
      passwordTransport?: Extract<LiveTransport, { kind: 'direct' }>;
      usernameRequired?: boolean | undefined;
      pairingRequired?: boolean | undefined;
    }
  | { status: 'unreachable'; reason?: RelayUnavailable; failures?: MobileConnectionAttemptFailure[] };

export const probeConnectionCandidates = async (
  candidates: MobileTransportCandidate[],
  token: string | undefined,
  options?: { fast?: boolean; serverId?: string; reuseActiveRelay?: boolean; signal?: AbortSignal },
): Promise<ProbeResult> => {
  const requestOptions = options?.fast ? { totalTimeoutMs: MOBILE_FAST_PROBE_TIMEOUT_MS } : undefined;
  const legacyRelayId = relayCandidateOf({ candidates })?.serverId;
  let loginRequired: Extract<ProbeResult, { status: 'needs-login' }> | undefined;
  let reason: RelayUnavailable | undefined;
  const failures: MobileConnectionAttemptFailure[] = [];
  const transport = await raceMobileRoutes<ChosenTransport>(
    candidates,
    async (address, signal) => {
      const url = normalizeConnectionUrl(address);
      const host = await probeDirectHost(url, signal, options?.serverId, legacyRelayId, requestOptions);
      if (signal.aborted) return null;
      if ('failure' in host) {
        failures.push(host.failure);
        return null;
      }
      const result = await requestWithOutcome(`${url}/auth/session`, {
        ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
        credentials: token ? 'omit' : 'include', redirect: 'error', signal,
      }, { ...requestOptions, source: host.source });
      if (signal.aborted) return null;
      if ('failure' in result) {
        failures.push({ url, kind: result.failure });
        return null;
      }
      const response = result.response;
      const session = await readSessionStatus(response);
      if (response.status === 401 && session?.authenticated === false
        || (response.ok && session?.authenticated === true && !token && isCapacitorApp() && !session.disabled && session.scope !== 'client')) {
        const pairingRequired = session?.passwordLogin === false || session?.tunnelLocked === true;
        if (!loginRequired || (loginRequired.pairingRequired && !pairingRequired)) {
          loginRequired = {
            status: 'needs-login', usernameRequired: session?.usernameRequired, pairingRequired,
            ...(!pairingRequired && { passwordTransport: { kind: 'direct', url, source: host.source, serverId: host.identity } }),
          };
        }
        return null;
      }
      if (response.ok && session?.authenticated === true) return { kind: 'direct', url, serverId: host.identity };
      failures.push(response.ok ? { url, kind: 'endpoint' } : { url, kind: 'http', status: response.status });
      return null;
    },
    relayCandidates(candidates).length ? [{
      async run(signal) {
        let skipUrl: string | undefined;
        if (options?.reuseActiveRelay) {
          const activeTunnel = getActiveRelayTunnel();
          const activeRelay = getActiveRelayDescriptor();
          const matching = activeRelay && relayCandidates(candidates).find(relay => relay.serverId === activeRelay.serverId
            && relay.hostEncPubJwk.x === activeRelay.hostEncPubJwk.x && relay.hostEncPubJwk.y === activeRelay.hostEncPubJwk.y);
          if (activeTunnel && activeRelay && matching && activeTunnel.getStatus().draining) skipUrl = activeRelay.relayUrl;
          else if (activeTunnel?.getStatus().state === 'connected' && activeRelay && matching) {
            const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
            const response = await raceWithTimeout(MOBILE_FAST_PROBE_TIMEOUT_MS, activeTunnel.fetch('/auth/session', { signal, headers }).catch(() => null));
            const status = await readSessionStatus(response);
            if (response?.ok && status?.authenticated === true) return { kind: 'relay', relay: { ...matching, ...activeRelay } };
            if (response?.status === 401 && status?.authenticated === false) {
              loginRequired ??= { status: 'needs-login', usernameRequired: status.usernameRequired, pairingRequired: status.passwordLogin === false };
            }
          }
        }
        return probeRelayRoutes<ChosenTransport, MobileRelayConfig>(relayCandidates(candidates), options?.serverId, signal, async (relay, attemptSignal) => {
          const { outcome, tunnel } = await probeRelaySession(relay, token, undefined,
            options?.fast ? MOBILE_FAST_PROBE_TIMEOUT_MS : MOBILE_CONNECT_TIMEOUT_MS, { keepTunnel: true, signal: attemptSignal });
          if (outcome === 'ok') return { kind: 'relay', relay, tunnel };
          if (outcome === 'needs-login' || outcome === 'auth-failed') loginRequired ??= { status: 'needs-login' };
          if (outcome === 'relay-capacity' || outcome === 'relay-paused' || outcome === 'host-offline' && !reason) reason = outcome;
          return null;
        }, connection => { if (connection.kind === 'relay') connection.tunnel?.close(); }, skipUrl, () => { reason ??= 'relay-paused'; });
      },
      release(connection) { if (connection.kind === 'relay') connection.tunnel?.close(); },
    }] : [],
    options?.signal,
  );
  return transport ? { status: 'ok', transport } : loginRequired ?? {
    status: 'unreachable', ...(reason && { reason }), ...(failures.length && { failures }),
  };
};

// Switch the runtime to a chosen transport. `runtimeKey` is the STABLE device
// identity — passing the same key for a device's LAN and relay transports makes a
// LAN⇄relay swap a transport-only change (not an instance switch), so the app can
// keep the user's session instead of tearing everything down.
const switchToTransport = (
  transport: ChosenTransport,
  token: string | null,
  options?: { runtimeKey?: string; grant?: string; beforeCommit?: () => void },
): Promise<void> => {
  const switching = transport.kind === 'relay'
    ? switchToRelayRuntime(transport.relay, token, options?.grant, options?.runtimeKey, transport.tunnel, options?.beforeCommit)
    : switchRuntimeEndpointSafely({ apiBaseUrl: transport.url, clientToken: token, runtimeKey: options?.runtimeKey }, options);
  return switching.then(() => {
    const active = findActiveConnection();
    setRelayFailoverRoutes(active ? relayCandidates(active.candidates) : transport.kind === 'relay' ? [transport.relay] : []);
    // Every live connection is an opportunity to learn the server's CURRENT LAN
    // addresses (pairing-payload candidates go stale when DHCP reassigns the
    // host's IP). Background-only: never blocks or repaints the connect flow.
    scheduleCandidateRefresh();
  });
};

// The display label of the instance cold-launch auto-connect will try (the
// most-recently-used saved connection) — shown on the launch splash while the
// connect races run. Null when there is nothing to auto-connect to.
export const getAutoConnectTargetLabel = (): string | null => {
  const candidate = readConnections()[0];
  return candidate?.label?.trim() ? candidate.label : null;
};

// Cold-launch auto-connect: silently reconnect to the most-recently-used saved
// instance so a returning user (and notification deep-links) land straight in the
// app instead of the connect screen. Probes the device's candidates in order, so
// it lands on whichever transport is reachable right now. Returns true and switches
// the runtime endpoint when reachable AND we already have a usable bearer token;
// returns false — caller shows the connect screen — when there is no saved
// instance, it's unreachable, or it needs a (re)login. No prompts or UI state.
export type AutoConnectOutcome =
  | { status: 'connected' }
  | { status: 'no-candidate' }
  | { label: string; status: 'needs-login'; pairingRequired?: boolean | undefined }
  | { label: string; status: 'unreachable'; failures?: MobileConnectionAttemptFailure[] };

export const autoConnectLastInstance = async (
  options?: { fast?: boolean; skipIfConnected?: boolean },
): Promise<AutoConnectOutcome> => {
  const fast = options?.fast !== false;
  const intent = connectionIntent;
  await migrateLegacyInlineTokens();
  const candidate = readConnections()[0]; // sorted most-recent-first
  if (!candidate) return { status: 'no-candidate' };

  const token = isCapacitorApp() ? candidate.hasToken ? await readSavedToken(candidate) : undefined : candidate.clientToken;

  const result = await probeConnectionCandidates(candidate.candidates, token, { fast, serverId: candidate.serverId });
  if (result.status === 'needs-login') return { label: candidate.label, status: 'needs-login', pairingRequired: result.pairingRequired };
  if (result.status !== 'ok') return { label: candidate.label, status: 'unreachable', ...(result.failures && { failures: result.failures }) };
  // A slow background retry must not replace a connection the user selected
  // manually while it was running.
  if (intent !== connectionIntent || (options?.skipIfConnected && getRuntimeApiBaseUrl())) {
    if (result.transport.kind === 'relay') result.transport.tunnel?.close();
    return { status: 'no-candidate' };
  }
  await upsertMobileConnection({ id: candidate.id, label: candidate.label, candidates: candidate.candidates }); // bump lastUsedAt (keeps token)
  await switchToTransport(result.transport, token ?? null, { runtimeKey: connectionRuntimeKey(candidate) });
  return { status: 'connected' };
};

// A live transport a redeem/login settled on: a reachable direct URL, or an OPEN
// relay tunnel the caller must close after use.
type LiveTransport =
  | { kind: 'direct'; url: string; source: MobileFetchResponse['source']; serverId?: string | undefined }
  | { kind: 'relay'; relay: MobileRelayConfig; tunnel: ReturnType<typeof createRelayTunnelClient> };

// Convert pairing-payload candidates into ordered mobile transport candidates:
// priority number ascending, relay last on ties (relay is the fallback), invalid
// entries dropped. The resulting order is what gets persisted and re-probed.
const pairingCandidatesToMobile = (candidates: PairingEndpointCandidate[]): MobileTransportCandidate[] =>
  [...candidates]
    .sort((left, right) => {
      const delta = (left.priority ?? 100) - (right.priority ?? 100);
      if (delta !== 0) return delta;
      const rank = (c: PairingEndpointCandidate): number => (c.type === 'relay' ? 2 : c.url.startsWith('https://') ? 0 : 1);
      return rank(left) - rank(right);
    })
    .flatMap((c): MobileTransportCandidate[] => {
      if (c.type === 'relay') {
        const relay = parseRelayConfig(c);
        return relay ? [{ kind: 'relay', relay }] : [];
      }
      const url = normalizeConnectionUrl(c.url);
      return url ? [{ kind: 'direct', url, scope: c.type === 'lan' ? 'lan' : 'public' }] : [];
    });

// Probe LAN addresses together. A dead adapter can otherwise hold up the
// working address for an entire network timeout. Only the winning transport
// receives the one-time credential.
export const establishLiveTransport = async (
  candidates: MobileTransportCandidate[],
  serverId?: string,
  signal?: AbortSignal,
): Promise<{ transport: LiveTransport | null; failures: MobileConnectionAttemptFailure[] }> => {
  const failures: MobileConnectionAttemptFailure[] = [];
  const legacyRelayId = relayCandidateOf({ candidates })?.serverId;
  const transport = await raceMobileRoutes<LiveTransport>(
    candidates,
    async (url, probeSignal) => {
      const host = await probeDirectHost(url, probeSignal, serverId, legacyRelayId);
      if (probeSignal.aborted) return null;
      if ('failure' in host) {
        failures.push(host.failure);
        return null;
      }
      return { kind: 'direct', url, source: host.source, serverId: host.identity };
    },
    relayCandidates(candidates).length ? [{
      run: probeSignal => probeRelayRoutes<LiveTransport, MobileRelayConfig>(relayCandidates(candidates), serverId, probeSignal, async (relay, attempt) => {
        const tunnel = createRelayTunnelClient(relay);
        try {
          const health = await raceWithTimeout(RELAY_CONNECT_TIMEOUT_MS, tunnel.fetch('/health', { signal: attempt }));
          if (health?.ok && !attempt.aborted && !tunnel.getStatus().draining) return { kind: 'relay', relay, tunnel };
        } catch (error) {
          failures.push({ url: relay.relayUrl, kind: relayUnavailable(error) ?? 'network' });
          tunnel.close();
          return null;
        }
        tunnel.close();
        if (!attempt.aborted) failures.push({ url: relay.relayUrl, kind: 'network' });
        return null;
      }, connection => { if (connection.kind === 'relay') connection.tunnel.close(); }, undefined,
      relay => { failures.push({ url: relay.relayUrl, kind: 'relay-paused' }); }),
      release(connection: LiveTransport) {
        if (connection.kind === 'relay') connection.tunnel.close();
      },
    }] : [],
    signal,
  );
  return { transport, failures: transport ? [] : failures };
};

// The saved device currently bound to the runtime, matched by its stable key.
export const findActiveConnection = (): MobileSavedConnection | null => {
  const runtimeKey = getRuntimeKey();
  if (!runtimeKey) return null;
  return readConnections().find((connection) => connectionRuntimeKey(connection) === runtimeKey) ?? null;
};

// Exported for the connections list: is this saved device the active runtime?
export const isActiveRuntimeConnection = (connection: MobileSavedConnection): boolean => {
  const runtimeKey = getRuntimeKey();
  return Boolean(runtimeKey) && connectionRuntimeKey(connection) === runtimeKey;
};

export type ReprobeOutcome = 'switched' | 'unchanged' | 'needs-login' | 'no-connection' | RelayUnavailable
  | Extract<ProbeResult, { status: 'unreachable' }>;

// Reuse a healthy live relay when direct probes lose. When the active route
// fails, a healthy alternate can win without waiting for every stale address.
export const reprobeActiveConnection = async (options?: { fast?: boolean }): Promise<ReprobeOutcome> => {
  const intent = connectionIntent;
  const generation = getRuntimeEndpointGeneration();
  const active = findActiveConnection();
  if (!active) return 'no-connection';
  const token = isCapacitorApp() ? active.hasToken ? await readSavedToken(active) : undefined : active.clientToken;
  const usingRelay = isRelayModeActive();
  const result = await probeConnectionCandidates(active.candidates, token, {
    fast: options?.fast !== false, serverId: active.serverId, reuseActiveRelay: usingRelay,
  });
  if (intent !== connectionIntent || generation !== getRuntimeEndpointGeneration()) {
    if (result.status === 'ok' && result.transport.kind === 'relay') result.transport.tunnel?.close();
    return 'unchanged';
  }
  if (result.status === 'unreachable') return result.reason ?? result;
  if (result.status !== 'ok') return result.status;
  const { transport } = result;
  const unchanged = transport.kind === 'direct'
    ? !usingRelay && isSameConnectionUrl(transport.url, getRuntimeApiBaseUrl())
    : usingRelay && !transport.tunnel;
  if (unchanged) {
    scheduleCandidateRefresh();
    return 'unchanged';
  }
  await switchToTransport(transport, token ?? null, { runtimeKey: connectionRuntimeKey(active) });
  return 'switched';
};

// ---------------------------------------------------------------------------
// Candidate refresh: learn the server's CURRENT direct addresses over the live
// (authenticated) runtime transport and update the saved candidate set, so a
// device that paired under an old DHCP lease is not stuck on the relay forever.
// ---------------------------------------------------------------------------

// Let the post-switch bootstrap traffic settle before adding our own request.
const CANDIDATE_REFRESH_DELAY_MS = 5_000;

type CandidateRefreshResult = 'updated' | 'unchanged' | 'skipped';

let candidateRefreshInFlight = false;

// Learn reachable routes from the active Host without changing its saved
// identity or replacing an address the user entered.
export const refreshActiveConnectionCandidates = async (): Promise<CandidateRefreshResult> => {
  if (candidateRefreshInFlight) return 'skipped';
  const initial = findActiveConnection();
  if (!initial) {
    logConnect('candidates:refresh-skip', { reason: 'no-active-connection' });
    return 'skipped';
  }
  const pinnedHost = initial.serverId ?? relayCandidateOf(initial)?.serverId;
  if (!pinnedHost) return 'skipped';
  candidateRefreshInFlight = true;
  const generation = getRuntimeEndpointGeneration();
  try {
    const response = await raceWithTimeout(
      RELAY_CONNECT_TIMEOUT_MS,
      runtimeFetch('/api/client-auth/connection/candidates').then((r): Response | null => r).catch(() => null),
    );
    if (generation !== getRuntimeEndpointGeneration()) return 'skipped';
    if (!response?.ok) {
      logConnect('candidates:refresh-skip', { reason: 'fetch-failed', status: response?.status ?? null });
      return 'skipped';
    }
    const payload = await response.json().catch(() => null) as { serverId?: unknown; candidates?: unknown;
      connectionScope?: string } | null;
    // Identity gate: the refresh must come from the server this device paired
    // with. Old servers (no serverId) are skipped rather than trusted blindly.
    if (!payload || payload.serverId !== pinnedHost) {
      logConnect('candidates:refresh-skip', { reason: 'server-id-mismatch' });
      return 'skipped';
    }
    const active = findActiveConnection();
    if (!active || active.id !== initial.id) return 'skipped';
    const relay = relayCandidateOf(active);
    const reported = Array.isArray(payload.candidates) ? payload.candidates : [];
    const lanUrls: string[] = [];
    const publicUrls: string[] = [];
    const reportedRelay: MobileRelayConfig[] = [];
    for (const entry of reported) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      if (record.type === 'relay') {
        const learned = parseRelayConfig(record);
        if (learned?.serverId === pinnedHost && (!payload.connectionScope || payload.connectionScope === 'auto' || payload.connectionScope === 'relay')
          && (!relay || relay.hostEncPubJwk.x === learned.hostEncPubJwk.x && relay.hostEncPubJwk.y === learned.hostEncPubJwk.y)) reportedRelay.push(learned);
        continue;
      }
      if ((record.type !== 'lan' && record.type !== 'tunnel') || typeof record.url !== 'string') continue;
      try {
        const url = normalizeConnectionUrl(record.url);
        const urls = record.type === 'lan' ? lanUrls : publicUrls;
        if (url && !urls.includes(url)) urls.push(url);
      } catch {
        // invalid URL → drop
      }
    }
    // No LAN reported (loopback-only bind or interface-scan failure): keep the
    // existing candidates — deleting them on a possibly-transient empty answer
    // would be silent data loss; a stale entry only costs one fast probe.
    const directRoutes = directCandidates(active);
    const manual = directRoutes.filter(candidate => candidate.manual);
    const learned = directRoutes.filter(candidate => !candidate.manual);
    const preservedPublic = learned.filter(candidate => candidate.scope === 'public' || (!candidate.scope && candidate.url.startsWith('https://')));
    const scope = payload.connectionScope;
    if (!scope && !lanUrls.length && !publicUrls.length) return 'skipped';
    const direct = lanUrls.length ? lanUrls.map((url): MobileTransportCandidate => ({ kind: 'direct', url, scope: 'lan' }))
      : learned.filter(candidate => !preservedPublic.includes(candidate));
    const reachableRelay = scope ? reportedRelay : reportedRelay.length ? reportedRelay : relayCandidates(active.candidates);
    setRelayFailoverRoutes(reachableRelay);
    const publicRoutes = [...publicUrls.map((url): MobileTransportCandidate => ({ kind: 'direct', url, scope: 'public' })),
      ...preservedPublic.filter(candidate => !publicUrls.includes(candidate.url))];
    const next: MobileTransportCandidate[] = [
      ...(scope === 'relay' ? [] : manual),
      ...(scope === 'relay' || scope === 'public' ? [] : direct),
      ...(scope === 'relay' || scope === 'lan' || scope === 'local' ? [] : publicRoutes),
      ...reachableRelay.map(route => ({ kind: 'relay' as const, relay: route })),
    ].filter(candidate => candidate.kind === 'relay' || candidate.manual
      || !manual.some(entry => isSameConnectionUrl(entry.url, candidate.url)));
    const unchanged = JSON.stringify(active.candidates.map(serializeCandidate)) === JSON.stringify(next.map(serializeCandidate));
    if (unchanged) return 'unchanged';
    logConnect('candidates:refreshed', { lanCount: lanUrls.length });
    if (generation !== getRuntimeEndpointGeneration()) return 'skipped';
    await upsertMobileConnection({ id: active.id, label: active.label, candidates: next });
    return 'updated';
  } finally {
    candidateRefreshInFlight = false;
  }
};

// Background candidate refresh + opportunistic hot-switch. Fire-and-forget by
// design: no UI state, no rerenders — the only visible effect is the runtime
// quietly switching relay → direct when a fresh LAN address turns out reachable
// (reprobeActiveConnection re-reads storage and applies its usual identity-gated
// probe + stable-runtime-key switch). Converges: a re-entered refresh reports
// 'unchanged'/'skipped', which never triggers another re-probe.
const scheduleCandidateRefresh = (): void => {
  if (typeof window === 'undefined') return;
  window.setTimeout(() => {
    void (async () => {
      const result = await refreshActiveConnectionCandidates().catch((): CandidateRefreshResult => 'skipped');
      logConnect('candidates:refresh-result', { result });
      if (result === 'updated' && isRelayModeActive()) {
        await reprobeActiveConnection().catch(() => null);
      }
    })();
  }, CANDIDATE_REFRESH_DELAY_MS);
};

// ---------------------------------------------------------------------------
// Shared connection controller
// ---------------------------------------------------------------------------

export type UseMobileConnection = {
  connections: MobileSavedConnection[];
  isBusy: boolean;
  error: string | null;
  connectionFailures: MobileConnectionAttemptFailure[];
  pendingConnection: MobilePendingConnection | null;
  connect: (input: MobileConnectInput) => Promise<void>;
  cancelAttempt: () => void;
  redeemPairingConnection: (payload: PairingConnectionPayload) => Promise<void>;
  cancelPairing: () => void;
  submitPassword: (password: string, username?: string) => Promise<void>;
  cancelPassword: () => void;
  saveConnection: (input: MobileConnectInput) => Promise<MobileSavedConnection | null>;
  removeConnection: (id: string) => Promise<MobileSavedConnection | null>;
  setError: (message: string | null) => void;
};

// `onConnected` fires once the runtime endpoint is switched (the caller navigates
// away / closes its surface from there).
export const useMobileConnection = (onConnected: () => void): UseMobileConnection => {
  const { t } = useI18n();
  const [connections, setConnections] = React.useState<MobileSavedConnection[]>(() => readConnections());
  const [busyOperation, setBusyOperation] = React.useState<'connect' | 'password' | 'pairing' | null>(null);
  const [error, setErrorMessage] = React.useState<string | null>(null);
  const [connectionFailures, setConnectionFailures] = React.useState<MobileConnectionAttemptFailure[]>([]);
  const [pendingConnection, setPendingConnection] = React.useState<MobilePendingConnection | null>(null);
  const connectionsRef = React.useRef(connections);
  const busyRef = React.useRef<'connect' | 'password' | 'pairing' | null>(null);
  const passwordOperationRef = React.useRef(createMobilePasswordOperationTracker());
  const pairingOperation = React.useRef<AbortController | null>(null);
  const connectOperation = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => {
    pairingOperation.current?.abort();
    connectOperation.current?.abort();
    passwordOperationRef.current.cancel();
  }, []);

  const setError = React.useCallback((message: string | null) => {
    setErrorMessage(message);
    setConnectionFailures([]);
  }, []);

  const applyConnections = React.useCallback((next: MobileSavedConnection[]) => {
    connectionsRef.current = next;
    setConnections(next);
  }, []);

  const beginBusy = React.useCallback((operation: 'connect' | 'password' | 'pairing') => {
    busyRef.current = operation;
    setBusyOperation(operation);
  }, []);

  const endBusy = React.useCallback((operation: 'connect' | 'password' | 'pairing') => {
    if (busyRef.current !== operation) return;
    busyRef.current = null;
    setBusyOperation(null);
  }, []);

  // Refresh from storage on mount (runs the legacy-token migration too).
  React.useEffect(() => {
    let disposed = false;
    void loadMobileConnections().then((loaded) => {
      if (!disposed) applyConnections(loaded);
    });
    return () => { disposed = true; };
  }, [applyConnections]);

  // Persist metadata for a connection and reflect it in state immediately.
  const persistMetadata = React.useCallback((draft: MobileConnectionDraft) => {
    const next = upsertConnectionInList(readConnections(), draft);
    applyConnections(next);
    writeConnections(next);
    return next;
  }, [applyConnections]);

  const redeemPairingConnection = React.useCallback(async (payload: PairingConnectionPayload) => {
    if (busyRef.current) return;
    const intent = ++connectionIntent;
    const controller = new AbortController();
    pairingOperation.current = controller;
    setError(null);
    beginBusy('pairing');
    const deviceCandidates = pairingCandidatesToMobile(payload.candidates);
    // A chosen relay transport owns an open tunnel; close it unless the switch
    // adopted it as the runtime tunnel.
    let chosen: LiveTransport | null = null;
    let adopted = false;
    try {
      // 1. Find the first reachable transport across all candidates.
      const { transport, failures } = await establishLiveTransport(deviceCandidates, payload.serverId, controller.signal);
      chosen = transport;
      if (controller.signal.aborted || intent !== connectionIntent) return;
      if (!chosen) {
        const lanUrls = directCandidates({ candidates: deviceCandidates })
          .filter(candidate => candidate.scope === 'lan').map(candidate => candidate.url);
        const lanTimedOut = lanUrls.length > 0 && lanUrls.every(url => failures.some(failure => failure.url === url && failure.kind === 'timeout'));
        setError(t(lanTimedOut ? 'mobile.connect.error.lanTimeout' : 'mobile.connect.error.unreachable'));
        setConnectionFailures(failures);
        return;
      }

      // 2. Redeem the one-time secret over that transport. Single-use: we never
      // retry other candidates once redeem runs (the secret is consumed).
      const redeemBody = JSON.stringify({
        pairingId: payload.pairingId,
        secret: payload.secret,
        clientLabel: 'Varin Mobile',
        clientKind: 'mobile',
        deviceName: 'Varin Mobile',
        devicePlatform: mobileDevicePlatform(),
        // Re-pairing this same phone reuses its one device record instead of
        // adding a duplicate row on the server.
        dedupeKey: mobileClientDedupeKey(),
      });
      const redeemInit = {
        method: 'POST',
        signal: controller.signal,
        redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: redeemBody,
      } as const;
      const response = chosen.kind === 'relay'
        ? await raceWithTimeout(RELAY_CONNECT_TIMEOUT_MS, chosen.tunnel.fetch('/api/client-auth/pairing/redeem', redeemInit).catch(() => null))
        : await requestWithTimeout(`${chosen.url}/api/client-auth/pairing/redeem`, redeemInit, { source: chosen.source });
      if (controller.signal.aborted || intent !== connectionIntent) return;
      if (!response?.ok) {
        setError(t(response ? 'mobile.connect.error.pairingRejected' : 'mobile.connect.error.pairingInterrupted'));
        return;
      }
      const result = await response.json().catch(() => null) as PairingRedeemResponse | null;
      const issuedToken = typeof result?.clientToken === 'string' ? result.clientToken.trim() : '';
      if (!issuedToken) {
        setError(t('mobile.connect.error.authRequired'));
        return;
      }
      // Name the connection by the issuing server (its hostname), not the
      // per-device pairing label — that label is the operator's name for THIS
      // phone in their device list, not a name for the server we connect to.
      const serverLabel = typeof result?.server?.label === 'string' ? result.server.label : '';
      const label = payload.label || serverLabel || getConnectionLabel(connectionDisplayUrl({ candidates: deviceCandidates }));
      const chosenUrl = chosen.kind === 'direct' ? chosen.url : undefined;
      const preferred = deviceCandidates.find(candidate => candidate.kind === 'direct' && candidate.url === chosenUrl);
      const candidates = preferred ? [preferred, ...deviceCandidates.filter(candidate => candidate !== preferred)] : deviceCandidates;

      // 3. Keep every candidate, starting with the address that actually worked.
      // Pin the Host identity so later DHCP changes cannot move the token to
      // an address now belonging to another Host.
      const serverId = payload.serverId ?? (chosen.kind === 'direct' ? chosen.serverId : chosen.relay.serverId);
      const principalId = typeof result?.client?.principalId === 'string' ? result.client.principalId : undefined;
      const prior = readConnections().find(item => serverId && item.serverId === serverId && item.principalId === principalId);
      const id = prior?.id ?? crypto.randomUUID();
      const runtimeKey = prior ? connectionRuntimeKey(prior) : `mobile:${id}`;
      if (isCapacitorApp()) {
        const stored = await writeSecureToken(deviceCredentialKey(id), issuedToken);
        if (!stored) {
          setError(t('mobile.connect.error.authRequired'));
          return;
        }
      }
      if (controller.signal.aborted || intent !== connectionIntent) return;
      // A relay transport hands its live redeem tunnel to the runtime (adopted
      // inside switchToTransport) — closing it here would tear down the runtime.
      await switchToTransport(
        chosen.kind === 'relay' ? { kind: 'relay', relay: chosen.relay, tunnel: chosen.tunnel } : { kind: 'direct', url: chosen.url },
        issuedToken,
        { runtimeKey, beforeCommit: () => {
          if (controller.signal.aborted || intent !== connectionIntent) throw new DOMException('Connection cancelled', 'AbortError');
          persistMetadata({ id, label, candidates, serverId, runtimeKey, principalId, clientToken: issuedToken });
        } },
      );
      adopted = chosen.kind === 'relay';
      onConnected();
    } catch (error) {
      if (controller.signal.aborted || intent !== connectionIntent) return;
      console.warn('[mobile-connect] pairing threw', error);
      setError(t('mobile.connect.error.authRequired'));
    } finally {
      if (!adopted && chosen?.kind === 'relay') chosen.tunnel.close();
      if (pairingOperation.current === controller) {
        pairingOperation.current = null;
        endBusy('pairing');
      }
    }
  }, [beginBusy, endBusy, onConnected, persistMetadata, setError, t]);

  const cancelPairing = React.useCallback(() => {
    pairingOperation.current?.abort();
    pairingOperation.current = null;
    endBusy('pairing');
  }, [endBusy]);

  const login = React.useCallback(async (
    pending: MobilePendingConnection, password: string, username = '',
    passwordTransport?: Extract<LiveTransport, { kind: 'direct' }>,
  ) => {
    if (!password || busyRef.current === 'password') return;
    setError(null);
    beginBusy('password');
    const intent = ++connectionIntent;
    const operation = passwordOperationRef.current.begin();
    const isCurrentOperation = () => intent === connectionIntent && passwordOperationRef.current.isCurrent(operation);
    const { id, label, candidates } = pending;
    // A chosen relay transport owns an open tunnel; close it unless the switch
    // adopted it as the runtime tunnel.
    let chosen: LiveTransport | null = null;
    let adopted = false;
    try {
      // Log in over whichever transport is reachable. Relay login rides the
      // tunnel; cookies never cross it, so an issued bearer token is mandatory
      // there. `issueClientToken` mints the device's token in one round-trip.
      const probed = passwordTransport ? { transport: passwordTransport, failures: [] } : await establishLiveTransport(candidates, pending.serverId);
      chosen = probed.transport;
      if (!isCurrentOperation()) return;
      if (!chosen) {
        setError(t(mobileConnectionFailureMessage(probed.failures)));
        setConnectionFailures(probed.failures);
        return;
      }
      let usernameRequired = pending.usernameRequired;
      if (!passwordTransport) {
        const session = chosen.kind === 'relay'
          ? await raceWithTimeout(RELAY_CONNECT_TIMEOUT_MS, chosen.tunnel.fetch('/auth/session'))
          : await requestWithTimeout(`${chosen.url}/auth/session`, { redirect: 'error' }, { source: chosen.source });
        const status = await readSessionStatus(session);
        if (!isCurrentOperation()) return;
        if (typeof status?.authenticated !== 'boolean') {
          setError(t(session ? 'mobile.connect.error.loginBlocked' : 'mobile.connect.error.unreachable'));
          return;
        }
        if (status.passwordLogin === false || status.tunnelLocked) {
          setError(t('mobile.connect.error.pairingRequired'));
          return;
        }
        usernameRequired = status.usernameRequired || usernameRequired;
      }
      if (usernameRequired && !username.trim()) {
        setPendingConnection({ ...pending, usernameRequired: true });
        setError(t('mobile.connect.error.usernameRequired'));
        return;
      }
      const loginInit: RequestInit = {
        method: 'POST',
        redirect: 'error',
        credentials: isCapacitorApp() ? 'omit' : 'include',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        // Same dedupe key as pairing: re-authenticating after a token expires
        // reuses this phone's existing device record instead of duplicating it.
        body: JSON.stringify({ password, username: username.trim(), trustDevice: true, issueClientToken: true, clientLabel: 'Varin Mobile', clientKind: 'mobile', devicePlatform: mobileDevicePlatform(), dedupeKey: mobileClientDedupeKey() }),
      };
      logConnect('password:start', { transport: chosen.kind });
      const result = chosen.kind === 'relay'
        ? { response: await raceWithTimeout(RELAY_CONNECT_TIMEOUT_MS, chosen.tunnel.fetch('/auth/session', loginInit).catch(() => null)) }
        : await requestWithOutcome(`${chosen.url}/auth/session`, loginInit, { source: chosen.source });
      if (!isCurrentOperation()) return;
      if ('failure' in result && chosen.kind === 'direct') {
        const failures = [{ url: chosen.url, kind: result.failure }];
        setError(t(mobileConnectionFailureMessage(failures)));
        setConnectionFailures(failures);
        return;
      }
      const response = 'response' in result ? result.response : null;
      logConnect('password:done', { ok: response?.ok === true, status: response?.status ?? null });
      if (!response) {
        setError(t('mobile.connect.error.unreachable'));
        return;
      }
      if (!response.ok) {
        const message = await passwordFailureMessage(response);
        if (!isCurrentOperation()) return;
        setError(t(message));
        if (chosen.kind === 'direct' && (message === 'mobile.connect.error.loginBlocked' || message === 'mobile.connect.error.http')) {
          setConnectionFailures([{ url: chosen.url, kind: 'http', status: response.status }]);
        }
        return;
      }
      const body = await response.json().catch(() => null) as (PairingRedeemResponse & { authenticated?: unknown }) | null;
      if (!isCurrentOperation()) return;
      const issuedToken = typeof body?.clientToken === 'string' ? body.clientToken.trim() : '';
      if (!issuedToken && body?.authenticated !== true) {
        setError(t('mobile.connect.error.endpoint'));
        return;
      }
      logConnect('password:token', { issued: Boolean(issuedToken) });
      const serverId = pending.serverId ?? (chosen.kind === 'direct' ? chosen.serverId : chosen.relay.serverId);
      const principalId = typeof body?.client?.principalId === 'string' ? body.client.principalId : undefined;
      const prior = readConnections().find(item => item.id === id
        ? (!item.principalId || item.principalId === principalId)
        : (serverId && item.serverId === serverId && item.principalId === principalId));
      const recordId = prior?.id ?? (readConnections().some(item => item.id === id) ? crypto.randomUUID() : id);
      const runtimeKey = prior ? connectionRuntimeKey(prior) : `mobile:${recordId}`;
      const metadata = { id: recordId, label, candidates, serverId, runtimeKey, principalId, username: username.trim() };


      // A bearer token is required for relay (no cookies over the tunnel) and for
      // the native runtime transport; a cookie-only success is only enough for a
      // direct connection in a browser.
      if (!issuedToken) {
        if (chosen.kind === 'direct' && !isCapacitorApp()) {
          await switchToTransport({ kind: 'direct', url: chosen.url }, null, { runtimeKey, beforeCommit: () => {
            if (!isCurrentOperation()) throw new DOMException('Connection cancelled', 'AbortError');
            persistMetadata(metadata);
          } });
          setPendingConnection(null);
          onConnected();
          return;
        }
        setError(t('mobile.connect.error.authRequired'));
        return;
      }

      // Persist the token BEFORE switching (no fire-and-forget).
      if (isCapacitorApp()) {
        if (!isCurrentOperation()) return;
        if (!await writeSecureToken(deviceCredentialKey(metadata.id), issuedToken)) {
          setError(t('mobile.connect.error.authRequired'));
          return;
        }
        if (!isCurrentOperation()) return;
      }
      if (!isCurrentOperation()) return;
      // A relay transport hands its live login tunnel to the runtime (adopted
      // inside switchToTransport) — closing it here would tear down the runtime.
      await switchToTransport(
        chosen.kind === 'relay' ? { kind: 'relay', relay: chosen.relay, tunnel: chosen.tunnel } : { kind: 'direct', url: chosen.url },
        issuedToken,
        { runtimeKey, beforeCommit: () => {
          if (!isCurrentOperation()) throw new DOMException('Connection cancelled', 'AbortError');
          persistMetadata({ ...metadata, clientToken: issuedToken });
        } },
      );
      adopted = chosen.kind === 'relay';
      if (!isCurrentOperation()) return;
      setPendingConnection(null);
      onConnected();
    } catch (error) {
      if (!isCurrentOperation()) return;
      console.warn('[mobile-connect] password threw', error);
      setError(t('mobile.connect.error.loginFailed'));
    } finally {
      if (!adopted && chosen?.kind === 'relay') chosen.tunnel.close();
      if (passwordOperationRef.current.isCurrent(operation)) endBusy('password');
    }
  }, [beginBusy, endBusy, onConnected, persistMetadata, setError, t]);

  const submitPassword = React.useCallback(async (password: string, username?: string) => {
    if (pendingConnection) await login(pendingConnection, password, username);
  }, [login, pendingConnection]);

  const connect = React.useCallback(async (input: MobileConnectInput) => {
    if (busyRef.current) return;
    setError(null);
    const intent = ++connectionIntent;
    const controller = new AbortController();
    connectOperation.current = controller;
    const isCurrent = () => !controller.signal.aborted && intent === connectionIntent;
    let transport: ChosenTransport | null = null;
    let switched = false;
    beginBusy('connect');
    try {
      const saved = input.id ? readConnections().find(c => c.id === input.id) : undefined;
      const candidates = !input.url && saved ? saved.candidates : buildCandidatesFromInput(input);
      if (candidates.length === 0) {
        setError(t(input.url?.trim() ? 'mobile.connect.error.invalidUrl' : 'mobile.connect.error.urlRequired'));
        return;
      }
      const label = input.label?.trim() || saved?.label || getConnectionLabel(connectionDisplayUrl({ candidates }));
      const grant = input.relayGrant;
      const id = saved?.id ?? crypto.randomUUID();
      const runtimeKey = saved ? connectionRuntimeKey(saved) : `mobile:${id}`;

      // Resolve a token: explicit input wins, otherwise read the saved one.
      let token = input.clientToken?.trim() || undefined;
      const tokenIsNew = Boolean(token);
      if (!token) {
        if (isCapacitorApp()) {
          if (saved?.hasToken) token = await readSavedToken(saved);
        } else {
          token = saved?.clientToken;
        }
      }

      logConnect('connect:start', { candidates: candidates.map((c) => c.kind), hasToken: Boolean(token) });
      if (!isCurrent()) return;
      const result = await probeConnectionCandidates(candidates, token, { serverId: saved?.serverId, signal: controller.signal });
      if (result.status === 'ok') transport = result.transport;
      if (!isCurrent()) return;
      logConnect('connect:probe', { status: result.status });

      if (result.status === 'unreachable') {
        setError(t(mobileConnectionFailureMessage(result.failures ?? [])));
        setConnectionFailures(result.failures ?? []);
        return;
      }
      if (result.status === 'needs-login') {
        if (result.pairingRequired) {
          setError(t('mobile.connect.error.pairingRequired'));
          return;
        }
        const pending: MobilePendingConnection = {
          id: saved?.id ?? crypto.randomUUID(),
          label,
          candidates,
          serverId: saved?.serverId ?? result.passwordTransport?.serverId,
          relay: relayCandidateOf({ candidates }) ?? undefined,
          relayGrant: grant,
          username: input.username ?? saved?.username,
          usernameRequired: result.usernameRequired,
        };
        setPendingConnection(pending);
        if (input.password) await login(pending, input.password, input.username, result.passwordTransport);
        else if (input.password === '') setError(t('mobile.connect.password.placeholder'));
        return;
      }

      // Connected. Persist a user-supplied token before switching so a cold
      // restart won't re-prompt.
      if (token && tokenIsNew && isCapacitorApp()) {
        if (!await writeSecureToken(deviceCredentialKey(id), token)) {
          setError(t('mobile.connect.error.authRequired'));
          return;
        }
      }
      const serverId = result.transport.kind === 'direct' ? result.transport.serverId : result.transport.relay.serverId;
      await switchToTransport(result.transport, token ?? null, { runtimeKey, grant, beforeCommit: () => {
        if (!isCurrent()) throw new DOMException('Connection cancelled', 'AbortError');
        persistMetadata({ id, label, candidates, runtimeKey, clientToken: token, serverId });
      } });
      switched = true;
      onConnected();
    } catch (error) {
      if (!isCurrent()) return;
      console.warn('[mobile-connect] connect threw', error);
      setError(t('mobile.connect.error.unreachable'));
    } finally {
      if (!switched && transport?.kind === 'relay') transport.tunnel?.close();
      if (connectOperation.current === controller) {
        connectOperation.current = null;
        endBusy('connect');
      }
    }
  }, [beginBusy, endBusy, login, onConnected, persistMetadata, setError, t]);

  const cancelPassword = React.useCallback(() => {
    passwordOperationRef.current.cancel();
    endBusy('password');
    setPendingConnection(null);
    setError(null);
  }, [endBusy, setError]);

  const cancelAttempt = React.useCallback(() => {
    connectOperation.current?.abort();
    connectOperation.current = null;
    endBusy('connect');
    cancelPairing();
    cancelPassword();
  }, [cancelPairing, cancelPassword, endBusy]);

  const saveConnection = React.useCallback(async (input: MobileConnectInput): Promise<MobileSavedConnection | null> => {
    setError(null);
    let candidates = buildCandidatesFromInput(input);
    const existing = input.id ? readConnections().find(connection => connection.id === input.id) : undefined;
    if (!candidates.length && input.url?.trim() && (!existing || input.url.trim() !== connectionDisplayUrl(existing))) {
      setError(t('mobile.connect.error.invalidUrl'));
      return null;
    }
    if (existing) {
      const address = directCandidates({ candidates })[0];
      const currentUrl = connectionDisplayUrl(existing);
      candidates = address && !isSameConnectionUrl(address.url, currentUrl)
        ? [address, ...existing.candidates.filter(candidate => candidate.kind === 'relay'
          || (!candidate.manual && !isSameConnectionUrl(candidate.url, address.url)))]
        : existing.candidates;
    }
    if (candidates.length === 0) {
      setError(t('mobile.connect.error.urlRequired'));
      return null;
    }
    const clientToken = input.clientToken?.trim() || undefined;
    const label = input.label?.trim() || getConnectionLabel(connectionDisplayUrl({ candidates }));
    const id = existing?.id ?? crypto.randomUUID();
    // Awaited token writes so "Save" truly persisted the secret before returning.
    const runtimeKey = existing ? connectionRuntimeKey(existing) : `mobile:${id}`;
    if (isCapacitorApp() && clientToken && !await writeSecureToken(deviceCredentialKey(id), clientToken)) {
      setError(t('mobile.connect.error.authRequired'));
      return null;
    }
    return persistMetadata({ id, label, candidates, runtimeKey, clientToken }).find(connection => connection.id === id) ?? null;
  }, [persistMetadata, setError, t]);

  const removeConnection = React.useCallback(async (id: string): Promise<MobileSavedConnection | null> => {
    const removed = connectionsRef.current.find((connection) => connection.id === id) ?? null;
    const next = await deleteMobileConnection(id);
    applyConnections(next);
    return removed;
  }, [applyConnections]);

  return {
    connections,
    isBusy: busyOperation !== null,
    error,
    connectionFailures,
    pendingConnection,
    connect,
    cancelAttempt,
    redeemPairingConnection,
    cancelPairing,
    submitPassword,
    cancelPassword,
    saveConnection,
    removeConnection,
    setError,
  };
};

/** Restore a notification/widget's registered Host using only saved connection metadata. */
export const connectMobileDeepLinkHost = async (hostKey: string): Promise<boolean> => {
  const requested = parseThreadDeepLinkHostKey(hostKey);
  if (!requested) return false;
  const { runtimeKey } = requested;
  const candidate = readConnections().find(connection => connectionRuntimeKey(connection) === runtimeKey);
  if (!candidate) return false;
  if (getRuntimeKey() === runtimeKey) return true;
  const generation = getRuntimeEndpointGeneration();
  const token = isCapacitorApp() ? candidate.hasToken ? await readSavedToken(candidate) : undefined : candidate.clientToken;
  const intent = connectionIntent;
  const result = await probeConnectionCandidates(candidate.candidates, token, { fast: false, serverId: candidate.serverId });
  if (result.status !== 'ok') return false;
  if (intent !== connectionIntent || generation !== getRuntimeEndpointGeneration()) { if (result.transport.kind === 'relay') result.transport.tunnel?.close(); return false; }
  await switchToTransport(result.transport, token ?? null, { runtimeKey });
  return true;
};
