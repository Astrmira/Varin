import { createRelayDirectory, orderRelayNodes, relayNodeUrl } from '@varin/application-client/relay-directory';
import type { RelayRuntimeDescriptor } from '@varin/application-client';
import { raceConnectionProbes, type ConnectionProbe } from '../connection-race';

const readRelayDirectory = createRelayDirectory();

export async function probeRelayRoutes<T, R extends RelayRuntimeDescriptor = RelayRuntimeDescriptor>(
  candidates: R[], expectedServerId: string | undefined, signal: AbortSignal,
  run: (relay: R, signal: AbortSignal) => Promise<T | null>, release: (result: T) => void,
  skipUrl?: string,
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
      const result = await raceConnectionProbes<T>([], routes.slice(i, i + 2).map(relay => ({
        run: candidateSignal => next(relay, candidateSignal), release,
      })), attempt);
      if (result !== null) return result;
    }
    return null;
  };
  const probes: ConnectionProbe<T>[] = [...groups.values()].map(routes => ({
    async run(attempt) {
      const result = await tryNodes(routes, attempt);
      const relay = routes[0];
      if (result !== null || attempt.aborted || !relay?.directoryUrl) return result;
      const nodes = await readRelayDirectory(relay.directoryUrl);
      return tryNodes(orderRelayNodes(nodes, relay.serverId, relay.region).map(node => ({
        ...relay, relayUrl: node.url, nodeId: node.id,
      })), attempt);
    },
    release,
  }));
  function follow(index: number, parent: AbortSignal): Promise<T | null> {
    const first = probes[index];
    if (!first) return Promise.resolve(null);
    if (index + 1 === probes.length) return raceConnectionProbes([], [first], parent);
    return raceConnectionProbes([first], [{ run: attempt => follow(index + 1, attempt), release }], parent);
  }
  return follow(0, signal);
}
