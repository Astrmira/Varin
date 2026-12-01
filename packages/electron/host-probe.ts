import { net as electronNet } from 'electron';
import { recordOf } from './runtime-types.js';
import { sanitizeRuntimeRequestHeaders } from './runtime-request-headers.js';

export const normalizeHostUrl = (raw: unknown): string | null => {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return null;
  }
};

const buildHealthUrl = (url: unknown): string | null => {
  try {
    const normalized = normalizeHostUrl(url);
    if (!normalized) return null;
    const parsed = new URL(normalized);
    parsed.pathname = `${parsed.pathname.replace(/\/$/, '') || ''}/health`;
    return parsed.toString();
  } catch {
    return null;
  }
};

const buildVersionUrl = (url: unknown): string | null => {
  try {
    const normalized = normalizeHostUrl(url);
    if (!normalized) return null;
    const parsed = new URL(normalized);
    parsed.pathname = `${parsed.pathname.replace(/\/$/, '') || ''}/api/version`;
    return parsed.toString();
  } catch {
    return null;
  }
};

const buildSessionStatusUrl = (url: unknown): string | null => {
  try {
    const normalized = normalizeHostUrl(url);
    if (!normalized) return null;
    const parsed = new URL(normalized);
    parsed.pathname = `${parsed.pathname.replace(/\/$/, '') || ''}/auth/session`;
    return parsed.toString();
  } catch {
    return null;
  }
};

export type HostProbeStatus = 'auth' | 'incompatible' | 'ok' | 'unreachable' | 'update-recommended' | 'wrong-service';
export interface HostProbeResult { latencyMs: number; status: HostProbeStatus }

const classifyVersionPayload = (payload: unknown): Exclude<HostProbeStatus, 'auth' | 'unreachable'> => {
  const value = recordOf(payload);
  const compatibility = recordOf(value.compatibility);
  if (value.status !== 'ok' || Object.keys(compatibility).length === 0) {
    return 'wrong-service';
  }

  if (!Array.isArray(compatibility.capabilities) || !compatibility.capabilities.includes('api.runtime-url.v1')) {
    return 'incompatible';
  }

  if (compatibility.apiVersion !== 1 || typeof compatibility.minClientApiVersion !== 'number' || compatibility.minClientApiVersion > 1) {
    return 'update-recommended';
  }

  return 'ok';
};

const fetchVersionPayload = async (versionUrl: string, { headers, timeoutMs }: {
  headers: Record<string, string>;
  timeoutMs: number;
}): Promise<Response> => {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  try {
    return await fetch(versionUrl, { signal: timeoutSignal, headers });
  } catch (error) {
    if (timeoutSignal.aborted) {
      throw error;
    }
    return await Promise.race([
      electronNet.fetch(versionUrl, { headers }),
      new Promise<never>((_, reject) => setTimeout(() => reject(error), timeoutMs)),
    ]);
  }
};

export const probeHostWithTimeout = async (
  url: string,
  timeoutMs: number,
  clientToken = '',
  requestHeaders: unknown = {},
  expectedServerId = '',
): Promise<HostProbeResult> => {
  const versionUrl = buildVersionUrl(url);
  const sessionStatusUrl = buildSessionStatusUrl(url);
  if (!versionUrl || !sessionStatusUrl) {
    throw new Error('Invalid URL');
  }

  const started = Date.now();

  // Identity gate for learned/untrusted addresses: verify the UNAUTHENTICATED
  // /health identity before the token-carrying version fetch, so the bearer
  // token is never sent to a re-assigned address that now belongs to a
  // different machine. Older servers omit serverId from /health; only an
  // explicit mismatch rejects.
  if (typeof expectedServerId === 'string' && expectedServerId.trim()) {
    const healthUrl = buildHealthUrl(url);
    if (healthUrl) {
      try {
        const response = await fetch(healthUrl, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
        if (response.ok) {
          const payload = await response.json().catch(() => null);
          const reported = typeof payload?.serverId === 'string' ? payload.serverId.trim() : '';
          if (reported && reported !== expectedServerId.trim()) {
            return { status: 'wrong-service', latencyMs: Date.now() - started };
          }
        }
      } catch {
        // Unreachable/timeout surfaces in the version fetch below.
      }
    }
  }

  try {
    const headers: Record<string, string> = { ...sanitizeRuntimeRequestHeaders(requestHeaders), Accept: 'application/json' };
    const token = typeof clientToken === 'string' ? clientToken.trim() : '';
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const response = await fetchVersionPayload(versionUrl, { headers, timeoutMs });
    const status = response.status;
    if (status === 401 || status === 403) {
      return { status: 'auth', latencyMs: Date.now() - started };
    }
    if (status < 200 || status >= 300) {
      return { status: 'unreachable', latencyMs: Date.now() - started };
    }
    const payload = await response.json().catch(() => null);
    const versionStatus = classifyVersionPayload(payload);
    if (versionStatus !== 'ok') {
      return { status: versionStatus, latencyMs: Date.now() - started };
    }
    const sessionResponse = await fetchVersionPayload(sessionStatusUrl, { headers, timeoutMs });
    if (sessionResponse.status === 401 || sessionResponse.status === 403) {
      return { status: 'auth', latencyMs: Date.now() - started };
    }
    if (!sessionResponse.ok) {
      return { status: 'unreachable', latencyMs: Date.now() - started };
    }
    return {
      status: versionStatus,
      latencyMs: Date.now() - started,
    };
  } catch {
    return { status: 'unreachable', latencyMs: Date.now() - started };
  }
};

export const waitForHealth = async (url: string, timeoutMs = 20_000, initialPollMs = 250, maxPollMs = 2000): Promise<boolean> => {
  const healthUrl = buildHealthUrl(url);
  if (!healthUrl) return false;
  const deadline = Date.now() + timeoutMs;
  let pollMs = initialPollMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(healthUrl, { signal: AbortSignal.timeout(Math.min(pollMs * 4, 1500)) });
      if (response.ok) {
        return true;
      }
    } catch {
      /* server not ready yet; keep polling until deadline */
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    pollMs = Math.min(pollMs * 2, maxPollMs);
  }
  return false;
};
