import type { ExternalContentBlock, ExternalItem } from '@varin/application-client';
import { isTodoItemStatus, renderTodoPlan } from '@varin/protocol';
import { record, text } from './transport.js';

export function observedPlan(
  id: string, entries: unknown, field: 'step' | 'content', explanation?: unknown,
): Omit<ExternalItem, 'turnId'> | undefined {
  if (!Array.isArray(entries)) return undefined;
  const occurrences = new Map<string, number>();
  const steps: Extract<ExternalContentBlock, { kind: 'plan' }>['steps'] = [];
  for (const value of entries) {
    const entry = record(value), label = text(entry[field]);
    const status = entry.status === 'inProgress' ? 'in_progress' : entry.status;
    if (!label || !isTodoItemStatus(status)) continue;
    const nativeId = text(entry.id);
    const key = JSON.stringify(nativeId ? ['id', nativeId] : ['text', label]);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    steps.push({ id: JSON.stringify([key, occurrence]), text: label, status });
  }
  const detail = text(explanation);
  return {
    id, kind: 'plan', complete: true, text: renderTodoPlan(steps),
    blocks: [{ kind: 'plan', steps, ...(detail ? { explanation: detail } : {}) }],
  };
}
