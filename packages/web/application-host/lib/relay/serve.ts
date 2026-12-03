#!/usr/bin/env node
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { attachRelayNode } from './node.js';

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(close.stats()));
  } else res.writeHead(404).end();
});
const maxBufferedBytes = Number(process.env.VARIN_RELAY_BUFFER_BYTES ?? Math.floor(process.availableMemory() / 8));
const normalizeIp = (value: string | undefined) => value?.replace(/^::ffff:/, '') ?? '';
const trustedProxy = normalizeIp(process.env.VARIN_RELAY_TRUST_PROXY_IP);
if (trustedProxy && !isIP(trustedProxy)) throw new Error('Invalid relay proxy address');
const close = attachRelayNode(server, {
  path: process.env.VARIN_RELAY_PATH || '/relay',
  requireAdmission: process.env.VARIN_RELAY_LEGACY !== '1',
  allowLegacyHost: process.env.VARIN_RELAY_LEGACY === '1',
  maxBufferedBytes,
  clientAddress(req) {
    const source = normalizeIp(req.socket.remoteAddress);
    const forwarded = req.headers['x-real-ip'];
    return trustedProxy && source === trustedProxy && typeof forwarded === 'string' && isIP(forwarded) ? normalizeIp(forwarded) : source;
  },
  ...(process.env.VARIN_RELAY_DRAIN_MS ? { drainMs: Number(process.env.VARIN_RELAY_DRAIN_MS) } : {}),
  ...(process.env.VARIN_RELAY_BYTES_PER_SECOND ? { bytesPerSecond: Number(process.env.VARIN_RELAY_BYTES_PER_SECOND) } : {}),
  ...(process.env.VARIN_RELAY_PENDING_PER_HOST ? { pendingPerHost: Number(process.env.VARIN_RELAY_PENDING_PER_HOST) } : {}),
  ...(process.env.VARIN_RELAY_CLIENT_UPGRADES_PER_MINUTE ? { upgradesPerMinute: Number(process.env.VARIN_RELAY_CLIENT_UPGRADES_PER_MINUTE) } : {}),
  ...(process.env.VARIN_RELAY_REGISTRATIONS_PER_MINUTE ? { registrationsPerMinute: Number(process.env.VARIN_RELAY_REGISTRATIONS_PER_MINUTE) } : {}),
});
server.listen(Number(process.env.PORT ?? 8090), process.env.HOST ?? '127.0.0.1');
const stop = () => { void close.drain().then(() => server.close()); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
