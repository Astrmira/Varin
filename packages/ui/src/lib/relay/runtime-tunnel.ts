// Module-level singleton holding the active relay tunnel client, if the runtime
// is in relay mode. Kept in its own module so runtime-switch, runtime-fetch,
// runtime-url, and the event pipeline can all read it without an import cycle
// (runtime-switch <-> runtime-url).

import { getRuntimeBearerTokenSync, type RelayRuntimeDescriptor } from '@varin/application-client';
import { createRelayTunnelClient, type RelayTunnelClient } from './tunnel-client';
import { probeRelayRoutes, waitForRelayFallback } from './route-probes';

export type { RelayRuntimeDescriptor } from '@varin/application-client';

let activeTunnel: RelayTunnelClient | null = null;
let activeDescriptor: RelayRuntimeDescriptor | null = null;
let peerTunnel: RelayTunnelClient | null = null;
let peerRoute: 'peer' | 'direct' | null = null;
let negotiation: AbortController | null = null;
let failover: AbortController | null = null;
let unavailableFor: string | null = null;
let peerRetryDelay = 0;
let peerRetryTimer: ReturnType<typeof setTimeout> | undefined;
let removePeerListener: (() => void) | undefined;
let removeRelayListener: (() => void) | undefined;
let failoverRoutes: RelayRuntimeDescriptor[] | null = null;
export function setRelayFailoverRoutes(routes: RelayRuntimeDescriptor[]) { failoverRoutes = routes; }
export const getRuntimeRelayName = () => activeDescriptor?.entryName ?? null;
export const getRuntimeRelayUrl = () => activeDescriptor?.relayUrl ?? null;
const retiring = new Set<RelayTunnelClient>();
const routeListeners = new Set<() => void>();
const relayFailoverListeners = new Set<() => void>();
const routeChanged = () => { for (const listener of routeListeners) listener(); };

export const getRuntimeTunnelRoute = () => peerRoute ?? (activeDescriptor?.relayKind === 'official' ? 'official' : activeTunnel ? 'relay' : null);
export const subscribeRuntimeTunnelRoute = (listener: () => void) => {
  routeListeners.add(listener);
  return () => { routeListeners.delete(listener); };
};
export const subscribeRelayFailover = (listener: () => void) => {
  relayFailoverListeners.add(listener);
  return () => { relayFailoverListeners.delete(listener); };
};

function drainTunnel(tunnel: RelayTunnelClient) {
  if (!tunnel.retire) { tunnel.close(); return; }
  retiring.add(tunnel);
  void tunnel.retire().finally(() => retiring.delete(tunnel));
}

function deferPeerUpgrade() {
  peerRetryDelay = Math.min(peerRetryDelay ? peerRetryDelay * 2 : 20_000, 5 * 60_000);
  peerRetryTimer = setTimeout(() => {
    peerRetryTimer = undefined;
    upgradeRoute();
  }, peerRetryDelay);
}

function clearPeerRetry() {
  clearTimeout(peerRetryTimer);
  peerRetryTimer = undefined;
  peerRetryDelay = 0;
}

function upgradeRoute() {
  const relay = activeTunnel;
  const descriptor = activeDescriptor;
  const token = getRuntimeBearerTokenSync();
  if (!token || !relay || !descriptor || peerTunnel || negotiation || peerRetryTimer || unavailableFor === token
    || typeof RTCPeerConnection === 'undefined' || globalThis.document?.visibilityState === 'hidden' || globalThis.navigator?.onLine === false) return;
  const status = relay.getStatus();
  if (status.draining || status.state !== 'connected' && status.unavailable !== 'busy') return;
  const run = new AbortController();
  negotiation = run;
  void import('./peer-client').then(({ tryPeerTunnel }) => tryPeerTunnel(relay, descriptor, token, run.signal)).then(result => {
    if (result.kind !== 'connected') {
      if (!run.signal.aborted && activeTunnel === relay) {
        if (result.kind === 'unavailable') unavailableFor = token;
        else deferPeerUpgrade();
      }
      return;
    }
    const { tunnel: candidate, route } = result;
    if (run.signal.aborted || activeTunnel !== relay || token !== getRuntimeBearerTokenSync() || candidate.getStatus().state !== 'connected') {
      candidate.close();
      if (!run.signal.aborted && activeTunnel === relay) deferPeerUpgrade();
      return;
    }
    activeTunnel = peerTunnel = candidate;
    peerRoute = route;
    removePeerListener = candidate.subscribeStatus(({ state }) => {
      if (peerTunnel !== candidate || state === 'connected') return;
      removePeerListener?.();
      peerTunnel = null;
      peerRoute = null;
      activeTunnel = createRelayTunnelClient(descriptor);
      deferPeerUpgrade();
      watchRelay(activeTunnel);
      candidate.close();
      routeChanged();
    });
    clearPeerRetry();
    drainTunnel(relay);
    routeChanged();
  }, () => {
    if (!run.signal.aborted && activeTunnel === relay) deferPeerUpgrade();
  }).finally(() => { if (negotiation === run) negotiation = null; });
}

