import { isModelReference, object } from './model-references.js';
import { OFFICE_CAPABILITY, OFFICE_TOOL_DECLARATIONS } from '@varin/extension-builtins';
import { parseVarinToolJson } from '@varin/extension-contract';
import type { HostCapabilityHandler } from '@varin/extension-host';
import type { AgentSettingsSnapshot } from '@varin/application-client';
import type { OfficeCreateContent, OfficeEdit, OfficeEngineEdit, OfficeReadRequest } from '@varin/protocol';
import type { DocumentReaderContext } from '../materials/document-reading.js';
import type { OfficeReader } from '../office/reader.js';
import { OfficeRenderFailure, type OfficeRenderer, type OfficeExportFormat } from '../office/renderer.js';
import type { AgentRuntimeClient } from './agent-runtime-client.js';
import type { DocumentSources } from './document-sources.js';
import type { createBinaryFileOwner, BinaryFileWriteResult } from './binary-file-owner.js';
import type { LaunchSource } from './protocol.generated.js';
import { runToolDomainCall, type ToolInvocationAuthority } from './tool-invocation.js';
import { threadMaterialScope } from './material-storage.js';
import type { ToolExecutionReceipt } from './tool-bridge.js';
import { webOutput } from './web-runtime.js';
import { createToolFamilySettings } from './tool-family-settings.js';
import { extendToolConfiguration } from './extension-tool-owner.js';
import { isOoxmlFileType } from '../office/formats.js';
import { OFFICE_FAMILIES, type OfficeFileType } from '@varin/protocol';
import { officeChangeSummary, officeComparison } from '../office/projection.js';
import { observeOfficeOpenFile } from '../office/open-document.js';

