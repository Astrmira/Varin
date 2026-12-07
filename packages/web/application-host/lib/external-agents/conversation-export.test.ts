import { expect, it, vi } from 'vitest';
import { exportExternalConversation } from './conversation-export.js';
import type { ExternalAgentsService } from './service.js';
import type { ExternalItem } from '@varin/application-client';

it('exports the selected cut in chronological order with original attachment bytes', async () => {
  const message = (id: string, kind: ExternalItem['kind']): ExternalItem => ({ id, kind, turnId: 'original-turn', text: id });
  const attachment = { ref: 'attachment:original', filename: 'result.txt', mimeType: 'text/plain', byteLength: 4 };
  const older = [message('outside', 'user'), { ...message('first', 'user'), attachments: [attachment] }, message('tool', 'tool')];
  const recent = [message('last', 'assistant'), message('newer', 'assistant')];
  const read = vi.fn(async (_id: string, cursor?: number) => cursor ? { items: older } : { items: recent, previous: 41 });
  const readAttachment = vi.fn(async () => ({ attachment, stream: (async function* () { yield Buffer.from('ok'); yield Buffer.from('\r\n'); })() }));
  const download = exportExternalConversation({ read, readAttachment } as unknown as Pick<ExternalAgentsService, 'read' | 'readAttachment'>, {
    id: 'external:source', headId: 'last', firstItemId: 'first', format: 'json', includeTools: false, includeAttachments: true,
  }, new AbortController().signal);
  const chunks: Uint8Array[] = [];
  for await (const chunk of download) chunks.push(chunk);
  const { selection, messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  expect(selection).toMatchObject({ externalConversationId: 'external:source', headId: 'last' });
  expect(messages.map((item: { id: string }) => item.id)).toEqual(['first', 'last']);
  expect(messages[0].attachments).toEqual([{ filename: 'result.txt', mimeType: 'text/plain', dataBase64: 'b2sNCg==' }]);
  expect(readAttachment).toHaveBeenCalledExactlyOnceWith('external:source', 'attachment:original', expect.any(AbortSignal));
});

it('projects legacy tool items from original arguments when exporting', async () => {
  const items: ExternalItem[] = [
    { id: 'edit', turnId: 'turn', kind: 'tool', text: '', tool: { name: 'Edit', status: 'completed',
      input: { file_path: 'actual.ts', old_string: 'before', new_string: 'after' } },
    blocks: [{ kind: 'file_change', path: 'stale.ts', before: 'stale', after: 'stale' }] },
    { id: 'cmd', turnId: 'turn', kind: 'tool', text: '', tool: { name: 'Bash', status: 'completed', input: { command: 'echo OK' } },
      blocks: [{ kind: 'command', commandId: 'cmd' }] },
  ];
  const read = vi.fn(async () => ({ items, conversation: { harness: 'claude' } }));
  const service = { read, readAttachment: vi.fn() } as unknown as Pick<ExternalAgentsService, 'read' | 'readAttachment'>;
  const chunks: Uint8Array[] = [];
  for await (const chunk of exportExternalConversation(service, { id: 'external:source', headId: 'cmd', format: 'json',
    includeTools: true, includeAttachments: false }, new AbortController().signal)) chunks.push(chunk);
  const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  expect(messages[0].blocks).toEqual([{ kind: 'file_change', path: 'actual.ts', before: 'before', after: 'after' }]);
  expect(messages[1].details).toMatchObject({ category: 'command', command: 'echo OK' });
  expect(messages[1].blocks).toEqual([]);
  expect(items[0]?.blocks?.[0]).toMatchObject({ path: 'stale.ts' });
});
