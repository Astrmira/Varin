import { createSocket } from 'node:dgram';
import type { LookupAddress, LookupAllOptions } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { expect, test, vi } from 'vitest';
import { listenRelayStun, probeRelayStun } from './stun.js';

vi.mock('node:dgram', async importOriginal => {
  const dgram = await importOriginal<typeof import('node:dgram')>();
  return { ...dgram, createSocket: vi.fn(dgram.createSocket) };
});
vi.mock('node:dns/promises', async importOriginal => {
  const dns = await importOriginal<typeof import('node:dns/promises')>();
  return { ...dns, lookup: vi.fn(dns.lookup) };
});

test('UDP STUN returns the mapped address on IPv4 and IPv6', async () => {
  const socket = await listenRelayStun(0);
  try {
    const port = socket.address().port;
    expect(await probeRelayStun('stun:127.0.0.1:' + port, AbortSignal.timeout(1000))).toBe(true);
    if (socket.address().family === 'IPv6') {
      expect(await probeRelayStun('stun:[::1]:' + port, AbortSignal.timeout(1000))).toBe(true);
    }
  } finally { socket.close(); }
});

test('STUN runs on IPv4 when IPv6 is unavailable, even with an IPv6-first DNS response', async () => {
  vi.mocked(createSocket).mockImplementationOnce(() => {
    throw Object.assign(new Error('IPv6 unavailable'), { code: 'EAFNOSUPPORT' });
  });
  const socket = await listenRelayStun(0);
  try {
    expect(socket.address().family).toBe('IPv4');
    const lookupAll: (host: string, options: LookupAllOptions) => Promise<LookupAddress[]> = lookup;
    vi.mocked(lookupAll).mockResolvedValueOnce([{ address: '::1', family: 6 }, { address: '127.0.0.1', family: 4 }]);
    expect(await probeRelayStun('stun:relay.example:' + socket.address().port, AbortSignal.timeout(1000))).toBe(true);
  } finally { socket.close(); }
});

test('a busy STUN port rejects startup through the returned promise', async () => {
  const socket = await listenRelayStun(0);
  try {
    await expect(listenRelayStun(socket.address().port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
  } finally { socket.close(); }
});
