import { enableParkingObservations, tryObservationFetch } from './observation-transport.js';
import { getActiveRelayTunnel } from './relay-provider.js';
import { buildRuntimeAuthHeaders } from './runtime-auth.js';
import { getRuntimeUrlResolver, type RuntimeUrlQuery } from './runtime-url.js';
import { getActiveHostSession, getRuntimeEndpointGeneration } from './runtime-switch.js';

/**
 * Base URL used for parsing tunnel paths. The relay tunnel client
 * receives paths as relative URLs; this constant provides a synthetic
 * base for URL parsing. Must match the UI's relay implementation.
 */
const TUNNEL_PARSE_BASE = 'http://tunnel.invalid';

export interface RuntimeFetchOptions extends RequestInit {
  query?: RuntimeUrlQuery;
}

type FetchDelegate = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
const fetchWithObservation = async (input: RequestInfo | URL, init: RequestInit | undefined, selected: boolean) => {
  const observation = tryObservationFetch(input, init, selected);
  if (observation) return observation;
  const generation = getRuntimeEndpointGeneration();
  const response = await globalThis.fetch(input, init);
  if (typeof window !== 'undefined' && response.headers.get('x-varin-host-parking') === 'enabled') {
    try {
      const endpoint = new URL(input instanceof Request ? input.url : input.toString(), window.location.href);
      if (isActiveRuntimeServiceUrl(endpoint)) enableParkingObservations(generation, () => runtimeFetch('/api/version').then(result => result.body?.cancel()));
    } catch { /* Ignore unrelated service origins. */ }
  }
  return response;
};

// Explicit local calls keep their own credentials and socket even while the
// UI's selected connection changes, including at the same physical address.
export const fetchWithoutRuntimeRouting: FetchDelegate = (input, init) => fetchWithObservation(input, init, false);

const shouldResolveApiPath = (input: string): boolean => {
  return input.startsWith('/api/') || input === '/api' || input.startsWith('/auth/') || input === '/auth' || input === '/health';
};

const getCurrentOrigin = (): string => {
  if (typeof window === 'undefined') return '';
  return window.location.origin || '';
};

const isCurrentWindowUrl = (url: URL): boolean => {
  if (typeof window === 'undefined') return false;
  const currentOrigin = getCurrentOrigin();
  if (currentOrigin && url.origin === currentOrigin) return true;
  try {
    const current = new URL(window.location.href || currentOrigin);
    return url.protocol === current.protocol && url.host === current.host;
  } catch {
    return false;
  }
};

const isAbsoluteUrl = (value: string): boolean => /^[a-z][a-z\d+.-]*:\/\//i.test(value);

const appendRuntimeQuery = (url: URL, query?: RuntimeUrlQuery): void => {
  if (!query) return;
  const entries = query instanceof URLSearchParams ? Array.from(query.entries()) : Object.entries(query);
  for (const [key, value] of entries) {
    if (value === null || value === undefined) continue;
    url.searchParams.set(key, String(value));
  }
};

const isActiveRuntimeServiceUrl = (url: URL): boolean => {
  try {
    const apiBase = getRuntimeUrlResolver().api('/api');
    if (!/^[a-z][a-z\d+.-]*:\/\//i.test(apiBase)) return false;
    const base = new URL(apiBase);
    if (url.origin !== base.origin) return false;
    // The runtime may be mounted below a reverse-proxy prefix. Compare the
    // complete mount path, otherwise `/base/api` loses auth while a different
    // service at the same origin's `/api` could receive our bearer token.
    const mountPath = base.pathname.slice(0, -'/api'.length);
    if (mountPath && !url.pathname.startsWith(`${mountPath}/`)) return false;
    return shouldResolveApiPath(url.pathname.slice(mountPath.length));
  } catch {
    return false;
  }
};

const buildRuntimeFetchUrlFromAbsolute = (input: string, query?: RuntimeUrlQuery): string => {
  try {
    const url = new URL(input);
    if (!isCurrentWindowUrl(url)) return input;
    const rewritten = buildRuntimeFetchUrl(`${url.pathname}${url.search}`, query);
    if (!isAbsoluteUrl(rewritten) && (url.protocol === 'http:' || url.protocol === 'https:')) {
      appendRuntimeQuery(url, query);
      return url.toString();
    }
    return url.hash ? `${rewritten}${url.hash}` : rewritten;
  } catch {
    return input;
  }
};

export const buildRuntimeFetchUrl = (input: string, query?: RuntimeUrlQuery): string => {
  if (input === '/health') return getRuntimeUrlResolver().health(query);
  if (input.startsWith('/auth/') || input === '/auth') return getRuntimeUrlResolver().auth(input, query);
  if (shouldResolveApiPath(input)) return getRuntimeUrlResolver().api(input, query);
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(input)) return buildRuntimeFetchUrlFromAbsolute(input, query);
  return input;
};

