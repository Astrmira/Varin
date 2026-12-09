import { ExternalAgentError, type ExternalItem, type ExternalNativeHistoryTurn } from '@varin/application-client';
import { ClaudeContent } from './claude-content.js';
import { selectNativeHistory, nativeListOffset, nativeUserItem, type NativeSessionMetadata, type NativeSessionQuery, type NativeSessionResult } from './native-sessions.js';
import { record, type HarnessTransport, type RecordValue } from './transport.js';

type Sdk = typeof import('@anthropic-ai/claude-agent-sdk');

function summary(session: import('@anthropic-ai/claude-agent-sdk').SDKSessionInfo): NativeSessionMetadata | undefined {
  if (!session.cwd || !session.sessionId) return undefined;
  return { nativeId: session.sessionId, cwd: session.cwd, title: session.customTitle || session.summary || session.firstPrompt || 'Claude Code',
    updatedAt: session.lastModified, state: 'unknown', forkAtTurn: true, rename: true };
}

/** Run in the worker launched with Claude's own config directory and OS environment. */
export async function claudeHistoryRequest(sdk: Sdk, method: string, params: RecordValue) {
  if (method === 'history/list') {
    const offset = nativeListOffset(typeof params.cursor === 'string' ? params.cursor : undefined);
    const cwd = typeof params.cwd === 'string' ? params.cwd : undefined;
    const scan = params.scan === true;
    const sessions = await sdk.listSessions({ ...(scan ? {} : { limit: 25, offset }), ...(cwd ? { dir: cwd, includeWorktrees: false } : {}) });
    return { sessions: sessions.map(summary).filter(value => value !== undefined), nextCursor: !scan && sessions.length === 25 ? String(offset + 25) : undefined };
  }
  const sessionId = String(params.nativeId);
  if (method === 'history/describe') {
    const session = await sdk.getSessionInfo(sessionId, typeof params.cwd === 'string' ? { dir: params.cwd } : undefined);
    return { session: session ? summary(session) : undefined };
  }
  const dir = String(params.cwd);
  if (method === 'history/rename') {
    await sdk.renameSession(sessionId, String(params.title), { dir });
    const session = await sdk.getSessionInfo(sessionId, { dir });
    return { session: session ? summary(session) : undefined };
  }
  if (method === 'history/fork') {
    const { sessionId: copyId } = await sdk.forkSession(sessionId, {
      dir, ...(typeof params.checkpoint === 'string' ? { upToMessageId: params.checkpoint } : {}),
    });
    return { nativeId: copyId };
  }
  if (method !== 'history/read') throw new Error('Unknown Claude history action');
  const messages = await sdk.getSessionMessages(sessionId, { dir });
  const turns: ExternalNativeHistoryTurn[] = [];
  let current: ExternalNativeHistoryTurn | undefined;
  let items = new Map<string, Omit<ExternalItem, 'turnId'>>();
  let content = new ClaudeContent(item => items.set(item.id, item));
  for (const message of messages) {
    if (message.session_id !== sessionId || !message.uuid) continue;
    const source = record(message.message);
    const user = message.type === 'user' && !message.parent_tool_use_id ? nativeUserItem(`user:${message.uuid}`, source.content) : undefined;
    if (user || !current) {
      if (current) current.items = [...items.values()];
      current = { nativeId: message.uuid, status: 'recorded', items: [] };
      turns.push(current);
      items = new Map();
      content = new ClaudeContent(item => items.set(item.id, item));
      if (user) items.set(user.id, user);
    }
    content.receive(record(message));
    // The last recorded top-level response is a native message boundary,
    // independent of when the SDK reported completion for its execution.
    if (message.type === 'assistant' && !message.parent_tool_use_id)
      current.forkCheckpoint = message.uuid;
  }
  if (current) current.items = [...items.values()];
  return selectNativeHistory(turns.filter(turn => turn.items.length), {
    ...(params.complete === true ? { complete: true as const } : {}),
    ...(typeof params.through === 'string' ? { through: params.through } : {}),
    ...(typeof params.cursor === 'string' ? { cursor: params.cursor } : {}),
  });
}

export async function queryClaudeSessions(peer: HarnessTransport, namespace: string, query: NativeSessionQuery,
  canRead: (cwd: string) => Promise<boolean>, signal?: AbortSignal): Promise<NativeSessionResult> {
  if (query.action === 'list') {
    const page = await peer.request('history/list', query, { signal }) as unknown as { sessions: NativeSessionMetadata[]; nextCursor?: string };
    const search = query.search?.toLowerCase();
    const visible = page.sessions.filter(session => !search || session.title.toLowerCase().includes(search));
    const allowed = await Promise.all(visible.map(session => canRead(session.cwd)));
    return { action: 'list', namespace, sessions: visible.filter((_session, index) => allowed[index]), nextCursor: page.nextCursor };
  }
  const { session } = await peer.request('history/describe', { nativeId: query.nativeId, ...('cwd' in query && query.cwd ? { cwd: query.cwd } : {}) }, { signal }) as unknown as { session?: NativeSessionMetadata };
  if (!session || session.nativeId !== query.nativeId || !await canRead(session.cwd))
    throw new ExternalAgentError('native_session_missing', 'The original Claude Code session is unavailable', 404);
  if (query.action === 'describe') return { action: 'describe', namespace, session };
  if (query.action === 'rename') {
    if (session.title === query.title) return { action: 'rename', namespace, session };
    const updated = await peer.request('history/rename', { nativeId: query.nativeId, cwd: session.cwd, title: query.title }, { signal });
    const renamed = updated.session as NativeSessionMetadata | undefined;
    if (renamed?.nativeId !== session.nativeId || renamed.cwd !== session.cwd || renamed.title !== query.title)
      throw new ExternalAgentError('native_rename_unconfirmed', 'Refresh the original Claude Code session to verify its title', 409);
    return { action: 'rename', namespace, session: renamed };
  }
  if (query.action === 'fork') {
    const result = await peer.request('history/fork', { nativeId: query.nativeId, cwd: session.cwd, checkpoint: query.checkpoint }, { signal });
    if (typeof result.nativeId !== 'string' || !result.nativeId || result.nativeId === query.nativeId)
      throw new Error('Claude did not confirm the copied native session');
    return { action: 'fork', namespace, session: { ...session, nativeId: result.nativeId } };
  }
  const { cursor, complete, through } = query;
  const history = await peer.request('history/read', { nativeId: query.nativeId, cwd: session.cwd, cursor, complete, through }, { signal }) as unknown as {
    turns: ExternalNativeHistoryTurn[]; nextCursor?: string;
  };
  return { action: 'read', namespace, session, ...history };
}
