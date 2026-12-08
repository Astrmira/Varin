import type { ExternalContentBlock, ExternalHarness, ExternalItem, ExternalToolCategory, ExternalToolObservation } from './external-agents.js';
import { PartialJson } from './partial-json.js';

const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (...values: unknown[]) => values.find((value): value is string => typeof value === 'string' && value.length > 0);
const nativeCategories: Record<ExternalHarness, ReadonlyMap<string, ExternalToolCategory>> = {
  claude: new Map([
    ['Read', 'read'], ['Grep', 'search'], ['Glob', 'search'], ['LS', 'search'],
    ['Edit', 'file_change'], ['MultiEdit', 'file_change'], ['Write', 'file_change'], ['NotebookEdit', 'file_change'],
    ['Bash', 'command'], ['PowerShell', 'command'], ['WebFetch', 'web'], ['WebSearch', 'web'], ['Task', 'agent'], ['Agent', 'agent'],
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

function toolInput(input: unknown) {
  return typeof input === 'string' && input.trimStart().startsWith('{')
    ? object(new PartialJson().feed(input)) : object(input);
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
  return projectTool(harness, item, toolInput(item.tool?.input));
}

/** Translate a harness tool to the conversation tool vocabulary. The original
 * name and input remain evidence, including for unrecognized tools. */
export function observeConversationTool(harness: ExternalHarness, item: Pick<ExternalItem, 'blocks' | 'tool'>, cwd?: string) {
  const args = toolInput(item.tool?.input);
  const projected = projectTool(harness, item, args);
  const { tool, blocks } = projected;
  if (!tool) return;
  const relative = (path: string) => {
    const root = cwd?.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!root) return path;
    const candidate = path.replace(/\\/g, '/');
    const windows = /^[A-Za-z]:\//.test(root) || root.startsWith('//');
    const matches = (windows ? candidate.toLowerCase() : candidate).startsWith((windows ? root.toLowerCase() : root) + '/');
    return matches ? candidate.slice(root.length + 1) : path;
  };
  const path = tool.path ? relative(tool.path) : undefined;
  const evidence = { name: tool.name, input: tool.input, output: tool.output, kind: tool.nativeKind, locations: tool.locations };
  const output = externalToolText(tool.output);
  const files = blocks?.filter(block => block.kind === 'file_patch' || block.kind === 'file_change');
  const command = blocks?.find(block => block.kind === 'command');
  const shape = (name: string, input: Record<string, unknown>, result: Record<string, unknown> = {}) =>
    ({ name, input, result: { ...result, observation: evidence }, text: output, blocks });
  if (harness === 'codex' && tool.name === 'mcpToolCall' && typeof args.server === 'string' && typeof args.tool === 'string') {
    const payload = object(tool.output);
    return shape('mcp__' + args.server + '__' + args.tool, { ...object(args.arguments), server: args.server, tool: args.tool }, {
      structuredContent: payload.structuredContent,
      isError: payload.isError,
    });
  }
  switch (tool.category) {
    case 'read': return shape('file_read', { path }, { path });
    case 'search': {
      const listing = tool.name === 'LS' || tool.name === 'ls';
      const records = tool.locations?.map(location => ({ path: relative(location.path), data: { line: location.line } }));
      return shape(listing ? 'file_list' : 'file_search', { query: tool.pattern, paths: path ? [path] : [] }, records ? { records } : {});
    }
    case 'file_change': {
      const write = tool.name === 'Write' || tool.name === 'write';
      const changes = files?.map(file => ({ ...file, path: relative(file.path),
        ...(file.kind === 'file_patch' && file.previousPath ? { previousPath: relative(file.previousPath) } : {}) }));
      return shape(write ? 'file_write' : 'file_edit', { path, ...(write && typeof (args.content ?? args.text) === 'string'
        ? { content: args.content ?? args.text } : {}) },
      { path, ...(changes?.length ? { fileDiffs: changes } : {}) });
    }
    case 'command': {
      // Codex supplies the parsed command separately from the platform launch
      // string, which can include a quoted executable and escaped arguments.
      const actions = harness === 'codex' && Array.isArray(args.commandActions)
        ? args.commandActions.map(action => string(object(action).command)).filter(Boolean) : [];
      const shell = actions.length ? [...new Set(actions)].join('\n') : tool.command;
      return shape('process_spawn', { command: shell }, {
      ...(command?.exitCode === undefined ? {} : { snapshot: { status: 'exited', exitCode: command.exitCode } }),
      ...(output ? { chunks: [{ text: output }] } : {}),
      });
    }
    case 'web': return shape(tool.url ? 'webfetch' : 'websearch', tool.url ? { url: tool.url } : { query: tool.pattern });
    // A harness's subagent is an observation. It has no Varin delegation Operation.
    default: return shape(tool.name ? `harness.${tool.name}` : 'harness.tool', { input: tool.input ?? null });
  }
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
