import { EventEmitter } from 'node:events';
import { Router, type Express, type Request, type Response, type NextFunction } from 'express';
import { expect, it, vi } from 'vitest';
import { ExternalAgentError } from '@varin/application-client';
import { registerExternalAgentRoutes } from './routes.js';
import type { ExternalAgentsService } from './service.js';
function fixture() {
  const conversations = [{ id: 'mine', principalId: 'alice' }, { id: 'foreign', principalId: 'bob' }, { id: 'public', principalId: null }, { id: 'deleted', principalId: 'alice', deleted: true }];
  const draft = async (id: string, owner: string | null) => {
    if (!conversations.some(conversation => conversation.id === id && conversation.principalId === owner))
      throw new ExternalAgentError('forbidden', 'Conversation access denied', 403);
    return { id };
  };
  const service = { inspect: vi.fn(async (id: string) => conversations.find(item => item.id === id)), list: vi.fn(async () => conversations),
    read: vi.fn(), readThreadDraft: vi.fn(draft), connectThreadDraft: vi.fn(draft), disconnectThreadDraft: vi.fn(draft),
    update: vi.fn(async () => ({ deleted: true })), send: vi.fn(), connect: vi.fn(), uploadAttachment: vi.fn(), readAttachment: vi.fn(),
    subscribe: vi.fn(() => () => {}), settings: vi.fn(async () => ({ agents: [] })), defaultResourceOwner: vi.fn(async () => undefined),
    createThreadDraft: vi.fn(async () => ({ id: 'created' })) };
  const router = Router();
  registerExternalAgentRoutes(router as unknown as Express, service as unknown as ExternalAgentsService, (_req, _res, next) => next(), async req => ({ principalId: req.headers['x-user'] ?? null }));
  const call = (action: string, body: unknown = {}, user: string | null = 'alice', method = 'POST') => new Promise<{ status: number; body: unknown }>((resolve, reject) => {
    const response = Object.assign(new EventEmitter(), { statusCode: 200, destroyed: false, writableEnded: false,
      status(value: number) { this.statusCode = value; return this; }, json(value: unknown) { this.writableEnded = true; resolve({ status: this.statusCode, body: value }); return this; },
      set() { return this; }, setHeader() {}, flushHeaders() { resolve({ status: this.statusCode, body: 'stream' }); }, write() { return true; }, end() {} });
    const url = `/api/external-agents/${action}`;
    (router as unknown as { handle(req: Request, res: Response, next: NextFunction): void }).handle({ method, url, body, headers: { ...(user ? { 'x-user': user } : {}) }, query: Object.fromEntries(new URL(url, 'http://host').searchParams) } as unknown as Request, response as unknown as Response, error => reject(error ?? new Error('No matching route')));
  });
  return { service, call };
}
it('scopes the external draft directory to trusted request ownership', async () => {
  const f = fixture();
  expect((await f.call('list')).body).toEqual([{ id: 'mine', principalId: 'alice' }, { id: 'deleted', principalId: 'alice', deleted: true }]);
  expect((await f.call('list', {}, null)).body).toEqual([{ id: 'public', principalId: null }]);
});
it('denies foreign execution, attachments and streams before touching their original owners', async () => {
  const f = fixture();
  for (const action of ['read', 'connect', 'disconnect', 'update']) expect((await f.call(action, { id: 'foreign' })).status).toBe(403);
  expect((await f.call('authenticate', { id: 'foreign', methodId: 'login' })).status).toBe(403);
  expect((await f.call('attachments/read?id=foreign&ref=file', {}, 'alice', 'GET')).status).toBe(403);
  expect((await f.call('attachments/upload?id=foreign')).status).toBe(403);
  expect((await f.call('observe?id=foreign', {}, 'alice', 'GET')).status).toBe(403);
  expect(f.service.read).not.toHaveBeenCalled(); expect(f.service.send).not.toHaveBeenCalled(); expect(f.service.subscribe).not.toHaveBeenCalled();
  expect(f.service.readThreadDraft).toHaveBeenCalledWith('foreign', 'alice', expect.any(AbortSignal));
  expect(f.service.readAttachment).not.toHaveBeenCalled(); expect(f.service.uploadAttachment).not.toHaveBeenCalled();
});
it('authorizes owned tombstones and never accepts a body principal override', async () => {
  const f = fixture();
  expect((await f.call('update', { id: 'deleted', expectedRevision: 1, patch: { deleted: true } })).status).toBe(200);
  expect(f.service.update).toHaveBeenCalledOnce();
  expect((await f.call('read', { id: 'foreign', principalId: 'bob' })).status).toBe(400);
  expect((await f.call('settings', {}, null)).status).toBe(200);
  expect((await f.call('observe?id=*', {}, 'alice', 'GET')).status).toBe(200);
});

it('retains frozen source registration, placement and key through external creation admission', async () => {
  const f = fixture(); const input = { key: 'create-key', configurationId: 'program', organization: { containerId: 'group' }, source: { resourceOwner: { kind: 'local' }, path: '/project', expectedWorkspaceId: 'original-registration' } };
  expect((await f.call('create', input)).status).toBe(200);
  expect(f.service.createThreadDraft).toHaveBeenCalledWith(input, 'alice', expect.any(AbortSignal));
  expect((await f.call('create', { ...input, principalId: 'bob' })).status).toBe(400);
  expect((await f.call('create', { ...input, source: { ...input.source, principalId: 'bob' } })).status).toBe(400);
  expect(f.service.createThreadDraft).toHaveBeenCalledOnce();
});
