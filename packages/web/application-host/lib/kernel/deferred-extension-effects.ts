import { randomUUID } from 'node:crypto';
import { isDeliverableHistoryItem, readThreadArtifactItem, readThreadRunReply, type ThreadFamilyAPI, type ThreadIdentity, type ThreadRunReplyItem } from '@varin/application-client';
import { parseVarinToolJson, VARIN_DEFERRED_EFFECT_CAPABILITY, type JsonValue, type VarinDeferredArtifactSelection, type VarinDeferredEffectContext } from '@varin/extension-contract';
import type { Attachment } from '@varin/protocol';
import type { HostCapabilityCallContext, HostInvocationScope, HostServiceOwnerIdentity } from '@varin/extension-host';
import { evaluatePermissionSubjects } from '@varin/protocol';
import { bindPluginInvocationPrincipal } from '../extensions/invocation-principal.js';
import type { PluginCredentialCapability } from '../extensions/credentials.js';
import type { AgentRuntimeClient } from './agent-runtime-client.js';
import { restoreExtensionTool, type ExtensionToolLease, type ExtensionToolOwnerOptions } from './extension-tool-owner.js';
import type { ExtensionToolBinding, HostJobBinding, HostJobPending, MediaReadParams, Operation, OperationCallCompletion, ResolvedMedia, StoredMedia } from './protocol.generated.js';
import type { ThreadAttachmentOwner } from './thread-attachments.js';
import { undispatchedToolReceipt, type ToolExecutionReceipt } from './tool-bridge.js';
import type { ToolInvocationAuthority } from './tool-invocation.js';
import { createHostModelReferences } from './model-references.js';
import type { DeliveryInput, DeliveryReview } from './deferred-effect-input.js';

type Configuration = NonNullable<ExtensionToolLease['deferred']>['options'];
type Request = {
  binding: ExtensionToolBinding;
  args: JsonValue;
  connection: VarinDeferredEffectContext['connection'];
  artifacts?: { identity: ThreadIdentity; frozen: JsonValue[]; separateInput?: true };
  files?: { identity: ThreadIdentity; attachments: Attachment[] };
};
export interface PreparedDelivery {
  request: Request;
  review: Pick<DeliveryReview, 'connection' | 'artifacts'>;
  files: string[];
  identity: ThreadIdentity;
}
type Result = Extract<ToolExecutionReceipt['completion'], { kind: 'result' }>;
const domain = 'extension.effect';
const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const sameOwner = (a: HostServiceOwnerIdentity, b: HostServiceOwnerIdentity) =>
  a.extensionId === b.extensionId && a.entrypointId === b.entrypointId && a.extensionVersion === b.extensionVersion
  && a.instanceKey === b.instanceKey && a.generation === b.generation;
const failure = (outcome: 'failed' | 'cancelled' | 'indeterminate', code: string): Result => ({
  kind: 'result', outcome, effect: outcome === 'indeterminate' ? 'unknown' : 'none', content: { data: { code }, parts: [] },
});

export type DeferredExtensionEffects = ReturnType<typeof createDeferredExtensionEffects>;

