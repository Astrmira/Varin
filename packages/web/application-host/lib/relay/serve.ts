#!/usr/bin/env node
import { createServer } from 'node:http';
import { listenRelayStun, relayStunUrl } from './stun.js';
import { attachRelayNode } from './node.js';

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(close.stats()));
  } else res.writeHead(404).end();
});
const maxBufferedBytes = Number(process.env.VARIN_RELAY_BUFFER_BYTES ?? Math.floor(process.availableMemory() / 8));
const stun = relayStunUrl(process.env.VARIN_RELAY_STUN_URL);
if (process.env.VARIN_RELAY_STUN_URL && !stun) throw new Error('Invalid VARIN_RELAY_STUN_URL');
const stunPort = Number(process.env.VARIN_RELAY_STUN_PORT);
if (process.env.VARIN_RELAY_STUN_PORT && (!Number.isSafeInteger(stunPort) || stunPort < 1 || stunPort > 65535 || !stun)) {
  throw new Error('Configure a UDP port and public VARIN_RELAY_STUN_URL for the STUN listener');
}
const close = attachRelayNode(server, {
  path: process.env.VARIN_RELAY_PATH || '/relay',
  open: process.env.VARIN_RELAY_OPEN === '1',
  accessCodes: (process.env.VARIN_RELAY_ACCESS_CODES ?? '').split(',').map(code => code.trim()).filter(Boolean),
  maxBufferedBytes,
  ...(stun && { stun }),
  ...(process.env.VARIN_RELAY_DRAIN_MS ? { drainMs: Number(process.env.VARIN_RELAY_DRAIN_MS) } : {}),
});
const stunSocket = stunPort ? listenRelayStun(stunPort) : undefined;
server.listen(Number(process.env.PORT ?? 8090), process.env.HOST ?? '127.0.0.1');
const stop = () => { void close.drain().then(() => { stunSocket?.close(); server.close(); }); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