const shouldAttachRuntimeAuth = (input: string | URL | Request): boolean => {
  const raw = input instanceof Request ? input.url : input.toString();
  if (!isAbsoluteUrl(raw)) {
    return shouldResolveApiPath(raw);
  }

  try {
    return isActiveRuntimeServiceUrl(new URL(raw));
  } catch {
    return false;
  }
};

// Headers API only accepts ISO-8859-1 (Latin-1) characters. Any value containing
// characters outside \u0000-\u00FF causes "Failed to construct/set 'Headers':
// String contains non ISO-8859-1 code point." Encode those values so they round-trip
// safely through the browser's Headers API. Directory hints get an explicit marker
// only when encoded, so plain ASCII paths remain compatible with routes that read
// the header directly.
export const isLatin1Safe = (value: string): boolean => {
  for (let i = 0; i < value.length; i += 1) {
    if (value.charCodeAt(i) > 0xFF) return false;
  }
  return true;
};

const shouldEncodeHeaderValue = (_key: string, value: string): boolean => !isLatin1Safe(value);

export const sanitizeHeadersForBrowser = (init?: HeadersInit): [string, string][] | undefined => {
  if (!init) return undefined;
  // Normalize any HeadersInit shape into a plain array of entries so we can
  // safely inspect and re-encode non-Latin-1 values.
  const sourceEntries: [string, string][] = init instanceof Headers
    ? Array.from(init.entries())
    : Array.isArray(init)
      ? init
      : Object.entries(init);
  if (sourceEntries.length === 0) return undefined;
  const entries: [string, string][] = [];
  let dirty = false;
  let encodedDirectoryHint = false;
  for (const [key, value] of sourceEntries) {
    if (shouldEncodeHeaderValue(key, value)) {
      entries.push([key, encodeURIComponent(value)]);
      dirty = true;
      if (key.toLowerCase() === 'x-varin-directory') encodedDirectoryHint = true;
    } else {
      entries.push([key, value]);
    }
  }
  if (encodedDirectoryHint) {
    entries.push(['x-varin-directory-encoding', 'uri']);
  }
  return dirty ? entries : undefined;
};

const mergeHeaders = async (inputHeaders?: HeadersInit, initHeaders?: HeadersInit, attachAuth = true): Promise<Headers> => {
  const headers = new Headers(sanitizeHeadersForBrowser(inputHeaders) ?? inputHeaders);
  if (initHeaders) {
    new Headers(sanitizeHeadersForBrowser(initHeaders) ?? initHeaders).forEach((value, key) => headers.set(key, value));
  }
  if (!attachAuth) {
    return headers;
  }
  return buildRuntimeAuthHeaders(headers);
};

// ── Relay-mode routing ─────────────────────────────────────────────────────
// When the active runtime is a private relay, runtime HTTP does not go to the
// network: it rides the E2EE tunnel. We route exactly the same paths we would
// resolve for a network runtime (/api, /auth, /health) and attach identical
// auth headers; the bearer/url-token semantics are unchanged, only the
// transport differs. Non-runtime requests (external URLs) fall through to the
// real network fetch.
const appendPathQuery = (path: string, query?: RuntimeUrlQuery): string => {
  if (!query) return path;
  const url = new URL(path, TUNNEL_PARSE_BASE);
  appendRuntimeQuery(url, query);
  return `${url.pathname}${url.search}`;
};

const extractRelayPath = (input: string | URL | Request, query?: RuntimeUrlQuery): string | null => {
  const raw = input instanceof Request ? input.url : input.toString();
  if (!isAbsoluteUrl(raw)) {
    if (!shouldResolveApiPath(raw)) return null;
    return appendPathQuery(raw, query);
  }
  try {
    const url = new URL(raw);
    if (!isCurrentWindowUrl(url) || !shouldResolveApiPath(url.pathname)) return null;
    appendRuntimeQuery(url, query);
    return `${url.pathname}${url.search}`;
  } catch {
    return null;
  }
};

const resolveRuntimeFetchInput = (input: string | URL | Request, query?: RuntimeUrlQuery): string | URL | Request => {
  if (typeof input === 'string') {
    return buildRuntimeFetchUrl(input, query);
  }

  if (input instanceof URL) {
    return buildRuntimeFetchUrl(input.toString(), query);
  }

  const target = buildRuntimeFetchUrl(input.url, query);
  return target === input.url ? input : new Request(target, input);
};

