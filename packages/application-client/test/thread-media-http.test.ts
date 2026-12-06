import "./network-fixture.js";
import assert from 'node:assert/strict';
import { it } from 'node:test';
import type { StoredMedia, MediaReadChunk } from '@varin/protocol';
import { createThreadsHttpAPI, ThreadRequestError } from '../src/threads-http.js';
import { readThreadMedia } from '../src/thread-media.js';
import { switchRuntimeEndpoint } from '../src/transport/runtime-switch.js';

const media: StoredMedia = { media_type: 'image/png', content_ref: { content_object: 'sha256-original-image' }, source: { kind: 'operation', operation_id: 'capture' } };
const scope = { runtime: 'agent' as const, threadId: 'thread', branchId: 'branch', holder: { kind: 'history' as const, itemId: 'item' }, partIndex: 2 };
const chunk = (index: number): MediaReadChunk => ({ media, partIndex: 2, chunkIndex: index, chunkCount: 2, totalBytes: 5, bytesBase64: index === 0 ? 'AQID' : 'BAU=' });
const originalBytes = Uint8Array.of(1, 2, 3, 4, 5);
const originalHeaders = { 'Content-Type': 'application/octet-stream' };

it('reads original media as binary, falls back to holder chunks on older Hosts, and preserves queued edit image semantics', async () => {
  const original = globalThis.fetch;
  const calls: Array<{ path: string; body: Record<string, unknown>; signal: AbortSignal | null | undefined }> = [];
  let binaryAvailable = true;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ path: String(url), body, signal: init?.signal });
    if (String(url).endsWith('media/content')) return binaryAvailable
      ? new Response(originalBytes, { headers: originalHeaders }) : new Response(null, { status: 404 });
    return Response.json(String(url).endsWith('media/read') ? chunk(body.chunkIndex as number) : {});
  };
  try {
    const api = createThreadsHttpAPI();
    assert.deepEqual(await readThreadMedia(api, scope, media), originalBytes);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.path, '/api/threads/media/content');
    assert.deepEqual(calls[0]!.body, { ...scope, representation: 'original', expectedContentRef: media.content_ref.content_object });
    assert.ok(calls[0]!.signal instanceof AbortSignal);

    binaryAvailable = false;
    assert.deepEqual(await readThreadMedia(api, scope, media), originalBytes);
    assert.equal(calls.length, 4);
    assert.equal(calls[1]!.path, '/api/threads/media/content');
    for (const [index, call] of calls.slice(2).entries()) {
      assert.equal(call.path, '/api/threads/media/read');
      assert.deepEqual(call.body, { ...scope, chunkIndex: index, expectedContentRef: media.content_ref.content_object });
      assert.ok(call.signal instanceof AbortSignal);
    }
    await api.editInput('input', 4, 'keep images');
    await api.editInput('input', 4, 'remove images', []);
    await api.editInput('input', 4, 'replace images', [{ mimeType: 'image/png', data: 'AQID' }]);
    const [keep, remove, replace] = calls.slice(4);
    assert.equal(Object.hasOwn(keep!.body, 'images'), false);
    assert.deepEqual(remove!.body.images, []);
    assert.deepEqual(replace!.body.images, [{ mimeType: 'image/png', data: 'AQID' }]);
  } finally { globalThis.fetch = original; }
});

it('rejects mixed original identity, inconsistent chunk metadata and corrupt bytes without publishing a partial image', async () => {
  const changes: Array<Partial<MediaReadChunk>> = [
    { media: { ...media, content_ref: { content_object: 'other' } } },
    { media: { ...media, source: { kind: 'operation', operation_id: 'other' } } },
    { media: { ...media, media_type: 'image/jpeg' } },
    { partIndex: 3 }, { chunkIndex: 0 }, { chunkCount: 3 }, { totalBytes: 6 }, { bytesBase64: '!!!!' },
    { bytesBase64: 'BA==' }, { bytesBase64: 'BAV=' }, { bytesBase64: 'BAUG' },
  ];
  for (const change of changes) {
    await assert.rejects(readThreadMedia({ mediaRead: async input => ({ ...chunk(input.chunkIndex), ...(input.chunkIndex === 1 ? change : {}) }) }, scope, media), /inconsistent/);
  }
});

