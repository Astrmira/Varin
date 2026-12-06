import { once } from 'node:events';
import express from 'express';
import { createThreadsHttpAPI } from '@varin/application-client';
import { onTestFinished, vi } from 'vitest';
import { registerThreadRoutes } from './thread-routes.js';
import { currentRequestPrincipal, withRequestPrincipal } from './request-principal.js';

const fetchLoopback = globalThis.fetch;

/** Share the real loopback HTTP boundary; callers provide the peer's RPC replies. */
export async function threadRouteFixture(
  adapter: Parameters<typeof registerThreadRoutes>[1],
  eventSources?: Parameters<typeof registerThreadRoutes>[7],
) {
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  registerThreadRoutes(app, adapter, (req, res, next) => {
    if (req.headers.authorization !== 'host-session') { res.sendStatus(401); return; }
    // This fixture owns credential decoding, not the routes under test.
    const principal = req.get('fixture-principal');
    if (principal) withRequestPrincipal(principal, next);
    else next();
  }, undefined, undefined, undefined, undefined, eventSources);
  const server = app.listen(0, '127.0.0.1');
  onTestFinished(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Thread fixture did not start a TCP listener');
  const origin = `http://127.0.0.1:${address.port}`;
  const request = (path: string, body: unknown, authenticated = true, signal?: AbortSignal) => fetchLoopback(origin + path, {
    method: 'POST', body: JSON.stringify(body), signal: signal ?? null,
    headers: { 'content-type': 'application/json', ...(authenticated ? { authorization: 'host-session' } : {}) },
  });
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    headers.set('authorization', 'host-session');
    const principal = currentRequestPrincipal();
    if (principal) headers.set('fixture-principal', principal);
    const { pathname, search } = new URL(url, origin);
    return fetchLoopback(origin + pathname + search, { ...init, headers });
  });
  return { request, api: createThreadsHttpAPI() };
}
