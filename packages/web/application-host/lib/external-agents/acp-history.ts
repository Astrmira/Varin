import { createHash } from 'node:crypto';
import { ExternalAgentError, type ExternalItem, type ExternalNativeHistoryTurn } from '@varin/application-client';
import { acpContent, acpPlan, acpToolItem, appendAcpContent } from './acp-content.js';
import { nativeEditHistory, nativePages, selectNativeHistory, type NativeSessionMetadata, type NativeSessionQuery, type NativeSessionResult } from './native-sessions.js';
import { clientInfo, HarnessProtocolError, record, text, type HarnessTransport } from './transport.js';

/** ACP load replays a transcript. The replay has no portable turn IDs, so its
 * segments stay distinct from live executions and never settle a live receipt. */
export async function createAcpSessionReader(peer: HarnessTransport, namespace: string,
  canRead: (cwd: string) => Promise<boolean>, signal?: AbortSignal) {
  const init = await peer.request('initialize', { protocolVersion: 1, clientCapabilities: { session: { cursors: {} } }, clientInfo }, { signal });
  const agent = record(init.agentCapabilities);
  const sessionCapabilities = record(agent.sessionCapabilities);
  const listed = sessionCapabilities.list;
  const historyAvailable = agent.loadSession === true;
  const canResume = historyAvailable || Boolean(sessionCapabilities.resume && typeof sessionCapabilities.resume === 'object');
  const canFork = canResume && Boolean(sessionCapabilities.fork && typeof sessionCapabilities.fork === 'object' &&
    !Array.isArray(sessionCapabilities.fork));
  if (init.protocolVersion !== 1 || !listed || typeof listed !== 'object')
    throw new ExternalAgentError('native_history_unsupported', 'This ACP Agent does not offer a native session directory', 409);
  const page = async (cwd?: string, cursor?: string) => {
    const result = await peer.request('session/list', { cwd, cursor }, { signal });
    if (!Array.isArray(result.sessions)) throw new Error('ACP returned an invalid session list');
    const sessions: NativeSessionMetadata[] = [];
    for (const value of result.sessions) {
      const info = record(value), path = text(info.cwd), nativeId = text(info.sessionId);
      const otherDirectories = Array.isArray(info.additionalDirectories) ? info.additionalDirectories : [];
      if (!path || !nativeId || !await canRead(path) ||
          !(await Promise.all(otherDirectories.map(value => typeof value === 'string' && canRead(value)))).every(Boolean)) continue;
      const updatedAt = Date.parse(text(info.updatedAt));
      sessions.push({ nativeId, cwd: path, title: text(info.title) || 'ACP',
        state: 'unknown', canResume, historyAvailable, ...(canFork ? { fork: true } : {}),
        ...(Number.isFinite(updatedAt) ? { updatedAt } : {}) });
    }
    return { sessions, nextCursor: text(result.nextCursor) || undefined };
  };
  const indexed = new Map<string, NativeSessionMetadata>();
  let directory: ReturnType<typeof nativePages<Awaited<ReturnType<typeof page>>>> | undefined;
  async function findSession(nativeId: string, cwd?: string) {
    directory ??= nativePages(undefined, cursor => page(cwd, cursor), signal);
    while (!indexed.has(nativeId)) {
      const result = await directory.next();
      if (result.done) break;
      for (const session of result.value.sessions) indexed.set(session.nativeId, session);
    }
    return indexed.get(nativeId);
  }
  return async (query: NativeSessionQuery): Promise<NativeSessionResult> => {
    if (query.action === 'list') {
      const search = query.search?.toLowerCase();
      const result = await page(query.cwd, query.cursor);
      return { action: 'list', namespace, ...result, sessions: result.sessions.filter(session =>
        !search || session.title.toLowerCase().includes(search)) };
    }
    if (query.action === 'fork' && (!canFork || query.checkpoint && !historyAvailable))
      throw new ExternalAgentError('native_fork_unsupported', 'This ACP Agent does not offer a supported copy operation', 409);
    if (query.action === 'describe')
      throw new ExternalAgentError('native_operation_unsupported', 'This ACP Agent does not offer this native operation', 409);
    const session = await findSession(query.nativeId, query.cwd);
    if (!session) throw new ExternalAgentError('native_session_missing', 'The original ACP session is unavailable', 404);
    if (query.action === 'fork') return forkAcpSession(peer, session, query.checkpoint, namespace, signal);
    if (!historyAvailable) return { action: 'read', namespace, session, turns: [] };
    const history = await replayAcpHistory(peer, session, signal);
    const forkAtTurn = canFork && history.forkPoints.size > 0;
    if (!forkAtTurn) for (const turn of history.turns) delete turn.forkCheckpoint;
    return { action: 'read', namespace, session: forkAtTurn ? { ...session, forkAtTurn } : session,
      ...(query.editBoundary === undefined ? selectNativeHistory(history.turns, query) : nativeEditHistory(history.turns, query.editBoundary)) };
  };
}

