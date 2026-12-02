import { OFFICE_FORMAT_MIME_TYPES, type DocumentReadRequest, type FetchResult, type OfficeFormat, type OfficeReadRequest, type OfficeReadResult, type WebSnapshotDocument, type WebSnapshotRef } from '@varin/protocol';
import type { DocumentIngestInput, DocumentReader, DocumentReaderContext } from '../materials/document-reading.js';
import type { DocumentMaterialSources } from '../materials/document-material.js';
import { officeConversionSnapshotId, type WebMaterialStore } from '../materials/web-materials.js';
import type { OfficePackage } from './package.js';
import { OfficeRenderFailure, type OfficeRenderer } from './renderer.js';
import { identifyOfficeFile, isOoxmlFileType, legacyOfficeHasVba, legacyVbaFormat, supportsVba, type OoxmlFileType } from './formats.js';
import { OFFICE_FAMILIES, OFFICE_FILE_TYPES, type OfficeFileType } from '@varin/protocol';
import { projectOffice } from './projection.js';
import { observeOfficeOpenFile } from './open-document.js';
import { createHash } from 'node:crypto';

export const OFFICE_MIME = OFFICE_FORMAT_MIME_TYPES;
export const isOfficeFormat = (value: unknown): value is OfficeFormat => value === 'docx' || value === 'xlsx' || value === 'pptx';
const bodyText = (result: OfficeReadResult): string => (result.objects ?? []).map(object => object.kind === 'cell'
  ? `${object.address}\t${object.formula ? `=${object.formula.text}\tstored value: ${object.cachedValue ?? '(not stored)'}` : object.value ?? ''}`
  : object.kind === 'table' && object.rows ? object.rows.map(row => row.cells.map(cell => cell.text).join('\t')).join('\n') : object.text ?? '').filter(Boolean).join('\n');

