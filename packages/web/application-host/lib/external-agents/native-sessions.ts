import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { ExternalAgentError, type ExternalAgentConfiguration, type ExternalItem, type ExternalNativeHistoryTurn, type ExternalNativeSession } from '@varin/application-client';
import { record, text } from './transport.js';

export const NATIVE_SESSION_READERS = ['codex', 'claude', 'pi', 'acp'] as const;
export type NativeSessionMetadata = Omit<ExternalNativeSession, 'reference' | 'conversationId' | 'previouslyDeleted' | 'project'> & { nativeId: string };
export interface NativeTerminalSession {
  configurationId: string;
  harness: 'codex' | 'claude';
  nativeId: string;
  namespace: string;
}
export type NativeSessionQuery =
  | { action: 'list'; cwd?: string; search?: string; cursor?: string; scan?: true }
  | { action: 'describe'; nativeId: string; namespace: string }
  | { action: 'read'; nativeId: string; namespace: string; cursor?: string; cwd?: string }
  | { action: 'rename'; nativeId: string; namespace: string; title: string }
  | { action: 'fork'; nativeId: string; namespace: string; checkpoint?: string; cwd?: string };
export type NativeSessionResult = { namespace: string } & (
  | { action: 'list'; sessions: NativeSessionMetadata[]; nextCursor?: string | undefined }
  | { action: 'read'; session: NativeSessionMetadata; turns: ExternalNativeHistoryTurn[]; nextCursor?: string | undefined }
  | { action: 'describe' | 'fork' | 'rename'; session: NativeSessionMetadata }
);
export type NativeSessionReader = (
  configurationId: string, query: NativeSessionQuery, hostId: string,
  canRead: (cwd: string) => Promise<boolean>, signal?: AbortSignal,
) => Promise<NativeSessionResult>;

type ListQuery = Extract<NativeSessionQuery, { action: 'list' }>;
type ListResult = Extract<NativeSessionResult, { action: 'list' }>;
/** A scan drains one native directory through its existing reader and process lifetime. */
export async function scanNativeSessionPages(query: ListQuery, read: (page: ListQuery) => Promise<NativeSessionResult>, signal?: AbortSignal): Promise<ListResult> {
  const { scan: _scan, ...filters } = query;
  const sessions = new Map<string, NativeSessionMetadata>();
  const seen = new Set<string>();
  let cursor = filters.cursor, namespace: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await read({ ...filters, ...(cursor ? { cursor } : {}) });
    if (page.action !== 'list' || namespace !== undefined && page.namespace !== namespace)
      throw new Error('The native session directory changed during the scan');
    namespace = page.namespace;
    for (const session of page.sessions) sessions.set(session.nativeId, session);
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error('The Agent repeated its session page cursor');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return { action: 'list', namespace: namespace!, sessions: [...sessions.values()] };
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
  if (upper < 0) throw new ExternalAgentError('native_history_changed', 'The native history changed. Reopen its preview to continue.', 409);
  const start = Math.max(0, upper - 20);
  return { turns: turns.slice(start, upper), nextCursor: start > 0 ? turns[start]?.nativeId : undefined };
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
  const images = blocks.flatMap(block => {
    if (block.type !== 'image') return [];
    const source = record(block.source);
    const data = text(source.data ?? block.data);
    const mimeType = text(source.media_type ?? block.mimeType);
    return data && ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mimeType)
      ? [{ data, mimeType }] : [];
  });
  if (!body && !images.length) return undefined;
  return { id, kind: 'user', text: body, complete: true, ...(images.length ? { images } : {}) };
}
