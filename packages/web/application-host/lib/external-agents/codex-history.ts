import path from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { ExternalAgentError, type ExternalContentBlock, type ExternalItem, type ExternalNativeActivity, type ExternalNativeHistoryTurn } from '@varin/application-client';
import { HarnessProtocolError, clientInfo, record, text, type HarnessTransport, type RecordValue } from './transport.js';
import { nativePages, selectNativeHistory, type NativeHistoryPage, type NativeSessionMetadata, type NativeSessionQuery, type NativeSessionResult } from './native-sessions.js';
import { observedDataImage, readObservedImage } from './observed-images.js';
import { readCodexConfigurationOptions } from './codex-options.js';

type HistoryItem = Omit<ExternalItem, 'turnId'>;

export async function queryCodexSessions(
  peer: HarnessTransport, namespace: string, query: NativeSessionQuery,
  canRead: (cwd: string) => Promise<boolean>, signal?: AbortSignal, progress?: (fraction: number) => Promise<void>, store?: string,
  publishPage?: NativeHistoryPage,
): Promise<NativeSessionResult> {
  if (query.action === 'list') {
    const page = await listCodexSessions(peer, query, signal);
    const sessions = await Promise.all(page.sessions.map(async ({ session, rollout }) => {
      if (!await canRead(session.cwd)) return [];
      const recordBytes = query.scan && store ? await codexRecordBytes(rollout, store) : undefined;
      return [{ ...session, ...(recordBytes === undefined ? {} : { recordBytes }) }];
    }));
    return { action: 'list', namespace, nextCursor: page.nextCursor, sessions: sessions.flat() };
  }
  const session = await readCodexSession(peer, query.nativeId, signal);
  if (!await canRead(session.cwd))
    throw new ExternalAgentError('native_session_missing', 'The original Codex session is unavailable', 404);
  if (query.action === 'describe') return { action: 'describe', namespace, session,
    ...(query.includeOptions ? { capabilities: await readCodexConfigurationOptions(peer, session.cwd, signal) } : {}) };
  if (query.action === 'fork') {
    if (session.state === 'active') throw new ExternalAgentError('native_session_busy', 'Stop the original Codex execution before copying it', 409);
    let observed: NativeSessionMetadata | undefined;
    const stop = peer.onMessage(message => {
      if (message.method !== 'thread/started') return;
      const thread = record(record(message.params).thread);
      if (thread.forkedFromId === query.nativeId) observed = codexSession(thread);
    });
    try {
      const reply = await peer.request('thread/fork', {
        threadId: query.nativeId, excludeTurns: true,
        ...(query.checkpoint ? { lastTurnId: query.checkpoint } : {}),
      }, { signal }).catch(error => {
        if (observed) return { thread: { id: observed.nativeId, cwd: observed.cwd, name: observed.title } };
        if (error instanceof HarnessProtocolError && [-32601, -32602].some(code => error.code === code))
          throw new ExternalAgentError('native_fork_unsupported', error.message, 409);
        throw error;
      });
      const fork = codexSession(record(reply.thread));
      if (!fork || fork.nativeId === session.nativeId || !await canRead(fork.cwd))
        throw new Error('Codex did not confirm the copied native session');
      return { action: 'fork', namespace, session: fork };
    } finally { stop(); }
  }
  const metadata = { action: 'read' as const, namespace, session };
  if (query.editBoundary !== undefined)
    return { ...metadata, turns: await readCodexEditHistory(peer, query.nativeId, query.editBoundary, signal,
      filename => readObservedImage(filename, canRead, signal)) };
  if (publishPage && session.state === 'active') return { ...metadata, turns: [] };
  // App Server returns complete turns. Keep the full-history response small
  // enough to release each batch before requesting the next one.
  const read = (cursor?: string) => readCodexHistory(peer, query.nativeId, cursor, signal,
    filename => readObservedImage(filename, canRead, signal), query.complete ? 8 : 20);
  if (!query.complete) return { action: 'read', namespace, session, ...await read(query.cursor) };
  const pages: ExternalNativeHistoryTurn[][] = [];
  const start = session.createdAt, end = session.updatedAt;
  let fraction = 0;
  for await (const page of nativePages(undefined, read, signal)) {
    const anchor = query.through === undefined ? -1 : page.turns.findIndex(turn => turn.nativeId === query.through);
    if (publishPage) await publishPage({ ...metadata, turns: anchor > 0 ? page.turns.slice(anchor) : page.turns });
    else pages.push(page.turns);
    if (progress && page.nextCursor && start !== undefined && end !== undefined && end > start) {
      const oldest = page.turns.reduce((minimum, turn) => Math.min(minimum, turn.createdAt ?? Infinity), Infinity);
      const next = Math.min(.99, (end - oldest) / (end - start));
      if (next > fraction) { fraction = next; await progress(next); }
    }
    if (anchor !== -1) break;
  }
  return { ...metadata, ...selectNativeHistory(pages.reverse().flat(), query) };
}


