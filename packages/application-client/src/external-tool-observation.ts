import type { ExternalContentBlock, ExternalItem, ExternalToolCategory, ExternalToolObservation } from './external-agents.js';

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (...values: unknown[]) => values.find((value): value is string => typeof value === 'string' && value.length > 0);
const toolName = (name: string) => name.toLowerCase().replace(/[_-]/g, '');

const categories = new Map<string, ExternalToolCategory>([
  ...['read', 'readfile', 'fileread'].map(name => [name, 'read'] as const),
  ...['grep', 'glob', 'search', 'find', 'ls', 'listfiles', 'filesearch', 'filelist'].map(name => [name, 'search'] as const),
  ...['edit', 'multiedit', 'write', 'writefile', 'filewrite', 'fileedit', 'notebookedit', 'filechange', 'applypatch'].map(name => [name, 'file_change'] as const),
  ...['bash', 'commandexecution', 'execute', 'terminal', 'shell'].map(name => [name, 'command'] as const),
  ...['webfetch', 'websearch', 'web', 'fetch'].map(name => [name, 'web'] as const),
  ...['task', 'agent', 'subagent', 'collabagenttoolcall'].map(name => [name, 'agent'] as const),
]);

export function externalToolObservation(tool: ExternalToolObservation, blocks: readonly ExternalContentBlock[] = []): ExternalToolObservation {
  const input = object(tool.input);
  const change = blocks.find(block => block.kind === 'file_change' || block.kind === 'file_patch');
  const structured = change ? 'file_change' : blocks.some(block => block.kind === 'terminal' || block.kind === 'command') ? 'command' : undefined;
  const category = structured ?? tool.category ?? (tool.command ? 'command' : categories.get(toolName(tool.name)) ?? 'other');
  const command = tool.command ?? string(input.command) ??
    (Array.isArray(input.command) && input.command.every(arg => typeof arg === 'string') ? input.command.join(' ') : undefined);
  return { ...tool, category, path: tool.path ?? string(change?.path, input.file_path, input.path, input.notebook_path),
    pattern: tool.pattern ?? string(input.pattern, input.query, input.glob),
    command, url: tool.url ?? string(input.url) };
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

/** Shared by adapter publications and older Catalog rows. Inputs describe what
 * was proposed, so an overwrite with no old content has unknown removals. */
export function presentExternalTool<T extends Pick<ExternalItem, 'id' | 'tool' | 'blocks'>>(item: T): T {
  if (!item.tool) return item;
  const tool = externalToolObservation(item.tool, item.blocks);
  const input = object(tool.input), name = toolName(tool.name);
  let blocks = item.blocks;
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
    if (!changes.length && ['write', 'writefile', 'filewrite'].includes(name) && typeof content === 'string') {
      const before = string(object(tool.output).oldText);
      const created = object(tool.output).type === 'create';
      changes.push({ kind: 'file_change', path, before: before ?? null, after: content, ...(created || before !== undefined ? {} : { beforeUnknown: true }) });
    }
    if (changes.length) blocks = [...(blocks ?? []), ...changes];
  }
  if (tool.category === 'command' && !blocks?.some(block => block.kind === 'command' || block.kind === 'terminal'))
    blocks = [...(blocks ?? []), { kind: 'command', commandId: item.id }];
  return { ...item, tool, ...(blocks ? { blocks } : {}) };
}