export { OFFICE_CAPABILITY };
type WriteInput = { path: string } & (
  | { action: 'create'; content: OfficeCreateContent }
  | { action: 'create'; base: Pick<OfficeReadRequest, 'path' | 'ref' | 'snapshotId'> & { expectedRevision?: string }; edits?: (OfficeEdit | OfficeEngineEdit)[] }
  | { action: 'replace'; expectedRevision?: string; content: OfficeCreateContent }
  | { action: 'edit'; expectedRevision?: string; edits: (OfficeEdit | OfficeEngineEdit)[] }
);
const receipt = (data: unknown, result?: BinaryFileWriteResult): ToolExecutionReceipt => ({
  executor_stopped: result?.executorStopped ?? true,
  completion: { kind: 'result', outcome: result?.status === 'unknown' ? 'indeterminate' : result?.status === 'conflict' ? 'failed' : 'succeeded',
    effect: result?.status === 'applied' ? 'confirmed' : result?.status === 'unknown' ? 'unknown' : 'none', content: { data: parseVarinToolJson(data),
      parts: result?.attachment ? [{ kind: 'attachment', attachment: result.attachment }] : [] } },
});
export function createOfficeRuntime(options: {
  runtime: Pick<AgentRuntimeClient, 'familyList'>;
  reader: OfficeReader; renderer: OfficeRenderer; sources: DocumentSources; files: ReturnType<typeof createBinaryFileOwner>;
  settings(source: LaunchSource | null): Promise<AgentSettingsSnapshot>;
}) {
  const settings = createToolFamilySettings(OFFICE_TOOL_DECLARATIONS, options.settings);
  const declarations = new Map(OFFICE_TOOL_DECLARATIONS.map(declaration => {
    const method = declaration.id.slice('varin.office.'.length);
    return [declaration.version === 1 && (method === 'write' || method === 'export') ? method + '-legacy' : method, declaration];
  }));
  const materialContext = async (invocation: ToolInvocationAuthority, signal: AbortSignal): Promise<DocumentReaderContext> => {
    const family = await options.runtime.familyList({ callerThreadId: invocation.threadId, includeSelf: true }, signal);
    const workspaceId = threadMaterialScope(family.rootThreadId);
    return { workspaceId, authority: { kind: 'thread', owningWorkspaceId: workspaceId, threadId: invocation.threadId }, signal };
  };
  const capability: HostCapabilityHandler = async (route, value, call) => {
    const selected = declarations.get(route);
    if (!selected) throw new Error('Unknown Office operation');
    const method = route.replace(/-legacy$/, '');
    const legacy = selected.version === 1;
    const input = parseVarinToolJson(value);
    return runToolDomainCall(call, { domain: OFFICE_CAPABILITY, toolName: selected.tool!.name,
      operation: selected.tool!.operation, arguments: input }, async invocation => {
      let openFile: Awaited<ReturnType<typeof observeOfficeOpenFile>>;
      try {
        settings.assertEnabled(invocation.configurationIdentity, invocation.toolName);
        if (method === 'environment') return receipt(await options.renderer.environment());
        const sources = options.sources.tool(invocation);
        if (method === 'write') {
          const request = input as unknown as WriteInput;
          let bytes: Buffer, changes: Record<string, unknown> = {}, format: OfficeFileType;
          const originalPath = object(invocation.arguments) ? invocation.arguments.path : undefined;
          if (request.action === 'create' && isModelReference(originalPath,'file')) throw new Error('Create requires a new output path, not an existing file observation');
          const { OfficePackage } = await import('../office/package.js');
          let replaced: InstanceType<typeof OfficePackage> | undefined;
          if (request.action === 'replace') {
            const observed = isModelReference(originalPath, 'file');
            if (!observed && !request.expectedRevision) throw new Error('Replacing a path requires expectedRevision from its original read, or a file observation ref');
            if (observed || !legacy) {
              const original = await (observed ? sources.readRef!(originalPath, call.signal) : sources.readPath!(request.path, call.signal));
              const document = new OfficePackage(original.source);
              if (request.expectedRevision !== undefined && request.expectedRevision !== document.revision) {
                if (observed) throw new Error('The replacement revision conflicts with its original file observation');
                return receipt({ status: 'conflict', path: request.path, revision: document.revision, message: 'The document changed after it was read. Read the current revision before replacing it.' },
                  { status: 'conflict', path: request.path, revision: document.revision, operationId: invocation.operationId, executorStopped: true, fileJournal: true });
              }
              request.expectedRevision = document.revision;
              if (!legacy) {
                replaced = document;
                if (original.fileObservation) openFile = await observeOfficeOpenFile(original.sourceUrl);
              }
            }
          }
          if (request.action === 'edit' || request.action === 'create' && 'base' in request) {
            const editing = request.action === 'edit';
            const observed = isModelReference(originalPath, 'file');
            if (editing && legacy && !request.expectedRevision && !observed) throw new Error('Editing a path requires its observed revision');
            const source = editing
              ? await (observed ? sources.readRef!(originalPath,call.signal) : sources.readPath!(request.path, call.signal))
              : null;
            if (source?.fileObservation && !legacy) openFile = await observeOfficeOpenFile(source.sourceUrl);
            const base = request.action === 'create' ? request.base : undefined;
            const extension = request.path.split('.').at(-1)!.toLowerCase();
            const output = !editing && isOoxmlFileType(extension) ? extension : undefined;
            if (!editing && !output) throw new Error('Choose an editable OOXML extension for the new file');
            const loaded = base && output ? await options.reader.loadBase(base, await materialContext(invocation, call.signal), sources, output) : undefined;
            const original = source?.source ?? loaded!.bytes;
            const document = loaded?.package ?? new OfficePackage(original);
            const expected = editing ? request.expectedRevision : undefined;
            if (expected && document.revision !== expected) return receipt({ status: 'conflict', path: request.path, revision: document.revision, message: 'The document changed after it was read. Read the current revision before editing.' },
              { status: 'conflict', path: request.path, revision: document.revision, operationId: invocation.operationId, executorStopped: true, fileJournal: true });
            if (editing) request.expectedRevision = document.revision;
            format = output ?? document.fileType;
            const before = legacy ? undefined : officeComparison(document);
            const signed = document.features().includes('digital signatures');
            const edits = request.edits ?? [];
            const author = edits.some(edit => edit.action === 'add_comment' || 'trackChanges' in edit && edit.trackChanges)
              ? (await options.runtime.familyList({ callerThreadId:invocation.threadId, includeSelf:true }, call.signal))
                .members.find(member => member.threadId === invocation.threadId)?.name : undefined;
            const images = new Map<string, Buffer>();
            for (const edit of edits) if (edit.action === 'replace_image' && !images.has(edit.path))
              images.set(edit.path, (await sources.readPath!(edit.path, call.signal)).source);
            const { editOfficeCandidate } = await import('../office/edit-candidate.js');
            const edited = await editOfficeCandidate(document, original, edits, options.renderer, { revisionVerified: legacy || !!expected || observed || !!(base?.ref || base?.snapshotId || base?.expectedRevision), images,
              ...(author ? { author } : {}),
              ...(output ? { output } : {}) }, call.signal);
            bytes = edited.bytes;
            const conversion = loaded?.conversion;
            const engine = edited.engine ?? (conversion && { name:conversion.engine, version:conversion.version });
            changes = { changedParts: edited.changedParts, requiresRecalculation: edited.requiresRecalculation,
              ...(before ? { ...officeChangeSummary(before, edited.document), invalidatedFormulas: edited.invalidatedFormulas, insertedAnchors: edited.insertedAnchors,
                ...(engine ? { engine } : {}),
                ...(edited.removedMacros || conversion?.vba === 'omitted' ? { removedMacros: true } : {}),
                ...(signed && (edited.changedParts.length || edited.engine) ? { invalidatedSignature: true } : {}) } : {}) };
          } else {
            const { createOfficeFile } = await import('../office/create.js');
            bytes = await createOfficeFile(request.content, async path => (await sources.readPath!(path, call.signal)).source, call.signal);
            format = request.content.format;
            if (!legacy) {
              const extension = request.path.split('.').at(-1)!.toLowerCase() as OfficeFileType;
              if (!isOoxmlFileType(extension) || OFFICE_FAMILIES[extension] !== format) throw new Error('The output extension must match the document format');
              if (extension !== format) {
                bytes = new OfficePackage(bytes).edit([], { output: extension }).bytes;
                format = extension;
              }
              if (replaced) {
                const features = replaced.features();
                changes = { ...officeChangeSummary(officeComparison(replaced), new OfficePackage(bytes)),
                  ...(features.includes('digital signatures') ? { invalidatedSignature: true } : {}),
                  ...(features.includes('macros') ? { removedMacros: true } : {}) };
              }
            }
          }
          if (!legacy && changes.requiresRecalculation) {
            const available = await options.renderer.recalculationAvailable().catch(() => undefined);
            if (available !== undefined) changes.recalculationAvailable = available;
          }
          const written = await options.files.write(invocation, { path: request.path, bytes,
            expectedRevision: request.action === 'create' ? null : request.expectedRevision! }, call.signal);
          return receipt({ ...written, ...(written.status === 'applied' ? changes : {}), format, ...(openFile ? { openFile } : {}) }, written);
        }
        const context = await materialContext(invocation, call.signal);
        if (method === 'read') {
          const read = await options.reader.read(input as unknown as OfficeReadRequest, context, sources);
          const result = receipt(read);
          const attachment = read.snapshotId ? await options.sources.attachment(invocation, read.snapshotId, call.signal) : undefined;
          if (attachment && result.completion.kind === 'result') result.completion.content.parts.push({ kind: 'attachment', attachment });
          return result;
        }
        if (method === 'render') {
          const result = await options.reader.render(input as unknown as Parameters<OfficeReader['render']>[0], context, sources);
          return { executor_stopped: true, completion: { kind: 'result', outcome: result.status === 'ok' ? 'succeeded' : 'failed', effect: 'none', content: webOutput(result) } };
        }
        const request = input as unknown as { ref?: string; sourcePath?: string; snapshotId?: string; path: string; expectedRevision?: string; format: OfficeExportFormat };
        const original = await options.reader.load({ ...(request.ref ? { ref: request.ref } : {}), ...(request.sourcePath ? { path: request.sourcePath } : {}), ...(request.snapshotId ? { snapshotId: request.snapshotId } : {}) }, context, sources);
        const converted = await options.renderer.convert(original.bytes, original.package.fileType, request.format, call.signal);
        const written = await options.files.write(invocation, { path: request.path, expectedRevision: request.expectedRevision ?? null, bytes: converted.bytes }, call.signal);
        return receipt({ ...written, format: converted.format, engine: converted.engine, recalculated: converted.recalculated }, written);
      } catch (error) {
        const stopped = !(error instanceof OfficeRenderFailure) || error.executorStopped;
        return { executor_stopped: stopped, completion: { kind: 'result', effect: stopped ? 'none' : 'unknown', outcome: !stopped ? 'indeterminate' : call.signal.aborted ? 'cancelled' : 'failed',
          content: { data: parseVarinToolJson({ status: stopped ? 'failed' : 'unknown', message: error instanceof Error ? error.message : String(error),
            ...(openFile ? { openFile } : {}) }), parts: [] } } };
      }
    });
  };
  return { capability, async prepareConfiguration(...args: Parameters<typeof settings.prepareConfiguration>) {
    const configured = await settings.prepareConfiguration(...args);
    return extendToolConfiguration(configured, (descriptor, original) => configured(descriptor, original), descriptor =>
      ['varin.office.read', 'varin.office.render'].includes(descriptor.id)
      || descriptor.version === 1 && ['varin.office.write','varin.office.export'].includes(descriptor.id) ? false : undefined);
  } };
}
