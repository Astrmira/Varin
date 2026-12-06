import express from 'express';
import type cryptoModule from 'node:crypto';
import type { Express, Request } from 'express';
import { setTimeout as delay } from 'node:timers/promises';
import { PEER_PATH } from '@varin/application-client/peer-link';
import { createRelayDirectory, orderRelayNodes, RELAY_DIRECTORY_REFRESH_MS, type OfficialRelayStatus, type RelayNodeAddress } from '@varin/application-client/relay-directory';
import { OFFICIAL_RELAY_ID, parseRelayEntry, readEntryDirectory, relayCredential, relayListLocked,
  relayPairingCandidate, resolveRelayEntries, savedRelayEntries, type ConfiguredRelay, type RelayDeploymentSettings } from './endpoint.js';
import { createRelayIdentityRuntime, type RelayIdentity } from './identity.js';
import { startRelayHost } from './host-client.js';
import { createPeerHost, type PeerDevice } from './peer-host.js';
import { probeRelayStun } from './stun.js';
import { allowsRelay, type ConnectionAccess } from '../client-auth/connection-access.js';
import type { createRelayHostLock } from './host-lock.js';
import type { ServiceCredentialStore } from '../service-credentials/store.js';
import type { RemoteClientConnectionRoute } from '@varin/application-client';

const ROUTE = '/api/varin/relay';
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
type Settings = Record<string, unknown>;
type Client = ReturnType<typeof startRelayHost>;
type Report = ReturnType<Client['getStatus']>;
type ProbeResult = { url: string; region: string; stun?: boolean; status: Report };
type Registration = { node: RelayNodeAddress; client: Client };
type EntryState = {
  config: ConfiguredRelay;
  nodes: RelayNodeAddress[];
  clients: Map<string, Registration>;
  draining: Set<string>;
  paused?: boolean;
  region?: string | undefined;
  error?: string | undefined;
  lastRegisteredAt?: string | undefined;
};

