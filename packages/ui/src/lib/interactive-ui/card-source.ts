import { findNodeAtLocation, parseTree } from 'jsonc-parser';
import { conversationUiCardText, conversationUiText, type ConversationContentPart } from '@varin/application-client';

interface CardSource {
  start: number;
  end: number;
  text: string;
  raw: string;
  title?: string;
}

const sources = new WeakMap<Element, CardSource>();
const indexed = new WeakMap<object, { block: CardSource; items: CardSource[] }>();

export function bindCardSource(element: Element, source: CardSource) {
  sources.set(element, source);
}

export function renderedCardSource(element: Element | null) {
  const block = element?.closest('[data-chat-card-source]');
  const source = block && sources.get(block);
  return source && { block: block as HTMLElement, ...source };
}

/** Use JSON token offsets so identical card text still identifies the selected item. */
export function cardSources(part: Extract<ConversationContentPart, { kind: 'ui' }>) {
  if (part.node.type !== 'cards') return undefined;
  const cached = indexed.get(part);
  if (cached) return cached;
  const payloadStart = part.raw.startsWith('<varin-ui>') ? '<varin-ui>'.length : part.raw.indexOf('\n') + 1;
  const payloadEnd = part.raw.startsWith('<varin-ui>') ? part.raw.lastIndexOf('</varin-ui>') : part.raw.trimEnd().lastIndexOf('\n');
  const tree = parseTree(part.raw.slice(payloadStart, payloadEnd));
  const block = { start: part.start, end: part.end, text: conversationUiText(part.node), raw: part.raw, title: part.node.label };
  const titles = new Map<string, number>();
  for (const card of part.node.items) titles.set(card.title, (titles.get(card.title) ?? 0) + 1);
  const items = part.node.items.map((card, index) => {
    const item = tree && findNodeAtLocation(tree, ['items', index]);
    if (!item) return block;
    const local = payloadStart + item.offset, start = part.start + local;
    const title = titles.get(card.title) === 1 ? card.title : `${card.title} (${index + 1})`;
    return { start, end: start + item.length, text: conversationUiCardText(card), raw: part.raw.slice(local, local + item.length), title };
  });
  const result = { block, items };
  indexed.set(part, result);
  return result;
}