it('does not transmit image-editor originals or undo history on any image input path', async () => {
  const original=globalThis.fetch, bodies: Array<Record<string,unknown>>=[];
  globalThis.fetch=async (_url,init)=>{bodies.push(JSON.parse(String(init?.body)));return Response.json({});};
  try {
    const api=createThreadsHttpAPI(), images=[{data:'flattened-pixels',mimeType:'image/png',reference:3,annotation:{source:{data:'private-original'},past:[['private-edit']]}}];
    const input={runtime:'agent' as const,threadId:'thread',branchId:'branch',key:'key',text:'[Image 3]',images};
    await api.submit({...input,expectedHead:null,model:{providerId:'provider',modelId:'model'}});
    await api.enqueue({...input,mode:'boundary'});
    await api.collaboration!.continueChild({...input,previousRunId:'run',expectedHead:null});
    await api.editInput('input',1,input.text,images);
    for(const body of bodies)assert.deepEqual(body.images,[{data:'flattened-pixels',mimeType:'image/png',reference:3}]);
    assert.equal(JSON.stringify(bodies).includes('private-'),false);
    assert.equal(images[0]!.annotation.source.data,'private-original');
  } finally {globalThis.fetch=original;}
});

it('preserves the Host failure and rejects a late response after cancellation or endpoint replacement', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ code: 'media-holder-stale' }, { status: 409 });
  try {
    const api = createThreadsHttpAPI();
    await assert.rejects(readThreadMedia(api, scope, media), error => error instanceof ThreadRequestError && error.code === 'media-holder-stale');
    let requests = 0;
    const delayOriginal = () => {
      let begin!: () => void;
      let release!: () => void;
      const started = new Promise<void>(resolve => { begin = resolve; });
      const body = new Promise<Blob>(resolve => { release = () => resolve(new Blob([originalBytes])); });
      globalThis.fetch = async url => {
        if (String(url).includes('/auth/')) return Response.json({ token: 'test', expiresAt: Date.now() + 60_000 });
        assert.ok(String(url).endsWith('/media/content'));
        requests++;
        const response = new Response(null, { headers: originalHeaders });
        response.blob = () => { begin(); return body; };
        return response;
      };
      return { started, release };
    };
    const controller = new AbortController();
    const cancelled = delayOriginal();
    const pending = readThreadMedia(api, scope, media, controller.signal);
    await cancelled.started;
    controller.abort(); cancelled.release();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(requests, 1);
    const switching = delayOriginal();
    const oldHost = readThreadMedia(api, scope, media);
    await switching.started;
    switchRuntimeEndpoint({ apiBaseUrl: 'http://next-media-host.test', runtimeKey: 'next-media-host' });
    switching.release();
    await assert.rejects(oldHost, error => error instanceof Error && (error.name === 'AbortError' || error.message.includes('Application Host changed')));
    assert.equal(requests, 2);
  } finally { globalThis.fetch = original; }
});

it('preserves explicit admission evidence without inferring it from status, code, or malformed bodies', async () => {
  const original = globalThis.fetch;
  try {
    for (const [status, body, admission] of [
      [413, { code: 'http-body-too-large', admission: 'not_started' }, 'not_started'],
      [400, { code: 'model-images-unsupported', admission: 'not_started' }, 'not_started'],
      [409, { code: 'thread-conflict' }, undefined],
      [413, { code: 'http-body-too-large' }, undefined],
      [400, null, undefined],
      [400, { admission: true }, undefined],
    ] as const) {
      globalThis.fetch = async () => Response.json(body, { status });
      await assert.rejects(createThreadsHttpAPI().submit({ runtime: 'agent', threadId: 'thread', branchId: 'branch', key: 'input', expectedHead: null, text: 'original', model: { providerId: 'provider', modelId: 'model' } }),
        error => error instanceof ThreadRequestError && error.status === status && error.admission === admission);
    }
  } finally { globalThis.fetch = original; }
});

it('shows the typed workspace dependency failure while keeping generic upstream bodies private', async () => {
  const original = globalThis.fetch;
  const request = { runtime: 'agent' as const, threadId: 'thread', branchId: 'branch', key: 'prepare', resourceOwner: { kind: 'local' as const },
    workspaceId: 'workspace', mode: 'live_root' as const, content: { mode: 'saved-files' as const }, captureScopes: [] };
  try {
    globalThis.fetch = async () => Response.json({ code: 'workspace_backend_unavailable', error: 'WinFsp is not installed', admission: 'not_started' }, { status: 503 });
    await assert.rejects(createThreadsHttpAPI().prepareSource(request), { message: 'WinFsp is not installed' });
    globalThis.fetch = async () => Response.json({ code: 'upstream-error', error: 'private provider body' }, { status: 503 });
    await assert.rejects(createThreadsHttpAPI().prepareSource(request), { message: 'Thread request failed (503)' });
  } finally { globalThis.fetch = original; }
});
