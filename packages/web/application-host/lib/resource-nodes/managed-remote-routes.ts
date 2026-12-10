import {sendResourceAsset} from '../workspace/asset-response.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomUUID } from 'node:crypto';
import { ExternalAgentError } from '@varin/application-client';
import { EventEmitter, once } from 'node:events';
import {writeTerminalFrame} from '../terminal/stream-backpressure.js';
import { writeJsonLine } from '../platform/json-stream.js';
import type { NativeHistoryBatchEvent } from '../external-agents/native-sessions.js';
import type { Express, NextFunction, Request, RequestHandler, Response } from "express";
import type { VarinAuthenticatedClient } from "../client-auth/request-context.js";
import type { ManagedRemoteExecutionService } from "./managed-remote-service.js";
import { requestBodyChunks } from "./managed-remote-service.js";
import type { ManagedSourcePrincipal, ManagedSourceService } from './managed-remote-types.js';
import { SourceAdmissionError, sourceFailureCode } from '../kernel/source-admission-error.js';
import { KernelClientError } from '../kernel/kernel-error.js';
import { registerDocumentRoutes } from '../documents/routes.js';
import { assertResourcePathAllowed } from '../workspace/resource-access.js';
import { isOfficeExportFormat, type OfficeRenderer } from '../office/renderer.js';
import { isOoxmlFileType, legacyVbaFormat, supportsVba } from '../office/formats.js';
import { OFFICE_FAMILIES, isOfficeEngineEdit, type OfficeEdit, type OfficeEngineEdit, type OfficeFileType } from '@varin/protocol';
import { OFFICE_TOOL_DECLARATIONS } from '@varin/extension-builtins';
import { deferToolJsonSchema } from '../models/schema.js';
import { readManagedBinaryWrite } from './managed-binary-wire.js';
import {
  MANAGED_EXECUTION_PATH, isManagedMcpObservation, managedExecutionRoutes, managedSourcePath, managedSourceRoutes, managedSourceStreamRoutes,
  type ManagedExecutionRoute, type ManagedSourceRoute, type ManagedSourceRouteMethod, type ManagedSourceStreamMethod,
} from './managed-source-routes-contract.js';

export interface ManagedRemoteRoutesOptions {
  isDraining?: () => boolean;
  runRequest?(start: () => Promise<void>, response: Response, observing: boolean): Promise<void>;
  documents?: import('../documents/authority.js').DocumentAuthority;
  office?: OfficeRenderer;
  service: ManagedRemoteExecutionService;
  requireAuth?: RequestHandler;
  resolveAuthContext?: (
    request: Request,
    response: Response | null,
    options: { allowClientAuth: boolean; allowUrlToken: boolean },
  ) => Promise<{
    type: string;
    clientId?: string | null;
    client?: VarinAuthenticatedClient | null;
  } | null>;
}
const validateOfficePlan = deferToolJsonSchema(OFFICE_TOOL_DECLARATIONS.find(tool =>
  tool.id === 'varin.office.write' && tool.version === 2)!.tool!.inputSchema);

const noAuth: RequestHandler = (_request, _response, next) => next();
const value = (input: unknown): Record<string, unknown> => input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
class InvalidManagedRequest extends Error {}

const asString = (input: unknown, label: string): string => {
  if (typeof input !== "string" || !input.trim()) throw new InvalidManagedRequest(`${label} is required`);
  return input.trim();
};
const asNonNegativeInteger = (input: unknown, label: string): number => {
  const parsed = typeof input === "string" && /^\d+$/.test(input) ? Number(input) : input;
  if (!Number.isSafeInteger(parsed) || Number(parsed) < 0) throw new InvalidManagedRequest(`${label} must be a non-negative integer`);
  return Number(parsed);
};

function kernelFailureStatus(code: string): number {
  switch (code) {
    case 'not-found': return 404;
    case 'activation-held':
    case 'record-revision-conflict':
    case 'context-observation-stale-epoch': return 409;
    case 'kernel-disconnected':
    case 'host-draining': return 503;
    default: return 400;
  }
}

