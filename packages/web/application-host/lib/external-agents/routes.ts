import { parseSourceResourceOwner } from '../kernel/thread-sources.js';
import { hasHostConnectionAccess } from '../connections/access.js';
import { sourceFailureCode } from '../kernel/source-admission-error.js';
import { KernelRequestError } from '../kernel/kernel-error.js';
import { ManagedResponseError } from '../resource-nodes/managed-remote-client.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createThreadImagePreview } from '../kernel/thread-media-preview.js';
import type { Express, Request, Response, RequestHandler } from 'express';
import {
  ExternalAgentError,
  parseConversationOrganizationPlacement,
  type ExternalAgentSettings,
  type ExternalInput,
  type ExternalSendOptions,
  type ExternalExportSelection,
} from '@varin/application-client';
import type { ExternalAgentsService } from './service.js';
import { exportExternalConversation } from './conversation-export.js';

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
  const authorize = async (id: string, owner: string | null, signal?: AbortSignal) => {
    const conversation = await service.inspect(id, signal);
    if ((conversation.principalId ?? null) !== owner) throw new ExternalAgentError('forbidden', 'Conversation access denied', 403);
    return conversation;
  };
  const childrenFor = async (owner: string | null, signal?: AbortSignal) => {
    const children = await service.children();
    const principals = new Map<string, Promise<string | null>>();
    for (const child of children) if (!principals.has(child.parent_run_id)) principals.set(child.parent_run_id, service.childPrincipal(child, signal));
    const visible = await Promise.all(children.map(async child => (await principals.get(child.parent_run_id)) === owner));
    return children.filter((_child, index) => visible[index]);
  };
  app.post('/api/external-agents/attachments/upload', requireAuth, async (req, res) => {
    const controller = new AbortController();
    const close = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', close);
    try {
      await authorize(string(req.query.id), await principal(req, res), controller.signal);
      if (req.headers['content-type']?.split(';')[0] !== 'application/octet-stream') throw new ExternalAgentError('invalid_attachment', 'Send original file bytes as an octet stream');
      const byteLength = Number(req.query.byteLength);
      if (!Number.isSafeInteger(byteLength) || byteLength < 0) throw new ExternalAgentError('invalid_attachment', 'A valid original byte length is required');
      const attachment = await service.uploadAttachment(string(req.query.id), {
        key: string(req.query.key), filename: string(req.query.filename),
        mimeType: string(req.query.mimeType), byteLength,
      }, req, controller.signal);
      res.json(attachment);
    } catch (error) {
      if (res.headersSent && !res.destroyed) { res.destroy(); return; }
      if (!res.headersSent && !res.destroyed) res.status(error instanceof ExternalAgentError ? error.status : 400).json({
        code: error instanceof ExternalAgentError ? error.code : 'attachment_upload', error: error instanceof Error ? error.message : String(error),
      });
    } finally { res.off('close', close); }
  });
  const attachmentContent = (preview: boolean): RequestHandler => async (req, res) => {
    const controller = new AbortController();
    const close = () => { if (!res.writableEnded) controller.abort(); };
    res.on('close', close);
    try {
      await authorize(string(req.query.id), await principal(req, res), controller.signal);
      const { attachment, stream } = await service.readAttachment(string(req.query.id), string(req.query.ref), controller.signal);
      if (preview) {
        if (!attachment.mimeType.startsWith('image/')) { res.sendStatus(415); return; }
        const bytes = await createThreadImagePreview(stream, controller.signal, 144);
        res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
        res.type('image/webp').send(bytes);
        return;
      }
      res.setHeader('Content-Type', attachment.mimeType);
      res.setHeader('Content-Length', String(attachment.byteLength));
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      await pipeline(Readable.from(stream), res, { signal: controller.signal });
    } catch (error) {
      if (res.headersSent && !res.destroyed) { res.destroy(); return; }
      if (!res.headersSent && !res.destroyed) res.status(error instanceof ExternalAgentError ? error.status : 400).json({
        code: error instanceof ExternalAgentError ? error.code : 'attachment_read', error: error instanceof Error ? error.message : String(error),
      });
    } finally { res.off('close', close); }
  };
  app.get('/api/external-agents/attachments/read', requireAuth, attachmentContent(false));
  app.get('/api/external-agents/attachments/preview', requireAuth, attachmentContent(true));
  app.post('/api/external-agents/export', requireAuth, async (req, res) => {
    const controller = new AbortController();
    const close = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', close);
    try {
      const input = object(req.body);
      const id = string(input.id);
      await authorize(id, await principal(req, res), controller.signal);
      const stream = exportExternalConversation(service, input as unknown as ExternalExportSelection, controller.signal);
      const first = await stream.next();
      try {
        if (controller.signal.aborted) return;
        res.set({ 'Cache-Control': 'no-store', 'Content-Type': input.format === 'json' ? 'application/json' : 'text/markdown; charset=utf-8' });
        await pipeline(Readable.from((async function* () { if (!first.done) yield first.value; yield* stream; })()), res, { signal: controller.signal });
      } finally { await stream.return(undefined); }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) res.status(error instanceof ExternalAgentError ? error.status : 400).json({ error: error instanceof Error ? error.message : 'Conversation export failed' });
      else if (!res.destroyed) res.destroy();
    } finally { res.off('close', close); }
  });
  const fields: Record<string, string[]> = {
    settings: ['resourceOwner', 'discover'],
    configure: ['value', 'expectedRevision', 'key', 'resourceOwner'],
    installations: ['input', 'resourceOwner'],
    'installation-log': ['id', 'resourceOwner'],
    detect: ['id', 'resourceOwner'],
    'inspect-executor': ['id', 'resourceOwner'],
    list: [],
    'native-sessions': ['configurationId', 'resourceOwner', 'cwd', 'search', 'cursor'],
    'scan-native-sessions': ['configurationId', 'resourceOwner'],
    'native-history': ['configurationId', 'resourceOwner', 'reference', 'cursor'],
    'adopt-native-session': ['configurationId', 'resourceOwner', 'reference', 'key', 'rejoinDeleted'],
    'fork-native-session': ['configurationId', 'resourceOwner', 'reference', 'key', 'checkpoint'],
    'rename-native-session': ['configurationId', 'resourceOwner', 'reference', 'title'],
    'fork-conversation': ['id', 'turnId', 'key'],
    compact: ['id', 'key'],
    'session-goal': ['id', 'command'],
    'open-native-terminal': ['id', 'key', 'mode'],
    children: [],
    'child-presentation': ['operationId'],
    create: ['key', 'configurationId', 'cwd', 'title', 'organization', 'source'],
    read: ['id', 'before'],
    'mark-read': ['id', 'throughCursor'],
    schedule: ['id', 'key', 'botId', 'threadId', 'branchId', 'atMs', 'instruction'],
    connect: ['id'],
    authenticate: ['id', 'methodId'],
    continue: ['id'],
    disconnect: ['id'],
    'discard-draft': ['id'],
    send: ['id', 'key', 'input', 'options'],
    'queued-input': ['id', 'turnId'],
    'edit-queued-input': ['id', 'turnId', 'revision', 'text', 'attachments'],
    'withdraw-queued-input': ['id', 'turnId', 'revision'],
    stop: ['id', 'turnId', 'force'],
    respond: ['id', 'requestId', 'response'],
    update: ['id', 'expectedRevision', 'patch'],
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
        if (['read', 'connect', 'authenticate', 'continue', 'disconnect', 'discard-draft', 'send', 'stop', 'respond', 'update',
          'queued-input', 'edit-queued-input', 'withdraw-queued-input', 'fork-conversation', 'compact', 'session-goal', 'open-native-terminal', 'mark-read', 'schedule'].includes(action)) await authorize(string(body.id), owner, controller.signal);
        const resourceOwner = () => body.resourceOwner === undefined
          ? service.defaultResourceOwner(owner) : parseSourceResourceOwner(body.resourceOwner);
        let result: unknown;
        switch (action) {
          case 'schedule':
            result = await service.schedule(string(body.id), {
              key: string(body.key), botId: string(body.botId), threadId: string(body.threadId), branchId: string(body.branchId),
              atMs: number(body.atMs), instruction: string(body.instruction),
            }, controller.signal);
            break;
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
          case 'list':
            result = (await service.list(controller.signal)).filter(conversation => (conversation.principalId ?? null) === owner);
            break;
          case 'native-sessions':
          case 'scan-native-sessions':
          case 'native-history':
          case 'rename-native-session':
          case 'fork-native-session':
          case 'adopt-native-session': {
            if (resolveAuthContext && !hasHostConnectionAccess(auth, 'execution'))
              throw new ExternalAgentError('forbidden', 'Browsing native Agent sessions requires Host execution access', 403);
            const placement = await resourceOwner();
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
              else if (action === 'fork-native-session') result = await service.forkNativeSession({
                ...selected, key: string(body.key), ...(body.checkpoint === undefined ? {} : { checkpoint: string(body.checkpoint) }),
              }, owner, controller.signal);
              else {
                if (body.rejoinDeleted !== undefined && body.rejoinDeleted !== true)
                  throw new ExternalAgentError('invalid_request', 'Confirm adding the deleted session again');
                result = await service.adoptNativeSession({ ...selected, key: string(body.key), ...(body.rejoinDeleted === true ? { rejoinDeleted: true } : {}) }, owner, controller.signal);
              }
            }
            break;
          }
          case 'fork-conversation':
            if (resolveAuthContext && !hasHostConnectionAccess(auth, 'execution'))
              throw new ExternalAgentError('forbidden', 'Copying a native Agent session requires Host execution access', 403);
            result = await service.forkConversation(string(body.id), string(body.turnId), string(body.key), owner, controller.signal);
            break;
          case 'compact':
            result = await service.compact(string(body.id), string(body.key), controller.signal);
            break;
          case 'open-native-terminal':
            if (resolveAuthContext && !hasHostConnectionAccess(auth, 'execution'))
              throw new ExternalAgentError('forbidden', 'Opening a terminal requires Host execution access', 403);
            if (body.mode !== 'resume' && body.mode !== 'copy') throw new ExternalAgentError('invalid_request', 'Choose resume or copy');
            result = await service.openNativeTerminal(string(body.id), string(body.key), body.mode, owner, controller.signal);
            break;
          case 'session-goal': {
            const input = object(body.command);
            const id = string(body.id);
            if (input.action === 'get') result = await service.sessionGoal(id, { action: 'get' }, controller.signal);
            else if (input.action === 'clear') result = await service.sessionGoal(id, { action: 'clear', key: string(input.key) }, controller.signal);
            else if (input.action === 'set') {
              const objective = string(input.objective);
              const amount = input.tokenBudget;
              if (amount !== undefined && amount !== null && (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0))
                throw new ExternalAgentError('invalid_goal', 'The goal token budget must be a positive integer');
              const budget = amount === undefined ? {} : { tokenBudget: amount };
              result = await service.sessionGoal(id, { action: 'set', key: string(input.key), objective, ...budget }, controller.signal);
            } else throw new ExternalAgentError('invalid_goal', 'Choose a valid goal action');
            break;
          }
          case 'children':
            result = (await childrenFor(owner, controller.signal)).map((c) => ({
              operationId: c.operation_id,
              conversationId: c.conversation_id,
              parentThreadId: c.parent_thread_id,
              parentBranchId: c.parent_branch_id,
              messageKind: c.message_kind ?? undefined,
              name: c.name,
              avatar: c.avatar ?? undefined,
              harness: c.binding.harness,
              configurationId: c.binding.configuration_id,
              profileId: (c.source as { executionBinding?: { profileId?: string } } | null)?.executionBinding?.profileId,
              state: c.report && !c.resources_released ? 'settling' : c.state,
              turnId: c.turn_id ?? undefined,
              reportReady: Boolean(c.report) && c.receipt_published,
              acceptedAtMs: c.accepted_at_ms,
              finishedAtMs: c.finished_at_ms ?? undefined,
            }));
            break;
          case 'child-presentation':
            if (!(await childrenFor(owner, controller.signal)).some(child => child.operation_id === string(body.operationId))) throw new ExternalAgentError('forbidden', 'Conversation access denied', 403);
            result = await service.childPresentation(string(body.operationId), controller.signal);
            break;
          case 'create': {
            if (body.source !== undefined && Object.keys(object(body.source)).some(key => !['resourceOwner', 'path', 'expectedWorkspaceId'].includes(key))) throw new ExternalAgentError('invalid_request', 'Unexpected source selection field');
            result = await service.create({
              key: string(body.key),
              configurationId: string(body.configurationId),
              ...(body.source === undefined ? {} : {source:{resourceOwner:parseSourceResourceOwner(object(body.source).resourceOwner),path:string(object(body.source).path),...(object(body.source).expectedWorkspaceId===undefined?{}:{expectedWorkspaceId:string(object(body.source).expectedWorkspaceId)})}}),
              ...(body.cwd === undefined ? {} : { cwd: string(body.cwd) }),
              ...(body.title === undefined ? {} : { title: string(body.title) }),
              ...(body.organization === undefined ? {} : { organization: parseConversationOrganizationPlacement(body.organization) }),
            }, owner);
            break;
          }
          case 'mark-read':
            result = await service.markRead(string(body.id), number(body.throughCursor), controller.signal);
            break;
          case 'read':
            result = await service.read(
              string(body.id),
              body.before === undefined ? undefined : number(body.before),
              controller.signal,
            );
            break;
          case 'connect':
            result = await service.connect(string(body.id));
            break;
          case 'queued-input':
            result = await service.queuedInput(string(body.id), string(body.turnId), controller.signal);
            break;
          case 'edit-queued-input':
            if (typeof body.text !== 'string') throw new ExternalAgentError('invalid_input', 'Enter valid message text');
            if (body.attachments !== undefined && (!Array.isArray(body.attachments) || body.attachments.some(ref => typeof ref !== 'string' || !ref.startsWith('attachment:'))))
              throw new ExternalAgentError('invalid_attachments', 'Use retained attachment references');
            result = await service.editQueuedInput(string(body.id), string(body.turnId), number(body.revision), body.text, body.attachments as string[] | undefined, controller.signal);
            break;
          case 'withdraw-queued-input':
            result = await service.withdrawQueuedInput(string(body.id), string(body.turnId), number(body.revision), controller.signal);
            break;
          case 'authenticate':
            result = await service.authenticate(string(body.id), string(body.methodId));
            break;
          case 'continue':
            result = await service.continueConversation(string(body.id));
            break;
          case 'disconnect':
            result = await service.disconnect(string(body.id));
            break;
          case 'discard-draft':
            await service.discardDraft(string(body.id));
            break;
          case 'send':
            result = await service.send(
              string(body.id),
              string(body.key),
              object(body.input) as unknown as ExternalInput,
              ...(body.options === undefined ? [] : [object(body.options) as ExternalSendOptions]),
            );
            break;
          case 'stop':
            if (body.force !== undefined && typeof body.force !== 'boolean')
              throw new ExternalAgentError('invalid_request', 'force must be a boolean');
            result = await service.stop(string(body.id), string(body.turnId), body.force === true);
            break;
          case 'respond':
            result = await service.respond(string(body.id), string(body.requestId), object(body.response));
            break;
          case 'update': {
            const patch = object(body.patch);
            if (
              Object.keys(patch).some((key) => !['title', 'pinned', 'archived', 'deleted'].includes(key)) ||
              Object.entries(patch).some(([key, value]) =>
                key === 'title' ? typeof value !== 'string' : typeof value !== 'boolean',
              )
            )
              throw new ExternalAgentError('invalid_request', 'Invalid conversation update');
            result = await service.update(string(body.id), number(body.expectedRevision), patch);
            break;
          }
        }
        if (!res.destroyed) res.json(result ?? {});
      } catch (error) {
        if (res.destroyed || controller.signal.aborted) return;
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
            ...(action === 'schedule' && (error instanceof ExternalAgentError || error instanceof KernelRequestError)
              ? { admission: 'not_started' } : {}),
            ...(error instanceof ExternalAgentError && error.details ? { details: error.details } : {}),
          });
      } finally {
        res.off('close', close);
      }
    });
  app.get('/api/external-agents/observe', requireAuth, async (req, res) => {
    try {
      const id = string(req.query.id);
      const conversation = id !== '*' ? await authorize(id, await principal(req, res)) : undefined;
      if (conversation?.deleted) throw new ExternalAgentError('conversation_deleted', 'Conversation is unavailable', 404);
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
      }, conversation);
      res.once('close', close);
      if (res.destroyed) close();
    } catch (error) {
      if (!res.destroyed)
        res.status(error instanceof ExternalAgentError ? error.status : 503).json({ code: error instanceof ExternalAgentError ? error.code : 'external_agent_failed', error: error instanceof Error ? error.message : String(error) });
    }
  });
}
