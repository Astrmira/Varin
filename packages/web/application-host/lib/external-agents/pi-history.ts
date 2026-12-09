import { createReadStream } from 'node:fs';
import { open, readdir, realpath, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { ExternalAgentError, type ExternalItem, type ExternalNativeHistoryTurn } from '@varin/application-client';
import { selectNativeHistory, nativeListOffset, nativeUserItem, type NativeHistoryRead, type NativeSessionMetadata, type NativeSessionQuery, type NativeSessionResult } from './native-sessions.js';
import { observedBlockImages } from './observed-images.js';
import { record, text } from './transport.js';

async function* entries(filename: string, signal?: AbortSignal) {
  const file = createReadStream(filename, { encoding: 'utf8', ...(signal ? { signal } : {}) });
  const lines = createInterface({ input: file, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      signal?.throwIfAborted();
      try { yield record(JSON.parse(line)); }
      catch { /* The final line may be in the middle of a native append. */ }
    }
  } finally {
    lines.close();
    file.destroy();
  }
}

async function* sessionFiles(directory: string, signal?: AbortSignal): AsyncGenerator<string> {
  signal?.throwIfAborted();
  const files = await readdir(directory, { withFileTypes: true }).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const file of files) {
    const filename = path.join(directory, file.name);
    if (file.isDirectory()) yield* sessionFiles(filename, signal);
    else if (file.isFile() && file.name.endsWith('.jsonl')) yield filename;
  }
}

async function metadata(filename: string, updatedAt: number, signal?: AbortSignal): Promise<NativeSessionMetadata | undefined> {
  let cwd = '', title = '';
  for await (const entry of entries(filename, signal)) {
    if (!cwd) {
      cwd = entry.type === 'session' && text(entry.id) ? text(entry.cwd) : '';
      if (!path.isAbsolute(cwd)) return undefined;
    } else if (entry.type === 'session_info' && text(entry.name)) {
      title = text(entry.name);
      break;
    } else {
      const message = record(entry.message);
      if (entry.type === 'message' && message.role === 'user') {
        title = nativeUserItem('', message.content)?.text ?? '';
        break;
      }
    }
  }
  return cwd ? { nativeId: filename, cwd, updatedAt, title: title.trim() || 'Pi', state: 'unknown' } : undefined;
}

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

interface FileEntry { start: number; length: number }
interface IndexedEntry extends FileEntry { id: string; parent: string; role: string; visible: boolean }
interface IndexedTurn { nativeId: string; entries: FileEntry[]; visible: boolean }

async function* sessionLines(file: FileHandle, size: number, signal?: AbortSignal) {
  if (size === 0) return;
  const stream = file.createReadStream({ end: size - 1, autoClose: false, ...(signal ? { signal } : {}) });
  let chunks: Buffer[] = [], start = 0, length = 0;
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    signal?.throwIfAborted();
    let begin = 0, end = chunk.indexOf(0x0a);
    while (end >= 0) {
      const part = chunk.subarray(begin, end);
      chunks.push(part);
      length += part.length;
      yield { start, length, line: Buffer.concat(chunks, length) };
      start += length + 1;
      chunks = [];
      length = 0;
      begin = end + 1;
      end = chunk.indexOf(0x0a, begin);
    }
    if (begin < chunk.length) {
      const part = chunk.subarray(begin);
      chunks.push(part);
      length += part.length;
    }
  }
  if (length) yield { start, length, line: Buffer.concat(chunks, length) };
}

function parseLine(line: Buffer) {
  try { return record(JSON.parse(line.toString('utf8'))); }
  catch { return undefined; }
}

/** Only offsets and branch identities survive the scan. Projecting a page
 * reads message bodies from that page and does not retain old text or images. */
async function indexPiTurns(file: FileHandle, size: number, signal?: AbortSignal) {
  const tree = new Map<string, IndexedEntry>();
  let leaf = '';
  for await (const { start, length, line } of sessionLines(file, size, signal)) {
    const entry = parseLine(line);
    const id = text(entry?.id);
    if (!id || entry?.type === 'session') continue;
    const message = entry?.type === 'message' ? record(entry.message) : undefined;
    const role = text(message?.role);
    const visible = role === 'user' ? Boolean(nativeUserItem(id, message?.content))
      : role === 'assistant' && Array.isArray(message?.content) && message.content.map(record).some(block =>
        block.type === 'text' || block.type === 'thinking' || block.type === 'toolCall' && Boolean(text(block.id)));
    leaf = id;
    tree.set(id, { id, parent: text(entry?.parentId), role, start, length, visible });
  }
  const branch: IndexedEntry[] = [], seen = new Set<string>();
  while (leaf) {
    const entry = tree.get(leaf);
    if (!entry || seen.has(leaf)) break;
    seen.add(leaf);
    branch.push(entry);
    leaf = entry.parent;
  }
  const turns: IndexedTurn[] = [];
  let current: IndexedTurn | undefined;
  for (const entry of branch.reverse()) {
    if (!entry.role) continue;
    if (entry.role === 'user' || !current) {
      current = { nativeId: entry.id, entries: [], visible: false };
      turns.push(current);
    }
    current.entries.push({ start: entry.start, length: entry.length });
    current.visible ||= entry.visible;
  }
  return turns.filter(turn => turn.visible);
}

