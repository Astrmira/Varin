import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { ExternalAgentError, type ExternalAgentCapabilities, type ExternalAgentConfiguration, type ExternalItem, type ExternalNativeHistoryTurn, type ExternalNativeJoinStage, type ExternalNativeSession } from '@varin/application-client';
import { record, text } from './transport.js';
import { observedBlockImages } from './observed-images.js';

export const NATIVE_SESSION_READERS = ['codex', 'claude', 'pi', 'acp'] as const;
export type NativeSessionMetadata = Omit<ExternalNativeSession, 'reference' | 'conversationId' | 'previouslyDeleted' | 'project'> & { nativeId: string; createdAt?: number | undefined };
export interface NativeTerminalSession {
  configurationId: string;
  harness: 'codex' | 'claude';
  nativeId: string;
  namespace: string;
}
export type NativeSessionQuery =
  | { action: 'list'; cwd?: string; search?: string; cursor?: string; scan?: true }
  | { action: 'describe'; nativeId: string; namespace: string; includeOptions?: true }
  | { action: 'read'; nativeId: string; namespace: string; cursor?: string; cwd?: string; complete?: true; through?: string; stream?: true; editBoundary?: string | true }
  | { action: 'fork'; nativeId: string; namespace: string; checkpoint?: string; cwd?: string };
export type NativeSessionResult = { namespace: string } & (
  | { action: 'list'; sessions: NativeSessionMetadata[]; nextCursor?: string | undefined }
  | { action: 'read'; session: NativeSessionMetadata; turns: ExternalNativeHistoryTurn[]; nextCursor?: string | undefined }
  | { action: 'describe'; session: NativeSessionMetadata; capabilities?: ExternalAgentCapabilities }
  | { action: 'fork'; session: NativeSessionMetadata }
);
export type NativeSessionReader = (
  configurationId: string, query: NativeSessionQuery, hostId: string,
  canRead: (cwd: string) => Promise<boolean>, signal?: AbortSignal,
) => Promise<NativeSessionResult>;

export type NativeHistoryRead = Extract<NativeSessionQuery, { action: 'read' }>;
export type NativeHistoryResult = Extract<NativeSessionResult, { action: 'read' }>;
export type NativeHistoryPage = (page: NativeHistoryResult) => Promise<void>;
export type NativeHistoryReceipt = { index: number } & (
  | { history: NativeHistoryResult }
  | { error: string; code?: string; status?: number }
);
export type NativeHistoryUpdate = NativeHistoryReceipt | { index: number } & (
  { stage: ExternalNativeJoinStage } | { page: NativeHistoryResult }
);
export type NativeHistoryReporter = (update: NativeHistoryUpdate) => Promise<boolean | void>;
export type NativeHistoryBatchEvent = { kind: 'update'; update: NativeHistoryUpdate } | { kind: 'done' };
export type NativeHistoryBatchReader = (configurationId: string, reads: NativeHistoryRead[], hostId: string,
  canRead: (cwd: string) => Promise<boolean>, report: NativeHistoryReporter, signal?: AbortSignal) => Promise<void>;

export async function* nativePages<Page extends { nextCursor?: string | undefined }>(
  cursor: string | undefined, read: (cursor: string | undefined) => Promise<Page>, signal?: AbortSignal,
) {
  const seen = new Set(cursor === undefined ? [] : [cursor]);
  do {
    signal?.throwIfAborted();
    const page = await read(cursor);
    yield page;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('The Agent repeated a native session cursor');
    if (cursor) seen.add(cursor);
  } while (cursor);
}

export async function scanNativeDirectory(query: Extract<NativeSessionQuery, { action: 'list' }>, namespace: string,
  read: (query: NativeSessionQuery) => Promise<NativeSessionResult>, signal?: AbortSignal): Promise<NativeSessionResult> {
  const sessions = new Map<string, NativeSessionMetadata>();
  for await (const page of nativePages(query.cursor, async cursor => {
    const result = await read({ ...query, ...(cursor === undefined ? {} : { cursor }) });
    if (result.action !== 'list') throw new Error('Invalid native session list');
    return result;
  }, signal)) {
    for (const session of page.sessions) sessions.set(session.nativeId, session);
  }
  return { action: 'list', namespace, sessions: [...sessions.values()] };
}

