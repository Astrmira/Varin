import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

type Route = { serverId: string; request: IncomingMessage };

/** Optional deployment policy. Frame metadata contains no plaintext or credentials. */
export interface RelayAdmissionRules {
  host?(route: Route & { role: 'host-control' | 'host-data'; connectionId: string }): boolean;
  device?(route: Route & { signaling: boolean }): boolean;
  frame?(frame: { serverId: string; connectionId: string; bytes: number; admitted: boolean; fromHost: boolean }): boolean;
}

export function registrationMessage(nonce: string, serverId: string, role: string, connectionId = '') {
  return `varin-relay-node-v2.${nonce}.${serverId}.${role}.${connectionId}`;
}

export function accessProof(code: string, message: string) {
  return createHmac('sha256', code).update(message).digest('base64url');
}

export function createRelayAdmission({ accessCodes = [], open = false }: { accessCodes?: string[]; open?: boolean }) {
  if (!accessCodes.length && !open) throw new Error('Set VARIN_RELAY_ACCESS_CODES or explicitly enable VARIN_RELAY_OPEN=1');
  if (!accessCodes.length) return () => true;
  return (proof: unknown, message: string) => {
    if (typeof proof !== 'string' || !/^[\w-]{43}$/.test(proof)) return false;
    const presented = Buffer.from(proof);
    let matched = 0;
    for (const code of accessCodes) matched |= Number(timingSafeEqual(presented, Buffer.from(accessProof(code, message))));
    return matched !== 0;
  };
}
