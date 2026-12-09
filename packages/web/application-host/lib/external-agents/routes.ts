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
  type ExternalAgentSettings,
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
) {
  const principal = async (req: Request, res: Response): Promise<string | null> => {
    const auth = await resolveAuthContext?.(req, res) as { principalId?: unknown } | null | undefined;
    return typeof auth?.principalId === 'string' && auth.principalId ? auth.principalId : null;
  };
  const fields: Record<string, string[]> = {
    settings: ['resourceOwner', 'discover'],
    configure: ['value', 'expectedRevision', 'key', 'resourceOwner'],
    installations: ['input', 'resourceOwner'],
    'installation-log': ['id', 'resourceOwner'],
    detect: ['id', 'resourceOwner'],
    'inspect-executor': ['id', 'resourceOwner'],
    'native-sessions': ['configurationId', 'resourceOwner', 'cwd', 'search', 'cursor'],
    'scan-native-sessions': ['configurationId', 'resourceOwner'],
    'native-history': ['configurationId', 'resourceOwner', 'reference', 'cursor'],
    'join-session': [...joinFields, 'resourceOwner'],
    'join-sessions': ['sessions', 'resourceOwner'],
    'copy-session': ['configurationId', 'resourceOwner', 'reference', 'key', 'checkpoint'],
    'rename-native-session': ['configurationId', 'resourceOwner', 'reference', 'title'],
    create: ['key', 'configurationId', 'cwd', 'title', 'organization', 'source'],
    read: ['id', 'before'],
    connect: ['id'],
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
              object(body.value) as unknown as Pick<ExternalAgentSettings, 'agents' | 'defaultAgent'>,
              number(body.expectedRevision),
              string(body.key),
              await resourceOwner(),
            );
            break;
          case 'installations':
            result = await service.installations(object(body.input) as unknown as import('@varin/application-client').ExternalAgentInstallationRequest, controller.signal,
              await resourceOwner());
            break;
          case 'installation-log':
            result = await service.installationLog(string(body.id), controller.signal,
              await resourceOwner());
            break;
          case 'detect':
            result = await service.detect(string(body.id), controller.signal, await resourceOwner());
            break;
          case 'native-sessions':
          case 'scan-native-sessions':
          case 'native-history':
          case 'rename-native-session':
          case 'copy-session':
          case 'join-sessions':
          case 'join-session': {
            if (resolveAuthContext && !hasHostConnectionAccess(auth, 'execution'))
              throw new ExternalAgentError('forbidden', 'Browsing native Agent sessions requires Host execution access', 403);
            const placement = await resourceOwner();
            if (action === 'join-sessions') {
              if (!Array.isArray(body.sessions)) throw new ExternalAgentError('invalid_request', 'Select the sessions to add');
              const items = body.sessions.map(value => {
                const item = object(value);
                if (Object.keys(item).some(key => !joinFields.includes(key)))
                  throw new ExternalAgentError('invalid_request', 'Unexpected native session field');
                return joinInput(item);
              });
              const send = (event: ExternalNativeJoinEvent) => writeJsonLine(res, event, controller.signal);
              await service.importNativeThreads(items, placement, owner, receipt => send({ kind: 'result', receipt }), controller.signal);
              await send({ kind: 'done' });
              res.end();
              return;
            }
            const selection = { configurationId: string(body.configurationId), ...(placement ? { resourceOwner: placement } : {}) };
            const cursor = body.cursor === undefined ? {} : { cursor: string(body.cursor) };
            if (action === 'scan-native-sessions') {
              result = await service.scanNativeSessions(selection, owner, controller.signal);
            } else if (action === 'native-sessions') {
              result = await service.nativeSessions({
                ...selection, ...cursor,
                ...(body.cwd === undefined ? {} : { cwd: string(body.cwd) }),
                ...(body.search === undefined ? {} : { search: string(body.search) }),
              }, owner, controller.signal);
            } else {
              const selected = { ...selection, reference: string(body.reference) };
              if (action === 'native-history') result = await service.nativeHistory({ ...selected, ...cursor }, owner, controller.signal);
              else if (action === 'rename-native-session') result = await service.renameNativeSession({ ...selected, title: string(body.title) }, owner, controller.signal);
              else if (action === 'copy-session') {
                const joined = await service.forkNativeThread({ ...selected, key: string(body.key),
                  ...(body.checkpoint === undefined ? {} : { checkpoint: string(body.checkpoint) }),
                }, owner, controller.signal);
                result = { id: joined.threadId };
              }
              else {
                const request = { ...selection, ...joinInput(body) };
                const joined = await service.importNativeThread(request, owner, controller.signal);
                result = { id: joined.threadId, adoptionStatus: joined.created ? 'added' : 'existing' };
              }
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
              : sourceCode === 'source_authority_denied' ? 403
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
      if (id !== '*') await service.readThreadDraft(id, await principal(req, res));
      if (res.destroyed) return;
      res
        .status(200)
        .set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.flushHeaders();
      const close = service.subscribe(id, (event) => {
        const writable = res.write(`data: ${JSON.stringify(event)}\n\n`);
        // A slow reader reconnects to a current snapshot; it does not hold the harness.
        if (!writable) res.end();
        return writable;
      });
      res.once('close', close);
      if (res.destroyed) close();
    } catch (error) {
      if (!res.destroyed)
        res.status(error instanceof ExternalAgentError ? error.status : 503).json({ code: error instanceof ExternalAgentError ? error.code : 'external_agent_failed', error: error instanceof Error ? error.message : String(error) });
    }
  });
}
