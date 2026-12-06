import { readFileSync } from 'node:fs';
import { createRelayDirectory, readRelayDirectory, relayDirectoryUrl, relayNodeUrl, type RelayDirectory, type RelayNodeAddress } from '@varin/application-client/relay-directory';
import { hostEnvironment } from '../security/host-environment.js';
import type { RelayIdentity } from './identity.js';

export interface RelayEntry {
  id: string;
  address: string;
  name?: string;
  region?: string;
  credentialRef?: string;
}
export interface ConfiguredRelay extends RelayEntry {
  official?: true;
  locked?: true;
  enabled: boolean;
  directory?: string;
  snapshot?: RelayDirectory;
  accessCode?: string;
}
export interface RelayDeploymentSettings {
  readonly locked: boolean;
  readonly official?: boolean;
  readonly nodes: ReadonlyArray<Omit<RelayEntry, 'id'> & { accessCodeEnv?: string }>;
}
export const OFFICIAL_RELAY_ID = 'official';
const DEFAULT_OFFICIAL_RELAY_DIRECTORY = 'https://relay.varin.dev/directory.json';
export const relayCredential = (id: string) => 'relay-node:' + id;
export const hasOfficialRelayConsent = (settings: Record<string, unknown>) => settings.officialRelayEnabled === true;

export function parseRelayEntry(value: unknown): (Omit<RelayEntry, 'id'> & { accessCode?: string }) | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Record<string, unknown>;
  const address = relayDirectoryUrl(row.address) ?? relayNodeUrl(row.address);
  if (!address || !/^(https|wss):/.test(address) || new URL(address).search || row.accessCode !== undefined
    && (typeof row.accessCode !== 'string' || /[,\r\n]/.test(row.accessCode))) return;
  const name = typeof row.name === 'string' ? row.name.trim() : '';
  const region = typeof row.region === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(row.region) ? row.region : undefined;
  return { address, ...(name && { name }), ...(region && { region }),
    ...(typeof row.accessCode === 'string' && row.accessCode.trim() && { accessCode: row.accessCode.trim() }) };
}

export function savedRelayEntries(settings: Record<string, unknown>): RelayEntry[] {
  if (!Array.isArray(settings.relayNodes)) return [];
  return (settings.relayNodes as unknown[]).flatMap(value => {
    const entry = parseRelayEntry(value);
    const id = (value as Partial<RelayEntry> | null)?.id;
    if (!entry || typeof id !== 'string' || !/^[\da-f-]{36}$/i.test(id)) return [];
    const { accessCode: _, ...metadata } = entry;
    const ref = (value as Partial<RelayEntry>).credentialRef;
    return [{ ...metadata, id, ...(typeof ref === 'string' && ref.startsWith(relayCredential(id) + ':') && { credentialRef: ref }) }];
  });
}

export function relayListLocked(env = process.env, policy?: RelayDeploymentSettings) {
  return policy?.locked === true || env.VARIN_RELAY_NODES_LOCKED === '1';
}

let bundled: { url?: string; directoryUrl?: string; snapshot?: unknown } | undefined;
function officialEndpoint(env: NodeJS.ProcessEnv) {
  if (env === process.env && bundled === undefined) {
    try { bundled = JSON.parse(readFileSync(new URL('./official-endpoint.json', import.meta.url), 'utf8')); }
    catch { bundled = {}; }
  }
  const directory = env.VARIN_OFFICIAL_RELAY_DIRECTORY_URL ?? bundled?.directoryUrl;
  const node = env.VARIN_OFFICIAL_RELAY_URL ?? bundled?.url;
  const single = relayNodeUrl(node);
  const address = relayDirectoryUrl(directory) ?? single
    ?? (directory === undefined && node === undefined ? DEFAULT_OFFICIAL_RELAY_DIRECTORY : undefined);
  const snapshot = readRelayDirectory(bundled?.snapshot) ?? { nodes: [] };
  if (!snapshot.nodes.length && single?.startsWith('wss:')) snapshot.nodes.push({ id: 'fallback', region: 'default', url: single });
  return { address, snapshot };
}

