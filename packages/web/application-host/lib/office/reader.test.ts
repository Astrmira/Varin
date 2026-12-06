import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import AdmZip from 'adm-zip';
import { OFFICE_FILE_TYPES, type WebSnapshotRef } from '@varin/protocol';
import type { WebMaterialStore, WebSnapshotDraft } from '../materials/web-materials.js';
import type { DocumentReader } from '../materials/document-reading.js';
import type { OfficeRenderer } from './renderer.js';
import { createOfficeFile } from './create.js';
import { createOfficeReader } from './reader.js';
import { OfficePackage } from './package.js';
import { readDocumentMaterial } from '../materials/document-material.js';
import { createMaterialStoreFixture } from '../materials/web-materials.test-helper.js';

it('reads Office body by path and snapshot, continues exact object pages, and keeps explicit overview and view conflicts clear', async () => {
  const bytes = await createOfficeFile({ format: 'docx', blocks: [
    { kind: 'paragraph', text: 'First paragraph 中文' }, { kind: 'paragraph', text: 'Second paragraph' },
  ] }, async () => { throw new Error('No image requested'); });
  const saved = new Map<string, { ref: WebSnapshotRef; source: { bytes: Buffer }; body: Buffer }>();
  const materials = {
    put: async (_workspace: string, draft: WebSnapshotDraft, body: Buffer, _authority: unknown, options: { source: { bytes: Buffer } }) => {
      const { structure, document, acquisition, ...fields } = draft;
      const ref: WebSnapshotRef = { ...fields, ...(structure ? { structure } : {}), ...(document ? { document } : {}), ...(acquisition ? { acquisition } : {}), snapshotId: `snapshot-${saved.size}`, fetchedAt: 1,
        contentHash: createHash('sha256').update(body).digest('hex'), byteLength: body.length };
      saved.set(ref.snapshotId, { ref, body, source: options.source }); return ref;
    },
    read: async (_workspace: string, id: string) => saved.get(id) ?? null,
  } as unknown as WebMaterialStore;
  const pdf = { ingest: async () => { throw new Error('Office source must not become PDF automatically'); },
    read: async () => { throw new Error('Office snapshot must stay with its original reader'); } } as DocumentReader;
  const reader = createOfficeReader({ materials, pdf, renderer: {} as OfficeRenderer });
  const context = { workspaceId: 'ws', authority: { kind: 'thread' as const, owningWorkspaceId: 'ws', threadId: 'thread' } };
  const sources = { readPath: async () => ({ source: bytes, sourceUrl: 'file:///report.docx' }) };
  const read = (request: Parameters<typeof readDocumentMaterial>[1]) => readDocumentMaterial(pdf, request, context, sources, reader.document);
  const first = await read({ path: 'report.docx' });
  expect(first.status).toBe('ok'); if (first.status !== 'ok') throw new Error('Missing body');
  expect(first).toMatchObject({ view: 'text', textStatus: 'available' });
  expect(first.markdown).toMatch(/\[document:p:1\] First paragraph 中文\n\[document:p:2\] Second paragraph/);
  expect(first.office).toBeUndefined();
  expect(await read({ snapshotId: first.snapshot!.snapshotId, position: { kind: 'object', id: 'document:p:2' } }))
    .toMatchObject({ status:'ok', markdown: expect.stringContaining('Second paragraph') });
  const pinned = await read({ snapshotId: first.snapshot!.snapshotId });
  expect(pinned).toMatchObject({ status: 'ok', view: 'text', markdown: first.markdown });
  const overview = await read({ snapshotId: first.snapshot!.snapshotId, view: 'overview' });
  expect(overview).toMatchObject({ status: 'ok', view: 'overview', textStatus: 'not-requested', nextRead: { snapshotId: first.snapshot!.snapshotId, view: 'text' } });
  const page = await read({ snapshotId: first.snapshot!.snapshotId, office: { limit: 1 } });
  if (page.status !== 'ok' || !page.nextRead) throw new Error('Missing continuation');
  expect(page.markdown).toBe('First paragraph 中文');
  expect((await read(page.nextRead))).toMatchObject({ status: 'ok', markdown: 'Second paragraph' });
  expect(await read({ snapshotId: first.snapshot!.snapshotId, view: 'overview', office: { view: 'content' } })).toMatchObject({ status: 'failed', reason: expect.stringContaining('Conflicting') });
  expect(await read({ snapshotId: first.snapshot!.snapshotId, view: 'page-image', office: { objectId: 'selected-object' } })).toMatchObject({ status: 'failed', reason: expect.stringContaining('content selectors') });
});

