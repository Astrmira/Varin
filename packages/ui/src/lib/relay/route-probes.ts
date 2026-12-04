import { orderRelayNodes, relayBusyDelay, relayNodeUrl, type RelayDirectory } from '@varin/application-client/relay-directory';
import type { RelayRuntimeDescriptor } from '@varin/application-client';
import { raceConnectionProbes, type ConnectionProbe } from '../connection-race';

import { readRelayDirectory } from './directory';

export function waitForRelayFallback(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, relayBusyDelay(150));
    signal.addEventListener('abort', finish, { once: true });
  });
}

export async function probeRelayRoutes<T, R extends RelayRuntimeDescriptor = RelayRuntimeDescriptor>(
  candidates: R[], expectedServerId: string | undefined, signal: AbortSignal,
  run: (relay: R, signal: AbortSignal) => Promise<T | null>, release: (result: T) => void,
  skipUrl?: string,
  onPaused?: (relay: R) => void,
): Promise<T | null> {
  const groups = new Map<string, R[]>();
  for (const route of [...candidates].sort((a, b) => (a.entryOrder ?? 0) - (b.entryOrder ?? 0))) {
    if (expectedServerId && route.serverId !== expectedServerId) continue;
    const key = route.entryId ?? route.directoryUrl ?? route.relayUrl;
    const routes = groups.get(key);
    if (routes) routes.push(route);
    else groups.set(key, [route]);
  }
  const seen = new Set(skipUrl ? [relayNodeUrl(skipUrl) ?? skipUrl] : []);
  const next = (relay: R, attempt: AbortSignal) => {
    const url = relayNodeUrl(relay.relayUrl);
    if (attempt.aborted || !url || seen.has(url)) return Promise.resolve(null);
    seen.add(url);
    return run(relay, attempt);
  };
  const tryNodes = async (routes: R[], attempt: AbortSignal) => {
    for (let i = 0; i < routes.length && !attempt.aborted; i += 2) {
      if (i) await waitForRelayFallback(attempt);
      const result = await raceConnectionProbes<T>([], routes.slice(i, i + 2).map(relay => ({
        run: candidateSignal => next(relay, candidateSignal), release,
      })), attempt);
      if (result !== null) return result;
    }
    return null;
  };
  const probes: ConnectionProbe<T>[] = [...groups.values()].map(routes => ({
    async run(attempt) {
      const relay = routes[0];
      if (!relay || attempt.aborted) return null;
      const url = relay.directoryUrl;
      const official = relay.relayKind === 'official';
      const cached = url ? readRelayDirectory.peek(url) : undefined;
      const refreshed = official && url ? readRelayDirectory(url) : undefined;
      if (official && cached?.paused) {
        onPaused?.(relay);
        return null;
      }

      const stop = refreshed ? new AbortController() : undefined;
      const probeSignal = stop ? AbortSignal.any([attempt, stop.signal]) : attempt;
      if (stop && refreshed) void refreshed.then(directory => {
        if (probeSignal.aborted || !directory.paused) return;
        stop.abort();
        onPaused?.(relay);
      });

      const tryDirectory = async (directory: RelayDirectory | undefined) => {
        if (!directory || probeSignal.aborted || official && directory.paused) return null;
        const nodes = directory.nodes.filter(node => !seen.has(node.url));
        if (!nodes.length) return null;
        await waitForRelayFallback(probeSignal);
        return tryNodes(orderRelayNodes(nodes, relay.serverId, relay.region).map(node => ({
          ...relay, relayUrl: node.url, nodeId: node.id,
        })), probeSignal);
      };

      try {
        const result = await tryNodes(routes, probeSignal) ?? await tryDirectory(cached);
        if (probeSignal.aborted) {
          if (result !== null) release(result);
          return null;
        }
        if (result !== null || !url) return result;
        return await tryDirectory(await (refreshed ?? readRelayDirectory(url)));
      } finally { stop?.abort(); }
    },
    release,
  }));
  function follow(index: number, parent: AbortSignal): Promise<T | null> {
    const first = probes[index];
    if (!first) return Promise.resolve(null);
    if (index + 1 === probes.length) return raceConnectionProbes([], [first], parent);
    return raceConnectionProbes([first], [{ async run(attempt) {
      await waitForRelayFallback(attempt);
      return follow(index + 1, attempt);
    }, release }], parent);
  }
  return follow(0, signal);
}
