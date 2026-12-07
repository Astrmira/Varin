import { admitFileSource, invocationFileSource } from './invocation-file-source.js';
import type { InvocationFileSource } from './model-work-locations.js';
import { readOwnedFileBytes as sourceBytes } from './binary-result.js';
import { createHostModelReferences, resolveFileReference } from './model-references.js';
/** Adapters into the original Run source and Experiment owners for PDF ingestion. */
import path from 'node:path';
import type { ThreadAttachmentOwner } from './thread-attachments.js';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { ThreadIdentity, ThreadResearchSelection } from '@varin/application-client';
import { documentMimeType, type DocumentReadRequest } from '@varin/protocol';
import type { DocumentIngestInput } from '../materials/document-reading.js';
import type { DocumentArtifactSource, DocumentMaterialSources } from '../materials/document-material.js';
import type { ExperimentService } from '../research/experiments.js';
import { HarnessServiceError } from '../service-error.js';
import type { AgentRuntimeClient } from './agent-runtime-client.js';
import type { KernelClient, KernelScopedClient } from './kernel-client.js';
import type { LiveSourceResolver } from './live-source.js';
import { resourceThreadSource } from './thread-context.js';
import type { LaunchSource, LiveRoot, KernelBranchState } from './protocol.generated.js';
import { createResearchAccess, researchCaller } from './research-access.js';
import type { ToolInvocationAuthority } from './tool-invocation.js';

const contentType = (filename: string): string => documentMimeType(filename) ?? 'application/octet-stream';

export interface DocumentSources {
  bindAttachments(owner: ThreadAttachmentOwner): void;
  retainMaterial?(identity: ThreadIdentity, snapshotId: string, signal?: AbortSignal): Promise<void>;
  attachment(authority: ToolInvocationAuthority, snapshotId: string, signal?: AbortSignal): Promise<import('@varin/protocol').Attachment | undefined>;
  tool(authority: ToolInvocationAuthority): DocumentMaterialSources;
  path(selection: ThreadResearchSelection, path: string, signal?: AbortSignal): Promise<DocumentIngestInput>;
  artifact(selection: ThreadResearchSelection, artifact: NonNullable<DocumentReadRequest['artifact']>, signal?: AbortSignal): Promise<DocumentArtifactSource>;
}


const regularFile = (state: KernelBranchState | undefined): Extract<KernelBranchState, { kind: 'regular-file' }> => {
  if (!state || state.kind === 'missing') throw new HarnessServiceError('not-found', 'The document is missing from its original source');
  if (state.kind !== 'regular-file') throw new HarnessServiceError('invalid-params', `The selected document source is a ${state.kind}, not a regular file`);
  return state;
};