it('retains distinct legacy conversions across readers and invalidates a previous engine version', async () => {
  const store = createMaterialStoreFixture();
  const bytes = await createOfficeFile({ format:'docx', blocks:[{ kind:'paragraph', text:'Converted body' }] }, async () => Buffer.alloc(0));
  let version = 'first';
  const convert = vi.fn(async () => ({ bytes, engine: { name:'Fixture', version } }));
  const renderer = { conversionVersion: async () => version, convert } as unknown as OfficeRenderer;
  const reader = () => createOfficeReader({ materials:store.reopen(), renderer, pdf:{} as DocumentReader });
  const context = { workspaceId:'ws', authority: { kind:'thread' as const, owningWorkspaceId:'ws', threadId:'thread' } };
  const source = (name: string, text = name) => ({ sourceUrl:`file:///${name}.rtf`, source:Buffer.from(`{\\rtf1 ${text}}`) });
  const first = await reader().load({}, context, {}, source('first'));
  const second = await reader().load({}, context, {}, source('second'));
  expect(first.snapshot.snapshotId).not.toBe(second.snapshot.snapshotId);
  expect((await reader().load({}, context, {}, source('first'))).snapshot.snapshotId).toBe(first.snapshot.snapshotId);
  expect(convert).toHaveBeenCalledTimes(2);
  const changed = await reader().load({}, context, {}, source('first','New bytes'));
  expect(changed.snapshot.snapshotId).not.toBe(first.snapshot.snapshotId);
  version = 'next';
  const upgraded = await reader().load({}, context, {}, source('first'));
  expect(upgraded.snapshot.snapshotId).not.toBe(first.snapshot.snapshotId);
  expect(upgraded.conversion).toMatchObject({ version:'next' });
  const other = await reader().load({}, {...context, authority:{...context.authority, threadId:'other'}}, {}, source('first'));
  expect(other.snapshot.snapshotId).not.toBe(upgraded.snapshot.snapshotId);
  expect(convert).toHaveBeenCalledTimes(5);
});

it('keeps legacy VBA through a normalized snapshot and uses the target format for a new file', async () => {
  const { utils, write } = createRequire(import.meta.url)('cfb') as typeof import('cfb');
  const binary = utils.cfb_new();
  utils.cfb_add(binary, 'Workbook', Buffer.from('Legacy spreadsheet'));
  utils.cfb_add(binary, '_VBA_PROJECT_CUR/VBA/dir', Buffer.from([1]));
  const original = write(binary, { type:'buffer' }) as Buffer;
  const project = utils.cfb_new();
  utils.cfb_add(project, 'PROJECT', Buffer.from('Name="Fixture"'));
  utils.cfb_add(project, 'VBA/dir', Buffer.from([1]));
  const workbook = await createOfficeFile({ format:'xlsx', sheets:[{ name:'Data', rows:[[7]] }] }, async () => Buffer.alloc(0));
  const macroCopy = (format: 'xlsm' | 'xltm') => {
    const zip = new AdmZip(new OfficePackage(workbook).edit([], { output:format }).bytes);
    zip.addFile('xl/vbaProject.bin', write(project, { type:'buffer' }) as Buffer);
    const rels = 'xl/_rels/workbook.xml.rels';
    zip.updateFile(rels, Buffer.from(zip.readAsText(rels).replace('</Relationships>',
      '<Relationship Id="rVba" Type="http://schemas.microsoft.com/office/2006/relationships/vbaProject" Target="vbaProject.bin"/></Relationships>')));
    return zip.toBuffer();
  };
  let engineDropsVba = false, version = '1';
  const convert = vi.fn<OfficeRenderer['convert']>(async (_bytes, _source, format) => ({
    bytes: format === 'xlsm' || format === 'xltm'
      ? engineDropsVba ? new OfficePackage(workbook).edit([], { output:format }).bytes : macroCopy(format)
      : workbook,
    format, engine:{ name:'Fixture', version }, recalculated:true,
  }));
  const store = createMaterialStoreFixture();
  const reader = () => createOfficeReader({ materials:store.reopen(), pdf:{} as DocumentReader, renderer:{
    convert, conversionVersion:async () => version,
  } });
  const context = { workspaceId:'ws', authority:{ kind:'thread' as const, owningWorkspaceId:'ws', threadId:'thread' } };
  const sources = { readPath:async () => ({ source:original, sourceUrl:'file:///report.xls', title:'report.xls' }) };
  const base = { path:'report.xls' };
  const template = await reader().loadBase(base, context, sources, 'xltm');
  expect(convert).toHaveBeenLastCalledWith(original, 'xls', 'xltm', undefined);
  expect(template.package.vbaProjectState()).toBe('linked');
  const plain = await reader().loadBase(base, context, sources, 'xlsx');
  expect(plain.conversion?.vba).toBe('omitted');
  expect(plain.package.vbaProjectState()).toBe('absent');
  const read = await reader().load(base, context, sources);
  expect(read.conversion?.vba).toBe('retained');
  expect(read.package.fileType).toBe('xlsm');
  expect(read.snapshot.document?.source?.contentType).toBe(OFFICE_FILE_TYPES.xlsm);
  expect((await reader().loadBase({ snapshotId:read.snapshot.snapshotId }, context, {}, 'xlsm')).package.vbaProjectState()).toBe('linked');
  expect((await reader().loadBase({ ...base, expectedRevision:read.package.revision }, context, sources, 'xltm')).bytes).toEqual(read.bytes);
  expect(convert.mock.calls.map(([, , format]) => format)).toEqual(['xltm', 'xlsx', 'xlsm']);

  engineDropsVba = true; version = '2';
  await expect(reader().loadBase(base, context, sources, 'xlsm')).rejects.toThrow('did not preserve the source VBA project');
  const fallback = await reader().load(base, context, sources);
  expect(fallback.conversion?.vba).toBe('omitted');
  await expect(reader().loadBase({ snapshotId:fallback.snapshot.snapshotId }, context, {}, 'xlsm')).rejects.toThrow('Choose the original file');
});
