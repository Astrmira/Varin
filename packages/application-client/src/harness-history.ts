import { renderTodoPlan } from '@varin/protocol';
import type { ThreadHistoryItem, ThreadRunUsage } from './threads.js';
import type { ExternalHarness, ExternalItem, ExternalTurn } from './external-agents.js';
import { observeConversationTool } from './external-tool-observation.js';

export function harnessReplyText(item: Pick<ExternalItem, 'text' | 'blocks'>): string {
  if (item.blocks?.some(block => block.kind === 'plan')) return '';
  let end = 0;
  const chunks: string[] = [];
  for (const block of item.blocks ?? []) {
    if (block.kind !== 'resource' || !block.textRange) continue;
    const { start, length } = block.textRange;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < end || length <= 0 || start + length > item.text.length) continue;
    chunks.push(item.text.slice(end, start));
    end = start + length;
  }
  return [...chunks, item.text.slice(end)].join('');
}

export function harnessRunState(turn: ExternalTurn): ThreadRunUsage['outcome'] {
  if (turn.status === 'completed' || turn.status === 'failed' || turn.status === 'cancelled') return turn.status;
  return turn.status === 'interrupted' ? 'failed' : undefined;
}

export function harnessModelPresentation(turn?: ExternalTurn): ThreadHistoryItem['modelRequest'] {
  if (!turn) return;
  const usage = turn.usage;
  const input = usage?.input;
  const completeInputTokens = input === undefined ? undefined
    : input + (usage?.inputIncludesCache === false ? (usage.cachedInput ?? 0) + (usage.cacheCreated ?? 0) : 0);
  return {
    requestId: turn.id, providerFamily: '', modelId: turn.execution?.model ?? '',
    ...(turn.execution?.modelName ? { modelDisplayName: turn.execution.modelName } : {}),
    ...(turn.execution?.thinking ? { thinkingLevel: turn.execution.thinking } : {}),
    ...(completeInputTokens === undefined ? {} : { completeInputTokens }),
    usage: {
      measurement: usage ? 'actual' : 'missing', inputTokens: input ?? null, outputTokens: usage?.output ?? null,
      cachedInputTokens: usage?.cachedInput ?? null, cacheWriteTokens: usage?.cacheCreated ?? null,
    },
    generation: {
      startedAtMs: turn.createdAt, elapsedMs: Math.max(0, turn.updatedAt - turn.createdAt), finished: harnessRunState(turn) !== undefined,
      firstOutputMs: null, lastOutputMs: null, outputTokens: usage?.output ?? 0, measurement: 'missing',
      recentMs: 0, recentTokens: 0,
    },
  };
}

/** Pure conversion from harness evidence to the normal HistoryItem content.
 * The caller supplies lineage and keeps original item IDs for attachment lookup. */
export function observeHarnessItem(harness: ExternalHarness, item: ExternalItem, turn?: ExternalTurn, cwd?: string) {
  const text = harnessReplyText(item);
  const modelRequest = harnessModelPresentation(turn);
  const envelope = (content: unknown) => ({ id: item.id, content,
    ...(item.phase ? { opaque: { value: { phase: item.phase } } } : {}) });
  const tool = observeConversationTool(harness, item, cwd);
  const plan = item.blocks?.find(block => block.kind === 'plan');
  if (tool || plan || item.kind === 'plan') {
    const call = { call_id: item.id, name: tool?.name ?? 'todo',
      arguments: tool?.input ?? { action: 'update', ...(plan ? { items: plan.steps } : {}), explanation: plan?.explanation ?? text } };
    const result = tool?.result ?? { plan: { content: plan ? renderTodoPlan(plan.steps) : text } };
    return { modelRequest, tool: { call, result, status: item.tool?.status ?? 'completed', text: tool?.text || plan?.explanation || text },
      content: envelope({ kind: 'tool_call', call }), source: 'assistant' as const };
  }
  if (item.kind === 'user' && !item.senderThreadId) return { content: {
    text: item.text, contentReferences: item.contentReferences, contentReferenceOccurrences: item.contentReferenceOccurrences,
    attachmentImageReferences: item.attachmentImageReferences,
  }, source: 'user' as const };
  const source: ThreadHistoryItem['source'] = item.senderThreadId ? 'agent' : item.kind === 'notice' ? 'environment' : 'assistant';
  if (source === 'assistant' && !text.trim() && (item.images?.length || item.attachments?.length || item.blocks?.length))
    return { modelRequest, source, content: envelope({ kind: 'media' }) };
  const content = { ...envelope({ kind: item.kind === 'reasoning' ? 'reasoning_summary' : 'text', text }),
    ...(item.senderThreadId ? { provenance: { thread_id: item.senderThreadId } } : {}) };
  return { modelRequest, content, source };
}

type HarnessMedia = { media_type: string; data_base64: string };
export type HarnessHistoryEntry =
  | { kind: 'user'; item_id: string; input: Record<string, unknown> }
  | { kind: 'assistant'; item_id: string; text: string; phase?: ExternalItem['phase']; media: HarnessMedia[]; attachments?: ExternalItem['attachments'] }
  | { kind: 'reasoning'; item_id: string; text: string }
  | { kind: 'notice'; text: string }
  | { kind: 'tool'; name: string; call_id: string; arguments: Record<string, unknown>; result: Record<string, unknown>;
      outcome: 'succeeded' | 'failed' | 'indeterminate'; text: string; media: HarnessMedia[]; attachments?: ExternalItem['attachments'] };

/** The native history writer receives normalized facts and admits media into
 * the same object store used by a Varin turn. */
export function harnessHistoryEntry(harness: ExternalHarness, item: Omit<ExternalItem, 'turnId'>, cwd: string): HarnessHistoryEntry {
  const observed = observeHarnessItem(harness, { ...item, turnId: '' }, undefined, cwd);
  const media = (item.images ?? []).map(image => ({ media_type: image.mimeType, data_base64: image.data }));
  const files = item.attachments?.length ? { attachments: item.attachments } : {};
  if (observed.tool) {
    const { call, result, status, text } = observed.tool;
    return { kind: 'tool', name: call.name, call_id: call.call_id, arguments: call.arguments, result, text, media, ...files,
      outcome: status === 'completed' ? 'succeeded' : status === 'failed' ? 'failed' : 'indeterminate' };
  }
  if (observed.source === 'user') {
    return { kind: 'user', item_id: item.id, input: {
      ...observed.content, ...(media.length ? { attachments: media } : {}),
      ...(item.attachments?.length ? { fileAttachments: item.attachments } : {}),
    } };
  }
  const text = harnessReplyText(item);
  if (item.kind === 'reasoning') return { kind: 'reasoning', item_id: item.id, text };
  if (observed.source !== 'assistant') return { kind: 'notice', text };
  return { kind: 'assistant', item_id: item.id, text, phase: item.phase, media, ...files };
}