export function retryPeerTunnel() {
  if (negotiation || peerTunnel) return;
  unavailableFor = null;
  clearPeerRetry();
  upgradeRoute();
}

function scheduleUpgrade() { queueMicrotask(upgradeRoute); }
function watchPeerNetwork() {
  if (typeof window === 'undefined') return;
  window.addEventListener('online', retryPeerTunnel);
  document.addEventListener('visibilitychange', upgradeRoute);
}

function replaceRelay(tunnel: RelayTunnelClient) {
  const descriptor = activeDescriptor;
  const token = getRuntimeBearerTokenSync();
  if (failover) return true;
  if (!descriptor || !token) return false;
  const { grant: _grant, ...saved } = descriptor;
  const known = (failoverRoutes ?? [saved]).filter(route => route.serverId === saved.serverId
    && route.hostEncPubJwk.x === saved.hostEncPubJwk.x && route.hostEncPubJwk.y === saved.hostEncPubJwk.y);
  if (!known.some(route => route.directoryUrl || route.relayUrl !== descriptor.relayUrl)) return false;
  const attempt = new AbortController();
  failover = attempt;
  const delay = tunnel.getStatus().unavailable === 'busy' ? waitForRelayFallback(attempt.signal) : Promise.resolve();
  void delay.then(() => probeRelayRoutes(known, saved.serverId, attempt.signal, async (route, signal) => {
    const candidate = createRelayTunnelClient(route);
    try {
      const response = await candidate.fetch('/auth/session', { headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
      const auth = await response.json().catch(() => null) as { authenticated?: boolean } | null;
      if (response.ok && auth?.authenticated && !signal.aborted && !candidate.getStatus().draining) return { route, candidate };
    } catch { /* The next node can serve this binding. */ }
    candidate.close();
    return null;
  }, result => result.candidate.close(), descriptor.relayUrl)).then(result => {
    if (!result) {
      if (!attempt.signal.aborted && activeTunnel === tunnel) for (const listener of relayFailoverListeners) listener();
    } else if (!attempt.signal.aborted && activeTunnel === tunnel && token === getRuntimeBearerTokenSync()) {
      adoptRelayTunnel(result.route, result.candidate, true);
    } else result.candidate.close();
  }).finally(() => { if (failover === attempt) failover = null; });
  return true;
}

function watchRelay(tunnel: RelayTunnelClient) {
  removeRelayListener?.();
  let interrupted = false;
  removeRelayListener = tunnel.subscribeStatus(({ state, draining }) => {
    if (activeTunnel !== tunnel || peerTunnel) return;
    if (state === 'connected' && !draining) {
      scheduleUpgrade();
      if (interrupted) for (const listener of relayFailoverListeners) listener();
      interrupted = false;
    } else if (draining || state === 'reconnecting' || state === 'error') {
      interrupted = true;
      if (!draining) scheduleUpgrade();
      if (!replaceRelay(tunnel)) for (const listener of relayFailoverListeners) listener();
    }
  });
}

const descriptorsEqual = (a: RelayRuntimeDescriptor, b: RelayRuntimeDescriptor): boolean =>
  a.relayUrl === b.relayUrl &&
  a.serverId === b.serverId &&
  a.relayKind === b.relayKind &&
  a.grant === b.grant &&
  JSON.stringify(a.hostEncPubJwk) === JSON.stringify(b.hostEncPubJwk);

export const getActiveRelayTunnel = (): RelayTunnelClient | null => activeTunnel;
export const getActiveRelayDescriptor = (): Omit<RelayRuntimeDescriptor, 'grant'> | null => {
  if (!activeTunnel || !activeDescriptor) return null;
  return {
    relayUrl: activeDescriptor.relayUrl,
    serverId: activeDescriptor.serverId,
    ...(activeDescriptor.relayKind ? { relayKind: activeDescriptor.relayKind } : {}),
    ...(activeDescriptor.directoryUrl ? { directoryUrl: activeDescriptor.directoryUrl } : {}),
    ...(activeDescriptor.entryId ? { entryId: activeDescriptor.entryId } : {}),
    ...(activeDescriptor.entryName ? { entryName: activeDescriptor.entryName } : {}),
    ...(activeDescriptor.entryOrder !== undefined ? { entryOrder: activeDescriptor.entryOrder } : {}),
    ...(activeDescriptor.region ? { region: activeDescriptor.region } : {}),
    ...(activeDescriptor.nodeId ? { nodeId: activeDescriptor.nodeId } : {}),
    hostEncPubJwk: { ...activeDescriptor.hostEncPubJwk },
  };
};

export const isRelayModeActive = (): boolean => activeTunnel !== null;

/**
 * Activates relay mode with the given descriptor, replacing any previous tunnel.
 * Reuses the existing client when the descriptor is unchanged so a redundant
 * runtime switch does not tear down a live tunnel.
 */
export const activateRelayTunnel = (descriptor: RelayRuntimeDescriptor): RelayTunnelClient => {
  if (activeTunnel && activeDescriptor && descriptorsEqual(activeDescriptor, descriptor)) {
    scheduleUpgrade();
    return activeTunnel;
  }
  deactivateRelayTunnel();
  activeDescriptor = descriptor;
  activeTunnel = createRelayTunnelClient(descriptor);
  watchRelay(activeTunnel);
  watchPeerNetwork();
  scheduleUpgrade();
  routeChanged();
  return activeTunnel;
};

/**
 * Adopts an ALREADY-OPEN tunnel client (e.g. the connect flow's probe tunnel)
 * as the active runtime tunnel, so the immediately following
 * `activateRelayTunnel` with an equal descriptor reuses it instead of paying a
 * second WebSocket connect + E2EE handshake. Replaces any previous tunnel.
 */
export const adoptRelayTunnel = (descriptor: RelayRuntimeDescriptor, client: RelayTunnelClient, sameBinding = false): void => {
  if (activeTunnel === client) return;
  if (sameBinding && activeTunnel && activeDescriptor?.serverId === descriptor.serverId
    && JSON.stringify(activeDescriptor.hostEncPubJwk) === JSON.stringify(descriptor.hostEncPubJwk)) {
    negotiation?.abort();
    negotiation = null;
    failover?.abort();
    failover = null;
    removePeerListener?.();
    removePeerListener = undefined;
    removeRelayListener?.();
    removeRelayListener = undefined;
    peerTunnel = null;
    peerRoute = null;
    unavailableFor = null;
    clearPeerRetry();
    const previous = activeTunnel;
    activeTunnel = client;
    drainTunnel(previous);
  } else deactivateRelayTunnel();
  activeDescriptor = descriptor;
  activeTunnel = client;
  watchRelay(activeTunnel);
  watchPeerNetwork();
  scheduleUpgrade();
  routeChanged();
};

export const deactivateRelayTunnel = (): void => {
  if (typeof window !== 'undefined') {
    window.removeEventListener('online', retryPeerTunnel);
    document.removeEventListener('visibilitychange', upgradeRoute);
  }
  negotiation?.abort();
  negotiation = null;
  failover?.abort();
  failover = null;
  removePeerListener?.();
  removePeerListener = undefined;
  removeRelayListener?.();
  removeRelayListener = undefined;
  peerTunnel = null;
  peerRoute = null;
  unavailableFor = null;
  clearPeerRetry();
  activeTunnel?.close();
  for (const tunnel of retiring) tunnel.close();
  retiring.clear();
  activeTunnel = null;
  activeDescriptor = null;
  failoverRoutes = null;
  routeChanged();
};
