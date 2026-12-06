// Long-lived relay host client: maintains the signed `host-control` socket to
// the relay, and per connected client a signed `host-data` socket that runs the
// responder E2EE handshake and feeds decrypted frames into a tunnel-host
// dispatcher. Spec: relay/DOCUMENTATION.md (Layer 1).

import { WebSocket } from 'ws';
import type { RawData } from 'ws';
import { RelayNodeCloseCode, relayBusyDelay } from '@varin/application-client/relay-directory';

import { accessProof, registrationMessage } from './admission.js';
import { relayStunUrl } from './stun.js';
import { DEFAULT_BATCH_WINDOW_MS } from './tunnel-codec.js';
import { createRelayHostSession } from './host-session.js';
import type { RelayRequest } from './tunnel-host.js';
import type { RelayIdentity } from './identity.js';

const BACKOFF_BASE_MS = 1000;
const BACKOFF_CAP_MS = 30000;
const DATA_SOCKET_OPEN_TIMEOUT_MS = 15000;
// Clients send a tunnel Ping at least every ~30s when idle, so a data socket
// with no inbound traffic for 3 ping intervals belongs to a client that died
// without a WebSocket close (network loss, battery kill). The relay worker may
// not notice the dead client leg for a long time, so the host must reap these
// itself — both to free resources and to keep the "N devices connected" status
// honest instead of counting ghosts.
const DATA_SOCKET_IDLE_TIMEOUT_MS = 90_000;
const DATA_SOCKET_IDLE_SWEEP_INTERVAL_MS = 30_000;
// Protocol-level keepalive for the control socket. Without it, a network path
// that dies silently (NAT timeout, relay-edge eviction without close frames)
// leaves the host believing it is registered while the relay has forgotten it —
// every client tunnel then hangs in `connecting` forever. A missed pong window
// terminates the socket, which drives the normal reconnect + re-registration.
const CONTROL_PING_INTERVAL_MS = 30_000;
const CONTROL_PONG_GRACE_MS = 10_000;

// Resolve the frame-batching flush window: explicit option wins, then env, then
// the event-loop default. Only applies where batching was negotiated.
type RelayHostState = 'connected' | 'connecting' | 'disabled' | 'reconnecting';

interface RelayHostStatus {
  connectedClients: number;
  lastError: string | null;
  state: RelayHostState;
  stun?: string | undefined;
  lastRegisteredAt?: string | undefined;
  refusal?: 'access_code' | 'busy' | 'protocol' | 'unreachable' | undefined;
}

interface RelayHostOptions {
  batch?: boolean;
  batchWindowMs?: number;
  getLocalPort?: () => number;
  identity: RelayIdentity;
  localPort?: number;
  logger?: Pick<Console, 'info' | 'warn'>;
  onStatus?: (status: RelayHostStatus) => void;
  onDraining?: () => void;
  onDrained?: () => void;
  getAccessCode?: () => string | undefined;
  relayUrl: string;
  onRequest?: ((request: RelayRequest, access: { admission: boolean; peerOnly: boolean; clientId?: string; admit: (clientId: string) => void }) => Promise<Response | undefined>) | undefined;
}

interface DataSocketEntry {
  session: ReturnType<typeof createRelayHostSession>;
  clientId?: string;
  lastActivityAt: number;
  openTimer: ReturnType<typeof setTimeout> | null;
  socket: WebSocket;
}

const rawDataBytes = (data: RawData): Uint8Array => {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
};

const errorMessage = (error: unknown): string => error instanceof Error ? error.message : String(error);

const resolveBatchWindowMs = (option?: number): number => {
  if (typeof option === 'number' && Number.isFinite(option) && option >= 0) return option;
  const envValue = Number.parseInt(process.env.VARIN_RELAY_BATCH_WINDOW_MS ?? '', 10);
  if (Number.isFinite(envValue) && envValue >= 0) return envValue;
  return DEFAULT_BATCH_WINDOW_MS;
};