export function createRelayService({
  crypto, readSettingsFromDisk, updateSettingsOnDisk, getLocalPort, credentials, hostLock, deployment, disabled = false,
  hasRelayDemand, authenticateDevice, canManage, affectedDevices, logger = console,
}: {
  crypto: typeof cryptoModule;
  getLocalPort(): number;
  readSettingsFromDisk(): Promise<Settings>;
  updateSettingsOnDisk(update: (settings: Settings) => Settings): Promise<Settings>;
  credentials: ServiceCredentialStore;
  hostLock?: ReturnType<typeof createRelayHostLock>;
  disabled?: boolean;
  deployment?: RelayDeploymentSettings | undefined;
  hasRelayDemand(): Promise<boolean>;
  authenticateDevice(token: string): Promise<(PeerDevice & { connectionAccess?: ConnectionAccess | undefined }) | undefined>;
  canManage(req: Request): Promise<boolean>;
  affectedDevices(): Promise<Array<{ id: string; label: string }>>;
  logger?: Pick<Console, 'warn' | 'info'>;
}) {
  const identityRuntime = createRelayIdentityRuntime({ crypto, readSettingsFromDisk, updateSettingsOnDisk });
  const readDirectory = createRelayDirectory();
  const entries = new Map<string, EntryState>();
  const verified = new Map<string, { results?: ProbeResult[] }>();
  let directoryTimer: NodeJS.Timeout | undefined;
  let rotation: Promise<void> | undefined;
  let revision = 0;
  let pairing = 0;
  let management = Promise.resolve();
  let closed = false;

  function readCode(reference: string) {
    return (credentials.read()[reference] as { key?: string } | undefined)?.key;
  }

  function regionPreferences(settings: Settings): Record<string, unknown> {
    const stored = settings.relayPreferredRegions;
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored as Record<string, unknown> : {};
  }

  async function readConfig(settings?: Settings) {
    return disabled ? [] : resolveRelayEntries(settings ?? await readSettingsFromDisk(), readCode, process.env, deployment);
  }

  async function readDevice(init: RequestInit) {
    const token = /^Bearer (\S+)$/i.exec(new Headers(init.headers).get('authorization') ?? '')?.[1];
    return token ? authenticateDevice(token) : undefined;
  }

  const peer = createPeerHost({ getIdentity: identityRuntime.getRelayIdentity, getLocalPort,
    async authenticate(init) {
      const device = await readDevice(init);
      return device?.connectionAccess?.scope === 'auto' ? device : undefined;
    },
  });

  function remove(id: string) {
    const state = entries.get(id);
    if (!state) return;
    entries.delete(id);
    peer.revokeSource(id);
    for (const { client } of state.clients.values()) client.stop();
  }

  function idle() {
    revision++;
    clearInterval(directoryTimer);
    directoryTimer = undefined;
    for (const id of entries.keys()) remove(id);
    peer.stop();
    hostLock?.release();
  }

  const ready = (state: EntryState) => Array.from(state.clients.values())
    .filter(({ client }) => !client.isDraining() && client.getStatus().state === 'connected');

  function maintain(state: EntryState, identity: RelayIdentity, reserved: Set<string>) {
    if (entries.get(state.config.id) !== state) return;
    if (state.paused) {
      for (const { client } of state.clients.values()) client.drain();
      return;
    }
    const ordered = orderRelayNodes(state.nodes, identity.serverId, state.region);
    const usable = ordered.filter(node => !reserved.has(node.url) && !state.draining.has(node.url) && !state.clients.get(node.url)?.client.isDraining());
    const regional = usable.filter(node => node.region === state.region);
    const byHealth = (nodes: RelayNodeAddress[]) => nodes.filter(node => state.clients.get(node.url)?.client.getStatus().state !== 'reconnecting');
    const preferred = state.region ? byHealth(regional) : [];
    const fallback = state.region ? byHealth(usable.filter(node => node.region !== state.region)) : [];
    let desired: RelayNodeAddress[];
    if (!state.config.directory) desired = usable.slice(0, 1);
    else if (!state.region) {
      const regions = new Set<string>();
      desired = [];
      for (const node of [...byHealth(usable), ...usable]) {
        if (regions.has(node.region)) continue;
        regions.add(node.region);
        desired.push(node);
      }
    } else desired = [...new Set([...preferred, ...fallback, ...regional, ...usable])].slice(0, 2);
    for (const node of desired) {
      if (!state.clients.has(node.url)) register(state, node, identity);
    }
    const wanted = new Set(desired.map(node => node.url));
    if (desired.some(node => state.clients.get(node.url)?.client.getStatus().state === 'connected')) {
      for (const [url, { client }] of state.clients) {
        if (wanted.has(url) || client.isDraining()) continue;
        if (client.getStatus().state === 'connected') {
          // Keep the old live route until a replacement can serve this entry.
          const replacement = desired.some(node => state.clients.get(node.url)?.client.getStatus().state === 'connected'
            && (node.region === state.region || !regional.length || preferred.length === 0));
          if (replacement) client.drain();
        } else {
          state.clients.delete(url);
          client.stop();
        }
      }
    }
  }

  function maintainAll(identity: RelayIdentity) {
    const reserved = new Set<string>();
    for (const state of entries.values()) {
      maintain(state, identity, reserved);
      for (const url of state.clients.keys()) reserved.add(url);
    }
  }

  function register(state: EntryState, node: RelayNodeAddress, identity: RelayIdentity) {
    let previousStatus: Report['state'] | undefined;
    const client = startRelayHost({
      relayUrl: node.url, identity, getLocalPort, logger,
      getAccessCode: () => state.config.accessCode,
      async onRequest(request, access) {
        if (entries.get(state.config.id) !== state) return Response.json({ error: 'Relay entry removed' }, { status: 403 });
        if (request.path === PEER_PATH || request.path.startsWith(PEER_PATH + '/')) {
          const device = await readDevice(request.init);
          const stun = client.getStatus().stun ?? node.stun;
          if (!stun || device?.connectionAccess?.scope !== 'auto') return Response.json({ error: 'Peer connection is unavailable' }, { status: 404 });
          access.admit(device.id);
          return peer.signal(request, device, stun, state.config.id);
        }
        if (access.peerOnly) return Response.json({ error: 'This connection only carries peer signaling' }, { status: 403 });
        if (access.clientId) return;
        const device = await readDevice(request.init);
        if (device && allowsRelay(device.connectionAccess)) { access.admit(device.id); return; }
        if (device) return Response.json({ error: 'Device is not authorized to use relay' }, { status: 403 });
        if ((request.method === 'GET' || request.method === 'HEAD') && ['/health', '/auth/session', '/api/version'].includes(request.path)) return;
        if (request.method === 'POST' && request.path === '/api/client-auth/pairing/redeem') return;
        return Response.json({ error: 'Device authorization required' }, { status: 403 });
      },
      onStatus(report) {
        if (report.lastRegisteredAt) state.lastRegisteredAt = report.lastRegisteredAt;
        if (report.state === 'connected' && !state.region && state.config.directory) {
          state.region = node.region;
          if (!state.config.region) void updateSettingsOnDisk(settings => ({ ...settings,
            relayPreferredRegions: { ...regionPreferences(settings), [state.config.id]: node.region },
          })).catch(error => logger.warn('[Relay] Could not save preferred region: ' + message(error)));
        }
        if (previousStatus === report.state) return;
        previousStatus = report.state;
        if (report.state === 'connected' || report.state === 'reconnecting') queueMicrotask(() => {
          if (report.state === 'reconnecting' && hostLock?.liveClaimantPid() != null && !hostLock.holdsClaim()) {
            if (entries.get(state.config.id) === state) idle();
            return;
          }
          maintainAll(identity);
        });
      },
      onDraining() {
        state.draining.add(node.url);
        queueMicrotask(() => maintainAll(identity));
      },
      onDrained() {
        if (state.clients.get(node.url)?.client !== client) return;
        state.clients.delete(node.url);
        if (!state.paused) queueMicrotask(() => maintainAll(identity));
      },
    });
    state.clients.set(node.url, { node, client });
  }

  async function refresh(force = false) {
    const generation = revision;
    const settings = await readSettingsFromDisk();
    const config = (await readConfig(settings)).filter(entry => entry.enabled);
    const preferences = regionPreferences(settings);
    if (closed || generation !== revision) return;
    for (const [id, state] of entries) {
      if (!config.some(entry => entry.id === id && entry.address === state.config.address)) remove(id);
    }
    if (!config.length || !pairing && !await hasRelayDemand()) {
      if (!pairing) idle();
      return;
    }
    if (closed || generation !== revision) return;
    const claimed = force ? hostLock?.forceClaim() : hostLock?.tryClaim();
    if (claimed === false) {
      for (const id of entries.keys()) remove(id);
      return;
    }
    const identity = await identityRuntime.getRelayIdentity();
    const resolved = await Promise.all(config.map(async entry => ({ entry, directory: await readEntryDirectory(entry, readDirectory) })));
    if (closed || generation !== revision) return;
    for (const { entry, directory } of resolved) {
      const { nodes } = directory;
      const state: EntryState = entries.get(entry.id) ?? { config: entry, nodes, clients: new Map(), draining: new Set() };
      if (state.config.region !== entry.region || !state.region) {
        const preferred = preferences[entry.id];
        state.region = entry.region ?? (typeof preferred === 'string' ? preferred : undefined);
      }
      state.config = entry;
      state.nodes = nodes;
      state.paused = entry.official === true && directory.paused === true;
      if (state.region && !nodes.some(node => node.region === state.region)) state.region = undefined;
      state.error = nodes.length ? undefined : 'directory_invalid';
      for (const url of state.draining) if (!state.clients.has(url)) state.draining.delete(url);
      entries.set(entry.id, state);
    }
    maintainAll(identity);
    if (resolved.some(({ entry }) => entry.directory)) {
      directoryTimer ??= setInterval(() => { void reconcile(); }, RELAY_DIRECTORY_REFRESH_MS).unref();
    }
  }

  async function reconcile(force = false) {
    if (disabled || closed) return;
    if (rotation) {
      await rotation;
      if (!force) return;
    }
    const running = refresh(force).catch(error => logger.warn('[Relay] ' + message(error)));
    rotation = running;
    try { await running; }
    finally { if (rotation === running) rotation = undefined; }
  }

  async function getPairingCandidate(includeOffline = false) {
    const config = await readConfig();
    if (!entries.size) return [];
    const identity = await identityRuntime.getRelayIdentity();
    const identityId = identity.serverId;
    const candidates = config.flatMap((item, order) => {
      const state = entries.get(item.id);
      if (!item.enabled || !state || state.paused) return [];
      const live = ready(state).map(({ node }) => node);
      const planned = includeOffline && !live.length ? orderRelayNodes(state.nodes, identityId, state.region).slice(0, 2) : [];
      return [...live, ...planned].map(node => ({ state, node, order }));
    });
    if (!candidates.length) return [];
    return candidates.map(({ state, node, order }) => relayPairingCandidate(state.config, identity, node, order, state.region));
  }

  async function ensureEnabledForPairing() {
    if (!(await readConfig()).some(entry => entry.enabled)) return [];
    pairing++;
    try {
      await reconcile(true);
      if (![...entries.values()].some(state => !state.paused && state.clients.size)) return [];
      for (const until = Date.now() + 5000; !closed && Date.now() < until;) {
        const candidates = await getPairingCandidate();
        const pending = [...entries.values()].some(state => !state.error && !ready(state).length
          && [...state.clients.values()].some(({ client }) => !client.getStatus().refusal));
        if (candidates.length && !pending) return candidates;
        const reports = [...entries.values()].flatMap(state => [...state.clients.values()].map(({ client }) => client.getStatus()));
        if (reports.length && reports.every(report => report.refusal === 'access_code' || report.refusal === 'protocol')) return [];
        await delay(50);
      }
      return getPairingCandidate();
    } finally { pairing--; }
  }

  const listRevision = (items: ReturnType<typeof savedRelayEntries>) => crypto.createHash('sha256').update(JSON.stringify(items)).digest('base64url');

  async function officialStatus(official: ConfiguredRelay): Promise<OfficialRelayStatus> {
    const directory = official.enabled ? await readEntryDirectory(official, readDirectory) : official.snapshot;
    const state = entries.get(official.id);
    const paused = directory?.paused === true;
    if (state && Boolean(state.paused) !== paused) await reconcile();
    const busy = state && !ready(state).length && [...state.clients.values()].some(({ client }) => client.getStatus().refusal === 'busy');
    return { ...(directory?.announcement && { announcement: directory.announcement }),
      ...(paused && { paused: true }), ...(!paused && busy && { busy: true }) };
  }

  async function transportAvailability(items: ConfiguredRelay[]) {
    const official = items.find(item => item.official);
    const status = official && await officialStatus(official);
    return { relayEditable: !disabled && !relayListLocked(process.env, deployment),
      relayAvailable: items.some(item => item.enabled && (!item.official || !status?.paused)),
      ...(official && status && { officialRelayEnabled: official.enabled, officialRelayStatus: status }) };
  }

  async function getStatus() {
    const settings = await readSettingsFromDisk();
    const config = await readConfig(settings);
    const preferences = regionPreferences(settings);
    const availability = await transportAvailability(config);
    return {
      revision: listRevision(savedRelayEntries(settings)),
      official: availability.officialRelayEnabled !== undefined, enabled: availability.officialRelayEnabled ?? false,
      editable: availability.relayEditable, relayAvailable: availability.relayAvailable,
      ...(availability.officialRelayStatus && { officialRelayStatus: availability.officialRelayStatus }),
      entries: config.map(item => {
        const state = entries.get(item.id);
        const storedRegion = preferences[item.id];
        const selectedRegion = typeof storedRegion === 'string' ? storedRegion : undefined;
        const probe = verified.get(item.id)?.results;
        const reports = state?.clients.size ? [...state.clients.values()].map(({ client, node }) => ({ ...client.getStatus(), url: node.url })) : [];
        return {
          id: item.id, address: item.address, name: item.name, official: item.official, locked: item.locked,
          enabled: item.enabled, hasAccessCode: Boolean(item.accessCode), directory: Boolean(item.directory),
          preferredRegion: item.official ? selectedRegion : item.region,
          region: state?.region ?? item.region ?? selectedRegion,
          regions: [...new Set(state?.nodes.map(node => node.region) ?? probe?.map(node => node.region) ?? [])],
          registered: state ? ready(state).length : 0, lastRegisteredAt: state?.lastRegisteredAt ?? probe?.find(result => result.status.lastRegisteredAt)?.status.lastRegisteredAt,
          reports, ...(probe && { probe }), error: state?.error,
        };
      }),
    };
  }

  async function verify(item: ConfiguredRelay, generation: number) {
    const probe: { results?: ProbeResult[] } = {};
    if (generation === revision) verified.set(item.id, probe);
    const { nodes, paused } = await readEntryDirectory(item, readDirectory);
    if (item.official && paused) throw new Error('The official relay is paused');
    if (!nodes.length) throw new Error('Relay directory is invalid or unreachable');
    // A temporary identity checks the node without taking over a live Host registration.
    let settings: Settings = {};
    const identity = await createRelayIdentityRuntime({ crypto, readSettingsFromDisk: async () => settings,
      updateSettingsOnDisk: async update => settings = update(settings),
    }).getRelayIdentity();
    const results = await Promise.all(nodes.map(async node => {
      const client = startRelayHost({ relayUrl: node.url, identity, getLocalPort, getAccessCode: () => item.accessCode, logger });
      let status: Report;
      try {
        for (const until = Date.now() + 5000; ; ) {
          status = client.getStatus();
          if (status.state === 'connected' || status.refusal || Date.now() >= until) break;
          await delay(40);
        }
      } finally { client.stop(); }
      const stun = status.stun ?? node.stun;
      const result: Report = status.state === 'connected' || status.refusal ? status : { ...status, refusal: 'unreachable' };
      return { url: node.url, region: node.region, status: result, ...(stun && { stun: await probeRelayStun(stun, AbortSignal.timeout(2500)) }) };
    }));
    probe.results = results;
    return results;
  }

  function registerRoutes(app: Express) {
    const route = (method: 'get' | 'post' | 'put', path: string, handler: (req: Request) => Promise<unknown>, mutate = false) => {
      app[method](ROUTE + path, express.json(), async (req, res) => {
        try {
          if (disabled || !await canManage(req)) return res.status(403).json({ error: 'Host owner required' });
          res.setHeader('Cache-Control', 'no-store');
          if (!mutate) return res.json(await handler(req));
          const previous = management;
          const current = previous.then(() => handler(req));
          management = current.then(() => {}, () => {});
          return res.json(await current);
        } catch (error) { return res.status(400).json({ error: message(error) }); }
      });
    };
    const updateConsent = async (enabled: boolean) => {
      if (!(await readConfig()).some(item => item.official)) throw new Error('The official relay is unavailable');
      await updateSettingsOnDisk(settings => ({ ...settings, officialRelayEnabled: enabled }));
      revision++;
      if (!enabled) remove(OFFICIAL_RELAY_ID);
      await reconcile(true);
      return getStatus();
    };
    route('get', '/status', getStatus);
    route('post', '/enable', req => {
      if (req.body?.accepted !== true) throw new Error('Official relay consent is required');
      return updateConsent(true);
    }, true);
    route('post', '/disable', () => updateConsent(false), true);
    route('post', '/affected', async req => ({
      devices: [...entries].some(([id, state]) => !req.body?.ids?.includes(id) && ready(state).length) ? [] : await affectedDevices(),
    }));
    route('post', '/code', async () => ({ code: crypto.randomBytes(24).toString('base64url') }));
    route('get', '/export', async () => ({ version: 1, nodes: savedRelayEntries(await readSettingsFromDisk())
      .map(({ id: _, credentialRef, ...entry }) => ({ ...entry, accessCode: credentialRef ? readCode(credentialRef) : undefined })) }));
    route('post', '/official-region', async req => {
      const entry = entries.get(OFFICIAL_RELAY_ID);
      if (!entry) throw new Error('The official relay is unavailable');
      const region = req.body?.region;
      if (typeof region !== 'string' || region && !entry.nodes.some(node => node.region === region)) throw new Error('Unknown relay region');
      await updateSettingsOnDisk(settings => ({ ...settings, relayPreferredRegions: {
        ...regionPreferences(settings), [OFFICIAL_RELAY_ID]: region || null,
      } }));
      entry.region = region || undefined;
      revision++;
      await reconcile(true);
      return getStatus();
    }, true);
    route('post', '/verify', async req => {
      const generation = revision;
      const item = (await readConfig()).find(entry => entry.id === req.body?.id && entry.enabled);
      if (!item) throw new Error('Relay entry is unavailable');
      return verify(item, generation);
    });
    route('put', '/nodes', async req => {
      if (relayListLocked(process.env, deployment)) throw new Error('Relay entries are managed by deployment settings');
      const append = req.body?.version === 1;
      if (!Array.isArray(req.body?.nodes)) throw new Error('Expected a relay node list');
      const previous = savedRelayEntries(await readSettingsFromDisk());
      if (!append && req.body?.expectedRevision !== listRevision(previous)) throw new Error('The relay list changed. Refresh it and try again.');
      const presets = (await readConfig()).filter(item => item.locked);
      const addresses = new Set(presets.map(item => item.address));
      for (const item of presets) for (const node of item.snapshot?.nodes ?? []) addresses.add(node.url);
      const next = append ? [...previous] : [];
      const newCredentials = new Map<string, string>();
      const seen = new Set<string>();
      const ids = new Set<string>();
      for (const raw of req.body.nodes as Array<Record<string, unknown>>) {
        const parsed = parseRelayEntry(raw);
        if (!parsed || addresses.has(parsed.address) || seen.has(parsed.address)) throw new Error('Invalid or duplicate relay address');
        seen.add(parsed.address);
        const { accessCode, ...metadata } = parsed;
        const existing = append ? previous.find(item => item.address === metadata.address) : previous.find(item => item.id === raw.id);
        const id = existing?.id ?? crypto.randomUUID();
        if (ids.has(id)) throw new Error('Duplicate relay entry');
        ids.add(id);
        const credentialRef = accessCode ? relayCredential(id) + ':' + crypto.randomUUID()
          : raw.accessCode === '' ? undefined : existing?.credentialRef;
        const row = { id, ...metadata, ...(credentialRef && { credentialRef }) };
        const position = next.findIndex(item => item.id === id);
        if (position >= 0) next[position] = row;
        else next.push(row);
        if (accessCode && credentialRef) newCredentials.set(credentialRef, accessCode);
      }
      try {
        for (const [reference, code] of newCredentials) await credentials.save(reference, { key: code });
        await updateSettingsOnDisk(settings => {
          const preferences = { ...regionPreferences(settings) };
          for (const item of previous) {
            const replacement = next.find(entry => entry.id === item.id);
            if (!replacement || replacement.region !== item.region || replacement.address !== item.address) delete preferences[item.id];
          }
          return { ...settings, relayNodes: next, relayPreferredRegions: preferences };
        });
      } catch (error) {
        await Promise.allSettled(Array.from(newCredentials.keys(), reference => credentials.remove(reference)));
        throw error;
      }
      revision++;
      const retiredCredentials: string[] = [];
      for (const item of previous) {
        const replacement = next.find(entry => entry.id === item.id);
        const addressChanged = !replacement || replacement.address !== item.address;
        const credentialChanged = replacement?.credentialRef !== item.credentialRef;
        if (addressChanged || credentialChanged) verified.delete(item.id);
        if (addressChanged) {
          remove(item.id);
        } else if (credentialChanged) {
          const state = entries.get(item.id);
          if (state) {
            const accessCode = replacement.credentialRef ? newCredentials.get(replacement.credentialRef) : undefined;
            if (state.config.accessCode !== accessCode) {
              const { accessCode: _, ...config } = state.config;
              state.config = { ...config, ...(accessCode && { accessCode }) };
              for (const { client } of state.clients.values()) client.retryRegistration();
            }
          }
        }
        if (credentialChanged && item.credentialRef) retiredCredentials.push(item.credentialRef);
      }
      for (const reference of retiredCredentials) {
        await credentials.remove(reference).catch(error => logger.warn('[Relay] Could not retire old credential: ' + message(error)));
      }
      await reconcile(true);
      return getStatus();
    }, true);
  }

  const relayEntryForConnection = (id: unknown) => typeof id === 'string' ? [...entries.values()].find(state =>
    [...state.clients.values()].some(({ client }) => client.hasConnection(id))) : undefined;
  return {
    registerRoutes, reconcile,
    activity: () => ({ running: entries.size > 0, reconciling: Boolean(rotation) }),
    stop: () => { closed = true; idle(); },
    getPairingCandidate, ensureEnabledForPairing,
    getServerId: async () => (await identityRuntime.getRelayIdentity()).serverId,
    isRelayConnection: (id: unknown) => Boolean(relayEntryForConnection(id)),
    connectionRoute(id: unknown): RemoteClientConnectionRoute | undefined {
      const entry = relayEntryForConnection(id)?.config;
      if (entry?.official) return { kind: 'official' };
      if (entry) return { kind: 'relay', name: entry.name ?? new URL(entry.address).host };
      if (typeof id === 'string' && peer.hasConnection(id)) return { kind: 'peer' };
    },
    revokeDevice(id: string) {
      for (const state of entries.values()) for (const { client } of state.clients.values()) client.revokeClient(id);
      peer.revoke(id);
    },
    pairingAvailability: async () => transportAvailability(await readConfig()),
  };
}
