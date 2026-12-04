export const RelayNodeCloseCode = {
  NotRegistered: 4100,
  Draining: 4101,
  Capacity: 1013,
} as const;

export interface RelayNodeAddress {
  id: string;
  region: string;
  url: string;
  stun?: string;
}

export interface RelayRouteMetadata {
  entryId?: string;
  entryName?: string;
  entryOrder?: number;
  directoryUrl?: string;
  region?: string;
  nodeId?: string;
}

type PairingRoute = { type: string; relayUrl?: string; serverId?: string; hostEncPubJwk?: JsonWebKey;
  relayKind?: 'official'; grant?: string; priority?: number } & RelayRouteMetadata;

/** The wire stores the Host anchor once. Individual runtime routes still carry
 * it, so every transport authenticates independently of the selected entry. */
export function packPairingRoutes<T extends { serverId?: string; candidates: PairingRoute[] }>(payload: T) {
  const relays = payload.candidates.filter(route => route.type === 'relay');
  const first = relays[0];
  if (!first?.hostEncPubJwk || !first.serverId || relays.some(route => route.grant || route.serverId !== first.serverId
    || route.hostEncPubJwk?.x !== first.hostEncPubJwk?.x || route.hostEncPubJwk?.y !== first.hostEncPubJwk?.y)) return payload;
  const grouped = new Map<string, { id?: string; name?: string; order?: number; directory?: string;
    region?: string; official?: true; nodes: [string, string?][] }>();
  for (const route of relays) {
    if (!route.relayUrl) continue;
    const key = route.entryId ?? route.directoryUrl ?? route.relayUrl;
    let entry = grouped.get(key);
    if (!entry) {
      entry = { nodes: [], ...(route.entryId && { id: route.entryId }), ...(route.entryName && { name: route.entryName }),
        ...(route.entryOrder !== undefined && { order: route.entryOrder }), ...(route.directoryUrl && { directory: route.directoryUrl }),
        ...(route.region && { region: route.region }), ...(route.relayKind === 'official' && { official: true }) };
      grouped.set(key, entry);
    }
    entry.nodes.push(route.nodeId ? [route.relayUrl, route.nodeId] : [route.relayUrl]);
  }
  return { ...payload, serverId: first.serverId, hostEncPubJwk: first.hostEncPubJwk,
    candidates: payload.candidates.filter(route => route.type !== 'relay'), relayEntries: [...grouped.values()] };
}

export function expandPairingRoutes(payload: Record<string, unknown>): unknown[] {
  const candidates: unknown[] = Array.isArray(payload.candidates) ? payload.candidates : [];
  if (!Array.isArray(payload.relayEntries)) return candidates;
  return [...candidates, ...(payload.relayEntries as unknown[]).flatMap(value => {
    if (!value || typeof value !== 'object' || !('nodes' in value) || !Array.isArray(value.nodes)) return [];
    const { id, name, order, directory, region, official, nodes } = value as Record<string, unknown> & { nodes: unknown[] };
    return nodes.flatMap(node => Array.isArray(node) && typeof node[0] === 'string' ? [{
      type: 'relay', relayUrl: node[0], nodeId: node[1], priority: 30,
      serverId: payload.serverId, hostEncPubJwk: payload.hostEncPubJwk,
      entryId: id, entryName: name, entryOrder: order, directoryUrl: directory, region, ...(official === true && { relayKind: 'official' }),
    }] : []);
  })];
}

export function readRelayRouteMetadata(input: Record<string, unknown>): RelayRouteMetadata {
  const directoryUrl = relayDirectoryUrl(input.directoryUrl);
  return {
    ...(directoryUrl && { directoryUrl }),
    ...(typeof input.entryId === 'string' && input.entryId && { entryId: input.entryId }),
    ...(typeof input.entryName === 'string' && input.entryName && { entryName: input.entryName }),
    ...(typeof input.entryOrder === 'number' && Number.isSafeInteger(input.entryOrder) && { entryOrder: input.entryOrder }),
    ...(typeof input.region === 'string' && input.region ? { region: input.region } : {}),
    ...(typeof input.nodeId === 'string' && input.nodeId ? { nodeId: input.nodeId } : {}),
  };
}

export function relayDirectoryUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash) return url.href;
  } catch { /* Invalid address. */ }
}

export function relayNodeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if ((url.protocol === 'wss:' || url.protocol === 'ws:') && !url.username && !url.password && !url.hash) return url.href;
  } catch { /* Invalid address. */ }
}

export function readRelayDirectory(value: unknown): RelayNodeAddress[] | undefined {
  if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1 || !('nodes' in value) || !Array.isArray(value.nodes)) return;
  const nodes = new Map<string, RelayNodeAddress>();
  const addresses = new Set<string>();
  for (const node of value.nodes as unknown[]) {
    if (!node || typeof node !== 'object' || !('id' in node) || !('region' in node) || !('url' in node)) return;
    const { id, region } = node;
    const url = relayNodeUrl(node.url);
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(id) || nodes.has(id) || typeof region !== 'string'
      || !/^[a-z0-9][a-z0-9-]*$/.test(region) || !url?.startsWith('wss:') || addresses.has(url)) return;
    const stun = 'stun' in node && typeof node.stun === 'string' && /^stun:(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::[0-9]+)?$/i.test(node.stun) ? node.stun : undefined;
    nodes.set(id, { id, region, url, ...(stun ? { stun } : {}) });
    addresses.add(url);
  }
  return [...nodes.values()];
}

export const RELAY_DIRECTORY_REFRESH_MS = 5 * 60_000;

export function createRelayDirectory() {
  const entries = new Map<string, { nodes?: RelayNodeAddress[]; until: number; pending?: Promise<RelayNodeAddress[] | undefined> }>();
  return (url: string, fallback: RelayNodeAddress[] = []): Promise<RelayNodeAddress[]> => {
    const entry = entries.get(url) ?? { until: 0 };
    if (!entries.has(url)) entries.set(url, entry);
    if (!entry.pending && Date.now() < entry.until) return Promise.resolve(entry.nodes ?? fallback);
    entry.pending ??= fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(5000) })
      .then(async response => {
        if (!response.ok) return;
        const nodes = readRelayDirectory(await response.json());
        if (nodes) entry.nodes = nodes;
      }).catch(() => {}).then(() => {
        delete entry.pending;
        entry.until = Date.now() + RELAY_DIRECTORY_REFRESH_MS;
        return entry.nodes;
      });
    return entry.pending.then(nodes => nodes ?? fallback);
  };
}

/** Rendezvous hashing keeps the same order on both ends and minimizes reassignment. */
export function orderRelayNodes(nodes: RelayNodeAddress[], serverId: string, region?: string): RelayNodeAddress[] {
  const score = (node: RelayNodeAddress) => {
    let hash = 0x811c9dc5;
    const key = `${node.id}:${serverId}`;
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193);
    hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b);
    hash = Math.imul(hash ^ (hash >>> 13), 0xc2b2ae35);
    return (hash ^ (hash >>> 16)) >>> 0;
  };
  return nodes.map(node => ({ node, score: score(node) })).sort((a, b) =>
    Number(b.node.region === region) - Number(a.node.region === region) || b.score - a.score
    || (a.node.id < b.node.id ? -1 : a.node.id === b.node.id ? 0 : 1)).map(({ node }) => node);
}
