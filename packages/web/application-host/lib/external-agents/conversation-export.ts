import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { presentExternalTool, type ExternalExportSelection, type ExternalItem } from '@varin/application-client';
import { base64 } from '../kernel/thread-export.js';
import type { ExternalAgentsService } from './service.js';

export async function* exportExternalConversation(
  service: Pick<ExternalAgentsService, 'read' | 'readAttachment'>, selection: ExternalExportSelection, signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  if (!['json', 'markdown'].includes(selection.format) ||
      typeof selection.includeTools !== 'boolean' || typeof selection.includeAttachments !== 'boolean' ||
      (selection.headId !== null && (typeof selection.headId !== 'string' || !selection.headId)) ||
      [selection.firstItemId, selection.lastItemId].some(value => value !== undefined && (typeof value !== 'string' || !value))) {
    throw new Error('Choose an original external history cut and export format');
  }
  const { id, format, headId, firstItemId, lastItemId, includeTools, includeAttachments } = selection;
  const directory = await mkdtemp(path.join(tmpdir(), 'varin-external-export-'));
  const spool = await open(path.join(directory, 'history'), 'w+', 0o600).catch(async error => {
    await rm(directory, { recursive: true, force: true });
    throw error;
  });
  const pages: Array<[offset: number, size: number]> = [];
  let offset = 0, before: number | undefined, hasHead = !headId, hasLast = !lastItemId, hasFirst = !firstItemId;
  try {
    if (headId) do {
      signal.throwIfAborted();
      const page = await service.read(id, before, signal);
      const rows: ExternalItem[] = [];
      for (const item of [...page.items].reverse()) {
        if (!hasHead) { if (item.id !== headId) continue; hasHead = true; }
        if (!hasLast) { if (item.id !== lastItemId) continue; hasLast = true; }
        if (item.kind !== 'tool') rows.unshift(item);
        else if (includeTools) rows.unshift(presentExternalTool(page.conversation.harness, item));
        if (item.id === firstItemId) { hasFirst = true; break; }
      }
      if (rows.length) {
        const bytes = Buffer.from(JSON.stringify(rows));
        await spool.writeFile(bytes);
        pages.push([offset, bytes.byteLength]); offset += bytes.byteLength;
      }
      if (firstItemId && hasFirst) break;
      if (page.previous && page.previous === before) throw new Error('The original history page did not advance');
      before = page.previous ?? undefined;
    } while (before);
    if (!hasHead || !hasFirst || !hasLast) throw new Error('The selected messages are outside this conversation cut');
    const json = format === 'json';
    let first = true;
    yield Buffer.from(json ? `{"version":2,"selection":${JSON.stringify({ externalConversationId: id, headId, firstItemId, lastItemId })},"messages":[` : '# Conversation\n\n');
    for (const [position, size] of pages.reverse()) {
      signal.throwIfAborted();
      const bytes = Buffer.alloc(size);
      let read = 0;
      while (read < size) {
        const { bytesRead } = await spool.read(bytes, read, size - read, position + read);
        if (!bytesRead) throw new Error('The retained export page is incomplete');
        read += bytesRead;
      }
      for (const item of JSON.parse(bytes.toString('utf8')) as ExternalItem[]) {
        signal.throwIfAborted();
        const details = includeTools ? item.tool : undefined;
        if (json) yield Buffer.from((first ? '' : ',') + JSON.stringify({
          id: item.id, turnId: item.turnId, source: item.kind, text: item.text,
          ...(details ? { details, blocks: item.blocks } : {}),
        }).slice(0, -1) + ',"attachments":[');
        else {
          yield Buffer.from(`## ${item.kind}\n\n${item.text}\n\n`);
          if (details) {
            const contents = JSON.stringify({ ...details, ...(item.blocks?.length ? { blocks: item.blocks } : {}) }, null, 2);
            let fenceLength = 3;
            for (const match of contents.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
            const fence = '`'.repeat(fenceLength);
            yield Buffer.from(`${fence}json\n${contents}\n${fence}\n\n`);
          }
        }
        first = false;
        let attachmentIndex = 0;
        for (const attachment of [
          ...(item.attachments ?? []).map(file => ({ filename: file.filename, mimeType: file.mimeType, ref: file.ref })),
          ...(item.images ?? []).map((image, index) => ({ filename: 'image-' + (index + 1), mimeType: image.mimeType, data: image.data })),
        ]) {
          const { filename, mimeType } = attachment;
          const type = mimeType.replace(/[^a-z0-9.+/-]/gi, '');
          const label = filename.replace(/[\\\[\]]/g, value => '\\' + value);
          if (json) yield Buffer.from((attachmentIndex++ ? ',' : '') + JSON.stringify({ filename, mimeType }).slice(0, -1) + (includeAttachments ? ',"dataBase64":"' : '}'));
          else yield Buffer.from(includeAttachments ? `[${label}](data:${type};base64,` : `Attachment: ${filename}\n\n`);
          if (includeAttachments) {
            if ('data' in attachment) yield Buffer.from(attachment.data);
            else {
              const file = await service.readAttachment(id, attachment.ref, signal);
              for await (const chunk of base64(file.stream)) yield Buffer.from(chunk);
            }
            yield Buffer.from(json ? '"}' : ')\n\n');
          }
        }
        if (json) yield Buffer.from(']}');
      }
    }
    if (json) yield Buffer.from(']}\n');
  } finally {
    try { await spool.close(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}