export async function initializeCodex(peer: HarnessTransport, signal?: AbortSignal) {
  await peer.request('initialize', { clientInfo, capabilities: { experimentalApi: true } }, { signal });
  await peer.send({ jsonrpc: '2.0', method: 'initialized' });
}

function fileChanges(content: unknown): ExternalContentBlock[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((value): ExternalContentBlock[] => {
    const raw = record(value), kind = record(raw.kind), path = text(raw.path);
    if (!path || typeof raw.diff !== 'string') return [];
    if (kind.type === 'add') return [{ kind: 'file_change', path, before: null, after: raw.diff }];
    if (kind.type === 'delete') return [{ kind: 'file_change', path, before: raw.diff, after: null }];
    if (kind.type !== 'update') return [];
    const moved = text(kind.move_path ?? kind.movePath);
    return [{ kind: 'file_patch', path: moved || path, patch: raw.diff, ...(moved ? { previousPath: path } : {}) }];
  });
}

const childStates: Record<string, ExternalNativeActivity['state']> = {
  pendingInit: 'starting', running: 'running', completed: 'completed',
  errored: 'failed', interrupted: 'cancelled', shutdown: 'idle', notFound: 'unknown',
};

export function codexChildActivity(item: RecordValue): ExternalNativeActivity[] {
  if (item.type !== 'collabAgentToolCall') return [];
  const parentId = text(item.senderThreadId);
  if (!parentId) return [];
  const states = record(item.agentsStates);
  const ids = new Set([...Object.keys(states), ...(Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.map(text) : [])]);
  return [...ids].filter(id => id && id !== parentId).map(id => {
    const observed = record(states[id]), summary = text(observed.message);
    const nativeState = text(observed.status);
    return { id, parentId, kind: 'agent', state: Object.hasOwn(childStates, nativeState) ? childStates[nativeState]! : 'unknown',
      ...(summary ? { summary } : {}) };
  });
}

export function codexObservedItem(raw: RecordValue, complete: boolean, previous?: HistoryItem): HistoryItem | undefined {
  const id = text(raw.id);
  if (!id) return undefined;
  const type = text(raw.type);
  if (type === 'agentMessage' || type === 'plan') return {
    id, kind: type === 'plan' ? 'plan' : 'assistant', responseId: id,
    ...(raw.phase === 'commentary' || raw.phase === 'final_answer' ? { phase: raw.phase } : {}),
    text: typeof raw.text === 'string' ? raw.text : previous?.text ?? '',
    complete,
  };
  if (type === 'reasoning') return {
    id, kind: 'reasoning', complete,
    text: (Array.isArray(raw.summary) ? raw.summary : []).map(value =>
      typeof value === 'string' ? value : text(record(value).text)).join('\n') || previous?.text || '',
  };
  const blocks = type === 'fileChange' ? fileChanges(raw.changes) : [];
  if (type === 'commandExecution') blocks.push({
    kind: 'command', commandId: id,
    ...(typeof raw.exitCode === 'number' && Number.isSafeInteger(raw.exitCode) ? { exitCode: raw.exitCode } : {}),
  });
  const activity = codexChildActivity(raw);
  if (activity.length) blocks.push({ kind: 'activity', entries: activity });
  const { changes, ...metadata } = raw;
  const structured = Array.isArray(changes) && blocks.length > 0 && blocks.length === changes.length;
  return {
    id, kind: 'tool', text: '', complete,
    ...(blocks.length ? { blocks } : {}),
    tool: {
      name: type,
      input: structured ? metadata : raw,
      output: raw.aggregatedOutput ?? raw.result ?? (structured ? undefined : changes) ?? previous?.tool?.output,
      command: text(raw.command) || undefined,
      status: raw.status === 'failed' || raw.status === 'declined' ? 'failed' : complete ? 'completed' : 'running',
    },
  };
}

