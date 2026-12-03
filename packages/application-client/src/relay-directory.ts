export type RelayServiceBinding = { kind: 'official' } | { kind: 'self-hosted'; address: string };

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
  relayService?: RelayServiceBinding;
  directoryUrl?: string;
  region?: string;
  nodeId?: string;
  nodeProtocol?: 2;
}

export function readRelayRouteMetadata(input: Record<string, unknown>): RelayRouteMetadata {
  const relayService = readRelayService(input.relayService);
  const directoryUrl = relayDirectoryUrl(input.directoryUrl);
  return {
    ...(relayService ? { relayService } : {}),
    ...(directoryUrl && (relayService?.kind === 'official'
      || relayService?.kind === 'self-hosted' && relayService.address === directoryUrl) ? { directoryUrl } : {}),
    ...(typeof input.region === 'string' && input.region ? { region: input.region } : {}),
    ...(typeof input.nodeId === 'string' && input.nodeId ? { nodeId: input.nodeId } : {}),
    ...(input.nodeProtocol === 2 ? { nodeProtocol: 2 } : {}),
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

export function readRelayService(value: unknown): RelayServiceBinding | undefined {
  if (!value || typeof value !== 'object' || !('kind' in value)) return;
  if (value.kind === 'official') return { kind: 'official' };
  if (value.kind !== 'self-hosted' || !('address' in value)) return;
  const address = relayDirectoryUrl(value.address) ?? relayNodeUrl(value.address);
  if (address) return { kind: 'self-hosted', address };
}

export function sameRelayService(left: RelayServiceBinding | undefined, right: RelayServiceBinding | undefined): boolean {
  if (!left || !right || left.kind !== right.kind) return false;
  return left.kind === 'official' || right.kind === 'self-hosted' && left.address === right.address;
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