export function createOfficeReader(options: { materials: Pick<WebMaterialStore, 'put' | 'read'>; pdf: DocumentReader;
  renderer: Pick<OfficeRenderer, 'convert' | 'conversionVersion'> }) {
  const load = async (input: Pick<OfficeReadRequest, 'path' | 'snapshotId' | 'ref'>, context: DocumentReaderContext,
    sources: DocumentMaterialSources, captured?: DocumentIngestInput, identified?: OfficeFileType,
    base?: { output: OoxmlFileType; expectedRevision?: string }): Promise<{
      package: OfficePackage; bytes: Buffer; snapshot: WebSnapshotRef; fileObservation?: DocumentIngestInput['fileObservation'];
      conversion?: NonNullable<WebSnapshotDocument['officeConversion']>;
      openFile?: NonNullable<Awaited<ReturnType<typeof observeOfficeOpenFile>>>;
    }> => {
    context.signal?.throwIfAborted();
    const { OfficePackage } = await import('./package.js');
    let source = captured;
    if (input.snapshotId) {
      const snapshot = await options.materials.read(context.workspaceId, input.snapshotId, context.authority, { includeSource: true, ...(context.signal ? { signal: context.signal } : {}) });
      if (!snapshot?.source) throw new Error('The original Office snapshot is unavailable to this task');
      const description = snapshot.ref.document;
      if (!description || !isOfficeFormat(description.kind)) throw new Error('This snapshot is not an Office file; use document_read for PDF material');
      return { package: new OfficePackage(snapshot.source.bytes), bytes: snapshot.source.bytes, snapshot: snapshot.ref,
        ...(description.officeConversion ? { conversion:description.officeConversion } : {}) };
    }
    if (!source && input.ref) {
      if (!sources.readRef) throw new Error('The original attachment reader is unavailable');
      source = await sources.readRef(input.ref, context.signal);
    }
    if (!source) {
      if (!input.path || !sources.readPath) throw new Error('Choose exactly one Office file path or snapshotId from this task');
      source = await sources.readPath(input.path, context.signal);
    }
    const format = identified ?? identifyOfficeFile(source.source);
    if (format === 'encrypted-office') throw new Error('This Office document is encrypted and requires a password');
    if (!format) throw new Error('The file is not a recognized Office document');
    const family = OFFICE_FAMILIES[format];
    if (base && OFFICE_FAMILIES[base.output] !== family) throw new Error('Output and source must belong to the same Office format family');
    const originalType = isOoxmlFileType(format);
    const vbaFormat = legacyVbaFormat(format);
    const hasVba = !!vbaFormat && legacyOfficeHasVba(source.source, format);
    const preserveVba = hasVba && (!base || supportsVba(base.output) || !!base.expectedRevision);
    const engineVersion = originalType ? undefined : await options.renderer.conversionVersion?.(format, context.signal);
    context.signal?.throwIfAborted();
    const cacheIdentity = engineVersion ? { sourceUrl: source.finalUrl ?? source.sourceUrl,
      sourceHash: createHash('sha256').update(source.source).digest('hex'), engineVersion } : undefined;
    const openFile = source.fileObservation ? await observeOfficeOpenFile(source.sourceUrl) : undefined;
    const sourceBytes = source.source;
    const normalize = async (output: OoxmlFileType) => {
      const cache = cacheIdentity && { ...cacheIdentity, ...(vbaFormat ? { outputFormat:output } : {}) };
      if (cache) {
        const cached = await options.materials.read(context.workspaceId, officeConversionSnapshotId(context.authority, cache), context.authority,
          { includeSource: true, ...(context.signal ? { signal:context.signal } : {}) });
        if (cached?.source && cached.ref.document?.officeConversion) return {
          bytes:cached.source.bytes, document:new OfficePackage(cached.source.bytes), conversion:cached.ref.document.officeConversion,
          cache, snapshot:cached.ref,
        };
      }
      const result = await options.renderer.convert(sourceBytes, format, output, context.signal);
      context.signal?.throwIfAborted();
      const document = new OfficePackage(result.bytes, undefined, output);
      const vba = document.vbaProjectState();
      if (supportsVba(output) && vba !== 'linked')
        throw new Error(`${result.engine.name} did not preserve the source VBA project in .${output}`);
      if (!supportsVba(output) && vba !== 'absent')
        throw new Error(`${result.engine.name} returned VBA parts for macro-free .${output} output`);
      const conversion: NonNullable<WebSnapshotDocument['officeConversion']> = { format, engine:result.engine.name, version:result.engine.version };
      if (vbaFormat) conversion.vba = !hasVba ? 'absent' : supportsVba(output) ? 'retained' : 'omitted';
      return { bytes:result.bytes, document, conversion, cache, snapshot:undefined };
    };
    let normalized: Awaited<ReturnType<typeof normalize>> | undefined;
    if (!originalType) {
      const output = preserveVba && vbaFormat
        ? base && supportsVba(base.output) && !base.expectedRevision ? base.output : vbaFormat
        : family;
      try {
        normalized = await normalize(output);
      } catch (error) {
        context.signal?.throwIfAborted();
        if (output === family || (error instanceof OfficeRenderFailure && !error.executorStopped)) throw error;
        if (base && supportsVba(base.output)) {
          if (!vbaFormat || output === vbaFormat) throw error;
          normalized = await normalize(vbaFormat);
        } else normalized = await normalize(family);
      }
    }
    const bytes = normalized?.bytes ?? sourceBytes;
    const document = normalized?.document ?? new OfficePackage(bytes);
    const conversion = normalized?.conversion, cache = normalized?.cache;
    if (normalized?.snapshot) return { package:document, bytes, snapshot:normalized.snapshot, ...(conversion ? { conversion } : {}), ...(openFile ? { openFile } : {}) };
    const body = document.sections().map(section => `${section.name}\t${section.id}`).join('\n');
    const snapshot = await options.materials.put(context.workspaceId, { sourceUrl: source.sourceUrl, finalUrl: source.finalUrl ?? source.sourceUrl,
      ...(source.title ? { title: conversion ? source.title.replace(/\.[^.]+$/, '') + '.' + document.fileType : source.title } : {}),
      contentType: OFFICE_FILE_TYPES[document.fileType], representation: 'ooxml-index',
      document: { kind: document.format, parser: 'ooxml', ...(conversion ? { officeConversion:conversion } : {}),
        ...(document.format === 'pptx' ? { pageCount: document.sections().length } : {}) } },
      Buffer.from(body), context.authority, { source: { bytes, contentType: OFFICE_FILE_TYPES[document.fileType] }, ...(cache ? { officeConversion: cache } : {}) });
    context.signal?.throwIfAborted();
    if (cache && snapshot.document?.source?.contentHash !== document.revision) {
      // Concurrent conversions may assign different bytes to generated metadata. All readers
      // of this observation must use the candidate that the material owner retained first.
      const settled = await load({ snapshotId: snapshot.snapshotId }, context, {});
      return { ...settled, ...(openFile ? { openFile } : {}) };
    }
    return { package: document, bytes, snapshot, ...(conversion ? { conversion } : {}), ...(openFile ? { openFile } : {}),
      ...(!conversion && source.fileObservation ? {fileObservation:source.fileObservation}:{}) };
  };
  const render = async (input: { ref?: string; path?: string; snapshotId?: string; page?: number; scale?: number }, context: DocumentReaderContext, sources: DocumentMaterialSources,
      captured?: DocumentIngestInput, pageRequest?: DocumentReadRequest): Promise<FetchResult> => {
    const original = await load(input, context, sources, captured);
    const converted = await options.renderer.convert(original.bytes, original.package.fileType, 'pdf', context.signal);
    const result = await options.pdf.ingest({ source: converted.bytes, sourceUrl: `${original.snapshot.sourceUrl}#render=${original.package.revision}`,
      title: `${original.snapshot.title ?? original.package.format}.pdf`, contentType: 'application/pdf' }, context,
      pageRequest ?? { view: input.page === undefined ? 'overview' : 'page-image', ...(input.page === undefined ? {} : { page: input.page }), ...(input.scale === undefined ? {} : { scale: input.scale }) });
    return result.status === 'ok' ? { ...result, rendered: true, sourceSnapshot: original.snapshot,
      rendering: { engine: converted.engine.name, version: converted.engine.version } } : result;
  };
  return {
    load,
    async loadBase(input: Pick<OfficeReadRequest, 'path' | 'snapshotId' | 'ref'> & { expectedRevision?: string }, context: DocumentReaderContext,
      sources: DocumentMaterialSources, output: OoxmlFileType) {
      const loaded = await load(input, context, sources, undefined, undefined, { output, ...(input.expectedRevision ? { expectedRevision:input.expectedRevision } : {}) });
      if (input.expectedRevision && input.expectedRevision !== loaded.package.revision)
        throw new Error('The base document changed after it was read. Read the current revision before creating the copy.');
      const conversion = loaded.conversion;
      if (conversion && supportsVba(output) && legacyVbaFormat(conversion.format) && (!conversion.vba || conversion.vba === 'omitted'))
        throw new Error('This converted snapshot cannot preserve the original VBA project. Choose the original file or its attachment as the base.');
      return loaded;
    },
    render,
    async read(input: OfficeReadRequest, context: DocumentReaderContext, sources: DocumentMaterialSources, captured?: DocumentIngestInput): Promise<OfficeReadResult> {
      const original = await load(input, context, sources, captured);
      return { ...original.package.read(input), snapshotId: original.snapshot.snapshotId, ...(original.fileObservation ? {sourceObservation:original.fileObservation}:{}), ...(original.snapshot.title ? { title: original.snapshot.title } : {}) };
    },
    /** The ordinary document entry also recognizes Office material without changing PDF behavior. */
    async document(input: DocumentReadRequest, context: DocumentReaderContext, captured?: DocumentIngestInput): Promise<FetchResult | undefined> {
      const legacy = context.legacyOfficeRead || !!input.office;
      let format: OfficeFileType | undefined;
      if (input.snapshotId) {
        const metadata = await options.materials.read(context.workspaceId, input.snapshotId, context.authority,
          { byteRange: { offset: 0, length: 0 }, ...(context.signal ? { signal: context.signal } : {}) });
        if (!isOfficeFormat(metadata?.ref.document?.kind)) return undefined;
      } else {
        if (!captured) return undefined;
        const identified = identifyOfficeFile(captured.source);
        if (identified === 'encrypted-office') return { status: 'failed', url: captured.sourceUrl, reason: 'This Office document is encrypted and requires a password' };
        if (!identified) return undefined;
        format = identified;
      }
      if (!legacy) {
        if (input.view === 'page-image') {
          const page = input.position?.kind === 'page' ? input.position.page : input.page ?? (input.pages ? undefined : 1);
          const { snapshotId, scale, pages, region, ocr } = input;
          return render({ ...(snapshotId ? { snapshotId } : {}) }, context, {}, captured, {
            view: 'page-image', ...(page !== undefined ? { page } : pages ? { pages } : {}), ...(region ? { region } : {}),
            ...(scale === undefined ? {} : { scale }), ...(ocr === undefined ? {} : { ocr }),
          });
        }
        const original = await load(input, context, {}, captured, format);
        const projection = projectOffice(original.package, input);
        const { view = 'text', position, find } = input;
        const snapshotId = original.snapshot.snapshotId;
        const nextRead: DocumentReadRequest | undefined = projection.nextOffset === undefined
          ? view === 'overview' ? { snapshotId, view: 'text' } : undefined
          : { snapshotId, view, ...(position ? { position } : {}), ...(find ? { find } : {}), offset: projection.nextOffset };
        const markdown = [
          original.conversion && `Converted ${original.conversion.format.toUpperCase()} copy · ${original.conversion.engine} ${original.conversion.version}`,
          original.conversion?.vba === 'omitted' && 'The reading copy omits VBA. Use the original file or attachment to retain VBA in a new file.',
          original.openFile && `Open-file marker: ${original.openFile.application}${original.openFile.owner ? ' · ' + original.openFile.owner : ''}`,
          projection.text,
        ].filter(Boolean).join('\n');
        return { status:'ok', url: original.snapshot.sourceUrl, finalUrl: original.snapshot.finalUrl, snapshot: original.snapshot,
          bytes: Buffer.byteLength(markdown), markdown, fromCache: !!input.snapshotId, rendered:false,
          contentType: OFFICE_FILE_TYPES[original.package.fileType], view, textStatus: view === 'overview' ? 'not-requested' : 'available',
          documentRevision: original.package.revision,
          ...(original.fileObservation ? { sourceObservation: original.fileObservation } : {}),
          ...(nextRead ? { nextRead } : {}), ...(original.snapshot.title ? { title:original.snapshot.title } : {}) };
      }
      const officeView = input.office?.view;
      if (officeView && input.view && (input.view === 'page-image'
        || (input.view === 'overview') !== (officeView === 'overview'))) {
        return { status: 'failed', url: '', reason: 'Conflicting document view and office.view. Use view:overview for an index, view:text for readable content, or office.view:find for keyword matches.' };
      }
      if (input.view === 'page-image') {
        if (Object.keys(input.office ?? {}).length || input.find || (input.position && input.position.kind !== 'page')) {
          return { status: 'failed', url: '', reason: 'A page image cannot apply Office content selectors. Read selected content with view:text, or request an image with page or position.kind:page.' };
        }
        const positionPage = input.position?.kind === 'page' ? input.position.page : undefined;
        if (input.page !== undefined && positionPage !== undefined && input.page !== positionPage) {
          return { status: 'failed', url: '', reason: 'Conflicting page and position.page values. Choose one page for the image.' };
        }
        return render({ ...(input.snapshotId ? { snapshotId: input.snapshotId } : {}), page: input.page ?? positionPage ?? 1,
          ...(input.scale === undefined ? {} : { scale: input.scale }) }, context, {}, captured);
      }
      const original = await load(input, context, {}, captured);
      const read = original.package.read({ view: input.find ? 'find' : input.view === 'overview' ? 'overview' : 'content',
        ...(input.find ? { query: input.find } : {}), ...(input.position?.kind === 'section' ? { section: input.position.title } : {}), ...input.office });
      const content = read.objects ? bodyText(read) : read.sections.map(section => `${section.name}\t${section.id}`).join('\n');
      const overview = read.objects === undefined;
      const nextRead: DocumentReadRequest | undefined = overview ? { snapshotId: original.snapshot.snapshotId, view: 'text' }
        : read.nextOffset === undefined ? undefined : { snapshotId: original.snapshot.snapshotId, view: 'text',
          office: { ...input.office, ...(input.find ? { view: 'find', query: input.find } : {}),
            ...(input.position?.kind === 'section' ? { section: input.position.title } : {}), offset: read.nextOffset } };
      return { status: 'ok', url: original.snapshot.sourceUrl, finalUrl: original.snapshot.finalUrl, snapshot: original.snapshot, markdown: content,
        bytes: Buffer.byteLength(content), fromCache: !!input.snapshotId, rendered: false, contentType: OFFICE_MIME[original.package.format],
        view: overview ? 'overview' : input.view === 'structure' ? 'structure' : 'text',
        textStatus: overview ? 'not-requested' : content.trim() ? 'available' : 'no-text',
        ...(nextRead ? { nextRead } : {}),
        office: read, ...(original.snapshot.title ? { title: original.snapshot.title } : {}) };
    },
  };
}
export type OfficeReader = ReturnType<typeof createOfficeReader>;
