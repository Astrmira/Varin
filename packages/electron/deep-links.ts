import { expandPairingRoutes } from '@varin/application-client/relay-directory';
import type { RendererRuntimeConfig } from './electron-runtime.js';
import { recordOf } from './runtime-types.js';

export const DEEP_LINK_PROTOCOL = 'varin';

export interface DeepLink {
  branchId?: string | undefined;
  hostId?: string | undefined;
  runtimeConfig?: Partial<RendererRuntimeConfig> | undefined;
  directory?: string | undefined;
  raw?: string | undefined;
  type: string;
  value: string;
}

interface PairingCandidate {
  priority: number;
  type: 'lan' | 'relay' | 'tunnel';
  url: string;
}

export interface PairingPayload {
  candidates: PairingCandidate[];
  expiresAt: string | null;
  fingerprint: string;
  label: string;
  pairingId: string;
  secret: string;
  serverId?: string;
}


const parseDeepLink = (raw: unknown): DeepLink | null => {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== `${DEEP_LINK_PROTOCOL}:`) return null;
    const type = url.hostname;
    if (!type) return null;
    const segments = url.pathname.split('/').filter(Boolean);
    const value = segments.length > 0
      ? decodeURIComponent(segments.join('/'))
      : '';
    return { type, value, raw: trimmed, branchId: url.searchParams.get('branch') || undefined, hostId: url.searchParams.get('host') || undefined, directory: url.searchParams.get('dir') || undefined };
  } catch {
    return null;
  }
};

const decodeBase64UrlJson = (value: unknown): unknown => {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const json = Buffer.from(value.trim(), 'base64url').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
};

export function parseConnectPairingDeepLinkPayload(
  raw: unknown,
  normalizeHostUrl: (value: unknown) => string | null,
): PairingPayload | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== `${DEEP_LINK_PROTOCOL}:` || url.hostname !== 'connect') return null;
    if (url.searchParams.get('v') !== '2') return null;
    const payload = recordOf(decodeBase64UrlJson(url.searchParams.get('p') || ''));
    if (payload.v !== 2) return null;
    const pairingId = typeof payload.pairingId === 'string' ? payload.pairingId.trim() : '';
    const secret = typeof payload.secret === 'string' ? payload.secret.trim() : '';
    const serverId = typeof payload.serverId === 'string' ? payload.serverId.trim() : '';
    if (!pairingId || !secret) return null;
    const candidates = expandPairingRoutes(payload).flatMap<PairingCandidate>((rawCandidate) => {
        const candidate = recordOf(rawCandidate);
        const type = candidate.type === 'lan' || candidate.type === 'tunnel' || candidate.type === 'relay'
          ? candidate.type
          : null;
        const candidateUrl = type === 'relay' ? (() => {
          if (typeof candidate.relayUrl !== 'string') return null;
          try {
            const relay = new URL(candidate.relayUrl);
            return relay.protocol === 'wss:' || relay.protocol === 'ws:' ? relay.origin + relay.pathname : null;
          } catch { return null; }
        })() : normalizeHostUrl(candidate.url || '');
        if (!type || !candidateUrl) return [];
        const priority = typeof candidate.priority === 'number' && Number.isFinite(candidate.priority) ? candidate.priority : 100;
        return [{ type, url: candidateUrl, priority }];
      });
    if (candidates.length === 0) return null;
    const expiresAt = typeof payload.expiresAt === 'string' ? payload.expiresAt.trim() : '';
    if (expiresAt) {
      const expiresTime = Date.parse(expiresAt);
      if (!Number.isFinite(expiresTime) || expiresTime <= Date.now()) return null;
    }
    return {
      pairingId,
      secret,
      ...(serverId ? { serverId } : {}),
      label: typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : 'Varin',
      fingerprint: typeof payload.fingerprint === 'string' && payload.fingerprint.trim() ? payload.fingerprint.trim() : '',
      expiresAt: expiresAt || null,
      candidates: candidates.sort((left, right) => left.priority - right.priority),
    };
  } catch {
    return null;
  }
}

export function createDesktopDeepLinks(isReady: () => boolean, dispatch: (link: DeepLink) => void) {
  const pending: DeepLink[] = [];
  const flush = () => {
    while (pending.length && isReady()) {
      const link = pending.shift();
      if (link) dispatch(link);
    }
  };
  return {
    receive(urls: unknown[]) {
      for (const raw of urls) {
        const link = parseDeepLink(raw);
        if (link) pending.push(link);
      }
      flush();
    },
    queue(link: DeepLink) { pending.push(link); },
    flush,
  };
}

export const desktopDeepLinkArguments = (args: readonly string[]) =>
  args.filter((arg) => arg.startsWith(DEEP_LINK_PROTOCOL + '://'));
