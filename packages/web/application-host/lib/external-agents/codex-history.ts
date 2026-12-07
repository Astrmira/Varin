import path from 'node:path';
import { ExternalAgentError, presentExternalTool, type ExternalContentBlock, type ExternalItem, type ExternalNativeActivity, type ExternalNativeHistoryTurn } from '@varin/application-client';
import { HarnessProtocolError, clientInfo, record, text, type HarnessTransport, type RecordValue } from './transport.js';
import type { NativeSessionMetadata, NativeSessionQuery, NativeSessionResult } from './native-sessions.js';

type HistoryItem = Omit<ExternalItem, 'turnId'>;

export async function queryCodexSessions(
  peer: HarnessTransport, namespace: string, query: NativeSessionQuery,
  canRead: (cwd: string) => Promise<boolean>, signal?: AbortSignal,
): Promise<NativeSessionResult> {
  if (query.action === 'list') {
    const page = await listCodexSessions(peer, query, signal);
    const allowed = await Promise.all(page.sessions.map(session => canRead(session.cwd)));
    return { action: 'list', namespace, ...page, sessions: page.sessions.filter((_session, index) => allowed[index]) };
  }
  if (query.namespace !== namespace)
    throw new ExternalAgentError('native_reference_expired', 'The original Codex session store changed', 409);
  const session = await readCodexSession(peer, query.nativeId, signal);
  if (!await canRead(session.cwd))
    throw new ExternalAgentError('native_session_missing', 'The original Codex session is unavailable', 404);
  if (query.action === 'describe') return { action: 'describe', namespace, session };
  if (query.action === 'rename') {
    const { nativeId: threadId, title: name } = query;
    if (session.title === name) return { action: 'rename', namespace, session };
    await peer.request('thread/name/set', { threadId, name }, { signal }).catch(error => {
      if (error instanceof HarnessProtocolError && error.code === -32601)
        throw new ExternalAgentError('native_rename_unsupported', 'This Codex version does not offer native rename', 409);
      throw error;
    });
    const updated = await readCodexSession(peer, threadId, signal);
    if (updated.title !== name || updated.cwd !== session.cwd)
      throw new ExternalAgentError('native_rename_unconfirmed', 'Refresh the original Codex session to verify its title', 409);
    return { action: 'rename', namespace, session: updated };
  }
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
  return { action: 'read', namespace, session, ...await readCodexHistory(peer, query.nativeId, query.cursor, signal) };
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
  if (type === 'userMessage') {
    const content = Array.isArray(raw.content) ? raw.content.map(record) : [];
    return {
      id, kind: 'user', complete,
      text: content.map(value => value.type === 'text' ? text(value.text) :
        value.type === 'localImage' ? `[Image: ${path.basename(text(value.path))}]` :
          value.type === 'image' ? '[Image]' : '').filter(Boolean).join('\n'),
    };
  }
  const blocks = type === 'fileChange' ? fileChanges(raw.changes) : [];
  if (type === 'commandExecution') blocks.push({
    kind: 'command', commandId: id,
    ...(typeof raw.exitCode === 'number' && Number.isSafeInteger(raw.exitCode) ? { exitCode: raw.exitCode } : {}),
  });
  const activity = codexChildActivity(raw);
  if (activity.length) blocks.push({ kind: 'activity', entries: activity });
  const { changes, ...metadata } = raw;
  const structured = Array.isArray(changes) && blocks.length > 0 && blocks.length === changes.length;
  return presentExternalTool<HistoryItem>({
    id, kind: 'tool', text: '', complete,
    ...(blocks.length ? { blocks } : {}),
    tool: {
      name: type,
      input: structured ? metadata : raw,
      output: raw.aggregatedOutput ?? raw.result ?? (structured ? undefined : changes) ?? previous?.tool?.output,
      command: text(raw.command) || undefined,
      status: raw.status === 'failed' || raw.status === 'declined' ? 'failed' : complete ? 'completed' : 'running',
    },
  });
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
    state: status === 'active' ? 'active' : status === 'idle' ? 'idle' : 'unknown',
    forkAtTurn: true,
    rename: true,
  };
}

export async function listCodexSessions(
  peer: HarnessTransport, query: { cursor?: string; cwd?: string; search?: string }, signal?: AbortSignal,
) {
  const page = await peer.request('thread/list', {
    cursor: query.cursor, cwd: query.cwd, searchTerm: query.search,
    sortKey: 'updated_at', sortDirection: 'desc', sourceKinds: ['cli', 'vscode', 'appServer', 'exec'],
    modelProviders: [], limit: 25,
  }, { signal });
  if (!Array.isArray(page.data)) throw new Error('Codex returned an invalid session list');
  return { sessions: page.data.map(record).map(codexSession).filter(value => value !== undefined), nextCursor: text(page.nextCursor) || undefined };
}

export async function readCodexSession(peer: HarnessTransport, nativeId: string, signal?: AbortSignal) {
  const response = await peer.request('thread/read', { threadId: nativeId, includeTurns: false }, { signal });
  const summary = codexSession(record(response.thread));
  if (!summary || summary.nativeId !== nativeId)
    throw new ExternalAgentError('native_session_missing', 'The original Codex session is unavailable', 404);
  return summary;
}

function historyTurn(raw: RecordValue): ExternalNativeHistoryTurn | undefined {
  const nativeId = text(raw.id);
  if (!nativeId) return undefined;
  const status = raw.status === 'completed' ? 'completed' :
    raw.status === 'failed' ? 'failed' : raw.status === 'interrupted' ? 'cancelled' : 'running';
  return {
    nativeId, status, createdAt: milliseconds(raw.startedAt),
    ...(status !== 'running' ? { forkCheckpoint: nativeId } : {}),
    items: (Array.isArray(raw.items) ? raw.items : []).map(value => codexObservedItem(record(value), status !== 'running'))
      .filter(value => value !== undefined),
  };
}

export async function readCodexHistory(peer: HarnessTransport, nativeId: string, cursor?: string, signal?: AbortSignal,
  itemsView: 'full' | 'notLoaded' = 'full') {
  const page = await peer.request('thread/turns/list', {
    threadId: nativeId, limit: 20, sortDirection: 'desc', itemsView, cursor,
  }, { signal }).catch(error => {
    if (error instanceof HarnessProtocolError && error.code === -32601)
      throw new ExternalAgentError('native_history_unsupported', 'Update Codex to a version that supports reading session history');
    throw error;
  });
  if (!Array.isArray(page.data)) throw new Error('Codex returned an invalid history page');
  return {
    turns: page.data.map(record).map(historyTurn).filter(value => value !== undefined).reverse(),
    nextCursor: text(page.nextCursor) || undefined,
  };
}