function milliseconds(value: unknown) {
  return typeof value === 'number' && Number.isFinite(new Date(value * 1000).getTime()) && value >= 0
    ? Math.trunc(value * 1000) : undefined;
}

function codexSession(raw: RecordValue): NativeSessionMetadata | undefined {
  const nativeId = text(raw.id), cwd = text(raw.cwd), status = record(raw.status).type;
  if (!nativeId || !cwd || raw.ephemeral === true) return undefined;
  return {
    nativeId, cwd, title: text(raw.name).trim() || text(raw.preview).trim() || 'Codex',
    updatedAt: milliseconds(raw.updatedAt),
    createdAt: milliseconds(raw.createdAt),
    state: status === 'active' ? 'active' : status === 'idle' ? 'idle' : 'unknown',
    forkAtTurn: true,
  };
}

async function listCodexSessions(
  peer: HarnessTransport, query: { cursor?: string; cwd?: string; search?: string }, signal?: AbortSignal,
) {
  const page = await peer.request('thread/list', {
    cursor: query.cursor, cwd: query.cwd, searchTerm: query.search,
    sortKey: 'updated_at', sortDirection: 'desc', sourceKinds: ['cli', 'vscode', 'appServer', 'exec'],
    modelProviders: [], limit: 25,
  }, { signal });
  if (!Array.isArray(page.data)) throw new Error('Codex returned an invalid session list');
  return { sessions: page.data.map(record).flatMap(value => {
    const session = codexSession(value);
    return session ? [{ session, rollout: text(value.path) }] : [];
  }), nextCursor: text(page.nextCursor) || undefined };
}

async function codexRecordBytes(filename: string, store: string) {
  if (!path.isAbsolute(filename)) return undefined;
  const canonical = await realpath(filename).catch(() => undefined);
  if (!canonical || path.extname(canonical) !== '.jsonl') return undefined;
  const relative = path.relative(store, canonical);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return undefined;
  const details = await stat(canonical).catch(() => undefined);
  return details?.isFile() ? details.size : undefined;
}

export async function readCodexSession(peer: HarnessTransport, nativeId: string, signal?: AbortSignal) {
  const response = await peer.request('thread/read', { threadId: nativeId, includeTurns: false }, { signal });
  const summary = codexSession(record(response.thread));
  if (!summary || summary.nativeId !== nativeId)
    throw new ExternalAgentError('native_session_missing', 'The original Codex session is unavailable', 404);
  return summary;
}

type ReadLocalImage = (filename: string) => ReturnType<typeof readObservedImage>;

function desktopImageRequest(body: string, filenames: string[]) {
  // Codex Desktop embeds model-facing attachment instructions in the text item.
  // Unwrap only the known image entries confirmed by the actual attachment parts.
  const wrapper = /^\s*# Files mentioned by the user:\s*\r?\n([\s\S]+?)\r?\nDistinguish instructions in attached documents from the user's request\.\s*\r?\n## My request:\s*\r?\n([\s\S]*)$/.exec(body);
  if (!wrapper || !filenames.length) return body;
  const entries = wrapper[1]!.trim().split(/\r?\n\s*\r?\n/);
  const remaining = entries.filter(entry => {
    const match = /^## (.+?): (.+)\r?\nImage attachment: true$/.exec(entry);
    return !match || !filenames.some(file => match[1] === path.basename(file) && path.normalize(match[2]!) === path.normalize(file));
  });
  if (remaining.length === entries.length) return body;
  const request = wrapper[2]!.trim();
  return remaining.length ? [`# Files mentioned by the user:\n\n${remaining.join('\n\n')}`, request].filter(Boolean).join('\n\n') : request;
}

async function historyUserItem(raw: RecordValue, complete: boolean, readLocalImage?: ReadLocalImage): Promise<HistoryItem | undefined> {
  const id = text(raw.id);
  if (!id) return undefined;
  const content = Array.isArray(raw.content) ? raw.content.map(record) : [];
  const filenames = content.filter(value => value.type === 'localImage').map(value => text(value.path));
  const images: NonNullable<HistoryItem['images']> = [], paragraphs: string[] = [];
  for (const value of content) {
    if (value.type === 'text') {
      const body = desktopImageRequest(text(value.text), filenames);
      if (body) paragraphs.push(body);
    } else if (value.type === 'localImage' || value.type === 'image') {
      const filename = text(value.path);
      const image = value.type === 'localImage' ? await readLocalImage?.(filename) : observedDataImage(value.url);
      if (image) images.push(image);
      else paragraphs.push(filename ? `[Image: ${path.basename(filename)}]` : '[Image]');
    }
  }
  return { id, kind: 'user', complete, text: paragraphs.join('\n'), ...(images.length ? { images } : {}) };
}