/** Shared local/target reader. A target object hash remains solely inside its native owner. */
export async function readSourceDocument(input: {
  client: Pick<KernelScopedClient, 'readBranch' | 'fileCapture' | 'getBlob' | 'releaseBlob'>; source: LaunchSource; physicalRoot: LiveRoot | null;
  operationId: string; path: string; signal?: AbortSignal;
  fileVersion?(path: string, state: KernelBranchState, rootId?: string): Promise<string>;
}): Promise<DocumentIngestInput> {
  const { client, source, physicalRoot, signal } = input;
  const hostPrefix = source.resource_owner.kind === 'managed_host' ? `/hosts/${encodeURIComponent(source.resource_owner.hostId)}` : '';
  const provenance = `varin-source://${hostPrefix}/workspaces/${encodeURIComponent(source.workspace_id)}`;
  let ownerId: string | undefined;
  try {
    signal?.throwIfAborted();
    if (source.mode === 'fixed_branch') {
      const branchId = source.branch_id!, revision = source.revision!;
      const original = await client.readBranch({ branchId, revision, paths: [input.path], includeEntries: true }, signal);
      const entry = original.entries[0];
      const state = regularFile(entry?.state), resourcePath = entry!.path;
      const bytes = await sourceBytes(client, state, { branchId, revision, path: resourcePath }, signal);
      return { source: bytes, sourceUrl: `${provenance}/branches/${encodeURIComponent(branchId)}/revisions/${revision}/${resourcePath.split('/').map(encodeURIComponent).join('/')}`,
        title: path.posix.basename(resourcePath), contentType: contentType(resourcePath),
        ...(input.fileVersion ? {fileObservation:{path:resourcePath,readVersion:await input.fileVersion(resourcePath,state)}}:{}) };
    }
    if (!physicalRoot) throw new HarnessServiceError('unavailable', 'The original physical document source is unavailable');
    const captured = await client.fileCapture({ operationId: `document-source:${input.operationId}`,
      workspaceId: source.workspace_id, rootId: physicalRoot.rootId, path: input.path, store: true }, signal);
    if (typeof captured.ownerId === 'string') ownerId = captured.ownerId;
    if (typeof captured.stateJson !== 'string' || typeof captured.path !== 'string') throw new Error('Document capture returned incomplete provenance');
    const state = regularFile(JSON.parse(captured.stateJson) as KernelBranchState);
    if (!ownerId) throw new Error('Document capture returned no byte owner');
    const bytes = await sourceBytes(client, state, { ownerId }, signal);
    return { source: bytes, sourceUrl: source.resource_owner.kind === 'managed_host'
      ? `${provenance}/roots/${encodeURIComponent(physicalRoot.rootId)}/${captured.path.split('/').map(encodeURIComponent).join('/')}`
      : pathToFileURL(path.resolve(physicalRoot.canonicalRoot, captured.path)).href,
      title: path.posix.basename(captured.path), contentType: contentType(captured.path),
      ...(typeof captured.readVersion === 'string' ? {fileObservation:{path:captured.path,readVersion:captured.readVersion}}:{}) };
  } finally { if (ownerId) await client.releaseBlob(ownerId); }
}

