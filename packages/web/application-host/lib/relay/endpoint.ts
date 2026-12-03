// Shared by the Host and connect-url. A self-hosted endpoint takes precedence.
// Official endpoints require a separate opt-in in the Host settings.

import { readFileSync } from 'node:fs';

export const RELAY_URL_ENV = 'VARIN_RELAY_URL';

export type RelayEndpoint =
  | { state: 'configured'; url: string; official?: true; stun?: string }
  | { state: 'missing' }
  | { state: 'invalid' };

export type RelayUnavailableCode = 'relay_unconfigured' | 'relay_invalid_url';

export const hasOfficialRelayConsent = (settings: Record<string, unknown>): boolean => settings.officialRelayEnabled === true;

let bundledEndpoint: { url?: string; stun?: string } | undefined;
function readBundledEndpoint() {
  if (bundledEndpoint) return bundledEndpoint;
  try {
    bundledEndpoint = JSON.parse(readFileSync(new URL('./official-endpoint.json', import.meta.url), 'utf8'));
  } catch { bundledEndpoint = {}; }
  return bundledEndpoint;
}

export const isValidRelayUrl = (value: unknown): value is string => {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'ws:' || url.protocol === 'wss:';
  } catch {
    return false;
  }
};

export const resolveRelayEndpoint = (env: Record<string, string | undefined> = process.env): RelayEndpoint => {
  const raw = env[RELAY_URL_ENV];
  const custom = raw?.trim();
  const bundled = env === process.env ? readBundledEndpoint() : undefined;
  const official = (env.VARIN_OFFICIAL_RELAY_URL ?? bundled?.url)?.trim();
  if (custom && (!official || !isValidRelayUrl(official) || !isValidRelayUrl(custom) || new URL(custom).href !== new URL(official).href)) {
    if (!isValidRelayUrl(custom)) return { state: 'invalid' };
    const stun = stunAddress(env.VARIN_RELAY_STUN_URL);
    return { state: 'configured', url: custom, ...(stun ? { stun } : {}) };
  }
  if (!official) return { state: 'missing' };
  if (!isValidRelayUrl(official) || new URL(official).protocol !== 'wss:') return { state: 'invalid' };
  const stun = stunAddress(env.VARIN_OFFICIAL_RELAY_STUN_URL ?? bundled?.stun);
  return { state: 'configured', url: official, official: true, ...(stun ? { stun } : {}) };
};

function stunAddress(value: string | undefined): string | undefined {
  const address = value?.trim();
  return address && /^stun:(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::[0-9]+)?$/i.test(address) ? address : undefined;
}

const unavailableDetails = (endpoint: Exclude<RelayEndpoint, { state: 'configured' }>) => (
  endpoint.state === 'missing'
    ? { code: 'relay_unconfigured' as const, message: `The relay is not configured. Set ${RELAY_URL_ENV} on the server to a ws:// or wss:// relay endpoint.` }
    : { code: 'relay_invalid_url' as const, message: `${RELAY_URL_ENV} is not a ws:// or wss:// URL, so the relay is unavailable.` }
);

export const relayUnavailableMessage = (endpoint: Exclude<RelayEndpoint, { state: 'configured' }>): string => (
  unavailableDetails(endpoint).message
);

/** Thrown when something asks for the relay and no usable endpoint is configured. */
export class RelayUnavailableError extends Error {
  readonly code: RelayUnavailableCode;

  constructor(endpoint: Exclude<RelayEndpoint, { state: 'configured' }>) {
    const { code, message } = unavailableDetails(endpoint);
    super(message);
    this.name = 'RelayUnavailableError';
    this.code = code;
  }
}

export const isRelayUnavailableError = (error: unknown): error is RelayUnavailableError => (
  error instanceof Error
  && (error as { code?: unknown }).code !== undefined
  && ((error as { code?: unknown }).code === 'relay_unconfigured' || (error as { code?: unknown }).code === 'relay_invalid_url')
);