async function forkAcpSession(peer: HarnessTransport, session: NativeSessionMetadata, checkpoint: string | undefined,
  namespace: string, signal?: AbortSignal): Promise<NativeSessionResult> {
  const cursorId = checkpoint
    ? (await replayAcpHistory(peer, session, signal)).forkPoints.get(checkpoint) : undefined;
  if (checkpoint && !cursorId)
    throw new ExternalAgentError('native_checkpoint_unavailable', 'The original ACP reply no longer offers a fork point', 409);
  const result = await peer.request('session/fork', {
    sessionId: session.nativeId, cwd: session.cwd, mcpServers: [], ...(cursorId ? { cursorId } : {}),
  }, { signal }).catch(error => {
    if (error instanceof HarnessProtocolError && error.code === -32601)
      throw new ExternalAgentError('native_fork_unsupported', 'This ACP Agent does not implement native session copy', 409);
    if (cursorId && error instanceof HarnessProtocolError && error.code === -32602)
      throw new ExternalAgentError('native_checkpoint_unavailable', 'The original ACP reply no longer offers a fork point', 409);
    throw error;
  });
  const nativeId = text(result.sessionId);
  if (!nativeId || nativeId === session.nativeId) throw new Error('The ACP Agent did not confirm a new session');
  return { action: 'fork', namespace, session: { ...session, nativeId } };
}

async function replayAcpHistory(peer: HarnessTransport, session: NativeSessionMetadata, signal?: AbortSignal) {
  const turns: ExternalNativeHistoryTurn[] = [];
  let turn: ExternalNativeHistoryTurn | undefined;
  let messageKind: 'user' | 'assistant' | 'reasoning' | undefined;
  let messageId = '';
  const replies = new Map<string, Omit<ExternalItem, 'turnId'>>();
  const cursorState = new Map<string, { reply: Omit<ExternalItem, 'turnId'>; fork: boolean }>();
  const tools = new Map<string, { turn: ExternalNativeHistoryTurn; index: number }>();
  const addTurn = () => {
    const created: ExternalNativeHistoryTurn = { nativeId: `acp-replay:${turns.length}`, status: 'recorded', items: [] };
    turns.push(created);
    return created;
  };
  const stop = peer.onMessage(message => {
    const params = record(message.params), update = record(params.update);
    if (message.method !== 'session/update' || params.sessionId !== session.nativeId) return;
    const kind = update.sessionUpdate === 'user_message_chunk' ? 'user' :
      update.sessionUpdate === 'agent_message_chunk' ? 'assistant' : update.sessionUpdate === 'agent_thought_chunk' ? 'reasoning' : undefined;
    if (kind) {
      const incoming = text(update.messageId);
      const sameMessage = messageKind === kind && (!incoming || !messageId || incoming === messageId);
      if (!turn || kind === 'user' && !sameMessage) turn = addTurn();
      const part = acpContent(update.content);
      const last = turn.items.at(-1);
      const item: Omit<ExternalItem, 'turnId'> = sameMessage && last?.kind === kind ? last
        : { ...appendAcpContent(undefined, part), id: String(turn.items.length), kind, complete: true };
      if (item === last) Object.assign(item, appendAcpContent(item, part));
      else turn.items.push(item);
      messageId = incoming || (sameMessage ? messageId : '');
      messageKind = kind;
      if (kind === 'assistant' && messageId) replies.set(messageId, item);
    } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const prior = tools.get(text(update.toolCallId));
      const item = acpToolItem(update, prior?.turn.items[prior.index]);
      if (!item) return;
      if (prior) prior.turn.items[prior.index] = item;
      else {
        turn ??= addTurn();
        tools.set(item.id, { turn, index: turn.items.length });
        turn.items.push(item);
      }
      messageKind = undefined;
    } else if (update.sessionUpdate === 'plan') {
      const plan = acpPlan(update);
      if (!plan) return;
      turn ??= addTurn();
      const index = turn.items.findIndex(item => item.kind === 'plan' && item.id === plan.id);
      if (index >= 0) turn.items[index] = plan;
      else turn.items.push(plan);
      messageKind = undefined;
    } else if (update.sessionUpdate === 'cursor_update') {
      const id = text(update.cursorId), previous = cursorState.get(id), anchor = record(update.anchor);
      const reply = previous?.reply ?? (anchor.type === 'agent_message' && anchor.position === 'after' ? replies.get(text(anchor.messageId)) : undefined);
      if (!id || !reply) return;
      const fork = record(update.capabilities).fork;
      cursorState.set(id, { reply, fork: Object.hasOwn(update, 'capabilities')
        ? Boolean(fork && typeof fork === 'object' && !Array.isArray(fork)) : previous?.fork ?? false });
    }
  });
  try {
    const restored = await peer.request('session/load', { sessionId: session.nativeId, cwd: session.cwd, mcpServers: [] }, { signal });
    if (restored.sessionId !== undefined && restored.sessionId !== session.nativeId)
      throw new Error('The ACP Agent replayed a different session');
  } finally { stop(); }
  // A replay has no stable native IDs. A cursor identifies the exact recorded
  // prefix, including the position of repeated messages, and cannot silently
  // jump to a different message when the Agent rewrites an earlier segment.
  const eligible = new Map([...cursorState].flatMap(([id, cursor]) => cursor.fork ? [[cursor.reply, id] as const] : []));
  const forkPoints = new Map<string, string>();
  let prefix = createHash('sha256').update(session.nativeId).digest('hex');
  for (const segment of turns) {
    prefix = createHash('sha256').update(prefix).update(JSON.stringify(segment.items)).digest('hex');
    segment.nativeId = `acp-replay:${prefix}`;
    const last = segment.items.filter(item => item.kind !== 'plan').at(-1);
    const cursorId = last && eligible.get(last);
    if (cursorId) {
      segment.forkCheckpoint = segment.nativeId;
      forkPoints.set(segment.nativeId, cursorId);
    }
  }
  return { turns, forkPoints };
}
