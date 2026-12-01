import { getRuntimeKey, switchRuntimeEndpointSafely } from '@varin/application-client';
import type { JsonValue, VarinExtensionServiceInvocationRequest } from '@varin/extension-contract';
import { afterEach, expect, test, vi } from 'vitest';
import { DEFAULT_IDE_WORKBENCH_LAYOUT } from './ide-layout';
import { getIdeWorkbenchLayoutSession } from './ide-layout-session';

const workspaceId = 'same-workspace';
const snapshot = (data: JsonValue, revision: number): JsonValue => ({
  authoritative: true, exists: true, storageState: 'ready',
  document: { data, revision, schemaVersion: 1, updatedAt: '' },
});
const initial = snapshot(DEFAULT_IDE_WORKBENCH_LAYOUT as unknown as JsonValue, 1);
const endpoint = () => ({ apiBaseUrl: '', runtimeKey: getRuntimeKey() });

afterEach(() => { vi.unstubAllGlobals(); });

test('keeps a failed save on its connection and flushes edits made during a retry before switching', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })));
  const original = getIdeWorkbenchLayoutSession();
  let fail = true;
  let finishWrite: (() => void) | undefined;
  let revision = 1;
  const invokeService = vi.fn(async (request: VarinExtensionServiceInvocationRequest) => {
    if (request.method === 'read') return initial;
    if (fail) throw new Error('Original Host rejected the layout save');
    if (revision === 1) await new Promise<void>(resolve => { finishWrite = resolve; });
    const { document } = request.args[0] as { document: JsonValue };
    return snapshot(document, ++revision);
  });
  original.setProvider(workspaceId, { id: 'layout', signature: 'layout:1', api: { invokeService } }, true);
  await vi.waitFor(() => expect(original.peek(workspaceId)?.status).toBe('ready'));
  original.patch(workspaceId, document => ({ ...document, activityVisible: false }));
  await expect(switchRuntimeEndpointSafely(endpoint())).rejects.toThrow('Original Host rejected');
  expect(getIdeWorkbenchLayoutSession()).toBe(original);
  expect(original.peek(workspaceId)).toMatchObject({ dirty: true, document: { activityVisible: false } });
  await original.discard(workspaceId);
  expect(original.peek(workspaceId)).toMatchObject({ dirty: false, document: { activityVisible: true } });

  fail = false;
  original.patch(workspaceId, document => ({ ...document, activityVisible: false }));
  const switching = switchRuntimeEndpointSafely(endpoint());
  await vi.waitFor(() => expect(finishWrite).toBeDefined());
  original.patch(workspaceId, document => ({ ...document, statusVisible: false }));
  finishWrite!();
  await switching;

  const writes = invokeService.mock.calls.map(([input]) => input).filter(input => input.method === 'write');
  expect(writes).toHaveLength(3);
  expect(writes[2]?.args[0]).toMatchObject({ expectedRevision: 2, document: { activityVisible: false, statusVisible: false } });
  expect(original.peek(workspaceId)).toBeUndefined();
  const replacement = getIdeWorkbenchLayoutSession();
  original.patch(workspaceId, document => ({ ...document, statusVisible: false }));
  expect(replacement.peek(workspaceId)).toMatchObject({ dirty: false, document: { statusVisible: true } });
});