export function createDeferredExtensionEffects(options: ExtensionToolOwnerOptions & {
  agent: AgentRuntimeClient;
  credentials: PluginCredentialCapability;
  attachments: Pick<ThreadAttachmentOwner, 'read' | 'readChunk' | 'prepareForRun'>;
  reportError(): void;
}) {
  const { agent, runtime, kernel, credentials, attachments } = options;
  const references = createHostModelReferences(kernel);
  const lifetime = new AbortController();
  const active = new Map<string, { cancel: AbortController; work: Promise<void>; changed: boolean }>();
  const unpublished = new Map<string, { binding: HostJobBinding; result: Result }>();
  const scopes = new WeakMap<HostInvocationScope, {
    owner: HostServiceOwnerIdentity;
    value: VarinDeferredEffectContext;
    read?: (ref: string, offset: number | undefined, length: number | undefined, signal: AbortSignal) => Promise<JsonValue>;
    media?: (ref: string, chunkIndex: number, signal: AbortSignal) => Promise<JsonValue>;
  }>();
  let scan: Promise<void> | undefined;
  let dirty = false;
  let ready = false;
  const family: Pick<ThreadFamilyAPI, 'read' | 'item'> = {
    read: (caller, query, signal) => agent.familyRead({ ...query, callerThreadId: caller.threadId }, signal),
    item: (caller, query, signal) => agent.familyItem({ ...query, callerThreadId: caller.threadId }, signal),
  };

  async function readRequest(binding: HostJobBinding, signal: AbortSignal): Promise<Request> {
    const loaded = await kernel.agentRuntimeRequest<OperationCallCompletion<ResolvedMedia>, 'runtime.host_job.deferred.request'>(
      'runtime.host_job.deferred.request', { binding }, signal);
    if (loaded.kind !== 'result' || !loaded.content?.data) throw new Error('deferred_effect_request_unavailable');
    return loaded.content.data as unknown as Request;
  }

  async function collectArtifacts(identity: ThreadIdentity, raw: unknown, signal: AbortSignal): Promise<NonNullable<Request['artifacts']>> {
    if (!Array.isArray(raw) || !raw.length) throw new Error('Select the original history records');
    const items = raw.map(value => {
      const item = asObject(value);
      if (typeof item?.anchor !== 'string' || !item.anchor || typeof item.itemId !== 'string' || !item.itemId
        || item.runId !== undefined && (typeof item.runId !== 'string' || !item.runId)
        || Object.keys(item).some(key => !['anchor', 'itemId', 'runId'].includes(key))) throw new Error('Invalid artifact selection');
      return { anchor: item.anchor, itemId: item.itemId, ...(typeof item.runId === 'string' && { runId: item.runId }) };
    });
    for (const item of items) {
      // The family owner checks the signed history cut and exact item. Later reads
      // use this same selection, even when a saved rule runs on a newer Run.
      const approved = await family.item(identity, { threadId: identity.threadId, branchId: identity.branchId, ...item, maxBytes: 1 }, signal);
      if (!isDeliverableHistoryItem(approved)) throw new Error('Select visible text, files or media from history');
    }
    const frozen = await kernel.agentRuntimeRequest<JsonValue[], 'runtime.host_job.deferred.artifacts.freeze'>(
      'runtime.host_job.deferred.artifacts.freeze', { selections: items }, signal);
    return { identity, frozen };
  }

  async function restoreInputs(request: Request, runId: string, signal: AbortSignal) {
    if (!request.artifacts) return { args: request.args, items: [] };
    const restored = await kernel.agentRuntimeRequest<Array<VarinDeferredArtifactSelection & { query?: { itemId: string } }>,
      'runtime.host_job.deferred.artifacts.restore'>('runtime.host_job.deferred.artifacts.restore',
      { runId, selections: request.artifacts.frozen }, signal);
    const items = restored.map(({ anchor, itemId, runId, query }) => ({ anchor, itemId: query?.itemId ?? itemId, ...(runId && { runId }) }));
    return { args: request.artifacts.separateInput ? request.args : parseVarinToolJson({ ...asObject(request.args), artifactItems: items }), items };
  }

  function openScope(owner: HostServiceOwnerIdentity, principalId: string | null, connection: Request['connection'] | undefined) {
    const scope: HostInvocationScope = Object.freeze({ id: randomUUID(), value: undefined });
    const unbindAccount = connection === undefined ? credentials.bindConnectionDiscovery(scope) : credentials.bindConnectionRead(scope, connection);
    const unbindPrincipal = principalId
      ? bindPluginInvocationPrincipal(scope, principalId, context => sameOwner(owner, context.owner) && !context.signal.aborted)
      : undefined;
    return { scope, release: () => { scopes.delete(scope); unbindAccount(); unbindPrincipal?.(); } };
  }

  async function verifyAccount(owner: HostServiceOwnerIdentity, scope: HostInvocationScope,
    connection: NonNullable<Request['connection']>, signal: AbortSignal) {
    const metadata = asObject(await credentials.call('inspect', {
      connectionId: connection.connectionId, expectedAccount: connection.accountId,
    }, { owner, signal, invocation: scope }));
    if (!metadata?.connected || metadata.account !== connection.accountId) throw new Error('deferred_effect_account_unavailable');
  }

  async function publish(binding: HostJobBinding, result: Result) {
    if (!result.content) throw new Error('Deferred effect result lacks a body');
    unpublished.set(binding.operationId, { binding, result });
    await recordReceipt(binding, result);
    unpublished.delete(binding.operationId);
  }

  async function recordReceipt(binding: HostJobBinding, result: Result, signal?: AbortSignal) {
    await kernel.agentRuntimeRequest('runtime.host_job.terminal', {
      binding, outcome: result.outcome, effect: result.effect, content: result.content, executorStopped: true,
    }, signal);
  }

  async function run(job: HostJobPending, cancel: AbortController) {
    const id = job.binding.operationId;
    const saved = unpublished.get(id);
    if (saved) { await publish(saved.binding, saved.result); return; }
    const [operation, source] = await Promise.all([agent.operation(id), agent.run(job.runId)]);
    if (operation.phase === 'terminal' && operation.external_receipt?.executor_stopped) return;
    if (operation.host_job?.deferredEffect?.claimed) {
      await publish(job.binding, failure('indeterminate', 'deferred_effect_interrupted_after_claim')); return;
    }
    if (operation.cancel_requested || source.cancel_requested || source.state === 'cancelled') {
      await publish(job.binding, failure('cancelled', 'deferred_effect_cancelled')); return;
    }
    if (source.state === 'failed') {
      await publish(job.binding, failure('failed', 'deferred_effect_source_unavailable')); return;
    }
    if (source.state !== 'completed') return;

    const identity = { runtime: 'agent' as const, threadId: source.thread_id, branchId: source.branch_id };
    let tool: ExtensionToolLease | undefined;
    let releaseScope: (() => void) | undefined;
    let unsubscribeAccount: (() => void) | undefined;
    let invoked = false;
    let result: Result;
    try {
      const request = await readRequest(job.binding, cancel.signal);
      tool = await restoreExtensionTool(options, request.binding, { threadId: identity.threadId }, cancel.signal);
      const selected = tool.deferred;
      if (!selected || job.binding.subject.kind !== 'extension_effect' || selected.owner.extensionId !== job.binding.subject.extensionId
        || tool.binding.serviceId !== job.binding.subject.serviceId) throw new Error('deferred_effect_binding_changed');
      const signal = AbortSignal.any([cancel.signal, tool.revocationSignal, lifetime.signal]);
      const input = await restoreInputs(request, job.runId, signal);
      const args = selected.validate(input.args);
      const { scope, release } = openScope(selected.owner, source.principal_id ?? null, request.connection);
      releaseScope = release;
      if (request.connection) {
        const connection = request.connection;
        unsubscribeAccount = credentials.subscribe(change => {
          if (change.extensionId === selected.owner.extensionId && change.principalId === source.principal_id
            && change.connectionId === connection.connectionId) cancel.abort();
        });
        await verifyAccount(selected.owner, scope, connection, signal);
      }
      const assets = new Map<string, ThreadIdentity>();
      const media = new Map<string, Omit<MediaReadParams, 'chunkIndex'>>();
      const project = ({ itemId, anchor, parts }: ThreadRunReplyItem, origin: ThreadIdentity, runId?: string) => {
        const projected: VarinDeferredEffectContext['reply'] = [];
        const holder = { kind: 'family' as const, threadId: origin.threadId, branchId: origin.branchId,
          ...(runId === undefined ? {} : { runId }), anchor, itemId };
        const addMedia = (value: StoredMedia, partIndex: number) => {
          const ref = randomUUID();
          media.set(ref, { ...origin, holder, partIndex, expectedContentRef: value.content_ref.content_object });
          projected.push({ kind: 'media', media: { ref, mimeType: value.media_type } });
        };
        const addPart = (part: Exclude<VarinDeferredEffectContext['reply'][number], { kind: 'media' }>) => {
          if (part.kind === 'attachment') assets.set(part.attachment.ref, origin);
          projected.push(part);
        };
        for (const part of parts) {
          if (part.kind === 'text' || part.kind === 'attachment') addPart(part);
          else if (part.kind === 'media') addMedia(part.media, part.partIndex);
          else if (part.kind === 'output') for (const [partIndex, output] of part.output.parts.entries()) {
            if (output.kind === 'media') addMedia(output.media, partIndex);
            else addPart(output);
          }
        }
        return projected;
      };
      const reply = selected.options.includeReply
        ? (await readThreadRunReply(family, identity, job.runId, signal)).flatMap(item => project(item, identity, job.runId)) : [];
      if (selected.options.includeReply && !reply.length) {
        await publish(job.binding, failure('failed', 'deferred_effect_reply_unavailable')); return;
      }
      const artifacts: VarinDeferredEffectContext['artifacts'] = [];
      if (request.artifacts) {
        const { identity: origin } = request.artifacts;
        for (const selection of input.items) {
          const item = await readThreadArtifactItem(family, origin, selection, signal);
          const parts = project(item, origin, selection.runId);
          if (!parts.length) throw new Error('Approved artifact has no deliverable content');
          artifacts.push({ itemId: item.itemId, parts });
        }
      }
      for (const attachment of request.files?.attachments ?? []) {
        assets.set(attachment.ref, request.files!.identity);
        artifacts.push({ itemId: attachment.ref, parts: [{ kind: 'attachment', attachment }] });
      }
      scopes.set(scope, { owner: selected.owner, value: { operationId: id, connection: request.connection, reply, artifacts },
        read: async (ref, offset, length, readSignal) => {
          const origin = assets.get(ref);
          if (!origin) throw new Error('Attachment is outside the authorized content');
          const { bytesBase64, nextOffset, eof } = await attachments.readChunk(origin, ref, offset, length, readSignal);
          return { bytesBase64, nextOffset, eof };
        },
        media: async (ref, index, readSignal) => {
          const original = media.get(ref);
          if (!original) throw new Error('Media is outside the authorized reply');
          const { bytesBase64, chunkIndex, chunkCount, totalBytes } = await agent.mediaRead({ ...original, chunkIndex: index }, readSignal);
          return { bytesBase64, chunkIndex, chunkCount, totalBytes };
        } });
      const subject = { tool: tool.binding.tool.name, arguments: asObject(args) ?? { input: args } };
      const subjects = await options.permissionSubjects?.(subject.tool, subject.arguments, signal) ?? [subject];
      if (evaluatePermissionSubjects(subjects, await options.currentPolicy(job.runId)).decision === 'deny') {
        await publish(job.binding, failure('failed', 'deferred_effect_permission_revoked')); return;
      }
      signal.throwIfAborted();
      const claimed = await kernel.agentRuntimeRequest<boolean, 'runtime.host_job.deferred.claim'>(
        'runtime.host_job.deferred.claim', { binding: job.binding }, signal);
      if (!claimed) {
        await publish(job.binding, failure('cancelled', 'deferred_effect_claim_unavailable')); return;
      }
      signal.throwIfAborted();
      invoked = true;
      const receipt = await selected.invoke(args, scope, signal);
      if (receipt.completion.kind !== 'result') throw new Error('deferred_effect_result_unavailable');
      result = receipt.completion;
    } catch (error) {
      if (unpublished.has(id)) throw error;
      if (!invoked && (lifetime.signal.aborted || !ready)) return;
      result = invoked ? failure('indeterminate', 'deferred_effect_outcome_unknown') : failure(
        cancel.signal.aborted ? 'cancelled' : 'failed', 'deferred_effect_not_dispatched');
    } finally { unsubscribeAccount?.(); releaseScope?.(); tool?.lease.release(); }
    await publish(job.binding, result);
  }

  function wake() {
    dirty = true;
    if (!ready || scan || lifetime.signal.aborted) return;
    scan = (async () => {
      while (dirty && ready && !lifetime.signal.aborted) {
        dirty = false;
        const pending = await kernel.agentRuntimeRequest<Array<{ job: HostJobPending; cancelled: boolean }>, 'runtime.host_job.deferred.pending'>(
          'runtime.host_job.deferred.pending', {});
        const pendingIds = new Set(pending.map(({ job }) => job.binding.operationId));
        for (const id of unpublished.keys()) if (!pendingIds.has(id) && !active.has(id)) unpublished.delete(id);
        for (const { job, cancelled } of pending) {
          const id = job.binding.operationId;
          const existing = active.get(id);
          if (existing) {
            if (cancelled) existing.cancel.abort();
            existing.changed = true;
            continue;
          }
          const cancel = new AbortController();
          const entry = { cancel, changed: false, work: Promise.resolve() };
          entry.work = run(job, cancel).catch(options.reportError).finally(() => {
            active.delete(id);
            if (entry.changed) wake();
          });
          active.set(id, entry);
        }
      }
    })().catch(options.reportError).finally(() => { scan = undefined; if (dirty) wake(); });
  }

  const unsubscribe = [
    runtime.capabilities.register(VARIN_DEFERRED_EFFECT_CAPABILITY, async (method, input, context: HostCapabilityCallContext) => {
      const live = context.invocation && scopes.get(context.invocation);
      const params = asObject(input);
      context.signal.throwIfAborted();
      if (!live || !sameOwner(live.owner, context.owner) || !params) throw new Error('deferred_effect_scope_unavailable');
      if (method === 'context' && !Object.keys(params).length) return live.value as unknown as JsonValue;
      if (method === 'readMedia' && live.media && typeof params.ref === 'string' && typeof params.chunkIndex === 'number'
        && Number.isSafeInteger(params.chunkIndex) && params.chunkIndex >= 0 && Object.keys(params).length === 2)
        return live.media(params.ref, params.chunkIndex, context.signal);
      if (method !== 'readAttachment' || !live.read || typeof params.ref !== 'string'
        || Object.keys(params).some(key => !['ref', 'offset', 'length'].includes(key))
        || params.offset !== undefined && typeof params.offset !== 'number'
        || params.length !== undefined && typeof params.length !== 'number') throw new Error('Invalid deferred effect request');
      return live.read(params.ref, params.offset as number | undefined, params.length as number | undefined, context.signal);
    }),
    agent.onEvent(event => {
      if (event.stream === 'resync' || event.stream === 'durable' && event.deferredEffects) wake();
    }),
    agent.onExit(() => { ready = false; }),
    agent.onReady(() => { ready = true; wake(); }),
  ];
  ready = Boolean(kernel.handshake);
  wake();
  return {
    async prepare(input: { binding: ExtensionToolBinding; runId: string; owner: HostServiceOwnerIdentity;
      args: JsonValue; options: Configuration; delivery?: DeliveryInput }, signal: AbortSignal): Promise<PreparedDelivery> {
      const { binding, owner, args, delivery } = input;
      const source = await agent.run(input.runId, signal);
      const identity: ThreadIdentity = { runtime: 'agent', threadId: source.thread_id, branchId: source.branch_id };
      const account = asObject(args);
      const request: Request = { binding, args, connection: null };
      const review: PreparedDelivery['review'] = { artifacts: [] };
      const files: string[] = [];
      if (input.options.credentials === 'required') {
        const connectionId = delivery?.connection ?? account?.connectionId;
        const expected = delivery ? undefined : account?.accountId;
        if (typeof connectionId !== 'string' || !connectionId || !source.principal_id
          || !delivery && (typeof expected !== 'string' || !expected)) throw new Error('Select an available plugin connection');
        const { scope, release } = openScope(owner, source.principal_id, undefined);
        try {
          const metadata = asObject(await credentials.call('inspect', {
            connectionId, ...(typeof expected === 'string' && { expectedAccount: expected }),
          }, { owner, signal, invocation: scope }));
          if (!metadata?.connected || typeof metadata.account !== 'string') throw new Error('Reconnect the selected account');
          request.connection = { connectionId, accountId: metadata.account };
          review.connection = typeof metadata.accountId === 'string' ? metadata.accountId : connectionId;
        } finally { release(); }
      }
      if (delivery) {
        const history: Array<{ target: JsonValue; index: number }> = [];
        for (const ref of delivery.artifacts) {
          if (ref.startsWith('file:')) {
            const original = await references.resolve('file', ref, signal, input.runId);
            const target = asObject(original.target);
            const name = target?.kind === 'attachment' && typeof target.reference === 'string'
              ? (await attachments.read(identity, target.reference, signal)).attachment.filename
              : typeof target?.path === 'string' ? target.path.split(/[\\/]/).at(-1) : undefined;
            files.push(ref);
            review.artifacts.push(name ?? '');
            continue;
          }
          const original = await references.resolve('item', ref, signal, input.runId);
          const target = asObject(original.target);
          const args = asObject(target?.arguments);
          if (original.owner !== 'history' || target?.tool !== 'read_thread' || !args || asObject(args.query)?.kind !== 'item'
            || args.threadId !== identity.threadId || args.branchId !== identity.branchId || !asObject(target.view)?.anchor)
            throw new Error('Select a result from this conversation branch');
          history.push({ target: parseVarinToolJson(target), index: review.artifacts.length });
          review.artifacts.push('');
        }
        if (history.length) {
          request.artifacts = { identity, frozen: history.map(item => item.target), separateInput: true };
          const { items } = await restoreInputs(request, input.runId, signal);
          for (const [index, item] of items.entries()) {
            const loaded = await readThreadArtifactItem(family, identity, item, signal);
            const label = loaded.parts.map(part => (part.kind === 'output' ? part.output.parts : [part])
              .map(piece => piece.kind === 'text' ? piece.text : piece.kind === 'attachment' ? piece.attachment.filename : undefined)
              .find(Boolean)).find(Boolean);
            review.artifacts[history[index]!.index] = label?.split('\n').find(line => line.trim())?.trim() ?? '';
          }
        }
      } else if (input.options.artifacts === 'selected') {
        const { artifactItems, ...fixed } = account ?? {};
        request.artifacts = await collectArtifacts(identity, artifactItems, signal);
        request.args = parseVarinToolJson(fixed);
      }
      return { request, review, files, identity };
    },
    async reconcile(operation: Operation, caller?: AbortSignal): Promise<Operation> {
      const link = operation.host_job;
      if (!link?.deferredEffect?.reconciles) throw new Error('The original plugin did not declare effect reconciliation');
      const receipt = operation.external_receipt;
      if (operation.phase !== 'terminal' || receipt?.effect !== 'unknown' || !receipt.executor_stopped) return operation;
      const signal = caller ? AbortSignal.any([caller, lifetime.signal]) : lifetime.signal;
      const [source, request] = await Promise.all([agent.run(operation.run_id, signal), readRequest(link.binding, signal)]);
      const restored = await restoreExtensionTool(options, request.binding, { threadId: source.thread_id }, signal);
      try {
        const selected = restored.deferred;
        if (!selected?.reconcile) throw new Error('The original plugin cannot reconcile this action');
        const activeSignal = AbortSignal.any([signal, restored.revocationSignal]);
        const { scope, release } = openScope(selected.owner, source.principal_id ?? null, request.connection);
        try {
          if (request.connection) await verifyAccount(selected.owner, scope, request.connection, activeSignal);
          scopes.set(scope, { owner: selected.owner, value: { operationId: operation.id, connection: request.connection, reply: [], artifacts: [] } });
          const { args } = await restoreInputs(request, operation.run_id, activeSignal);
          const result = await selected.reconcile(selected.validate(args), receipt.result.data, scope, activeSignal);
          if (result.effect !== 'unknown') await recordReceipt(link.binding, result, activeSignal);
          return await agent.operation(operation.id, signal);
        } finally { release(); }
      } finally { restored.lease.release(); }
    },
    async enqueue(input: { authority: ToolInvocationAuthority; options: Configuration; prepared: PreparedDelivery; review?: DeliveryReview },
      signal: AbortSignal): Promise<ToolExecutionReceipt> {
      const { authority, prepared, review } = input;
      const { request, identity } = prepared, { binding } = request;
      const id = authority.operationId;
      const files: Attachment[] = [];
      try {
        for (const ref of prepared.files) files.push(...await attachments.prepareForRun(authority, ref, signal));
      } catch {
        return undispatchedToolReceipt('deferred_effect_artifacts_unavailable');
      }
      if (files.length) request.files = { identity, attachments: files };
      const rule = review?.mode === 'rule' ? review : undefined;
      const data = rule ? { status: 'rule_saved', operationId: id, delivery: rule } : { status: 'queued', operationId: id };
      const job = await kernel.agentRuntimeRequest<HostJobPending, 'runtime.host_job.deferred.accept'>('runtime.host_job.deferred.accept', {
        binding: { operationId: id, executionOwner: authority.executorOwner, domain, domainVersion: 1,
          subject: { kind: 'extension_effect', extensionId: binding.extensionId, serviceId: binding.serviceId } },
        request,
        ...(rule && { rule }),
        ...(files.length && { attachments: files }),
        ...(input.options.reconcile && { reconciles: true }),
      }, signal);
      if (!job.accepted) throw new Error('Deferred effect acceptance was not committed');
      return { executor_stopped: Boolean(rule), completion: {
        kind: 'job_accepted', operation_id: id, phase: 'accepted', effect: 'confirmed', lifetime: 'thread',
        content: { data, parts: files.map(attachment => ({ kind: 'attachment', attachment })) },
      } };
    },
    async dispose() {
      lifetime.abort();
      for (const stop of unsubscribe) stop();
      for (const entry of active.values()) entry.cancel.abort();
      await scan;
      await Promise.allSettled([...active.values()].map(entry => entry.work));
    },
  };
}