export function createDocumentSources(options: {
  kernel: KernelClient;
  runtime: AgentRuntimeClient;
  resolveLiveSource: LiveSourceResolver;
  experiments: Pick<ExperimentService, 'readArtifact'>;
  fileSource: InvocationFileSource;
}): DocumentSources {
  let attachments: ThreadAttachmentOwner | undefined;
  const research = createResearchAccess(options.kernel, options.runtime);
  const readPath = async (authority: Pick<ToolInvocationAuthority, 'source' | 'runId' | 'operationId'>, inputPath: string, signal?: AbortSignal, invocation = false): Promise<DocumentIngestInput> => {
    if (!authority.source) throw new HarnessServiceError('unavailable', 'Select a file source before reading a local document');
    const source = authority.source;
    const readRemote = async ({client,binding}: { client: import('../resource-nodes/managed-remote-client.js').ManagedSourceClient; binding: import('../resource-nodes/managed-remote-types.js').ManagedSourceBinding }) => {
        const document = await client.service({ coordinatorHostId: options.runtime.coordinatorHostId,
          authorityId: binding.authorityId, resourceEpoch: binding.resourceEpoch, requestId: `document-read:${randomUUID()}`,
          operation: { kind: 'document_read', operationId: authority.operationId, path: inputPath } }, signal);
        signal?.throwIfAborted();
        const bytes = Buffer.from(document.bytesBase64, 'base64');
        if (bytes.byteLength !== document.byteLength) throw new HarnessServiceError('unavailable', 'The original document bytes are incomplete');
        return { source: bytes, sourceUrl: document.sourceUrl, title: document.title, contentType: document.contentType, ...(document.fileObservation ? {fileObservation:{...document.fileObservation,source}}:{}) };
    };
    if (source.resource_owner.kind === 'managed_host') {
      const launch = await options.runtime.launch(authority.runId,signal);
      if (isDeepStrictEqual(launch?.selection.source,source)) return options.runtime.withManagedSourceAuthority(authority.runId,resourceThreadSource(source)!,readRemote,signal);
    }
    const admitted = await admitFileSource(options,authority.runId,source,invocation ? authority.operationId : undefined,signal);
    try {
      if (admitted.kind === 'managed') return await readRemote({client:admitted.service,binding:admitted.binding});
      const document = await readSourceDocument({ client: admitted.client, source, operationId: authority.operationId,
        fileVersion: async (path,state,rootId) => (await options.kernel.agentRuntimeRequest<{readVersion:string},'runtime.model_reference.file_state'>('runtime.model_reference.file_state',{source,path,state,...(rootId ? {rootId}:{})},signal)).readVersion,
        physicalRoot: admitted.rootId && admitted.canonicalRoot ? { hostId: admitted.toolBinding.liveRoot?.hostId ?? options.kernel.handshake!.hostId,
        rootId: admitted.rootId, canonicalRoot: admitted.canonicalRoot } : null, path: inputPath, ...(signal ? { signal } : {}) });
      if (document.fileObservation) document.fileObservation.source = source;
      return document;
    } finally { await admitted.release(); }

  };
  return {
    bindAttachments(owner) { attachments = owner; },
    async retainMaterial(identity, snapshotId, signal) { await attachments?.retainMaterial(identity, snapshotId, signal); },
    async attachment(authority, snapshotId, signal) {
      if (!attachments) return undefined;
      const run = await options.runtime.run(authority.runId, signal);
      const identity = { runtime: 'agent' as const, threadId: run.thread_id, branchId: run.branch_id };
      if (run.thread_id !== authority.threadId) throw new HarnessServiceError('forbidden', 'The original document owner changed');
      return (await attachments.prepare(identity, [{ ref: snapshotId }], `document-result:${authority.operationId}:${snapshotId}`, identity.threadId, signal))[0];
    },
    tool(authority) {
      return { readRef: async (ref, signal) => {
        if (!attachments) throw new HarnessServiceError('unavailable', 'The original attachment owner is unavailable');
        const run = await options.runtime.run(authority.runId, signal);
        if (run.thread_id !== authority.threadId) throw new HarnessServiceError('forbidden', 'The attachment invocation belongs to another Thread');
        const identity = {runtime:'agent' as const,threadId:run.thread_id,branchId:run.branch_id};
        let fileObservation: DocumentIngestInput['fileObservation'];
        if (ref.startsWith('file:')) {
          const target = await resolveFileReference(createHostModelReferences(options.kernel),ref,signal,authority.runId);
          if (target.kind === 'observation') {
            fileObservation = {path:target.path,readVersion:target.readVersion,source:target.source};
            const prepared = await attachments.prepareForRun(authority,ref,signal);
            if (!prepared[0]) throw new HarnessServiceError('unavailable','The original file capture is unavailable');
            ref = prepared[0].ref;
          } else ref = target.reference;
        }
        const original = await attachments.read(identity, ref, signal);
        const chunks: Uint8Array[] = [];
        for await (const chunk of original.stream) chunks.push(chunk);
        return { source: Buffer.concat(chunks), sourceUrl: original.attachment.ref, contentType: original.attachment.mimeType, title: original.attachment.filename, ...(fileObservation ? {fileObservation}:{}) };
      }, readPath: async (path, signal) => readPath({ ...authority, source: await invocationFileSource(options.fileSource, authority, signal) },path,signal,true),
        readArtifact: async (artifact, signal) => {
          const { scope, owner } = await research.toolScope(authority, signal);
          return options.experiments.readArtifact(researchCaller(scope, owner), artifact.attemptId, artifact.artifactId, signal);
        } };
    },
    async path(selection, path, signal) {
      const scope = await research.selected(selection, signal);
      return readPath({ runId: scope.sourceRunId, source: scope.source, operationId: `document-reader:${randomUUID()}` }, path, signal);
    },
    async artifact(selection, artifact, signal) {
      const scope = await research.selected(selection, signal);
      return options.experiments.readArtifact(researchCaller(scope), artifact.attemptId, artifact.artifactId, signal);
    },
  };
}
