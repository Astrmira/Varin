import { createHmac, timingSafeEqual } from 'node:crypto';

export function registrationMessage(nonce: string, serverId: string, role: string, connectionId = '') {
  return `varin-relay-node-v2.${nonce}.${serverId}.${role}.${connectionId}`;
}

export function accessProof(code: string, message: string) {
  return createHmac('sha256', code).update(message).digest('base64url');
}

export function createRelayAdmission(accessCodes: readonly string[]) {
  if (!accessCodes.length) throw new Error('Set VARIN_RELAY_ACCESS_CODES to at least one access code');
  return (proof: unknown, message: string) => {
    if (typeof proof !== 'string' || !/^[\w-]{43}$/.test(proof)) return false;
    const presented = Buffer.from(proof);
    let matched = 0;
    for (const code of accessCodes) matched |= Number(timingSafeEqual(presented, Buffer.from(accessProof(code, message))));
    return matched !== 0;
  };
}
