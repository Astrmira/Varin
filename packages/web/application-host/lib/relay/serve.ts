#!/usr/bin/env node
import { createServer } from 'node:http';
import { attachRelayNode } from './node.js';

const server = createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(close.stats()));
  } else res.writeHead(404).end();
});
const maxBufferedBytes = Number(process.env.VARIN_RELAY_BUFFER_BYTES ?? Math.floor(process.availableMemory() / 8));
const close = attachRelayNode(server, {
  path: process.env.VARIN_RELAY_PATH || '/relay',
  requireAdmission: process.env.VARIN_RELAY_LEGACY !== '1',
  maxBufferedBytes,
});
server.listen(Number(process.env.PORT ?? 8090), process.env.HOST ?? '127.0.0.1');
const stop = () => { close(); server.close(); };
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
