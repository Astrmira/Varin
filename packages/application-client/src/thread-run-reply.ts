import type { ThreadFamilyAPI, ThreadIdentity } from './threads.js';
import type { FamilyItem, FamilyReadQuery } from '@varin/protocol';
import { historyParts, type ThreadContentPart } from './thread-content.js';

export interface ThreadRunReplyItem {
  itemId: string;
  anchor: string;
  parts: ThreadContentPart[];
}

async function readFamilyItemBody(api: Pick<ThreadFamilyAPI, 'item'>, identity: ThreadIdentity,
  scope: { runId?: string; anchor: string; itemId: string }, signal: AbortSignal): Promise<{ body: unknown; first: FamilyItem }> {
  const chunks: string[] = [];
  let offset: number | undefined;
  let first: FamilyItem | undefined;
  do {
    const page = await api.item(identity, { threadId: identity.threadId, branchId: identity.branchId, ...scope,
      ...(offset === undefined ? {} : { offset }) }, signal);
    signal.throwIfAborted();
    first ??= page;
    chunks.push(page.text);
    offset = page.nextOffset ?? undefined;
  } while (offset !== undefined);
  return { body: JSON.parse(chunks.join('')), first };
}

export function isDeliverableHistoryItem(item: Pick<FamilyItem, 'source' | 'kind'>): boolean {
  return item.source === 'user' || (item.source === 'assistant' || item.source === 'tool')
    && ['text', 'media', 'output', 'tool_result'].includes(item.kind ?? '');
}

/** An existing history record on its original authorized snapshot. */
export async function readThreadArtifactItem(api: Pick<ThreadFamilyAPI, 'item'>, identity: ThreadIdentity,
  scope: { runId?: string; anchor: string; itemId: string }, signal: AbortSignal): Promise<ThreadRunReplyItem> {
  const { body, first } = await readFamilyItemBody(api, identity, scope, signal);
  if (!isDeliverableHistoryItem(first)) throw new Error('Select visible text, files or media from history');
  const parts = historyParts(body, first.source!);
  if (first.source === 'user') {
    const included = new Set(parts.flatMap(part => part.kind === 'attachment' ? [part.attachment.ref] : []));
    for (const attachment of first.attachments ?? []) if (!included.has(attachment.ref)) parts.push({ kind: 'attachment', attachment });
  }
  return { itemId: scope.itemId, anchor: scope.anchor, parts };
}

/** Read the final visible response on the original Run's anchored history cut.
 * The supplied family reader owns caller authorization. Tool preambles and
 * commentary are outside the returned response. */
export async function readThreadRunReply(api: Pick<ThreadFamilyAPI, 'read' | 'item'>, identity: ThreadIdentity,
  runId: string, signal: AbortSignal): Promise<ThreadRunReplyItem[]> {
  const scope = { threadId: identity.threadId, branchId: identity.branchId, runId };
  const query: FamilyReadQuery = { kind: 'recent' };
  let cursor: string | undefined;
  let response: string | undefined;
  const reply: { item: ThreadRunReplyItem; final: boolean }[] = [];
  const finalReply = () => {
    const explicit = reply.some(part => part.final);
    return reply.filter(part => !explicit || part.final).reverse().map(part => part.item);
  };
  do {
    signal.throwIfAborted();
    const page = await api.read(identity, { ...scope, query, ...(cursor === undefined ? {} : { cursor }) }, signal);
    signal.throwIfAborted();
    for (const item of page.items.slice().reverse()) {
      if (item.runId !== runId || item.source !== 'assistant') continue;
      if (item.kind === 'tool_call') return finalReply();
      if (item.assistantPhase === 'commentary' || !['text', 'output', 'media'].includes(item.kind)) continue;
      const responseId = item.assistantResponse ?? item.id;
      if (response !== undefined && response !== responseId) return finalReply();
      const body = item.bodyTruncated
        ? (await readFamilyItemBody(api, identity, { runId, anchor: page.anchor, itemId: item.id }, signal)).body
        : item.body;
      const parts = historyParts(body, item.source).filter(part => part.kind === 'text' ? part.text.trim() : part.kind === 'output' ? part.output.parts.length : part.kind === 'media');
      if (!parts.length) continue;
      response = responseId;
      reply.push({ item: { itemId: item.id, anchor: page.anchor, parts }, final: item.assistantPhase === 'final_answer' });
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return finalReply();
}
