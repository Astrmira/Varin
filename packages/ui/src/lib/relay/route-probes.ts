import { createRelayDirectory, orderRelayNodes, relayNodeUrl } from '@varin/application-client/relay-directory';
import type { RelayRuntimeDescriptor } from '@varin/application-client';
import { raceConnectionProbes } from '../connection-race';

const readRelayDirectory = createRelayDirectory();

export async function probeRelayRoutes<T, R extends RelayRuntimeDescriptor = RelayRuntimeDescriptor>(
  candidates: R[], expectedServerId: string | undefined, signal: AbortSignal,
  run: (relay: R, signal: AbortSignal) => Promise<T | null>, release: (result: T) => void,
  skipUrl?: string,
): Promise<T | null> {
  const known = candidates.filter(relay => !expectedServerId || relay.serverId === expectedServerId);
  const seen = new Set(skipUrl ? [relayNodeUrl(skipUrl) ?? skipUrl] : []);
  const next = (relay: R, attempt: AbortSignal) => {
    const url = relayNodeUrl(relay.relayUrl);
    if (attempt.aborted || !url || seen.has(url)) return Promise.resolve(null);
    seen.add(url);
    return run(relay, attempt);
  };
  const tryNodes = async (routes: R[], attempt: AbortSignal) => {
    // The Host registers on up to two nodes. Try the rest only if that pair
    // cannot serve this connection, without probing the entire directory at once.
    for (let i = 0; i < routes.length && !attempt.aborted; i += 2) {
      const result = await raceConnectionProbes<T>([], routes.slice(i, i + 2).map(relay => ({
        run: candidateSignal => next(relay, candidateSignal), release,
      })), attempt);
      if (result !== null) return result;
    }
    return null;
  };
  const directories = new Map<string, R>();
  for (const relay of known) if (relay.directoryUrl && !directories.has(relay.directoryUrl)) directories.set(relay.directoryUrl, relay);
  return raceConnectionProbes<T>([], [
    { run: attempt => tryNodes(known, attempt), release },
    ...[...directories].map(([url, relay]) => ({
      async run(attempt: AbortSignal) {
        const nodes = await readRelayDirectory(url);
        return tryNodes(orderRelayNodes(nodes, relay.serverId, relay.region).map(node => ({
          ...relay, relayUrl: node.url, nodeId: node.id, nodeProtocol: 2 as const,
        })), attempt);
      },
      release,
    })),
  ], signal);
}
