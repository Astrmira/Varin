import type { ExternalContentBlock, ExternalHarness, ExternalItem, ExternalToolCategory, ExternalToolObservation } from './external-agents.js';
import { PartialJson } from './partial-json.js';

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (...values: unknown[]) => values.find((value): value is string => typeof value === 'string' && value.length > 0);
const nativeCategories: Record<ExternalHarness, ReadonlyMap<string, ExternalToolCategory>> = {
  claude: new Map([
    ['Read', 'read'], ['Grep', 'search'], ['Glob', 'search'], ['LS', 'search'],
    ['Edit', 'file_change'], ['MultiEdit', 'file_change'], ['Write', 'file_change'], ['NotebookEdit', 'file_change'],
    ['Bash', 'command'], ['WebFetch', 'web'], ['WebSearch', 'web'], ['Task', 'agent'], ['Agent', 'agent'],
  ]),
  pi: new Map([
    ['read', 'read'], ['grep', 'search'], ['find', 'search'], ['ls', 'search'], ['edit', 'file_change'],
    ['write', 'file_change'], ['bash', 'command'],
  ]),
  codex: new Map([
    ['fileChange', 'file_change'], ['commandExecution', 'command'], ['webSearch', 'web'], ['collabAgentToolCall', 'agent'],
  ]),
  acp: new Map([
    ['read', 'read'], ['search', 'search'], ['edit', 'file_change'], ['delete', 'file_change'], ['move', 'file_change'],
    ['execute', 'command'], ['fetch', 'web'],
  ]),
};

function toolInput(input: unknown, previous?: { raw: string; parser: PartialJson }) {
  if (typeof input !== 'string' || !input.trimStart().startsWith('{')) return { input: object(input) };
  const reusable = previous && input.startsWith(previous.raw) ? previous : undefined;
  const parser = reusable?.parser ?? new PartialJson();
  const offset = reusable?.raw.length ?? 0;
  return { input: object(parser.feed(input.slice(offset))), continuation: { raw: input, parser } };
}

function externalToolObservation(harness: ExternalHarness, tool: ExternalToolObservation, input: Record<string, unknown>,
  blocks: readonly ExternalContentBlock[] = []): ExternalToolObservation {
  const change = blocks.find(block => block.kind === 'file_change' || block.kind === 'file_patch');
  const structured = change ? 'file_change' : blocks.some(block => block.kind === 'terminal' || block.kind === 'command') ? 'command' : undefined;
  const category = structured ?? (harness === 'acp' && !tool.nativeKind ? tool.category
    : nativeCategories[harness].get(harness === 'acp' ? tool.nativeKind! : tool.name)) ?? (tool.command ? 'command' : 'other');
  const inputCommand = string(input.command) ??
    (Array.isArray(input.command) && input.command.every(arg => typeof arg === 'string') ? input.command.join(' ') : undefined);
  return { ...tool, category, path: string(change?.path, tool.locations?.[0]?.path, input.file_path, input.path, input.notebook_path, tool.path),
    pattern: string(input.pattern, input.query, input.glob, tool.pattern),
    command: harness === 'codex' ? tool.command ?? inputCommand : inputCommand ?? tool.command,
    url: string(input.url, tool.url) };
}

/** Tool output can be text or the standard text blocks carried by the harness. */
export function externalToolText(value: unknown): string {
  if (typeof value === 'string') return value;
  const entries = Array.isArray(value) ? value : object(value).content;
  if (Array.isArray(entries)) return entries.flatMap(entry => {
    const block = object(entry);
    return block.type === 'text' && typeof block.text === 'string' ? [block.text] : [];
  }).join('\n');
  const result = object(value);
  const streams = [result.stdout, result.stderr].filter((stream): stream is string => typeof stream === 'string' && stream.length > 0);
  return streams.length ? streams.join('\n') : string(result.output, result.text) ?? '';
}

/** Read projection shared by timeline, export and approval. Inputs describe what
 * was proposed, so an overwrite with no old content has unknown removals. */
export function presentExternalTool<T extends Pick<ExternalItem, 'tool' | 'blocks'>>(harness: ExternalHarness, item: T): T {
  return projectTool(harness, item, toolInput(item.tool?.input).input);
}

/** Retain the parser only while an observed item is streaming. Stable rows
 * reuse their projection across unrelated live deltas and virtual mounts. */
export function createExternalToolProjector(harness: ExternalHarness) {
  const rendered = new WeakMap<ExternalItem, ExternalItem>();
  const streaming = new Map<string, { raw: string; parser: PartialJson }>();
  return (item: ExternalItem) => {
    if (!item.tool) return item;
    const cached = rendered.get(item);
    if (cached) return cached;
    const { input, continuation } = toolInput(item.tool.input, streaming.get(item.id));
    if (continuation && item.tool.status === 'running') streaming.set(item.id, continuation);
    else streaming.delete(item.id);
    const result = projectTool(harness, item, input);
    rendered.set(item, result);
    return result;
  };
}

function projectTool<T extends Pick<ExternalItem, 'tool' | 'blocks'>>(harness: ExternalHarness, item: T, input: Record<string, unknown>): T {
  if (!item.tool) return item;
  // Older Claude/Pi publications persisted inferred blocks. Those protocols
  // supply the inputs and output, so project their changes from that evidence.
  let blocks = item.blocks?.filter(block => (harness === 'codex' || block.kind !== 'command') &&
    ((harness !== 'claude' && harness !== 'pi') || block.kind !== 'file_change'));
  const tool = externalToolObservation(harness, item.tool, input, blocks);
  if (tool.path && tool.category === 'file_change' && !blocks?.some(block => block.kind === 'file_change' || block.kind === 'file_patch')) {
    const path = tool.path;
    const edits = Array.isArray(input.edits) ? input.edits.map(object) : [input];
    const changes: ExternalContentBlock[] = edits.flatMap(edit => {
      const before = edit.old_string ?? edit.oldText;
      const after = edit.new_string ?? edit.newText;
      return typeof before === 'string' && typeof after === 'string'
        ? [{ kind: 'file_change' as const, path, before, after }] : [];
    });
    const content = input.content ?? input.text;
    if (!changes.length && (harness === 'claude' && tool.name === 'Write' || harness === 'pi' && tool.name === 'write') && typeof content === 'string') {
      const before = string(object(tool.output).oldText);
      const created = object(tool.output).type === 'create';
      changes.push({ kind: 'file_change', path, before: before ?? null, after: content, ...(created || before !== undefined ? {} : { beforeUnknown: true }) });
    }
    if (changes.length) blocks = [...(blocks ?? []), ...changes];
  }
  return { ...item, tool, ...(blocks ? { blocks } : {}) };
}
