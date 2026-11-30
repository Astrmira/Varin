import type { ExternalItem } from '@varin/application-client';

export function externalObservedText(item: Pick<ExternalItem, 'blocks' | 'text'>) {
  let end = 0;
  const parts = [];
  for (const block of item.blocks ?? []) {
    if (block.kind === 'plan') return '';
    if (block.kind !== 'resource' || !block.textRange) continue;
    const { start, length } = block.textRange;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < end ||
        length <= 0 || start + length > item.text.length) continue;
    parts.push(item.text.slice(end, start));
    end = start + length;
  }
  return parts.length ? [...parts, item.text.slice(end)].join('') : item.text;
}