// ---------------------------------------------------------------------------
// In-flight read coalescing
//
// Independent data layers can request the same Host reads concurrently. Share
// only identical requests within one endpoint generation and transport, including
// their effective auth/routing headers; every caller gets an independent clone.
//
// Scope is deliberately tight: GET only, an allowlist of read paths, never an
// event stream, and never a request carrying an AbortSignal (so one caller
// aborting can't cancel the shared fetch for the others). The entry is removed
// as soon as the request settles, so this only ever shares overlapping in-flight
// requests — it never serves a stale/cached response.
// ---------------------------------------------------------------------------
const COALESCE_READ_PATH = /\/api\/(config|path|app\/agents|agent|project|command)(\b|\/|\?|$)/;
const coalesceReadKey = (method: string, url: string, hasSignal: boolean, headers: Headers, init: RequestInit): string | null => {
  if (hasSignal) return null;
  if (method !== 'GET') return null;
  if (init.body != null) return null;
  if (url.includes('/event')) return null;
  if (!COALESCE_READ_PATH.test(url)) return null;
  return JSON.stringify([method, url, [...headers], init.cache, init.credentials,
    init.integrity, init.keepalive, init.mode, init.priority, init.redirect, init.referrer, init.referrerPolicy]);
};

export const runtimeFetch = async (input: string | URL | Request, init: RuntimeFetchOptions = {}): Promise<Response> => {
  const session = getActiveHostSession();
  const { query, ...originalInit } = init;
  let requestInit = originalInit;

  // Resolve the transport once — relay tunnel or network — then apply the SAME
  // read-coalescing to both. On a relay the tunnel is bandwidth/latency-bound, so
  // deduping concurrent identical GETs matters there most.
  const relay = getActiveRelayTunnel();
  const relayPath = relay ? extractRelayPath(input, query) : null;

  let doFetch: () => Promise<Response>;
  let url: string;
  let method: string;
  let headers: Headers;
  let owned: boolean;
  if (relay && relayPath !== null) {
    owned = true;
    const inputHeaders = input instanceof Request ? input.headers : undefined;
    headers = await mergeHeaders(inputHeaders, requestInit.headers, true);
    doFetch = input instanceof Request
      ? () => relay.fetch(input, { ...requestInit, headers })
      : () => relay.fetch(relayPath, { ...requestInit, headers });
    url = relayPath;
    method = String(requestInit.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  } else {
    const resolvedInput = resolveRuntimeFetchInput(input, query);
    const inputHeaders = resolvedInput instanceof Request ? resolvedInput.headers : undefined;
    owned = shouldAttachRuntimeAuth(resolvedInput);
    headers = await mergeHeaders(inputHeaders, requestInit.headers, owned);
    doFetch = resolvedInput instanceof Request
      ? () => fetchWithObservation(new Request(resolvedInput, { ...requestInit, headers }), undefined, owned)
      : () => fetchWithObservation(resolvedInput, { ...requestInit, headers }, owned);
    url =
      resolvedInput instanceof Request ? resolvedInput.url
      : resolvedInput instanceof URL ? resolvedInput.toString()
      : String(resolvedInput);
    method = String(
      requestInit.method ?? (resolvedInput instanceof Request ? resolvedInput.method : 'GET'),
    ).toUpperCase();
  }

  // Authentication may await a platform provider. Do not dispatch old work with another Host's auth.
  if (owned && session !== getActiveHostSession()) throw new Error('Application Host changed before request dispatch');

  // A Request always carries a (possibly default) signal; treat any Request, or
  // an explicit init.signal, as "has signal" and skip coalescing for safety.
  const hasSignal = requestInit.signal != null || input instanceof Request;

  const key = owned ? coalesceReadKey(method, url, hasSignal, headers, requestInit) : null;
  if (owned && (method === 'GET' || method === 'HEAD')) {
    const signal = requestInit.signal ?? (input instanceof Request ? input.signal : undefined);
    requestInit = { ...requestInit, signal: signal ? AbortSignal.any([signal, session.controller.signal]) : session.controller.signal };
  }
  if (!key) return doFetch();

  const reads = session.readsFor(relayPath !== null ? relay : null);
  const existing = reads.get(key);
  if (existing) return existing.then((res) => res.clone());

  const pending = doFetch();
  reads.set(key, pending);
  pending.then(
    () => reads.delete(key),
    () => reads.delete(key),
  );
  return pending.then((res) => res.clone());
};