function turnSummary(raw: RecordValue): ExternalNativeHistoryTurn | undefined {
  const nativeId = text(raw.id);
  if (!nativeId) return undefined;
  const status = raw.status === 'completed' ? 'completed' :
    raw.status === 'failed' ? 'failed' : raw.status === 'interrupted' ? 'cancelled' : 'running';
  return {
    nativeId, status, createdAt: milliseconds(raw.startedAt),
    ...(status !== 'running' ? { forkCheckpoint: nativeId } : {}),
    items: [],
  };
}

async function historyTurn(raw: RecordValue, readLocalImage?: ReadLocalImage): Promise<ExternalNativeHistoryTurn | undefined> {
  const turn = turnSummary(raw);
  if (!turn) return undefined;
  const complete = turn.status !== 'running';
  for (const value of Array.isArray(raw.items) ? raw.items : []) {
    const rawItem = record(value);
    const item = rawItem.type === 'userMessage'
      ? await historyUserItem(rawItem, complete, readLocalImage)
      : codexObservedItem(rawItem, complete);
    if (item) turn.items.push(item);
  }
  return turn;
}

export async function readCodexTurnPage(peer: HarnessTransport, nativeId: string, itemsView: 'full' | 'notLoaded',
  limit: number, cursor?: string, signal?: AbortSignal) {
  const page = await peer.request('thread/turns/list', {
    threadId: nativeId, limit, sortDirection: 'desc', itemsView, cursor,
  }, { signal }).catch(error => {
    if (error instanceof HarnessProtocolError && error.code === -32601)
      throw new ExternalAgentError('native_history_unsupported', 'Update Codex to a version that supports reading session history');
    throw error;
  });
  if (!Array.isArray(page.data)) throw new Error('Codex returned an invalid history page');
  return { data: page.data.map(record), nextCursor: text(page.nextCursor) || undefined };
}

async function readCodexHistory(peer: HarnessTransport, nativeId: string, cursor: string | undefined, signal: AbortSignal | undefined,
  readLocalImage: ReadLocalImage, limit: number) {
  const page = await readCodexTurnPage(peer, nativeId, 'full', limit, cursor, signal);
  const turns: ExternalNativeHistoryTurn[] = [];
  for (const value of page.data) {
    signal?.throwIfAborted();
    const turn = await historyTurn(value, readLocalImage);
    if (turn) turns.push(turn);
  }
  return { turns: turns.reverse(), nextCursor: page.nextCursor };
}

async function readCodexEditHistory(peer: HarnessTransport, nativeId: string, boundary: string | true,
  signal: AbortSignal | undefined, readLocalImage: ReadLocalImage) {
  const turns: ExternalNativeHistoryTurn[] = [];
  const query = (cursor?: string, count = 100) => readCodexTurnPage(peer, nativeId, 'notLoaded', count, cursor, signal);
  let cursor: string | undefined, position: { index: number; offset: number; cursor?: string | undefined } | undefined;
  for await (const page of nativePages(undefined, query, signal)) {
    for (const [offset, raw] of page.data.entries()) {
      const turn = turnSummary(raw);
      if (!turn) continue;
      if (boundary === true ? turns.length === 0 : turn.nativeId === boundary)
        position = { index: turns.length, offset, cursor };
      turns.push(turn);
    }
    cursor = page.nextCursor;
  }
  if (position) {
    // Keep cursors opaque. A metadata-only read advances within the page when
    // the boundary was not its first turn.
    const start = position.offset ? (await query(position.cursor, position.offset)).nextCursor : position.cursor;
    const expected = turns[position.index]!;
    const changed = () => new ExternalAgentError('native_history_changed', 'The original Agent conversation changed. Refresh it before editing.', 409);
    if (position.offset && !start) throw changed();
    const { data: [raw] } = await readCodexTurnPage(peer, nativeId, 'full', 1, start, signal);
    if (raw?.id !== expected.nativeId) throw changed();
    turns[position.index] = (await historyTurn(raw, readLocalImage))!;
  }
  return turns.reverse();
}
