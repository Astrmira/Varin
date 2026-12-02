import type { ThreadFamilyAPI, ThreadIdentity } from './threads.js';
import type { FamilyReadQuery } from '@varin/protocol';
import { historyParts, type ThreadContentPart } from './thread-content.js';

export interface ThreadRunReplyItem {
  itemId: string;
  anchor: string;
  parts: ThreadContentPart[];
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
      let body = item.body;
      if (item.bodyTruncated) {
        const chunks = [];
        let offset: number | undefined;
        do {
          const original = await api.item(identity, { ...scope, anchor: page.anchor, itemId: item.id,
            ...(offset === undefined ? {} : { offset }) }, signal);
          signal.throwIfAborted();
          chunks.push(original.text);
          offset = original.nextOffset ?? undefined;
        } while (offset !== undefined);
        body = JSON.parse(chunks.join(''));
      }
      const parts = historyParts(body, item.source).filter(part => part.kind === 'text' ? part.text.trim() : part.kind === 'output' ? part.output.parts.length : part.kind === 'media');
      if (!parts.length) continue;
      response = responseId;
      reply.push({ item: { itemId: item.id, anchor: page.anchor, parts }, final: item.assistantPhase === 'final_answer' });
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return finalReply();
}