const sendError = (response: Response, error: unknown): void => {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ExternalAgentError && error.code === 'program_update_in_progress' && error.admission === 'not_started') {
    response.status(error.status).json({ error: message, code: error.code, admission: error.admission, details: error.details });
    return;
  }
  if (error instanceof InvalidManagedRequest) {
    response.status(400).json({ error: message, code: 'invalid-managed-request' });
    return;
  }
  const code = sourceFailureCode(error);
  if (code) {
    response.status(code === 'source_authority_denied' ? 403 : code === 'source_changed' ? 409 : 503).json({ error: message, code,
      ...(error instanceof KernelClientError ? { retryable: error.retryable } : {}) });
    return;
  }
  if (error instanceof KernelClientError) {
    response.status(kernelFailureStatus(error.code)).json({ error: message, code: error.code, retryable: error.retryable,
      ...(error.details === undefined ? {} : { details: error.details }) });
    return;
  }
  const status = /required|invalid|must |cannot contain|repeats path|outside|conflict|bound to another/i.test(message) ? 400
    : /unknown|unavailable|not ready|missing|unconfirmed|still active/i.test(message) ? 503
      : 500;
  response.status(status).json({ error: message });
};

const whileResponseOpen = async <T>(response: Response, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
  const controller = new AbortController();
  const abort = (): void => { if (!response.writableEnded) controller.abort(); };
  response.once("close", abort);
  if (response.destroyed) abort();
  try { return await work(controller.signal); }
  finally { response.off("close", abort); }
};

const managedRoute = (handler: (request: Request, response: Response) => Promise<void>) => (
  async (request: Request, response: Response, next: NextFunction) => {
    try { await handler(request, response); } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) next(error);
      else sendError(response, error);
    }
  }
);

