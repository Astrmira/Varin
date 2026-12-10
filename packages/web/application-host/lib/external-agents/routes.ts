import { parseSourceResourceOwner } from '../kernel/thread-sources.js';
import { hasHostConnectionAccess } from '../connections/access.js';
import { sourceFailureCode } from '../kernel/source-admission-error.js';
import { ManagedResponseError } from '../resource-nodes/managed-remote-client.js';
import type { Express, Request, Response, RequestHandler } from 'express';
import {
  ExternalAgentError,
  parseConversationOrganizationPlacement,
  type ExternalNativeJoinEvent,
  type ExternalNativeJoinInput,
  type ExternalAgentSettingsInput,
} from '@varin/application-client';
import type { ExternalAgentsService } from './service.js';
import { writeJsonLine } from '../platform/json-stream.js';

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ExternalAgentError('invalid_request', 'Expected an object');
  return value as Record<string, unknown>;
};
const string = (value: unknown): string => {
  if (typeof value !== 'string' || !value.trim())
    throw new ExternalAgentError('invalid_request', 'A non-empty identity is required');
  return value;
};
const number = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || Number(value) < 0)
    throw new ExternalAgentError('invalid_request', 'A valid revision is required');
  return Number(value);
};
const joinFields = ['configurationId', 'reference', 'key', 'rejoinDeleted'];
function joinInput(body: Record<string, unknown>): ExternalNativeJoinInput {
  if (body.rejoinDeleted !== undefined && body.rejoinDeleted !== true)
    throw new ExternalAgentError('invalid_request', 'Confirm adding the deleted session again');
  return { configurationId: string(body.configurationId), reference: string(body.reference), key: string(body.key),
    ...(body.rejoinDeleted === true ? { rejoinDeleted: true as const } : {}) };
}
export function registerExternalAgentRoutes(
  app: Express,
  service: ExternalAgentsService,
  requireAuth: RequestHandler,
  resolveAuthContext?: (request: Request, response: Response) => Promise<unknown>,
  authorizeBound?: (id: string, branchId: string, principal: string | null, write: boolean, signal?: AbortSignal) => Promise<() => Promise<void>>,
) {
  const principal = async (req: Request, res: Response): Promise<string | null> => {
    const auth = await resolveAuthContext?.(req, res) as { principalId?: unknown } | null | undefined;
    return typeof auth?.principalId === 'string' && auth.principalId ? auth.principalId : null;
  };
  const joining = new Map<string, { stopped: boolean }>();
  const fields: Record<string, string[]> = {
    settings: ['resourceOwner', 'discover'],
    configure: ['value', 'expectedRevision', 'key', 'resourceOwner'],
    installations: ['input', 'resourceOwner'],
    'installation-log': ['id', 'resourceOwner'],
    detect: ['id', 'resourceOwner'],
    'inspect-executor': ['id', 'resourceOwner'],
    'scan-native-sessions': ['configurationId', 'resourceOwner'],
    'join-sessions': ['batchId', 'sessions', 'resourceOwner'],
    'stop-joining-sessions': ['batchId'],
    'copy-session': ['configurationId', 'resourceOwner', 'reference', 'key'],
    create: ['key', 'configurationId', 'cwd', 'title', 'organization', 'source'],
    read: ['id', 'before'],
    connect: ['id'],
    'connect-bound': ['id', 'branchId', 'wake', 'methodId'],
    authenticate: ['id', 'methodId'],
    disconnect: ['id'],
    'discard-draft': ['id'],
  };
  for (const [action, allowed] of Object.entries(fields))
    app.post(`/api/external-agents/${action}`, requireAuth, async (req, res) => {
      const controller = new AbortController();
      const close = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.on('close', close);
      try {
        const body = object(req.body);
        if (Object.keys(body).some((key) => !allowed.includes(key)))
          throw new ExternalAgentError('invalid_request', 'Unexpected external Agent request field');
        const auth = await resolveAuthContext?.(req, res);
        const principalId = (auth as { principalId?: unknown } | null | undefined)?.principalId;
        const owner = typeof principalId === 'string' && principalId ? principalId : null;
        if (['configure', 'installations', 'installation-log'].includes(action) && resolveAuthContext &&
            !hasHostConnectionAccess(auth, action === 'configure' ? 'configuration' : 'execution'))
          throw new ExternalAgentError('forbidden', 'External program management requires Host configuration access', 403);
        const resourceOwner = () => body.resourceOwner === undefined
          ? service.defaultResourceOwner(owner) : parseSourceResourceOwner(body.resourceOwner);
        let result: unknown;
        switch (action) {
          case 'inspect-executor':
            result = await service.inspectExecutor(string(body.id), false, controller.signal, await resourceOwner());
            break;
          case 'settings':
            result = await service.settings(controller.signal,
              await resourceOwner(), body.discover === true);
            break;
          case 'configure':
            result = await service.configure(
              object(body.value) as unknown as ExternalAgentSettingsInput,
              number(body.expectedRevision),
              string(body.key),
              await resourceOwner(),
            );
            break;
          case 'installations': {
            const input = object(body.input) as unknown as import('@varin/application-client').ExternalAgentInstallationRequest;
            if (resolveAuthContext && ['install', 'uninstall', 'update', 'update-all', 'rollback', 'cancel'].includes(input.action) &&
                !hasHostConnectionAccess(auth, 'configuration'))
              throw new ExternalAgentError('forbidden', 'Changing installed programs requires Host configuration access', 403);
            result = await service.installations(input, controller.signal, await resourceOwner());
            break;
          }
          case 'installation-log':
            result = await service.installationLog(string(body.id), controller.signal,
              await resourceOwner());
            break;
          case 'detect':
            result = await service.detect(string(body.id), controller.signal, await resourceOwner());
            break;
          case 'scan-native-sessions':
          case 'copy-session':
          case 'join-sessions':
          case 'stop-joining-sessions': {
            if (resolveAuthContext && !hasHostConnectionAccess(auth, 'execution'))
              throw new ExternalAgentError('forbidden', 'Browsing native Agent sessions requires Host execution access', 403);
            if (action === 'stop-joining-sessions') {
              const batch = joining.get(JSON.stringify([owner, string(body.batchId)]));
              if (batch) batch.stopped = true;
              break;
            }
            const placement = await resourceOwner();
            if (action === 'join-sessions') {
              if (!Array.isArray(body.sessions)) throw new ExternalAgentError('invalid_request', 'Select the sessions to add');
              const items = body.sessions.map(value => {
                const item = object(value);
                if (Object.keys(item).some(key => !joinFields.includes(key)))
                  throw new ExternalAgentError('invalid_request', 'Unexpected native session field');
                return joinInput(item);
              });
              if (new Set(items.map(item => item.key)).size !== items.length)
                throw new ExternalAgentError('invalid_request', 'Each selected session needs a unique request key');
              const key = JSON.stringify([owner, string(body.batchId)]);
              if (joining.has(key)) throw new ExternalAgentError('join_in_progress', 'This batch is already active', 409);
              const batch = { stopped: false };
              joining.set(key, batch);
              const send = (event: ExternalNativeJoinEvent) => writeJsonLine(res, event, controller.signal);
              try {
                await send({ kind: 'ready' });
                await service.importNativeThreads(items, placement, owner, receipt => send({ kind: 'result', receipt }), controller.signal, {
                  stopped: () => batch.stopped, progress: (key, stage) => send({ kind: 'progress', key, stage }),
                });
                await send({ kind: 'done' });
                res.end();
              } finally { joining.delete(key); }
              return;
            }
            const selection = { configurationId: string(body.configurationId), ...(placement ? { resourceOwner: placement } : {}) };
            if (action === 'scan-native-sessions') {
              result = await service.scanNativeSessions(selection, owner, controller.signal);
            } else {
              const joined = await service.forkNativeThread({ ...selection, reference: string(body.reference), key: string(body.key) }, owner, controller.signal);
              result = { id: joined.threadId };
            }
            break;
          }
          case 'create': {
            if (body.source !== undefined && Object.keys(object(body.source)).some(key => !['resourceOwner', 'path', 'expectedWorkspaceId'].includes(key))) throw new ExternalAgentError('invalid_request', 'Unexpected source selection field');
            result = await service.createThreadDraft({
              key: string(body.key),
              configurationId: string(body.configurationId),
              ...(body.source === undefined ? {} : {source:{resourceOwner:parseSourceResourceOwner(object(body.source).resourceOwner),path:string(object(body.source).path),...(object(body.source).expectedWorkspaceId===undefined?{}:{expectedWorkspaceId:string(object(body.source).expectedWorkspaceId)})}}),
              ...(body.cwd === undefined ? {} : { cwd: string(body.cwd) }),
              ...(body.title === undefined ? {} : { title: string(body.title) }),
              ...(body.organization === undefined ? {} : { organization: parseConversationOrganizationPlacement(body.organization) }),
            }, owner, controller.signal);
            break;
          }
          case 'read':
            result = await service.readThreadDraft(string(body.id), owner, controller.signal);
            break;
          case 'connect':
            result = await service.connectThreadDraft(string(body.id), owner);
            break;
          case 'connect-bound': {
            if (!authorizeBound || typeof body.wake !== 'boolean' || (body.wake && body.methodId !== undefined))
              throw new ExternalAgentError('invalid_request', 'Choose a bound Agent session');
            const id = string(body.id);
            const branchId = string(body.branchId);
            const stop = await authorizeBound(id, branchId, owner, true, controller.signal);
            try {
              result = await service.connectBound({ runtime: 'agent', threadId: id, branchId }, body.wake, stop,
                body.methodId === undefined ? undefined : string(body.methodId), controller.signal);
            } catch (error) {
              if (error instanceof ExternalAgentError && ['resume_unsupported', 'harness-session-unavailable'].includes(error.code)) throw error;
              throw new ExternalAgentError('bound_connection_failed', 'Could not connect to the original Agent session', 409);
            }
            break;
          }
          case 'authenticate':
            result = await service.connectThreadDraft(string(body.id), owner, string(body.methodId));
            break;
          case 'disconnect':
            result = await service.disconnectThreadDraft(string(body.id), owner);
            break;
          case 'discard-draft':
            await service.disconnectThreadDraft(string(body.id), owner, true);
            break;
        }
        if (!res.destroyed) res.json(result ?? {});
      } catch (error) {
        if (res.destroyed || controller.signal.aborted) return;
        if (res.headersSent) { res.destroy(); return; }
        const message = error instanceof Error ? error.message : String(error);
        const sourceCode = sourceFailureCode(error);
        res
          .status(
            error instanceof ExternalAgentError
              ? error.status
              : sourceCode === 'source_authority_denied' || (error as { code?: unknown })?.code === 'forbidden' ? 403
              : error instanceof ManagedResponseError ? error.status ?? 503
              : message.includes('conflict:')
                ? 409
                : message.includes('not found:')
                  ? 404
                  : 503,
          )
          .json({
            code: error instanceof ExternalAgentError ? error.code : sourceCode ?? 'external_agent_failed',
            error: message,
            ...(error instanceof ExternalAgentError && error.details ? { details: error.details } : {}),
          });
      } finally {
        res.off('close', close);
      }
    });
  app.get('/api/external-agents/observe', requireAuth, async (req, res) => {
    try {
      const id = string(req.query.id);
      const branchId = req.query.branchId === undefined ? undefined : string(req.query.branchId);
      if (branchId) {
        if (!authorizeBound) throw new ExternalAgentError('invalid_request', 'Choose a bound Agent session');
        await authorizeBound(id, branchId, await principal(req, res), false);
      } else if (id !== '*') await service.readThreadDraft(id, await principal(req, res));
      if (res.destroyed) return;
      res
        .status(200)
        .set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.flushHeaders();
      type Event = import('@varin/application-client').ExternalObservation;
      const write = (event: Event) => res.write(`data: ${JSON.stringify(event)}\n\n`);
      let latest: Event | undefined;
      const send = (event: Event) => {
        if (res.destroyed || res.writableEnded) return false;
        if (branchId) {
          // Bound events are complete snapshots. A slower client only needs the latest one.
          if (res.writableNeedDrain) latest = event;
          else { latest = undefined; write(event); }
          return true;
        }
        const writable = write(event);
        if (!writable) res.end();
        return writable;
      };
      if (branchId) res.on('drain', () => {
        const event = latest;
        latest = undefined;
        if (event) send(event);
      });
      const close = branchId ? await service.subscribeBoundConnection(id, send)
        : service.subscribe(id, send);
      res.once('close', close);
      if (res.destroyed) close();
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      if (!res.destroyed)
        res.status(error instanceof ExternalAgentError ? error.status : (error as { code?: unknown })?.code === 'forbidden' ? 403 : 503)
          .json({ code: error instanceof ExternalAgentError ? error.code : 'external_agent_failed', error: error instanceof Error ? error.message : String(error) });
    }
  });
}