export const startRelayHost = ({ relayUrl, identity, localPort, getLocalPort, onStatus, onDraining, onDrained, getAccessCode, logger = console, batchWindowMs, batch, onRequest }: RelayHostOptions) => {
  const resolveLocalPort = typeof getLocalPort === 'function' ? getLocalPort : () => localPort ?? 0;
  const localBatch = batch !== false;
  const resolvedBatchWindowMs = resolveBatchWindowMs(batchWindowMs);

  let stopped = false;
  let draining = false;
  const configuredPending = Number(process.env.VARIN_RELAY_HOST_PENDING_CONNECTIONS ?? 32);
  const pendingLimit = Number.isSafeInteger(configuredPending) && configuredPending > 0 ? configuredPending : 32;
  let state: RelayHostState = 'connecting';
  let lastError: string | null = null;
  let controlSocket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let consecutiveFailures = 0;
  let busyFailures = 0;
  let admission = false;
  let stun: string | undefined;
  let lastRegisteredAt: string | undefined;
  let refusal: RelayHostStatus['refusal'];
  const status = () => ({ state, lastError, stun, lastRegisteredAt, refusal, connectedClients: dataSockets.size });
  /** @type {Map<string, { socket: WebSocket, tunnel: ReturnType<typeof createTunnelHost> | null, openTimer: NodeJS.Timeout | null }>} */
  const dataSockets = new Map<string, DataSocketEntry>();

  const emitStatus = (): void => {
    try {
      onStatus?.(status());
    } catch {
      // status consumers must not break the transport
    }
  };

  const setState = (nextState: RelayHostState, error?: string | null): void => {
    state = nextState;
    if (error !== undefined) lastError = error;
    emitStatus();
  };

  const buildSocketUrl = (role: string, connectionId?: string): string => {
    const url = new URL(relayUrl);
    url.searchParams.set('v', '2');
    url.searchParams.set('role', role);
    url.searchParams.set('serverId', identity.serverId);
    if (connectionId) url.searchParams.set('connectionId', connectionId);
    return url.toString();
  };

  function answerChallenge(socket: WebSocket, role: string, nonce: unknown, connectionId?: string) {
    if (typeof nonce !== 'string' || !/^[\w-]{43}$/.test(nonce)) return false;
    const { pk, sig } = identity.signRelayAuth(role, connectionId, nonce);
    const accessCode = getAccessCode?.();
    const proof = accessCode ? accessProof(accessCode, registrationMessage(nonce, identity.serverId, role, connectionId)) : undefined;
    socket.send(JSON.stringify({ type: 'register', pk, sig, ...(proof && { proof }) }));
    return true;
  }

  function finishDrain() {
    if (!draining || dataSockets.size || stopped) return;
    stop();
    onDrained?.();
  }

  function drain(notify = true) {
    if (draining || stopped) return;
    draining = true;
    if (notify && controlSocket?.readyState === WebSocket.OPEN) {
      controlSocket.send(JSON.stringify({ type: 'drain' }));
    } else if (notify) {
      controlSocket?.close(1001, 'Relay registration retired');
    }
    if (!notify) onDraining?.();
    finishDrain();
  }

  const teardownDataSocket = (connectionId: string, closeCode?: number, reason?: string): void => {
    const entry = dataSockets.get(connectionId);
    if (!entry) return;
    dataSockets.delete(connectionId);
    if (entry.openTimer) clearTimeout(entry.openTimer);
    entry.session.close();
    try {
      if (entry.socket.readyState === WebSocket.OPEN || entry.socket.readyState === WebSocket.CONNECTING) {
        if (closeCode) entry.socket.close(closeCode, reason ?? '');
        else entry.socket.terminate();
      }
    } catch {
      // socket already gone
    }
    emitStatus();
    finishDrain();
  };

  const openDataSocket = (connectionId: string, peerOnly = false): void => {
    if (stopped || dataSockets.has(connectionId)) return;
    if (draining || [...dataSockets.values()].filter(entry => !entry.clientId).length >= pendingLimit) {
      if (controlSocket?.readyState === WebSocket.OPEN) {
        controlSocket.send(JSON.stringify({ type: 'refuse', connectionId }));
      }
      return;
    }

    let socket: WebSocket;
    try {
      socket = new WebSocket(buildSocketUrl('host-data', connectionId));
    } catch (error) {
      logger.warn(`[Relay] host-data dial failed: ${errorMessage(error)}`);
      return;
    }

    const session = createRelayHostSession({
      connectionId, identity, getLocalPort: resolveLocalPort,
      batch: localBatch, batchWindowMs: resolvedBatchWindowMs,
      wire: {
        buffered: () => socket.bufferedAmount,
        send: data => new Promise<void>((resolve, reject) =>
          socket.send(data, error => error ? reject(error) : resolve())),
        fail: (code, reason) => teardownDataSocket(connectionId, code, reason),
      },
      handleRequest: onRequest ? request => onRequest(request, {
        admission,
        peerOnly,
        ...(entry.clientId ? { clientId: entry.clientId } : {}),
        admit: clientId => {
          if (dataSockets.get(connectionId) !== entry) return;
          entry.clientId = clientId;
          if (admission && controlSocket?.readyState === WebSocket.OPEN) {
            controlSocket.send(JSON.stringify({ type: 'admit', connectionId }));
          }
        },
      }) : undefined,
      canOpenSocket: () => !peerOnly && (!admission || Boolean(entry.clientId)),
    });
    const entry: DataSocketEntry = { socket, session, openTimer: null, lastActivityAt: Date.now() };
    dataSockets.set(connectionId, entry);
    entry.openTimer = setTimeout(() => teardownDataSocket(connectionId), DATA_SOCKET_OPEN_TIMEOUT_MS);

    const dataReady = () => {
      if (entry.openTimer) {
        clearTimeout(entry.openTimer);
        entry.openTimer = null;
      }
      emitStatus();
    };
    let ready = false;
    let challenged = false;
    socket.on('message', (data, isBinary) => {
      if (dataSockets.get(connectionId) !== entry) return;
      if (!ready) {
        try {
          if (isBinary) throw new Error('Expected relay authentication frame');
          const message = JSON.parse(data.toString()) as { type?: string; nonce?: unknown };
          if (!challenged && message.type === 'challenge' && answerChallenge(socket, 'host-data', message.nonce, connectionId)) {
            challenged = true;
            return;
          }
          if (challenged && message.type === 'registered') {
            ready = true;
            dataReady();
            return;
          }
        } catch { /* Invalid relay authentication frame. */ }
        teardownDataSocket(connectionId, 1002, 'Invalid relay authentication frame');
        return;
      }
      entry.lastActivityAt = Date.now();
      session.receive(isBinary ? rawDataBytes(data) : data.toString('utf8'));
    });
    socket.on('close', () => {
      teardownDataSocket(connectionId);
    });
    socket.on('error', (error) => {
      logger.warn(`[Relay] host-data socket error: ${errorMessage(error)}`);
    });
  };

  const handleControlMessage = (raw: string): void => {
    let message: Record<string, unknown> | null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      message = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
    } catch {
      return;
    }
    if (!message) return;
    if (message.type === 'draining') {
      drain(false);
      return;
    }
    if (message.type === 'sync' && Array.isArray(message.connectionIds)) {
      admission = message.admission === 'host-v1';
      if (!admission) {
        refusal = 'protocol';
        lastError = 'Relay does not support device admission';
        controlSocket?.close(1002, lastError);
        return;
      }

      // The WebSocket `open` event only proves that the local transport completed
      // its upgrade. The relay's first sync is the authoritative registration
      // acknowledgement: only now may callers advertise the host as connected.
      stun = relayStunUrl(message.stun);
      lastRegisteredAt = new Date().toISOString();
      refusal = undefined;
      consecutiveFailures = 0;
      busyFailures = 0;
      setState('connected', null);
      const wanted = new Set<string>(message.connectionIds.filter((id): id is string => typeof id === 'string' && id.length > 0));
      const peerIds = new Set(Array.isArray(message.peerConnectionIds) ? message.peerConnectionIds : []);
      for (const connectionId of [...dataSockets.keys()]) {
        if (!wanted.has(connectionId)) teardownDataSocket(connectionId);
      }
      for (const connectionId of wanted) {
        openDataSocket(connectionId, peerIds.has(connectionId));
      }
      return;
    }
    if (message.type === 'connected' && typeof message.connectionId === 'string') {
      openDataSocket(message.connectionId, message.purpose === 'peer');
      return;
    }
    if (message.type === 'disconnected' && typeof message.connectionId === 'string') {
      teardownDataSocket(message.connectionId);
    }
  };

  const scheduleReconnect = (): void => {
    if (stopped || draining || reconnectTimer) return;
    const busy = refusal === 'busy';
    const backoff = Math.min(BACKOFF_BASE_MS * 2 ** (busy ? busyFailures++ : consecutiveFailures++), BACKOFF_CAP_MS);
    const delay = busy ? relayBusyDelay(backoff) : backoff;
    setState('reconnecting');
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectControl();
    }, delay);
  };

  function connectControl(): void {
    if (stopped || draining) return;
    setState(consecutiveFailures === 0 && busyFailures === 0 ? 'connecting' : 'reconnecting');

    let socket: WebSocket;
    try {
      socket = new WebSocket(buildSocketUrl('host-control'));
    } catch (error) {
      lastError = errorMessage(error);
      scheduleReconnect();
      return;
    }
    controlSocket = socket;

    // Liveness: ping on an interval; any pong (or message) proves the path.
    // A quiet window beyond interval+grace means the connection silently died —
    // terminate so the close handler reconnects and re-registers at the relay.
    let lastAliveAt = Date.now();
    let challenged = false;
    const registrationTimer = setTimeout(() => socket.terminate(), DATA_SOCKET_OPEN_TIMEOUT_MS).unref();
    const pingTimer = setInterval(() => {
      if (controlSocket !== socket || socket.readyState !== WebSocket.OPEN) return;
      if (Date.now() - lastAliveAt > CONTROL_PING_INTERVAL_MS + CONTROL_PONG_GRACE_MS) {
        logger.warn('[Relay] control socket unresponsive (missed pong) — reconnecting');
        try {
          socket.terminate();
        } catch {
          // terminate is best-effort; the close handler still runs.
        }
        return;
      }
      try {
        socket.ping();
      } catch {
        // Send failure surfaces via the error/close handlers.
      }
    }, CONTROL_PING_INTERVAL_MS);
    if (typeof pingTimer.unref === 'function') pingTimer.unref();

    socket.on('open', () => {
      if (controlSocket !== socket) return;
      lastAliveAt = Date.now();
    });
    socket.on('pong', () => {
      lastAliveAt = Date.now();
    });
    socket.on('message', (data, isBinary) => {
      if (controlSocket !== socket || isBinary) return;
      lastAliveAt = Date.now();
      const raw = data.toString('utf8');
      if (!challenged) {
        try {
          const message = JSON.parse(raw) as { type?: string; nonce?: unknown };
          if (message.type === 'challenge' && answerChallenge(socket, 'host-control', message.nonce)) {
            challenged = true;
            return;
          }
        } catch { /* Invalid relay authentication frame. */ }
        refusal = 'protocol';
        socket.close(1002, 'Invalid relay authentication frame');
        return;
      }
      handleControlMessage(raw);
      if (state === 'connected') clearTimeout(registrationTimer);
    });
    socket.on('error', (error) => {
      if (controlSocket !== socket) return;
      const message = errorMessage(error);
      if (message.endsWith(': 426')) refusal = 'protocol';
      lastError = refusal === 'protocol' ? 'Unsupported relay node protocol' : 'Relay node connection failed';
    });
    socket.on('close', (code, reasonBuffer) => {
      clearInterval(pingTimer);
      clearTimeout(registrationTimer);
      if (controlSocket !== socket) return;
      controlSocket = null;
      const reason = reasonBuffer ? reasonBuffer.toString('utf8') : '';
      if (code === RelayNodeCloseCode.Capacity) {
        refusal = 'busy';
        lastError = 'Relay node is busy';
      } else if (code === 4003 && reason === 'access_code') {
        refusal = 'access_code';
        lastError = 'Relay access code was refused';
      } else if (refusal !== 'protocol') {
        refusal = 'unreachable';
        if (busyFailures) lastError = 'Relay node connection failed';
      }
      if (!lastError && code && code !== 1000) {
        lastError = `control socket closed (${code}${reason ? `: ${reason}` : ''})`;
      }
      // Data sockets ride their own relay connections; the relay keeps clients
      // alive through a 30 s control-reconnect grace window, so leave them up.
      scheduleReconnect();
    });
  }

  // Reap data sockets whose client went silent (no frames, no keepalive pings)
  // — a dead phone leg the relay worker hasn't noticed yet.
  const idleSweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [connectionId, entry] of [...dataSockets.entries()]) {
      if (now - entry.lastActivityAt <= DATA_SOCKET_IDLE_TIMEOUT_MS) continue;
      logger.info(`[Relay] reaping idle data socket connectionId=${connectionId}`);
      teardownDataSocket(connectionId, 1001, 'client idle timeout');
    }
  }, DATA_SOCKET_IDLE_SWEEP_INTERVAL_MS);
  if (typeof idleSweepTimer.unref === 'function') idleSweepTimer.unref();

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(idleSweepTimer);
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    for (const connectionId of [...dataSockets.keys()]) {
      teardownDataSocket(connectionId, 1001, 'host stopping');
    }
    const socket = controlSocket;
    controlSocket = null;
    if (socket) {
      try {
        socket.close(1001, 'host stopping');
      } catch {
        socket.terminate();
      }
    }
    setState('disabled');
  };

  function retryRegistration() {
    if (stopped || draining || state === 'connected') return;
    clearTimeout(reconnectTimer ?? undefined);
    reconnectTimer = null;
    consecutiveFailures = 0;
    busyFailures = 0;
    lastError = null;
    refusal = undefined;
    const socket = controlSocket;
    controlSocket = null;
    socket?.terminate();
    connectControl();
  }

  connectControl();

  return {
    stop,
    drain,
    retryRegistration,
    isDraining: () => draining,
    hasConnection: (id: string) => dataSockets.has(id),
    revokeClient: (id: string) => {
      for (const [connectionId, entry] of dataSockets) {
        if (entry.clientId === id) teardownDataSocket(connectionId, 1008, 'Device authorization revoked');
      }
    },
    getStatus: status,
  };
};