export function registerManagedRemoteRoutes(
  app: Express,
  { service, requireAuth = noAuth, resolveAuthContext, documents, office, runRequest, isDraining = () => false }: ManagedRemoteRoutesOptions,
): void {
  const route = (handler: Parameters<typeof managedRoute>[0], observes?: (request: Request) => boolean) =>
    managedRoute((req, res) => runRequest
      ? runRequest(() => handler(req, res), res, observes?.(req) ?? false)
      : handler(req, res));
  const base = MANAGED_EXECUTION_PATH;
  const principals = new WeakMap<Request, ManagedSourcePrincipal>();
  const requiredCapabilities = ["filesystem:read", "filesystem:write", "logs:read", "terminal:use", "process:control"];
  const clientAuth = (required: readonly string[]): RequestHandler => async (request, response, next) => {
    try {
      const auth = await resolveAuthContext?.(request, response, { allowClientAuth: true, allowUrlToken: false });
      if (auth?.type !== "client" || !auth.clientId || !auth.client) {
        response.status(403).json({ error: "Managed execution requires a stable authenticated client", code: 'managed-client-required' });
        return;
      }
      const capabilities = new Set(Array.isArray(auth.client.capabilities) ? auth.client.capabilities : []);
      const missing = required.filter((capability) => !capabilities.has(capability));
      if (missing.length > 0) {
        response.status(403).json({ error: `Managed execution capability is unavailable: ${missing.join(", ")}`, code: 'source_authority_denied' });
        return;
      }
      principals.set(request, { principalId: auth.clientId, capabilities: [...capabilities],
        ...(auth.client.allowedDirectories?.length ? { allowedDirectories: auth.client.allowedDirectories } : {}) });
      next();
    } catch (error) { next(error); }
  };
  const requireManagedAuth = clientAuth(requiredCapabilities);
  // Source reads do not acquire process or file-mutation authority. The native
  // capability declaration checks each later operation's actual requirements.
  const requireSourceAuth = clientAuth(['filesystem:read']);
  const requireReceiptAuth = clientAuth([]);
  app.use(base, (request, response, next) => {
    response.setHeader("X-Varin-Managed-Host", service.hostId);
    const expectedHost = request.headers['x-varin-managed-target'];
    if (expectedHost !== undefined && expectedHost !== service.hostId) {
      response.status(409).json({ error: 'Managed target identity changed', code: 'target-identity-changed' });
      return;
    }
    next();
  });
  if (office) {
    const requireConversion = clientAuth(['terminal:use', 'process:control']);
    app.get(`${base}/office/environment`, requireAuth, requireConversion, route(async (_request, response) => {
      if (isDraining()) { response.status(503).json({ error: 'The target is shutting down' }); return; }
      response.json(await office.environment());
    }));
    app.get(`${base}/office/conversion-version`, requireAuth, requireConversion, route(async (request, response) => {
      if (isDraining()) { response.status(503).json({ error: 'The target is shutting down' }); return; }
      const { source } = request.query;
      if (typeof source !== 'string' || !Object.hasOwn(OFFICE_FAMILIES, source)) {
        response.status(400).json({ error: 'Choose an Office source format' }); return;
      }
      const version = await whileResponseOpen(response, signal => office.conversionVersion(source as OfficeFileType, signal));
      response.json({ version });
    }));
    app.post(`${base}/office/convert`, requireAuth, requireConversion, route(async (request, response) => {
      if (isDraining()) { response.status(503).json({ error: 'The target is shutting down' }); return; }
      const sourceHeader = request.get('x-varin-office-source'), format = request.get('x-varin-office-format');
      const source = sourceHeader && Object.hasOwn(OFFICE_FAMILIES, sourceHeader) ? sourceHeader as OfficeFileType : undefined;
      const type = request.get('content-type');
      const hasPlan = type === 'application/vnd.varin.office-candidate';
      const planBytes = hasPlan ? Number(request.get('x-varin-office-plan-bytes')) : 0;
      const legacyMacroCopy = source && legacyVbaFormat(source)
        && isOoxmlFileType(format) && supportsVba(format) && OFFICE_FAMILIES[format] === OFFICE_FAMILIES[source];
      if (!source || !(isOfficeExportFormat(format) || isOoxmlFileType(format) && (hasPlan || legacyMacroCopy)) ||
          (hasPlan ? !Number.isSafeInteger(planBytes) || planBytes <= 0 : type !== 'application/octet-stream')) {
        response.status(400).json({ error: 'Office conversion requires original Office bytes and supported formats' });
        return;
      }
      try {
        let editCount = 0;
        const converted = await whileResponseOpen(response, async signal => {
          const chunks: Uint8Array[] = [];
          for await (const bytes of requestBodyChunks(request)) {
            signal.throwIfAborted();
            chunks.push(bytes);
          }
          signal.throwIfAborted();
          if (isDraining()) throw new Error('The target is shutting down');
          const body = Buffer.concat(chunks);
          let edits: OfficeEngineEdit[] = [];
          if (hasPlan) {
            if (planBytes >= body.byteLength) throw new Error('The Office candidate must contain both a plan and original bytes');
            const decoded: unknown = JSON.parse(body.toString('utf8', 0, planBytes));
            if (!Array.isArray(decoded) || !decoded.length || !validateOfficePlan()({ action:'edit', path:'private', edits:decoded })
              || !(decoded as (OfficeEdit | OfficeEngineEdit)[]).every(isOfficeEngineEdit)) throw new Error('The Office structural edit plan is invalid');
            edits = decoded as OfficeEngineEdit[];
            editCount = edits.length;
          }
          return office.convert(body.subarray(planBytes), source, format, signal, edits);
        });
        response.setHeader('x-varin-office-format', converted.format);
        response.setHeader('x-varin-office-version', Buffer.from(converted.engine.version).toString('base64url'));
        response.setHeader('x-varin-office-engine', converted.engine.name);
        response.setHeader('x-varin-office-recalculated', String(converted.recalculated));
        if (hasPlan) response.setHeader('x-varin-office-edits-applied', String(editCount));
        response.type('application/octet-stream').send(converted.bytes);
      } catch (error) {
        if (response.destroyed) return;
        response.status(422).json({ error: error instanceof Error ? error.message : 'Office conversion failed' });
      }
    }));
  }
  const authorize = (request: Request, coordinatorHostId: unknown): { coordinatorHostId: string; principalId: string } => {
    const coordinator = asString(coordinatorHostId, "Coordinator identity");
    const principal = principals.get(request);
    if (!principal) throw new SourceAdmissionError('source_authority_denied');
    return { coordinatorHostId: coordinator, principalId: principal.principalId };
  };
  app.get(`${base}/identity`, requireAuth, requireReceiptAuth, route(async (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.json(await service.identity());
  }));
  if (documents) {
    app.use(`${base}/documents`, requireAuth, requireSourceAuth, async (request, response, next) => {
      try {
      const read = request.method === 'GET' || ['/read', '/workspace/resolve', '/resource/identity', '/recovery/list', '/recovery/read', '/workspace-edit/read', '/workspace-edit/list', '/workspace-edit/recovery'].includes(request.path);
      if (!read && !principals.get(request)?.capabilities.includes('filesystem:write')) { response.status(403).json({ error: 'File write access is unavailable' }); return; }
      const allowed = principals.get(request)?.allowedDirectories;
      if (allowed?.length) {
        const check = async (input: unknown): Promise<void> => {
          if (!input || typeof input !== 'object') return;
          const object = input as Record<string, unknown>;
          if (typeof object.workspaceId === 'string') {
            const workspace = await documents.resolveWorkspace({ workspaceId: object.workspaceId });
            const registration = await documents.admitWorkspaceRegistration(workspace.workspaceId);
            await assertResourcePathAllowed(registration.authorizationRoot, allowed);
          }
          for (const nested of Object.values(object)) if (nested && typeof nested === 'object') await check(nested);
        };
        await check(request.body); await check(request.query);
        if (request.path === '/workspace/resolve' && typeof request.body?.path === 'string') await assertResourcePathAllowed(request.body.path, allowed);
        if (request.path === '/recovery/read') {
          const journal = await documents.readRecoveryJournal(request.body?.journalId);
          if (journal.status === 'ready') await check(journal.journal);
        }
      }
      next();
      } catch (error) { response.status(403).json({ error: error instanceof Error ? error.message : String(error) }); }
    });
    registerDocumentRoutes(app, { documents, base: `${base}/documents` });
  }

  for (const [method, contract] of Object.entries(managedSourceRoutes) as [ManagedSourceRouteMethod, ManagedSourceRoute][]) {
    const methodAuth: RequestHandler = (request, response, next) => {
      const cleanup = contract.allowDuringDrain?.(value(request.body));
      if (contract.allowDuringDrain && isDraining() && !cleanup) {
        response.status(503).json({ code: 'host-draining', error: 'Host is draining; new source work is not accepted', admission: 'not_started' });
        return;
      }
      return (contract.access === 'receipt' || cleanup ? requireReceiptAuth : requireSourceAuth)(request, response, next);
    };
    app.post(`${base}${managedSourcePath(method)}`, requireAuth, methodAuth, route(async (request, response) => {
      const body = value(contract.supportsBinaryWrite && request.is('application/octet-stream')
        ? await whileResponseOpen(response, signal => readManagedBinaryWrite(request, signal))
        : request.body);
      if (contract.allowDuringDrain && isDraining() && !contract.allowDuringDrain(body)) {
        response.status(503).json({ code: 'host-draining', admission: 'not_started' }); return;
      }
      authorize(request, body.coordinatorHostId);
      const principal = principals.get(request)!;
      const sources = service.sources();
      // The closed Source owner validates the shared DTO. No request field can
      // supply the principal, native grant, or an arbitrary kernel method.
      const invoke = (signal?: AbortSignal) => (sources[method] as (
        principal: ManagedSourcePrincipal, input: Parameters<ManagedSourceService[typeof method]>[1], signal?: AbortSignal,
      ) => Promise<unknown>)(principal, body as unknown as Parameters<ManagedSourceService[typeof method]>[1], signal);
      // A disconnected observer is not a cancelled or drained accepted effect.
      // Cancellation and retirement have their own original-owner receipts.
      const settle = typeof contract.settle === 'function' ? contract.settle(body) : contract.settle;
      const result = settle ? await invoke() : await whileResponseOpen(response, invoke);
      if (!response.destroyed) {
        response.setHeader('Cache-Control', 'no-store');
        response.json(result === undefined ? null : result);
      }
    }, method === 'service' ? request => isManagedMcpObservation(value(request.body).operation) : undefined));
  }

  const stream = (name: ManagedSourceStreamMethod, handler: Parameters<typeof managedRoute>[0]) => {
    const { method, path } = managedSourceStreamRoutes[name];
    const observes = name === 'processSubscribe' || name === 'terminalStream' || name === 'externalNativeHistoryBatch' || name === 'externalNativeHistoryAdvance';
    app[method === 'POST' ? 'post' : 'put'](base + path, requireAuth, requireSourceAuth, route(handler, () => observes));
  };

  stream('attachmentContent', async (request, response) => {
    const input = value(request.body);
    authorize(request, input.coordinatorHostId);
    const ref = asString(input.ref, 'Attachment reference');
    const source = service.sources(), principal = principals.get(request)!;
    await whileResponseOpen(response, async signal => {
      const read = (offset: number) => source.service(principal, {
        coordinatorHostId: asString(input.coordinatorHostId, 'Coordinator'), authorityId: asString(input.authorityId, 'Authority'),
        resourceEpoch: asString(input.resourceEpoch, 'Resource epoch'), requestId: `attachment-stream:${randomUUID()}`,
        operation: { kind: 'attachment_read', ref, offset, length: 256 * 1024,
          ...(input.rangeObject === undefined ? {} : { rangeObject: asString(input.rangeObject, 'Range object') }) },
      }, signal) as Promise<import('../kernel/protocol.generated.js').KernelObjectSlice>;
      let page = await read(0);
      const hash = page.hash, length = page.byteLength;
      response.setHeader('Content-Type', 'application/octet-stream');
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('Content-Length', length);
      const content = async function* () {
        let offset = 0;
        for (;;) {
          signal.throwIfAborted();
          const bytes = Buffer.from(page.bytesBase64, 'base64');
          if (page.hash !== hash || page.byteLength !== length || page.offset !== offset || page.nextOffset !== offset + bytes.length
            || page.nextOffset > length || page.eof !== (page.nextOffset === length) || (!page.eof && !bytes.length)) throw new Error('Attachment content changed during transfer');
          if (bytes.length) yield bytes;
          if (page.eof) break;
          offset = page.nextOffset; page = await read(offset);
        }
      };
      await pipeline(Readable.from(content()), response);
    });
  });

  stream('terminalStream', async (request,response) => {
    const input=value(request.body) as unknown as Parameters<ManagedSourceService['terminalStream']>[1];authorize(request,input.coordinatorHostId);
    const controller=new AbortController(),close=()=>controller.abort();response.once('close',close);
    try{await service.sources().terminalStream(principals.get(request)!,input,frame=>writeTerminalFrame(response,frame,controller.signal),controller.signal);if(!response.destroyed)response.end();}finally{response.off('close',close);}
  });

  const nativeHistoryGates = new Map<string, { index: number; ready: EventEmitter } | null>();
  const nativeHistoryKey = (request: Request, coordinator: unknown, batch: unknown) => {
    authorize(request, coordinator);
    return JSON.stringify([principals.get(request)!.principalId, coordinator, asString(batch, 'Native history batch')]);
  };
  stream('externalNativeHistoryBatch', async (request, response) => {
    const input = value(request.body) as unknown as Parameters<ManagedSourceService['externalNativeHistoryBatch']>[1];
    const key = nativeHistoryKey(request, input.coordinatorHostId, input.batchId);
    if (nativeHistoryGates.has(key)) throw new InvalidManagedRequest('Native history batch is already active');
    nativeHistoryGates.set(key, null);
    try {
      await whileResponseOpen(response, async signal => {
        const send = (event: NativeHistoryBatchEvent) => writeJsonLine(response, event, signal);
        await service.sources().externalNativeHistoryBatch(principals.get(request)!, input, async update => {
          if ('stage' in update || 'page' in update || update.index + 1 === input.reads.length) return send({ kind: 'update', update });
          // The coordinator settles this session before giving the reader its next one.
          const ready = new EventEmitter();
          nativeHistoryGates.set(key, { index: update.index, ready });
          await Promise.all([once(ready, 'advance', { signal }), send({ kind: 'update', update })]);
          nativeHistoryGates.set(key, null);
        }, signal);
        await send({ kind: 'done' });
        response.end();
      });
    } finally { nativeHistoryGates.delete(key); }
  });
  stream('externalNativeHistoryAdvance', async (request, response) => {
    const input = value(request.body);
    const key = nativeHistoryKey(request, input.coordinatorHostId, input.batchId);
    const gate = nativeHistoryGates.get(key);
    if (!gate || gate.index !== input.index) throw new InvalidManagedRequest('Native history batch has no matching result');
    gate.ready.emit('advance');
    response.status(204).end();
  });

  stream('workspaceAsset', async (request,response) => {
    const input=value(request.body) as unknown as Parameters<ManagedSourceService['workspaceAsset']>[1];
    authorize(request,input.coordinatorHostId);
    const controller=new AbortController(),close=()=>{if(!response.writableEnded)controller.abort();};
    response.once('close',close);
    try{await sendResourceAsset(await service.sources().workspaceAsset(principals.get(request)!,input,controller.signal),response);}
    finally{response.off('close',close);}
  });

  stream('workspaceUpload', async (request, response) => {
    const input = JSON.parse(decodeURIComponent(asString(request.header('x-varin-file-upload'), 'Upload metadata'))) as Parameters<ManagedSourceService['workspaceUpload']>[1];
    authorize(request, input.coordinatorHostId);
    const controller = new AbortController();
    const close = () => { if (!response.writableEnded) controller.abort(); };
    request.once('aborted', close);
    response.once('close', close);
    try {
      const result = await service.sources().workspaceUpload(principals.get(request)!, input, request, controller.signal);
      if (!response.destroyed) response.json(result);
    } finally {
      request.off('aborted', close);
      response.off('close', close);
    }
  });

  stream('processSubscribe', async (request, response) => {
    const body = value(request.body);
    authorize(request, body.coordinatorHostId);
    const input = body as unknown as Parameters<ManagedSourceService['processSubscribe']>[1];
    const controller = new AbortController();
    let subscription: Awaited<ReturnType<ManagedSourceService['processSubscribe']>> | undefined;
    let opened = false;
    const early: import('../kernel/protocol.generated.js').KernelProcessStreamEvent[] = [];
    const send = (frame: unknown) => { if (!response.destroyed && !response.writableEnded) response.write(`${JSON.stringify(frame)}\n`); };
    const close = () => { controller.abort(); void subscription?.close().catch(() => undefined); };
    response.once('close', close);
    if (response.destroyed) close();
    try {
      subscription = await service.sources().processSubscribe(principals.get(request)!, input, event => {
        if (opened) send({ kind: 'event', event }); else early.push(event);
      }, controller.signal);
      controller.signal.throwIfAborted();
      response.setHeader('Content-Type', managedSourceStreamRoutes.processSubscribe.accept);
      response.setHeader('Cache-Control', 'no-store');
      send({ kind: 'ready', subscriptionId: input.subscriptionId, resourceEpoch: input.resourceEpoch });
      opened = true;
      for (const event of early) send({ kind: 'event', event });
      early.length = 0;
      try { await subscription.closed; }
      catch (error) { send({ kind: 'error', message: error instanceof Error ? error.message : String(error) }); }
      if (!response.destroyed) response.end();
    } finally {
      response.off('close', close);
      await subscription?.close().catch(() => undefined);
    }
  });

  stream('attachmentPut', async (request, response) => {
    const coordinatorHostId = asString(request.header('x-varin-coordinator-host'), 'Coordinator identity');
    authorize(request, coordinatorHostId);
    const input = { coordinatorHostId,
      authorityId: asString(request.header('x-varin-source-authority'), 'Source authority'),
      resourceEpoch: asString(request.header('x-varin-source-epoch'), 'Source epoch'),
      operationId: asString(request.header('x-varin-attachment-operation'), 'Attachment operation'),
      ref: asString(request.header('x-varin-attachment-ref'), 'Attachment reference'),
      contentHash: asString(request.header('x-varin-attachment-content'), 'Attachment content identity'),
      objectHash: asString(request.params.objectHash, 'Object identity'),
      byteLength: asNonNegativeInteger(request.header('x-varin-object-length'), 'Object byte length') };
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.once('aborted', abort);
    try {
      const receipt = await service.sources().attachmentPut(principals.get(request)!, input, requestBodyChunks(request), controller.signal);
      if (!response.destroyed) response.json(receipt);
    } finally { request.off('aborted', abort); }
  });

  app.get(`${base}/lifecycle`, requireAuth, requireManagedAuth, route(async (_request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.json(await service.lifecycle());
  }));

  app.post(`${base}/materials/probe`, requireAuth, requireManagedAuth, route(async (request, response) => {
    authorize(request, value(request.body).coordinatorHostId);
    response.json(await service.probeMaterial(request.body));
  }));

  app.put(`${base}/objects/:objectHash`, requireAuth, requireManagedAuth, route(async (request, response) => {
    const coordinatorHostId = asString(request.header("x-varin-coordinator-host"), "Coordinator identity");
    authorize(request, coordinatorHostId);
    const objectHash = asString(request.params.objectHash, "Object identity");
    const byteLength = asNonNegativeInteger(request.header("x-varin-object-length"), "Object byte length");
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.once("aborted", abort);
    try {
      response.json(await service.putObject(coordinatorHostId, objectHash, byteLength, requestBodyChunks(request), controller.signal));
    } finally {
      request.off("aborted", abort);
    }
  }));

  app.post(`${base}/materials/commit`, requireAuth, requireManagedAuth, route(async (request, response) => {
    authorize(request, value(request.body).coordinatorHostId);
    response.json(await service.commitMaterial(request.body));
  }));

  app.post(`${base}/resources/admit`, requireAuth, requireManagedAuth, route(async (request, response) => {
    const owner = authorize(request, value(request.body).coordinatorHostId);
    response.json(await service.admit(request.body, owner.principalId));
  }));

  app.post(`${base}/resources/observe`, requireAuth, requireManagedAuth, route(async (request, response) => {
    const owner = authorize(request, value(request.body).coordinatorHostId);
    response.json(await service.observeAdmission(request.body, owner.principalId));
  }));

  app.post(`${base}/resources/release`, requireAuth, requireManagedAuth, route(async (request, response) => {
    const body = value(request.body);
    const owner = authorize(request, body.coordinatorHostId);
    await service.releaseAdmission({
      coordinatorHostId: asString(body.coordinatorHostId, "Coordinator identity"),
      workspaceId: asString(body.workspaceId, "Workspace identity"),
      machineId: asString(body.machineId, "Machine identity"),
      attemptId: asString(body.attemptId, "Attempt identity"),
      resources: value(body.resources),
      commitmentId: asString(body.commitmentId, "Commitment identity"),
      reason: typeof body.reason === "string" ? body.reason : "coordinator released remote commitment",
    }, owner.principalId);
    response.json({ released: true });
  }));

  const executionRoute = (name: ManagedExecutionRoute, handler: Parameters<typeof managedRoute>[0]): void => {
    const { method, path } = managedExecutionRoutes[name];
    const middleware = [requireAuth, requireManagedAuth, route(handler)];
    if (method === 'GET') app.get(`${base}${path}`, ...middleware);
    else app.post(`${base}${path}`, ...middleware);
  };

  executionRoute('submitJob', async (request, response) => {
    const owner = authorize(request, value(request.body).coordinatorHostId);
    response.json(await service.submitJob(request.body, owner.principalId));
  });

  executionRoute('inspectJob', async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const owner = authorize(request, request.params.coordinatorHostId);
    response.json(await service.inspectJob(owner.principalId, owner.coordinatorHostId, asString(request.params.backendJobId, "Job identity")));
  });

  executionRoute('readJob', async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const cursor = request.query.cursor === undefined ? 0 : asNonNegativeInteger(request.query.cursor, "Output cursor");
    const owner = authorize(request, request.params.coordinatorHostId);
    response.json(await service.readJob(owner.principalId, owner.coordinatorHostId, asString(request.params.backendJobId, "Job identity"), cursor));
  });

  executionRoute('killJob', async (request, response) => {
    const owner = authorize(request, request.params.coordinatorHostId);
    response.json(await service.killJob(owner.principalId, owner.coordinatorHostId, asString(request.params.backendJobId, "Job identity")));
  });

  executionRoute('releaseJob', async (request, response) => {
    const owner = authorize(request, request.params.coordinatorHostId);
    await service.releaseJob(owner.principalId, owner.coordinatorHostId, asString(request.params.backendJobId, "Job identity"));
    response.json({ released: true });
  });

  executionRoute('collectOutput', async (request, response) => {
    const owner = authorize(request, request.params.coordinatorHostId);
    response.json(await service.collectOutput(
      owner.principalId,
      owner.coordinatorHostId,
      asString(request.params.backendJobId, "Job identity"),
      asString(value(request.body).path, "Output path"),
    ));
  });

  executionRoute('readOutput', async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    const offset = request.query.offset === undefined ? 0 : asNonNegativeInteger(request.query.offset, "Output offset");
    const length = request.query.length === undefined ? 256 * 1024 : asNonNegativeInteger(request.query.length, "Output length");
    const outputId = asString(request.params.outputId, "Output identity");
    const retainedOwner = await service.ownerForOutput(outputId);
    const principalId = principals.get(request)?.principalId;
    if (!principalId || principalId !== retainedOwner.principalId) throw new SourceAdmissionError('source_authority_denied');
    const page = await service.readOutput(outputId, offset, length);
    response.json(page);
  });

  executionRoute('shellExec', async (request, response) => {
    const body = value(request.body);
    const owner = authorize(request, body.coordinatorHostId);
    const result = await whileResponseOpen(response, (signal) => service.shellExec(owner.principalId, {
      coordinatorHostId: owner.coordinatorHostId,
      toolCallId: asString(body.toolCallId, "Tool call identity"),
      ...(body.ownerScopeId === undefined ? {} : { ownerScopeId: asString(body.ownerScopeId, "Work owner scope") }),
      command: asString(body.command, "Command"),
      ...(typeof body.cwd === "string" && body.cwd.trim() ? { cwd: body.cwd.trim() } : {}),
      waitMs: body.waitMs === undefined ? 10_000 : asNonNegativeInteger(body.waitMs, "waitMs"),
    }, signal));
    if (!response.destroyed) response.json(result);
  });

  executionRoute('shellRead', async (request, response) => {
    const owner = authorize(request, request.params.coordinatorHostId);
    const result = await whileResponseOpen(response, (signal) => service.shellRead(
      owner.principalId, owner.coordinatorHostId, asString(request.params.processId, "Shell identity"),
      request.query.offset === undefined ? 0 : asNonNegativeInteger(request.query.offset, "offset"),
      request.query.length === undefined ? 32 * 1024 : asNonNegativeInteger(request.query.length, "length"),
      request.query.waitMs === undefined ? 0 : asNonNegativeInteger(request.query.waitMs, "waitMs"),
      signal,
    ));
    if (!response.destroyed) response.json(result);
  });

  executionRoute('setShellScopeSleeping', async (request, response) => {
    const body = value(request.body);
    const owner = authorize(request, body.coordinatorHostId);
    if (typeof body.sleeping !== "boolean") throw new InvalidManagedRequest("sleeping must be a boolean");
    response.json(await service.setShellScopeSleeping(owner.principalId, owner.coordinatorHostId,
      asString(body.scopeId, "Work owner scope"), body.sleeping));
  });

  executionRoute('shellWrite', async (request, response) => {
    const owner = authorize(request, request.params.coordinatorHostId);
    response.json(await service.shellWrite(owner.principalId, owner.coordinatorHostId, asString(request.params.processId, "Shell identity"), String(value(request.body).text ?? "")));
  });

  executionRoute('shellKill', async (request, response) => {
    const owner = authorize(request, request.params.coordinatorHostId);
    response.json(await service.shellKill(owner.principalId, owner.coordinatorHostId, asString(request.params.processId, "Shell identity")));
  });
}