export function resolveRelayEntries(settings: Record<string, unknown>, readCode: (id: string) => string | undefined,
  env = process.env, policy?: RelayDeploymentSettings): ConfiguredRelay[] {
  const result: ConfiguredRelay[] = [];
  const addresses = new Set<string>();
  const official = policy?.official === false ? undefined : officialEndpoint(env);
  const push = (entry: RelayEntry, options: Partial<ConfiguredRelay> = {}) => {
    if (addresses.has(entry.address) || !options.official && official
      && (entry.address === official.address || official.snapshot.nodes.some(node => node.url === entry.address))) return;
    addresses.add(entry.address);
    const directory = relayDirectoryUrl(entry.address);
    result.push({ ...entry, ...(directory && { directory }), enabled: true, ...options });
  };
  policy?.nodes.forEach(({ accessCodeEnv, ...entry }, index) => {
    const accessCode = accessCodeEnv && (env === process.env ? hostEnvironment.read(accessCodeEnv) : env[accessCodeEnv]);
    push({ ...entry, id: 'policy-' + index }, { locked: true, ...(accessCode && { accessCode }) });
  });
  const raw = env === process.env ? hostEnvironment.read('VARIN_RELAY_NODES') : env.VARIN_RELAY_NODES;
  const environmentCode = env === process.env ? hostEnvironment.read('VARIN_RELAY_ACCESS_CODE') : env.VARIN_RELAY_ACCESS_CODE;
  if (raw) {
    let rows: unknown;
    try { rows = JSON.parse(raw); } catch { throw new Error('Invalid VARIN_RELAY_NODES'); }
    if (!Array.isArray(rows) || rows.some(row => !parseRelayEntry(row))) throw new Error('Invalid VARIN_RELAY_NODES');
    rows.forEach((row: unknown, index: number) => {
      const { accessCode, ...entry } = parseRelayEntry(row)!;
      push({ ...entry, id: 'preset-' + index }, { locked: true, ...(accessCode && { accessCode }) });
    });
  }
  const envNode = relayNodeUrl(env.VARIN_RELAY_URL);
  const envDirectory = relayDirectoryUrl(env.VARIN_RELAY_DIRECTORY_URL);
  if (envDirectory || envNode) push({ id: 'environment', address: (envDirectory ?? envNode)!,
    ...(env.VARIN_RELAY_REGION && { region: env.VARIN_RELAY_REGION }) }, { locked: true,
    ...(environmentCode && { accessCode: environmentCode }) });
  if (!relayListLocked(env, policy)) {
    for (const entry of savedRelayEntries(settings)) {
      const { credentialRef, ...metadata } = entry;
      const accessCode = credentialRef && readCode(credentialRef);
      push(metadata, accessCode ? { accessCode } : {});
    }
  }
  if (official?.address) push({ id: OFFICIAL_RELAY_ID, address: official.address }, {
    official: true, locked: true, enabled: hasOfficialRelayConsent(settings), snapshot: official.snapshot,
  });
  return result;
}

export function readEntryDirectory(entry: ConfiguredRelay, readDirectory: ReturnType<typeof createRelayDirectory>): Promise<RelayDirectory> {
  return entry.directory ? readDirectory(entry.directory, entry.snapshot)
    : Promise.resolve({ ...entry.snapshot, nodes: [{ id: 'single', region: 'default', url: entry.address }] });
}

export function relayPairingCandidate(entry: ConfiguredRelay, identity: RelayIdentity, node: RelayNodeAddress, rank: number, region?: string) {
  return {
    type: 'relay' as const, relayUrl: node.url, serverId: identity.serverId, hostEncPubJwk: identity.hostEncPubJwk,
    entryId: entry.id, entryName: entry.name ?? new URL(entry.address).hostname, entryOrder: rank,
    ...(entry.directory && { directoryUrl: entry.directory, region: region ?? node.region, nodeId: node.id }),
    ...(entry.official && { relayKind: 'official' as const }), priority: 30,
  };
}
