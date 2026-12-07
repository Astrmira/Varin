import { presentExternalTool, type ExternalContentBlock, type ExternalItem, type ExternalToolCategory } from '@varin/application-client';
import { record, text } from './transport.js';
import { observedPlan } from './plan-content.js';

type Item = Omit<ExternalItem, 'turnId'>;
const toolCategories = new Map<string, ExternalToolCategory>([
  ['read', 'read'], ['search', 'search'], ['edit', 'file_change'], ['delete', 'file_change'], ['move', 'file_change'],
  ['execute', 'command'], ['fetch', 'web'],
]);

export function acpPlan(update: Record<string, unknown>) {
  return observedPlan('plan', update.entries, 'content');
}

function resourceContent(resource: Record<string, unknown>, embedded: boolean): MessageContent {
  const uri = text(resource.uri);
  if (!uri) return { text: '' };
  const label = text(resource.title) || text(resource.name);
  const value = text(resource.text), mimeType = text(resource.mimeType);
  return {
    text: embedded ? [uri, value].filter(Boolean).join('\n') : [label, uri].filter(Boolean).join('\n'),
    blocks: [{ kind: 'resource', uri, label, ...(value ? { text: value } : {}), ...(mimeType ? { mimeType } : {}) }],
  };
}

type MessageContent = Pick<Item, 'text' | 'images' | 'blocks'>;

export function acpContent(value: unknown): MessageContent {
  const content = record(value);
  if (content.type === 'text') return { text: text(content.text) };
  if (
    content.type === 'image' &&
    text(content.data) &&
    text(content.mimeType).startsWith('image/')
  )
    return {
      text: '',
      images: [{ data: text(content.data), mimeType: text(content.mimeType) }],
    };
  if (content.type === 'resource_link') return resourceContent(content, false);
  if (content.type === 'resource') return resourceContent(record(content.resource), true);
  return { text: '' };
}

export function appendAcpContent(previous: MessageContent | undefined, content: MessageContent): MessageContent {
  const images = [...(previous?.images ?? []), ...(content.images ?? [])];
  const prefix = previous?.text ?? '';
  const blocks = [...(previous?.blocks ?? []), ...(content.blocks ?? []).map(block =>
    block.kind === 'resource' ? { ...block, textRange: { start: prefix.length, length: content.text.length } } : block)];
  return { text: prefix + content.text, ...(images.length ? { images } : {}), ...(blocks.length ? { blocks } : {}) };
}

export function acpToolItem(
  update: Record<string, unknown>,
  previous?: Item,
): Item | undefined {
  const id = text(update.toolCallId);
  if (!id) return undefined;
  const blocks = Array.isArray(update.content) ? update.content : undefined;
  const rendered = blocks?.map((value): ReturnType<typeof acpContent> => {
    const block = record(value);
    if (block.type === 'content') return acpContent(block.content);
    if (block.type === 'diff' && text(block.path) && typeof block.newText === 'string')
      return { text: '', blocks: [{ kind: 'file_change', path: text(block.path), before: typeof block.oldText === 'string' ? block.oldText : null, after: block.newText }] };
    if (block.type === 'terminal' && text(block.terminalId))
      return { text: '', blocks: [{ kind: 'terminal', terminalId: text(block.terminalId) }] };
    return { text: '' };
  });
  const output = rendered
    ?.map((value) => value.blocks?.some(block => block.kind === 'resource') ? '' : value.text)
    .filter(Boolean)
    .join('\n');
  const images = rendered?.flatMap((value) =>
    'images' in value ? (value.images ?? []) : [],
  );
  const structure: ExternalContentBlock[] | undefined = rendered?.flatMap(value => value.blocks ?? []) ?? previous?.blocks;
  const locations = Array.isArray(update.locations) ? update.locations : [];
  const diff = blocks?.map(record).find((value) => value.type === 'diff');
  const path =
    text(diff?.path) || text(record(locations[0]).path) || previous?.tool?.path;
  const input = Object.hasOwn(update, 'rawInput')
    ? update.rawInput
    : previous?.tool?.input;
  const result = Object.hasOwn(update, 'rawOutput')
    ? update.rawOutput
    : (output ?? previous?.tool?.output);
  const command = text(record(input).command) || previous?.tool?.command;
  const status =
    update.status === 'completed'
      ? 'completed'
      : update.status === 'failed'
        ? 'failed'
        : update.status === 'pending' || update.status === 'in_progress'
          ? 'running'
          : (previous?.tool?.status ?? 'running');
  const category = toolCategories.get(text(update.kind)) ?? previous?.tool?.category;
  const pattern = text(record(input).pattern) || previous?.tool?.pattern;
  const url = text(record(input).url) || previous?.tool?.url;
  return presentExternalTool<Item>({
    id,
    kind: 'tool',
    text: output ?? previous?.text ?? '',
    complete: status !== 'running',
    ...(structure?.length ? { blocks: structure } : {}),
    ...(images?.length
      ? { images }
      : rendered === undefined && previous?.images
        ? { images: previous.images }
        : {}),
    tool: {
      name:
        text(update.title) ||
        previous?.tool?.name ||
        text(update.kind) ||
        'Tool',
      ...(input === undefined ? {} : { input }),
      ...(result === undefined ? {} : { output: result }),
      status,
      ...(category ? { category } : {}),
      ...(path ? { path } : {}),
      ...(command ? { command } : {}),
      ...(pattern ? { pattern } : {}),
      ...(url ? { url } : {}),
    },
  });
}
