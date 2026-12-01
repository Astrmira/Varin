import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { WebSnapshotRef } from '@varin/protocol';
import type { WebMaterialStore, WebSnapshotDraft } from '../materials/web-materials.js';
import type { DocumentReader } from '../materials/document-reading.js';
import type { OfficeRenderer } from './renderer.js';
import { createOfficeFile } from './create.js';
import { createOfficeReader } from './reader.js';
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