export function requireNativeSessionReader(config: ExternalAgentConfiguration) {
  if (!config.enabled) throw new ExternalAgentError('agent_disabled', 'Enable this external Agent before browsing its sessions');
  return config.harness;
}

/** Match the storage option of the actual launch without exposing its account path. */
export async function nativeSessionStore(config: ExternalAgentConfiguration, env: NodeJS.ProcessEnv, hostId: string) {
  const home = env.USERPROFILE || env.HOME || homedir();
  if (config.harness === 'acp') return {
    root: home,
    namespace: createHash('sha256').update(JSON.stringify(['acp', hostId, home, config.id, config.command, config.args, env.HERMES_TUI_GATEWAY_URL])).digest('hex'),
  };
  const selectedPiDirectory = config.args.flatMap((argument, index) => argument === '--session-dir'
    ? [config.args[index + 1]] : argument.startsWith('--session-dir=') ? [argument.slice('--session-dir='.length)] : []).at(-1);
  const root = config.harness === 'codex' ? env.CODEX_HOME || path.join(home, '.codex')
    : config.harness === 'claude' ? env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')
    : config.harness === 'pi' ? selectedPiDirectory || env.PI_CODING_AGENT_SESSION_DIR || path.join(env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent'), 'sessions')
    : undefined;
  if (!root || !path.isAbsolute(root)) return undefined;
  const canonical = await realpath(root).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return path.normalize(root);
  });
  return { root: canonical, namespace: createHash('sha256').update(JSON.stringify([config.harness, hostId, canonical])).digest('hex') };
}

export function nativeHistoryPage<T extends { nativeId: string }>(turns: T[], cursor?: string) {
  const upper = cursor === undefined ? turns.length : turns.findIndex(turn => turn.nativeId === cursor);
  if (upper < 0) throw new ExternalAgentError('native_history_changed', 'The native history changed. Read the first page again.', 409);
  const start = Math.max(0, upper - 20);
  return { turns: turns.slice(start, upper), nextCursor: start > 0 ? turns[start]?.nativeId : undefined };
}

export function selectNativeHistory<T extends { nativeId: string }>(turns: T[], query: Pick<NativeHistoryRead, 'complete' | 'through' | 'cursor'>) {
  if (!query.complete) return nativeHistoryPage(turns, query.cursor);
  const anchor = query.through === undefined ? -1 : turns.findIndex(turn => turn.nativeId === query.through);
  return { turns: anchor > 0 ? turns.slice(anchor) : turns };
}

/** Copy verification needs ordered turn IDs and the contents of one boundary. */
export function nativeEditHistory(turns: ExternalNativeHistoryTurn[], boundary: string | true) {
  const selected = boundary === true ? turns.at(-1) : turns.find(turn => turn.nativeId === boundary);
  return { turns: turns.map(turn => turn === selected ? turn : { ...turn, items: [] }) };
}

export function nativeListOffset(cursor?: string) {
  if (cursor === undefined) return 0;
  if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))
    throw new ExternalAgentError('invalid_history_cursor', 'Invalid native session page', 400);
  return Number(cursor);
}

export function nativeUserItem(id: string, content: unknown): Omit<ExternalItem, 'turnId'> | undefined {
  const blocks = Array.isArray(content) ? content.map(record) : [];
  const body = typeof content === 'string' ? content : blocks.filter(block => block.type === 'text').map(block => text(block.text)).join('\n');
  const images = observedBlockImages(blocks);
  if (!body && !images.length) return undefined;
  return { id, kind: 'user', text: body, complete: true, ...(images.length ? { images } : {}) };
}