async function readIndexedTurn(file: FileHandle, indexed: IndexedTurn, signal?: AbortSignal) {
  // The original entry IDs remain the public anchors. All positions refer to the
  // opened file version verified by the caller.
  const turn: ExternalNativeHistoryTurn = { nativeId: indexed.nativeId, status: 'recorded', items: [] };
  const tools = new Map<string, Omit<ExternalItem, 'turnId'>>();
  for (const [index, location] of indexed.entries.entries()) {
    const bytes = Buffer.allocUnsafe(location.length);
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const result = await file.read(bytes, offset, bytes.length - offset, location.start + offset);
      if (!result.bytesRead) throw piHistoryChanged();
      offset += result.bytesRead;
    }
    const entry = parseLine(bytes);
    if (!entry || index === 0 && entry.id !== indexed.nativeId) throw piHistoryChanged();
    const id = text(entry.id), message = record(entry.message);
    if (index === 0) {
      const time = Date.parse(text(entry.timestamp));
      if (Number.isFinite(time)) turn.createdAt = time;
    }
    const content = Array.isArray(message.content) ? message.content.map(record) : [];
    if (message.role === 'user') {
      const item = nativeUserItem(id, message.content);
      if (item) turn.items.push(item);
    } else if (message.role === 'assistant') {
      for (const [index, block] of content.entries()) {
        if (block.type === 'text' || block.type === 'thinking')
          turn.items.push({ id: `${id}:${index}`, kind: block.type === 'text' ? 'assistant' : 'reasoning',
            text: text(block.text ?? block.thinking), responseId: id, complete: true });
        else if (block.type === 'toolCall' && text(block.id)) {
          const tool: Omit<ExternalItem, 'turnId'> = { id: `tool:${block.id}`, kind: 'tool', text: '',
            tool: { name: text(block.name), input: block.arguments, status: 'running' } };
          tools.set(text(block.id), tool);
          turn.items.push(tool);
        }
      }
    } else if (message.role === 'toolResult') {
      const item = tools.get(text(message.toolCallId));
      if (item?.tool) {
        const images = observedBlockImages(content);
        if (images.length) item.images = images;
        item.tool.output = message.content;
        item.tool.status = message.isError === true ? 'failed' : 'completed';
        item.complete = true;
      }
    }
  }
  return turn;
}

function piHistoryChanged() {
  return new ExternalAgentError('native_history_changed', 'The original Pi session changed while it was being read', 409);
}

/** Each program owner keeps the offsets for its most recently viewed Pi session.
 * The reader closes its file handle after every request. */
export function createPiSessionReader() {
  let indexed: { filename: string; version: string; turns: IndexedTurn[] } | undefined;
  return (root: string, namespace: string, query: NativeSessionQuery,
    canRead: (cwd: string) => Promise<boolean>, signal?: AbortSignal) =>
    queryPiSessions(root, namespace, query, canRead, async (filename, read) => {
      const file = await open(filename, 'r');
      const version = ({ dev, ino, size, mtimeMs, ctimeMs }: Awaited<ReturnType<FileHandle['stat']>>) =>
        JSON.stringify([dev, ino, size, mtimeMs, ctimeMs]);
      try {
        const details = await file.stat();
        const key = version(details);
        const index = indexed?.filename === filename && indexed.version === key ? indexed :
          { filename, version: key, turns: await indexPiTurns(file, details.size, signal) };
        const page = selectNativeHistory(index.turns, read);
        const turns: ExternalNativeHistoryTurn[] = [];
        for (const turn of page.turns) turns.push(await readIndexedTurn(file, turn, signal));
        if (version(await file.stat()) !== key) throw piHistoryChanged();
        indexed = index;
        return { ...page, turns };
      } finally {
        await file.close();
      }
    }, signal);
}

async function queryPiSessions(root: string, namespace: string, query: NativeSessionQuery,
  canRead: (cwd: string) => Promise<boolean>,
  readHistory: (filename: string, query: NativeHistoryRead) => Promise<{ turns: ExternalNativeHistoryTurn[]; nextCursor?: string | undefined }>,
  signal?: AbortSignal): Promise<NativeSessionResult> {
  if (query.action === 'fork') throw new Error('Pi native fork is unavailable');
  if (query.action === 'describe') throw new Error('Pi native operation is unavailable');
  if (query.action === 'read') {
    const canonical = path.isAbsolute(query.nativeId) && inside(root, query.nativeId) ? await realpath(query.nativeId).catch(() => '') : '';
    const details = canonical && inside(root, canonical) && path.extname(canonical) === '.jsonl' ? await stat(canonical).catch(() => undefined) : undefined;
    const session = details?.isFile() ? await metadata(canonical, details.mtimeMs, signal) : undefined;
    if (!session || session.nativeId !== query.nativeId || !await canRead(session.cwd))
      throw new ExternalAgentError('native_session_missing', 'The original Pi session is unavailable', 404);
    return { action: 'read', namespace, session, ...await readHistory(canonical, query) };
  }
  const files: { filename: string; at: number; size: number }[] = [];
  for await (const filename of sessionFiles(root, signal)) {
    const details = await stat(filename).catch(() => undefined);
    if (details?.isFile()) files.push({ filename, at: details.mtimeMs, size: details.size });
  }
  files.sort((a,b) => b.at-a.at || a.filename.localeCompare(b.filename));
  const sessions: NativeSessionMetadata[] = [];
  let offset = nativeListOffset(query.cursor);
  while (offset < files.length && (query.scan || sessions.length < 25)) {
    const file = files[offset++]!;
    const session = await metadata(file.filename, file.at, signal);
    if (session && (!query.cwd || path.relative(query.cwd, session.cwd) === '') &&
        (!query.search || session.title.toLowerCase().includes(query.search.toLowerCase())) && await canRead(session.cwd))
      sessions.push({ ...session, recordBytes: file.size });
  }
  return { action: 'list', namespace, sessions, nextCursor: offset < files.length ? String(offset) : undefined };
}
