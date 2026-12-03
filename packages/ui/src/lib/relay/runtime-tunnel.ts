// Module-level singleton holding the active relay tunnel client, if the runtime
// is in relay mode. Kept in its own module so runtime-switch, runtime-fetch,
// runtime-url, and the event pipeline can all read it without an import cycle
// (runtime-switch <-> runtime-url).

import { getRuntimeBearerTokenSync } from '@varin/application-client';
import { createRelayTunnelClient, type RelayTunnelClient } from './tunnel-client';

export interface RelayRuntimeDescriptor {
  relayUrl: string;
  serverId: string;
  hostEncPubJwk: JsonWebKey;
  grant?: string;
  relayKind?: 'official' | undefined;
}

let activeTunnel: RelayTunnelClient | null = null;
let activeDescriptor: RelayRuntimeDescriptor | null = null;
let peerTunnel: RelayTunnelClient | null = null;
let peerRoute: 'peer' | 'direct' | null = null;
let negotiation: AbortController | null = null;
let tried: RelayTunnelClient | null = null;
let removePeerListener: (() => void) | undefined;
let removeRelayListener: (() => void) | undefined;
const retiring = new Set<RelayTunnelClient>();
const routeListeners = new Set<() => void>();
const routeChanged = () => { for (const listener of routeListeners) listener(); };

export const getRuntimeTunnelRoute = () => peerRoute ?? (activeDescriptor?.relayKind === 'official' ? 'official' : activeTunnel ? 'relay' : null);
export const subscribeRuntimeTunnelRoute = (listener: () => void) => {
  routeListeners.add(listener);
  return () => { routeListeners.delete(listener); };
};

function drainTunnel(tunnel: RelayTunnelClient) {
  if (!tunnel.retire) { tunnel.close(); return; }
  retiring.add(tunnel);
  void tunnel.retire().finally(() => retiring.delete(tunnel));
}

function upgradeRoute() {
  const relay = activeTunnel;
  const descriptor = activeDescriptor;
  const token = getRuntimeBearerTokenSync();
  if (!token || !relay || !descriptor || peerTunnel || negotiation || tried === relay || typeof RTCPeerConnection === 'undefined') return;
  const run = new AbortController();
  negotiation = run;
  tried = relay;
  void import('./peer-client').then(({ tryPeerTunnel }) => tryPeerTunnel(relay, descriptor, token, run.signal)).then(result => {
    if (!result) return;
    const { tunnel: candidate, route } = result;
    if (run.signal.aborted || activeTunnel !== relay || candidate.getStatus().state !== 'connected') { candidate.close(); return; }
    activeTunnel = peerTunnel = candidate;
    peerRoute = route;
    removePeerListener = candidate.subscribeStatus(({ state }) => {
      if (peerTunnel !== candidate || state === 'connected') return;
      removePeerListener?.();
      peerTunnel = null;
      peerRoute = null;
      activeTunnel = createRelayTunnelClient(descriptor);
      tried = activeTunnel; // Network change or explicit retry starts the next negotiation.
      watchRelay(activeTunnel);
      candidate.close();
      routeChanged();
    });
    drainTunnel(relay);
    routeChanged();
  }, () => {}).finally(() => { if (negotiation === run) negotiation = null; });
}

export function retryPeerTunnel() {
  if (negotiation || peerTunnel) return;
  tried = null;
  upgradeRoute();
}

function scheduleUpgrade() { queueMicrotask(upgradeRoute); }

function watchRelay(tunnel: RelayTunnelClient) {
  removeRelayListener?.();
  let wasConnected = tunnel.getStatus().state === 'connected';
  removeRelayListener = tunnel.subscribeStatus(({ state }) => {
    if (activeTunnel !== tunnel || peerTunnel) return;
    if (state === 'reconnecting' && wasConnected && !negotiation) tried = null;
    if (state === 'connected') { wasConnected = true; scheduleUpgrade(); }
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
  if (typeof window !== 'undefined') window.addEventListener('online', retryPeerTunnel);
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
export const adoptRelayTunnel = (descriptor: RelayRuntimeDescriptor, client: RelayTunnelClient): void => {
  if (activeTunnel === client) return;
  deactivateRelayTunnel();
  activeDescriptor = descriptor;
  activeTunnel = client;
  watchRelay(activeTunnel);
  if (typeof window !== 'undefined') window.addEventListener('online', retryPeerTunnel);
  scheduleUpgrade();
  routeChanged();
};

export const deactivateRelayTunnel = (): void => {
  if (typeof window !== 'undefined') window.removeEventListener('online', retryPeerTunnel);
  negotiation?.abort();
  negotiation = null;
  removePeerListener?.();
  removePeerListener = undefined;
  removeRelayListener?.();
  removeRelayListener = undefined;
  peerTunnel = null;
  peerRoute = null;
  tried = null;
  activeTunnel?.close();
  for (const tunnel of retiring) tunnel.close();
  retiring.clear();
  activeTunnel = null;
  activeDescriptor = null;
  routeChanged();
};
